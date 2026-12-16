import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type { PaseoAgentCreateOptions, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import { RouterSettingsSchema } from "../shared/settings";
import { CatalogProviderSchema } from "../shared/types";
import { NS } from "./handoff";
import { createRecoveryProber } from "./recovery-probe";

function makeCatalog() {
  return [
    CatalogProviderSchema.parse({
      id: "opencode",
      label: "OpenCode",
      status: "available",
      models: [{
        id: "aistudio2api/gemini-4-neon",
        label: "Gemini 4 Neon (AI Studio)",
        aliases: [],
        thinkingOptions: [
          { id: "extra_high", label: "Extra High" },
          { id: "low", label: "Low" },
          { id: "minimal", label: "Minimal" },
        ],
      }],
      modes: [
        { id: "build", label: "Build", permissionTier: "moderate" },
        { id: "plan", label: "Plan", permissionTier: "planning" },
      ],
    }),
  ];
}

test("recovery prober runs background read-only ping, caches healthy result, coalesces concurrent calls and archives", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  let nowMs = 1_700_000_000_000;
  let creates = 0;
  let archives = 0;
  let captured: PaseoAgentCreateOptions | undefined;
  let releaseWait: (() => void) | undefined;
  const waitGate = new Promise<void>(resolve => { releaseWait = resolve; });

  const paseo = {
    agents: {
      create: async (opts: PaseoAgentCreateOptions) => {
        creates++;
        captured = opts;
        return {
          id: "probe-" + creates,
          waitForFinish: async () => {
            await waitGate;
            return { status: "idle" as const, final: null, error: null, lastMessage: "OK" };
          },
          timeline: { refetch: async () => ({ entries: [] }) },
          archive: async () => { archives++; return { archivedAt: new Date(nowMs).toISOString() }; },
        } as unknown as PaseoAgentHandle;
      },
    },
  } as unknown as PaseoApi;

  const prober = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), cacheTtlMs: 60_000, now: () => nowMs });
  const settings = RouterSettingsSchema.parse({});
  const catalog = makeCatalog();

  const p1 = prober.probe({ paseo, settings, catalog, provider: "opencode", model: "aistudio2api/gemini-4-neon" });
  const p2 = prober.probe({ paseo, settings, catalog, provider: "opencode", model: "aistudio2api/gemini-4-neon" });
  releaseWait?.();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.kind, "healthy");
  assert.equal(r2.kind, "healthy");
  assert.equal(creates, 1, "concurrent probes for the same model must coalesce");
  assert.equal(archives, 1, "probe agent must always be archived");
  assert.equal(captured?.background, true);
  assert.equal(captured?.autoArchive, true);
  assert.equal(captured?.metadata?.[NS + "pinned"], true);
  assert.equal(captured?.metadata?.[NS + "probe"], true);
  assert.equal(captured?.config.modeId, "plan");
  assert.equal(captured?.config.thinkingOptionId, "minimal");

  // Cached within TTL without hitting create again.
  const r3 = await prober.probe({ paseo, settings, catalog, provider: "opencode", model: "aistudio2api/gemini-4-neon" });
  assert.equal(r3.kind, "healthy");
  assert.equal(creates, 1);

  // Force refresh or expiry triggers a fresh probe.
  nowMs += 61_000;
  const r4 = await prober.probe({ paseo, settings, catalog, provider: "opencode", model: "aistudio2api/gemini-4-neon" });
  assert.equal(r4.kind, "healthy");
  assert.equal(creates, 2);
  assert.equal(archives, 2);
});

test("recovery prober detects soft stop-notice quota errors, hard errors, timeouts and empty replies", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-err-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settings = RouterSettingsSchema.parse({});
  const catalog = makeCatalog();
  const nowMs = Date.parse("2026-12-15T12:30:00Z");

  for (const scenario of ["soft_quota", "hard_rate_limit", "create_throws_limit", "timeout", "empty"] as const) {
    let archived = 0;
    const paseo = {
      agents: {
        create: async () => {
          if (scenario === "create_throws_limit") {
            throw new Error("HTTP 429 rate limit exceeded. Retry in 10 minutes.");
          }
          return {
            id: "probe-" + scenario,
            waitForFinish: async () => {
              if (scenario === "soft_quota") {
                return {
                  status: "idle" as const,
                  final: null,
                  error: null,
                  lastMessage: "[System Error] You exceeded your current quota. Please retry in 19h51m49s.",
                };
              }
              if (scenario === "hard_rate_limit") {
                return {
                  status: "error" as const,
                  final: null,
                  error: "Rate limit 429; earliest available at 2026-12-15T12:45:00Z",
                  lastMessage: null,
                };
              }
              if (scenario === "timeout") {
                return { status: "timeout" as const, final: null, error: null, lastMessage: null };
              }
              return { status: "idle" as const, final: null, error: null, lastMessage: "" };
            },
            timeline: { refetch: async () => ({ entries: [] }) },
            archive: async () => { archived++; return { archivedAt: new Date(nowMs).toISOString() }; },
          } as unknown as PaseoAgentHandle;
        },
      },
    } as unknown as PaseoApi;

    const prober = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), now: () => nowMs });
    const outcome = await prober.probe({
      paseo, settings, catalog, provider: "opencode", model: "aistudio2api/gemini-4-neon", forceRefresh: true,
    });
    if (scenario === "soft_quota" || scenario === "hard_rate_limit" || scenario === "create_throws_limit") {
      assert.equal(outcome.kind, "limited", scenario);
      assert.ok(outcome.detection.resetAt && outcome.detection.resetAt.getTime() > nowMs, scenario);
    } else {
      assert.equal(outcome.kind, "unavailable", scenario);
      assert.equal(outcome.retryable, true, scenario);
    }
    assert.equal(archived, scenario === "create_throws_limit" ? 0 : 1, scenario);
  }
});

test("recovery prober enforces a hard deadline even when agent creation never returns", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paseo = { agents: { create: () => new Promise(() => undefined) } } as unknown as PaseoApi;
  const prober = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), overheadMs: 30 });
  const settings = RouterSettingsSchema.parse({});
  const started = Date.now();
  const outcome = await prober.probe({
    paseo, settings, catalog: makeCatalog(), provider: "opencode", model: "aistudio2api/gemini-4-neon", timeoutMs: 30,
  });
  assert.equal(outcome.kind, "unavailable");
  assert.ok(Date.now() - started < 2_000);
});
