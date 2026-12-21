import assert from "node:assert/strict";
import { access, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import type {
  PaseoAgentCreateOptions,
  PaseoAgentHandle,
  PaseoApi,
  PaseoWorkspaceAgentCreateOptions,
  PaseoWorkspaceCreateOptions,
  PaseoWorkspaceHandle,
} from "@getpaseo/client";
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

test("recovery prober uses managed_directory workspace without creating probe dir and archives both agent and workspace", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-managed-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nowMs = 1_700_000_000_000;
  let workspaceCreateInput: PaseoWorkspaceCreateOptions | undefined;
  let workspaceAgentInput: PaseoWorkspaceAgentCreateOptions | undefined;
  let legacyAgentCreates = 0;
  let agentArchives = 0;
  let workspaceArchives = 0;
  const archiveOrder: string[] = [];

  const paseo = {
    workspaces: {
      create: async (opts: PaseoWorkspaceCreateOptions) => {
        workspaceCreateInput = opts;
        const workspaceId = opts.workspaceId ?? "wks_0123456789abcdef";
        return {
          id: workspaceId,
          projectId: null,
          directory: join(dir, "managed-wks"),
          agents: {
            create: async (agentOpts: PaseoWorkspaceAgentCreateOptions) => {
              workspaceAgentInput = agentOpts;
              return {
                id: "probe-managed-1",
                workspaceId,
                waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "OK" }),
                timeline: { refetch: async () => ({ entries: [] }) },
                archive: async () => {
                  agentArchives++;
                  archiveOrder.push("agent");
                  return { archivedAt: new Date(nowMs).toISOString() };
                },
              } as unknown as PaseoAgentHandle;
            },
          },
          archive: async () => {
            workspaceArchives++;
            archiveOrder.push("workspace");
            return { requestId: "req-1", workspaceId, archivedAt: new Date(nowMs).toISOString(), error: null };
          },
        } as unknown as PaseoWorkspaceHandle;
      },
    },
    agents: {
      create: async () => {
        legacyAgentCreates++;
        throw new Error("legacy path should not be called");
      },
    },
  } as unknown as PaseoApi;

  const prober = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), now: () => nowMs });
  const outcome = await prober.probe({
    paseo,
    settings: RouterSettingsSchema.parse({}),
    catalog: makeCatalog(),
    provider: "opencode",
    model: "aistudio2api/gemini-4-neon",
  });

  assert.equal(outcome.kind, "healthy");
  assert.match(workspaceCreateInput?.workspaceId ?? "", /^wks_[a-f0-9]{16}$/);
  assert.deepEqual(workspaceCreateInput?.source, { kind: "managed_directory" });
  assert.equal(workspaceCreateInput?.background, true);
  assert.equal(workspaceCreateInput?.title, "HotSwap recovery probe");
  assert.equal(workspaceCreateInput?.metadata?.[NS + "probe"], true);
  assert.equal(workspaceAgentInput?.background, true);
  assert.equal(workspaceAgentInput?.autoArchive, true);
  assert.equal("cwd" in (workspaceAgentInput ?? {}), false);
  assert.equal(legacyAgentCreates, 0);
  assert.equal(agentArchives, 1);
  assert.equal(workspaceArchives, 1);
  assert.deepEqual(archiveOrder, ["agent", "workspace"]);
  await assert.rejects(() => access(join(dir, "probe")), { code: "ENOENT" });
});

test("recovery prober archives managed_directory workspace when agent creation fails, waitForFinish throws, or probe times out", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-managed-err-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nowMs = Date.parse("2026-12-15T12:30:00Z");
  const settings = RouterSettingsSchema.parse({});
  const catalog = makeCatalog();

  for (const scenario of ["agent_create_throws", "wait_throws", "agent_create_hangs"] as const) {
    let agentArchives = 0;
    let workspaceArchives = 0;

    const paseo = {
      workspaces: {
        create: async () => ({
          id: "wks_err_" + scenario,
          projectId: null,
          directory: join(dir, scenario),
          agents: {
            create: async () => {
              if (scenario === "agent_create_throws") {
                throw new Error("HTTP 429 rate limit exceeded. Retry in 10 minutes.");
              }
              if (scenario === "agent_create_hangs") {
                return new Promise<PaseoAgentHandle>(() => undefined);
              }
              return {
                id: "probe-err-" + scenario,
                workspaceId: "wks_err_" + scenario,
                waitForFinish: async () => {
                  throw new Error("Stream disconnected");
                },
                timeline: { refetch: async () => ({ entries: [] }) },
                archive: async () => {
                  agentArchives++;
                  return { archivedAt: new Date(nowMs).toISOString() };
                },
              } as unknown as PaseoAgentHandle;
            },
          },
          archive: async () => {
            workspaceArchives++;
            return { requestId: "req-err", workspaceId: "wks_err_" + scenario, archivedAt: new Date(nowMs).toISOString(), error: null };
          },
        }) as unknown as PaseoWorkspaceHandle,
      },
    } as unknown as PaseoApi;

    const prober = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), overheadMs: 25, now: () => nowMs });
    const outcome = await prober.probe({
      paseo,
      settings,
      catalog,
      provider: "opencode",
      model: "aistudio2api/gemini-4-neon",
      timeoutMs: 25,
      forceRefresh: true,
    });

    if (scenario === "agent_create_throws") {
      assert.equal(outcome.kind, "limited", scenario);
      assert.equal(agentArchives, 0, scenario);
    } else {
      assert.equal(outcome.kind, "unavailable", scenario);
      assert.equal(agentArchives, scenario === "wait_throws" ? 1 : 0, scenario);
    }
    assert.equal(workspaceArchives, 1, scenario);
  }
});

test("recovery prober falls back only on real capability-unsupported errors and cleans up hidden projectless workspaces", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-fallback-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nowMs = 1_700_000_000_000;
  const settings = RouterSettingsSchema.parse({});
  const catalog = makeCatalog();

  const scenarios = [
    {
      name: "host_missing_projectless_capability",
      createError: new Error("Update the host to use projectless workspaces."),
      useRefArchive: true,
      cleansUpCandidateWorkspace: false,
    },
    {
      name: "older_daemon_unknown_request",
      createError: new Error("Unknown request, try upgrading the daemon (currently v0.20.3)"),
      useRefArchive: true,
      cleansUpCandidateWorkspace: false,
    },
    {
      name: "legacy_schema_rejects_managed_directory",
      createError: new Error("Invalid option: expected one of \"directory\"|\"worktree\""),
      useRefArchive: false,
      cleansUpCandidateWorkspace: false,
    },
    {
      name: "plugin_session_lacks_projectless_capability",
      createError: new Error("Projectless workspaces require a newer client"),
      useRefArchive: true,
      cleansUpCandidateWorkspace: true,
    },
    {
      name: "workspaces_create_missing",
      createError: null,
      useRefArchive: false,
      cleansUpCandidateWorkspace: false,
    },
  ] as const;

  for (const scenario of scenarios) {
    let agentArchives = 0;
    let workspaceCreateCalls = 0;
    let lastCandidateWorkspaceId: string | undefined;
    const archivedWorkspaceIds: string[] = [];
    let capturedCwd: string | undefined;
    const workspaceId = "wks_legacy_" + scenario.name;

    const workspaces: Record<string, unknown> = scenario.useRefArchive
      ? {
          ref: (id: string) => ({
            id,
            archive: async () => {
              archivedWorkspaceIds.push(id);
              return { requestId: "req-fb", workspaceId: id, archivedAt: new Date(nowMs).toISOString(), error: null };
            },
          }),
        }
      : {
          archive: async (id: string) => {
            archivedWorkspaceIds.push(id);
            return { requestId: "req-fb", workspaceId: id, archivedAt: new Date(nowMs).toISOString(), error: null };
          },
        };
    if (scenario.createError) {
      workspaces.create = async (opts: PaseoWorkspaceCreateOptions) => {
        workspaceCreateCalls++;
        lastCandidateWorkspaceId = opts.workspaceId;
        throw scenario.createError;
      };
    }

    const paseo = {
      workspaces,
      agents: {
        create: async (opts: PaseoAgentCreateOptions) => {
          capturedCwd = opts.cwd;
          return {
            id: "probe-legacy-" + scenario.name,
            workspaceId,
            waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "OK" }),
            timeline: { refetch: async () => ({ entries: [] }) },
            archive: async () => {
              agentArchives++;
              return { archivedAt: new Date(nowMs).toISOString() };
            },
          } as unknown as PaseoAgentHandle;
        },
        list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
      },
    } as unknown as PaseoApi;

    const prober = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), now: () => nowMs });
    const outcome = await prober.probe({
      paseo,
      settings,
      catalog,
      provider: "opencode",
      model: "aistudio2api/gemini-4-neon",
      forceRefresh: true,
    });

    assert.equal(outcome.kind, "healthy", scenario.name);
    assert.equal(capturedCwd, join(dir, "probe"), scenario.name);
    assert.equal(agentArchives, 1, scenario.name);
    if (scenario.cleansUpCandidateWorkspace) {
      assert.ok(lastCandidateWorkspaceId, scenario.name);
      assert.deepEqual(archivedWorkspaceIds, [lastCandidateWorkspaceId, workspaceId], scenario.name);
      // Subsequent probes on the same Paseo session skip managed_directory without creating another hidden workspace.
      const secondOutcome = await prober.probe({
        paseo,
        settings,
        catalog,
        provider: "opencode",
        model: "aistudio2api/gemini-4-neon",
        forceRefresh: true,
      });
      assert.equal(secondOutcome.kind, "healthy", scenario.name);
      assert.equal(workspaceCreateCalls, 1, scenario.name);
    } else {
      assert.deepEqual(archivedWorkspaceIds, [workspaceId], scenario.name);
    }
  }

  // Unrelated errors from workspaces.create must never silently fall back to creating a legacy probe project.
  for (const nonCapabilityError of ["Invalid input", "Unsupported model", "Connection closed"]) {
    let legacyCreates = 0;
    const failingPaseo = {
      workspaces: {
        create: async () => {
          throw new Error(nonCapabilityError);
        },
      },
      agents: {
        create: async () => {
          legacyCreates++;
          throw new Error("should not fall back on unrelated error");
        },
      },
    } as unknown as PaseoApi;
    const isolatedDir = await mkdtemp(join(process.cwd(), ".hotswap-prober-nocap-"));
    t.after(() => rm(isolatedDir, { recursive: true, force: true }));
    const prober = createRecoveryProber({ handoffsDir: join(isolatedDir, "handoffs"), now: () => nowMs });
    const outcome = await prober.probe({
      paseo: failingPaseo,
      settings,
      catalog,
      provider: "opencode",
      model: "aistudio2api/gemini-4-neon",
    });
    assert.equal(outcome.kind, "unavailable", nonCapabilityError);
    assert.equal(legacyCreates, 0, nonCapabilityError);
    await assert.rejects(() => access(join(isolatedDir, "probe")), { code: "ENOENT" });
  }
});

test("recovery prober does not archive shared fallback workspace while other agents or concurrent probes are active", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-shared-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nowMs = 1_700_000_000_000;
  const settings = RouterSettingsSchema.parse({});
  const catalog = [
    CatalogProviderSchema.parse({
      id: "opencode",
      label: "OpenCode",
      status: "available",
      models: [
        { id: "model-a", label: "Model A", aliases: [], thinkingOptions: [] },
        { id: "model-b", label: "Model B", aliases: [], thinkingOptions: [] },
      ],
      modes: [{ id: "plan", label: "Plan", permissionTier: "planning" }],
    }),
  ];

  // Case 1: Another active agent exists in the same workspace -> never archive the workspace.
  const sharedArchivedIds: string[] = [];
  let sharedAgentArchives = 0;
  const sharedPaseo = {
    workspaces: {
      ref: (id: string) => ({
        id,
        archive: async () => {
          sharedArchivedIds.push(id);
          return { requestId: "req-shared", workspaceId: id, archivedAt: new Date(nowMs).toISOString(), error: null };
        },
      }),
    },
    agents: {
      create: async () => ({
        id: "probe-shared-1",
        workspaceId: "wks_shared_probe",
        waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "OK" }),
        timeline: { refetch: async () => ({ entries: [] }) },
        archive: async () => {
          sharedAgentArchives++;
          return { archivedAt: new Date(nowMs).toISOString() };
        },
      }) as unknown as PaseoAgentHandle,
      list: async () => ({
        entries: [
          { agent: { id: "user-agent-1", workspaceId: "wks_shared_probe", status: "running", archivedAt: null } },
        ],
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  } as unknown as PaseoApi;

  const sharedProber = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), now: () => nowMs });
  const sharedOutcome = await sharedProber.probe({
    paseo: sharedPaseo,
    settings,
    catalog,
    provider: "opencode",
    model: "model-a",
  });
  assert.equal(sharedOutcome.kind, "healthy");
  assert.equal(sharedAgentArchives, 1);
  assert.deepEqual(sharedArchivedIds, []);

  // Case 2: Two concurrent fallback probes for different models -> first finishing probe must not archive workspace.
  const concurrentArchivedIds: string[] = [];
  const activeAgents = new Map<string, { id: string; workspaceId: string; status: string; archivedAt: string | null }>();
  let releaseModelA: (() => void) | undefined;
  let releaseModelB: (() => void) | undefined;
  let bothCreated: (() => void) | undefined;
  const gateA = new Promise<void>(resolve => { releaseModelA = resolve; });
  const gateB = new Promise<void>(resolve => { releaseModelB = resolve; });
  const createdGate = new Promise<void>(resolve => { bothCreated = resolve; });

  const concurrentPaseo = {
    workspaces: {
      ref: (id: string) => ({
        id,
        archive: async () => {
          concurrentArchivedIds.push(id);
          return { requestId: "req-conc", workspaceId: id, archivedAt: new Date(nowMs).toISOString(), error: null };
        },
      }),
    },
    agents: {
      create: async (opts: PaseoAgentCreateOptions) => {
        const id = opts.config.provider.endsWith("model-a") ? "probe-a" : "probe-b";
        activeAgents.set(id, { id, workspaceId: "wks_conc_probe", status: "running", archivedAt: null });
        if (activeAgents.size === 2) bothCreated?.();
        return {
          id,
          workspaceId: "wks_conc_probe",
          waitForFinish: async () => {
            await (id === "probe-a" ? gateA : gateB);
            return { status: "idle" as const, final: null, error: null, lastMessage: "OK" };
          },
          timeline: { refetch: async () => ({ entries: [] }) },
          archive: async () => {
            const entry = activeAgents.get(id);
            if (entry) entry.archivedAt = new Date(nowMs).toISOString();
            return { archivedAt: new Date(nowMs).toISOString() };
          },
        } as unknown as PaseoAgentHandle;
      },
      list: async () => ({
        entries: [...activeAgents.values()].map(agent => ({ agent })),
        pageInfo: { hasMore: false, nextCursor: null },
      }),
    },
  } as unknown as PaseoApi;

  const concurrentProber = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), now: () => nowMs });
  const probeA = concurrentProber.probe({
    paseo: concurrentPaseo,
    settings,
    catalog,
    provider: "opencode",
    model: "model-a",
  });
  const probeB = concurrentProber.probe({
    paseo: concurrentPaseo,
    settings,
    catalog,
    provider: "opencode",
    model: "model-b",
  });
  await createdGate;
  releaseModelA?.();
  assert.equal((await probeA).kind, "healthy");
  assert.deepEqual(concurrentArchivedIds, [], "first probe must not archive workspace while second probe is running");
  releaseModelB?.();
  assert.equal((await probeB).kind, "healthy");
  assert.deepEqual(concurrentArchivedIds, ["wks_conc_probe"], "last probe archives workspace once empty");
});

test("recovery prober still archives workspace when handle.archive fails, hangs, or retries after failure", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-archive-err-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nowMs = 1_700_000_000_000;
  const settings = RouterSettingsSchema.parse({});
  const catalog = makeCatalog();

  // Primary managed_directory path: handle.archive rejects asynchronously.
  let managedWorkspaceArchives = 0;
  const managedPaseo = {
    workspaces: {
      create: async () => ({
        id: "wks_managed_archive_err",
        projectId: null,
        directory: join(dir, "managed"),
        agents: {
          create: async () => ({
            id: "probe-archive-err-1",
            workspaceId: "wks_managed_archive_err",
            waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "OK" }),
            timeline: { refetch: async () => ({ entries: [] }) },
            archive: async () => {
              throw new Error("already archived");
            },
          }) as unknown as PaseoAgentHandle,
        },
        archive: async () => {
          managedWorkspaceArchives++;
          return { requestId: "req-1", workspaceId: "wks_managed_archive_err", archivedAt: new Date(nowMs).toISOString(), error: null };
        },
      }) as unknown as PaseoWorkspaceHandle,
    },
  } as unknown as PaseoApi;

  const managedProber = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), now: () => nowMs });
  const managedOutcome = await managedProber.probe({
    paseo: managedPaseo,
    settings,
    catalog,
    provider: "opencode",
    model: "aistudio2api/gemini-4-neon",
  });
  assert.equal(managedOutcome.kind, "healthy");
  assert.equal(managedWorkspaceArchives, 1);

  // Fallback path: handle.archive throws synchronously.
  const fallbackArchivedWorkspaces: string[] = [];
  const fallbackPaseo = {
    workspaces: {
      ref: (id: string) => ({
        id,
        archive: async () => {
          fallbackArchivedWorkspaces.push(id);
          return { requestId: "req-2", workspaceId: id, archivedAt: new Date(nowMs).toISOString(), error: null };
        },
      }),
    },
    agents: {
      create: async () => ({
        id: "probe-archive-err-2",
        workspaceId: "wks_fallback_archive_err",
        waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "OK" }),
        timeline: { refetch: async () => ({ entries: [] }) },
        archive: () => {
          throw new Error("sync archive error");
        },
      }) as unknown as PaseoAgentHandle,
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
    },
  } as unknown as PaseoApi;

  const fallbackProber = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), now: () => nowMs });
  const fallbackOutcome = await fallbackProber.probe({
    paseo: fallbackPaseo,
    settings,
    catalog,
    provider: "opencode",
    model: "aistudio2api/gemini-4-neon",
  });
  assert.equal(fallbackOutcome.kind, "healthy");
  assert.deepEqual(fallbackArchivedWorkspaces, ["wks_fallback_archive_err"]);

  // Hanging handle.archive() must time out cleanly and still run workspace.archive().
  let hangWorkspaceArchives = 0;
  const hangPaseo = {
    workspaces: {
      create: async () => ({
        id: "wks_managed_archive_hang",
        projectId: null,
        directory: join(dir, "managed-hang"),
        agents: {
          create: async () => ({
            id: "probe-archive-hang",
            workspaceId: "wks_managed_archive_hang",
            waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "OK" }),
            timeline: { refetch: async () => ({ entries: [] }) },
            archive: () => new Promise(() => undefined),
          }) as unknown as PaseoAgentHandle,
        },
        archive: async () => {
          hangWorkspaceArchives++;
          return { requestId: "req-hang", workspaceId: "wks_managed_archive_hang", archivedAt: new Date(nowMs).toISOString(), error: null };
        },
      }) as unknown as PaseoWorkspaceHandle,
    },
  } as unknown as PaseoApi;

  const hangStarted = Date.now();
  const hangProber = createRecoveryProber({
    handoffsDir: join(dir, "handoffs"),
    cleanupTimeoutMs: 25,
    now: () => nowMs,
  });
  const hangOutcome = await hangProber.probe({
    paseo: hangPaseo,
    settings,
    catalog,
    provider: "opencode",
    model: "aistudio2api/gemini-4-neon",
  });
  assert.equal(hangOutcome.kind, "healthy");
  assert.equal(hangWorkspaceArchives, 1);
  assert.ok(Date.now() - hangStarted < 2_000);

  // Failed handle.archive() on deadline timeout remains retryable when finally runs later.
  let releaseWait: (() => void) | undefined;
  let retryAgentArchiveCalls = 0;
  let retryWorkspaceArchiveCalls = 0;
  let retrySucceeded: (() => void) | undefined;
  const retryDone = new Promise<void>(resolve => { retrySucceeded = resolve; });

  const retryPaseo = {
    workspaces: {
      create: async () => ({
        id: "wks_managed_archive_retry",
        projectId: null,
        directory: join(dir, "managed-retry"),
        agents: {
          create: async () => ({
            id: "probe-archive-retry",
            workspaceId: "wks_managed_archive_retry",
            waitForFinish: () => new Promise(resolve => {
              releaseWait = () => resolve({ status: "idle" as const, final: null, error: null, lastMessage: "OK" });
            }),
            timeline: { refetch: async () => ({ entries: [] }) },
            archive: async () => {
              retryAgentArchiveCalls++;
              if (retryAgentArchiveCalls === 1) {
                throw new Error("transient archive failure");
              }
              retrySucceeded?.();
              return { archivedAt: new Date(nowMs).toISOString() };
            },
          }) as unknown as PaseoAgentHandle,
        },
        archive: async () => {
          retryWorkspaceArchiveCalls++;
          return { requestId: "req-retry", workspaceId: "wks_managed_archive_retry", archivedAt: new Date(nowMs).toISOString(), error: null };
        },
      }) as unknown as PaseoWorkspaceHandle,
    },
  } as unknown as PaseoApi;

  const retryProber = createRecoveryProber({
    handoffsDir: join(dir, "handoffs"),
    overheadMs: 15,
    cleanupTimeoutMs: 50,
    now: () => nowMs,
  });
  const retryOutcome = await retryProber.probe({
    paseo: retryPaseo,
    settings,
    catalog,
    provider: "opencode",
    model: "aistudio2api/gemini-4-neon",
    timeoutMs: 15,
  });
  assert.equal(retryOutcome.kind, "unavailable");
  // Let the first cleanup settle, then release waitForFinish so finally retries handle.archive().
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(retryAgentArchiveCalls, 1);
  assert.equal(retryWorkspaceArchiveCalls, 1);
  releaseWait?.();
  await retryDone;
  assert.equal(retryAgentArchiveCalls, 2);
  assert.equal(retryWorkspaceArchiveCalls, 1);
});

test("recovery prober treats workspace archive error payloads as failures and bounds hanging workspace archive", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-wks-err-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nowMs = 1_700_000_000_000;
  const settings = RouterSettingsSchema.parse({});
  const catalog = makeCatalog();

  // Case 1: workspace.archive returns { error } on timeout cleanup -> does not mark archived -> retried in finally.
  let releaseWait: (() => void) | undefined;
  let workspaceArchiveAttempts = 0;
  let secondAttemptResolved: (() => void) | undefined;
  const secondAttemptDone = new Promise<void>(resolve => { secondAttemptResolved = resolve; });

  const errorResultPaseo = {
    workspaces: {
      create: async () => ({
        id: "wks_archive_error_payload",
        projectId: null,
        directory: join(dir, "managed-err-payload"),
        agents: {
          create: async () => ({
            id: "probe-wks-err-payload",
            workspaceId: "wks_archive_error_payload",
            waitForFinish: () => new Promise(resolve => {
              releaseWait = () => resolve({ status: "idle" as const, final: null, error: null, lastMessage: "OK" });
            }),
            timeline: { refetch: async () => ({ entries: [] }) },
            archive: async () => ({ archivedAt: new Date(nowMs).toISOString() }),
          }) as unknown as PaseoAgentHandle,
        },
        archive: async () => {
          workspaceArchiveAttempts++;
          if (workspaceArchiveAttempts === 1) {
            return {
              requestId: "req-1",
              workspaceId: "wks_archive_error_payload",
              archivedAt: null,
              error: "Workspace archive was undone",
            };
          }
          secondAttemptResolved?.();
          return {
            requestId: "req-2",
            workspaceId: "wks_archive_error_payload",
            archivedAt: new Date(nowMs).toISOString(),
            error: null,
          };
        },
      }) as unknown as PaseoWorkspaceHandle,
    },
  } as unknown as PaseoApi;

  const retryProber = createRecoveryProber({
    handoffsDir: join(dir, "handoffs"),
    overheadMs: 15,
    cleanupTimeoutMs: 50,
    now: () => nowMs,
  });
  const timedOutOutcome = await retryProber.probe({
    paseo: errorResultPaseo,
    settings,
    catalog,
    provider: "opencode",
    model: "aistudio2api/gemini-4-neon",
    timeoutMs: 15,
  });
  assert.equal(timedOutOutcome.kind, "unavailable");
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(workspaceArchiveAttempts, 1);
  releaseWait?.();
  await secondAttemptDone;
  assert.equal(workspaceArchiveAttempts, 2);

  // Case 2: hanging workspace.archive() is bounded by cleanupTimeoutMs and does not hang probe().
  const hangWksPaseo = {
    workspaces: {
      create: async () => ({
        id: "wks_archive_hang",
        projectId: null,
        directory: join(dir, "managed-hang"),
        agents: {
          create: async () => ({
            id: "probe-wks-hang",
            workspaceId: "wks_archive_hang",
            waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "OK" }),
            timeline: { refetch: async () => ({ entries: [] }) },
            archive: async () => ({ archivedAt: new Date(nowMs).toISOString() }),
          }) as unknown as PaseoAgentHandle,
        },
        archive: () => new Promise(() => undefined),
      }) as unknown as PaseoWorkspaceHandle,
    },
  } as unknown as PaseoApi;

  const started = Date.now();
  const hangProber = createRecoveryProber({
    handoffsDir: join(dir, "handoffs"),
    cleanupTimeoutMs: 25,
    now: () => nowMs,
  });
  const hangOutcome = await hangProber.probe({
    paseo: hangWksPaseo,
    settings,
    catalog,
    provider: "opencode",
    model: "aistudio2api/gemini-4-neon",
  });
  assert.equal(hangOutcome.kind, "healthy");
  assert.ok(Date.now() - started < 2_000);
});

test("recovery prober best-effort archives candidateWorkspaceId when workspaces.create loses response or times out", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-candidate-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nowMs = 1_700_000_000_000;
  const settings = RouterSettingsSchema.parse({});
  const catalog = makeCatalog();

  // Case 1: workspaces.create rejects with transport error after sending candidateWorkspaceId.
  let transportCandidateId: string | undefined;
  const transportArchivedIds: string[] = [];
  const transportPaseo = {
    workspaces: {
      create: async (opts: PaseoWorkspaceCreateOptions) => {
        transportCandidateId = opts.workspaceId;
        throw new Error("Connection closed");
      },
      archive: async (id: string) => {
        transportArchivedIds.push(id);
        return { requestId: "req-tr", workspaceId: id, archivedAt: new Date(nowMs).toISOString(), error: null };
      },
    },
  } as unknown as PaseoApi;

  const transportProber = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), now: () => nowMs });
  const transportOutcome = await transportProber.probe({
    paseo: transportPaseo,
    settings,
    catalog,
    provider: "opencode",
    model: "aistudio2api/gemini-4-neon",
  });
  assert.equal(transportOutcome.kind, "unavailable");
  assert.ok(transportCandidateId);
  assert.deepEqual(transportArchivedIds, [transportCandidateId]);

  // Case 2: workspaces.create hangs past hard deadline -> candidateWorkspaceId is still archived.
  let timeoutCandidateId: string | undefined;
  const timeoutArchivedIds: string[] = [];
  const timeoutPaseo = {
    workspaces: {
      create: (opts: PaseoWorkspaceCreateOptions) => {
        timeoutCandidateId = opts.workspaceId;
        return new Promise<PaseoWorkspaceHandle>(() => undefined);
      },
      archive: async (id: string) => {
        timeoutArchivedIds.push(id);
        return { requestId: "req-to", workspaceId: id, archivedAt: new Date(nowMs).toISOString(), error: null };
      },
    },
  } as unknown as PaseoApi;

  const timeoutProber = createRecoveryProber({
    handoffsDir: join(dir, "handoffs"),
    overheadMs: 20,
    now: () => nowMs,
  });
  const timeoutOutcome = await timeoutProber.probe({
    paseo: timeoutPaseo,
    settings,
    catalog,
    provider: "opencode",
    model: "aistudio2api/gemini-4-neon",
    timeoutMs: 20,
  });
  assert.equal(timeoutOutcome.kind, "unavailable");
  assert.ok(timeoutCandidateId);
  assert.deepEqual(timeoutArchivedIds, [timeoutCandidateId]);
});

test("recovery prober releases fallback token on timeout so subsequent fallback probes still archive workspace", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-fb-timeout-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nowMs = 1_700_000_000_000;
  const settings = RouterSettingsSchema.parse({});
  const catalog = [
    CatalogProviderSchema.parse({
      id: "opencode",
      label: "OpenCode",
      status: "available",
      models: [
        { id: "model-hang", label: "Model Hang", aliases: [], thinkingOptions: [] },
        { id: "model-ok", label: "Model OK", aliases: [], thinkingOptions: [] },
      ],
      modes: [{ id: "plan", label: "Plan", permissionTier: "planning" }],
    }),
  ];

  const archivedWorkspaceIds: string[] = [];
  const paseo = {
    workspaces: {
      archive: async (id: string) => {
        archivedWorkspaceIds.push(id);
        return { requestId: "req-fb-to", workspaceId: id, archivedAt: new Date(nowMs).toISOString(), error: null };
      },
    },
    agents: {
      create: (opts: PaseoAgentCreateOptions) => {
        if (opts.config.provider.endsWith("model-hang")) {
          return new Promise<PaseoAgentHandle>(() => undefined);
        }
        return Promise.resolve({
          id: "probe-model-ok",
          workspaceId: "wks_fallback_after_hang",
          waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "OK" }),
          timeline: { refetch: async () => ({ entries: [] }) },
          archive: async () => ({ archivedAt: new Date(nowMs).toISOString() }),
        } as unknown as PaseoAgentHandle);
      },
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
    },
  } as unknown as PaseoApi;

  const prober = createRecoveryProber({
    handoffsDir: join(dir, "handoffs"),
    overheadMs: 20,
    now: () => nowMs,
  });

  const hungOutcome = await prober.probe({
    paseo,
    settings,
    catalog,
    provider: "opencode",
    model: "model-hang",
    timeoutMs: 20,
  });
  assert.equal(hungOutcome.kind, "unavailable");

  const nextOutcome = await prober.probe({
    paseo,
    settings,
    catalog,
    provider: "opencode",
    model: "model-ok",
  });
  assert.equal(nextOutcome.kind, "healthy");
  assert.deepEqual(archivedWorkspaceIds, ["wks_fallback_after_hang"]);
});

test("recovery prober does not permanently cache managed_directory as unsupported on transient errors mentioning managed_directory", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-transient-md-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nowMs = 1_700_000_000_000;
  const settings = RouterSettingsSchema.parse({});
  const catalog = makeCatalog();

  let workspaceCreateCalls = 0;
  let legacyAgentCreates = 0;
  let managedWorkspaceArchives = 0;
  const paseo = {
    workspaces: {
      create: async (opts: PaseoWorkspaceCreateOptions) => {
        workspaceCreateCalls++;
        if (workspaceCreateCalls === 1) {
          throw new Error("Temporary storage error allocating managed_directory: ENOSPC");
        }
        const id = opts.workspaceId ?? "wks_recovered_md";
        return {
          id,
          projectId: null,
          directory: join(dir, "managed-ok"),
          agents: {
            create: async () => ({
              id: "probe-recovered-md",
              workspaceId: id,
              waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "OK" }),
              timeline: { refetch: async () => ({ entries: [] }) },
              archive: async () => ({ archivedAt: new Date(nowMs).toISOString() }),
            }) as unknown as PaseoAgentHandle,
          },
          archive: async () => {
            managedWorkspaceArchives++;
            return { requestId: "req-md-ok", workspaceId: id, archivedAt: new Date(nowMs).toISOString(), error: null };
          },
        } as unknown as PaseoWorkspaceHandle;
      },
      archive: async (id: string) => ({
        requestId: "req-cand",
        workspaceId: id,
        archivedAt: null,
        error: "Workspace not found",
      }),
    },
    agents: {
      create: async () => {
        legacyAgentCreates++;
        throw new Error("must not fall back on transient managed_directory error");
      },
    },
  } as unknown as PaseoApi;

  const prober = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), now: () => nowMs });
  const first = await prober.probe({
    paseo,
    settings,
    catalog,
    provider: "opencode",
    model: "aistudio2api/gemini-4-neon",
  });
  assert.equal(first.kind, "unavailable");
  assert.equal(legacyAgentCreates, 0);
  await assert.rejects(() => access(join(dir, "probe")), { code: "ENOENT" });

  // Second attempt on the same Paseo session still tries managed_directory and succeeds.
  const second = await prober.probe({
    paseo,
    settings,
    catalog,
    provider: "opencode",
    model: "aistudio2api/gemini-4-neon",
    forceRefresh: true,
  });
  assert.equal(second.kind, "healthy");
  assert.equal(workspaceCreateCalls, 2);
  assert.equal(legacyAgentCreates, 0);
  assert.equal(managedWorkspaceArchives, 1);
});

test("recovery prober keeps hidden projectless candidate ID and retries archiving in finally when initial cleanup fails", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-prober-hidden-retry-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nowMs = 1_700_000_000_000;
  const settings = RouterSettingsSchema.parse({});
  const catalog = makeCatalog();

  let hiddenCandidateId: string | undefined;
  let hiddenArchiveAttempts = 0;
  const succeededArchiveIds: string[] = [];

  const paseo = {
    workspaces: {
      create: async (opts: PaseoWorkspaceCreateOptions) => {
        hiddenCandidateId = opts.workspaceId;
        throw new Error("Projectless workspaces require a newer client");
      },
      archive: async (id: string) => {
        if (id === hiddenCandidateId) {
          hiddenArchiveAttempts++;
          if (hiddenArchiveAttempts === 1) {
            return {
              requestId: "req-hidden-1",
              workspaceId: id,
              archivedAt: null,
              error: "Temporary busy error",
            };
          }
        }
        succeededArchiveIds.push(id);
        return {
          requestId: "req-ok",
          workspaceId: id,
          archivedAt: new Date(nowMs).toISOString(),
          error: null,
        };
      },
    },
    agents: {
      create: async () => ({
        id: "probe-fallback-after-hidden",
        workspaceId: "wks_fallback_after_hidden",
        waitForFinish: async () => ({ status: "idle" as const, final: null, error: null, lastMessage: "OK" }),
        timeline: { refetch: async () => ({ entries: [] }) },
        archive: async () => ({ archivedAt: new Date(nowMs).toISOString() }),
      }) as unknown as PaseoAgentHandle,
      list: async () => ({ entries: [], pageInfo: { hasMore: false, nextCursor: null } }),
    },
  } as unknown as PaseoApi;

  const prober = createRecoveryProber({ handoffsDir: join(dir, "handoffs"), now: () => nowMs });
  const outcome = await prober.probe({
    paseo,
    settings,
    catalog,
    provider: "opencode",
    model: "aistudio2api/gemini-4-neon",
  });

  assert.equal(outcome.kind, "healthy");
  assert.ok(hiddenCandidateId);
  assert.equal(hiddenArchiveAttempts, 2);
  assert.deepEqual(succeededArchiveIds, [hiddenCandidateId, "wks_fallback_after_hidden"]);
});
