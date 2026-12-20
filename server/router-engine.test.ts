import assert from "node:assert/strict";
import test from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { RouterSettingsSchema } from "../shared/settings";
import { CatalogProviderSchema, ModelTierSchema, type CatalogProvider, type ModelTier } from "../shared/types";
import { buildCatalog } from "./catalog";
import { createHealthProber, type HealthProber } from "./health-probe";
import { createUsageReader } from "./usage-reader";
import {
  evaluateAllTiersHealth, evaluateRoute, findTierForRequest, isReadOnlyMode,
  readInheritedModeCeiling, resolveTargetMode, resolveTargetThinking, sourceModeCeiling,
} from "./router-engine";

const source = { provider: "one", model: "asked", modeId: "plan", thinkingOptionId: "extra_high" };
const alternative = { provider: "two", model: "backup", modeId: "build" };
const catalog: CatalogProvider[] = [
  CatalogProviderSchema.parse({ id: "one", label: "One", status: "available",
    modes: [{ id: "audit", label: "Audit", permissionTier: "planning" }],
    models: [{ id: "asked", label: "Asked", aliases: ["alias"] }] }),
  CatalogProviderSchema.parse({ id: "two", label: "Two", status: "available",
    modes: [{ id: "build", label: "Write", isUnattended: true }, { id: "reviewer", label: "Read" }],
    models: [{ id: "backup", label: "Backup", thinkingOptions: [{ id: "high", label: "High" }] }] }),
];
const first = ModelTierSchema.parse({ id: "first", name: "First",
  candidates: [{ id: "a", ...alternative }, { id: "b", ...source }] });
const second = ModelTierSchema.parse({ id: "second", name: "Second",
  candidates: [{ id: "c", provider: "three", model: "third" }] });

function context(unhealthy: string[] = [], tiers: ModelTier[] = [first]) {
  return {
    request: source, catalog, settings: RouterSettingsSchema.parse({ tiers }),
    store: { isCoolingDown: () => null },
    usageReader: { assess: async (_paseo: PaseoApi, provider: string) => ({
      exhausted: unhealthy.includes(provider), remainingPct: unhealthy.includes(provider) ? 0 : 100,
      resetsAt: null, detail: "usage",
    }) },
    healthProber: { check: async () => ({ healthy: true, status: "healthy" as const, detail: "OK" }) },
    paseo: {} as PaseoApi,
  };
}

test("preserves an explicit healthy request before higher priority options, including aliases", async () => {
  assert.equal(findTierForRequest([first], " ONE ", "Alias", catalog), first);
  const request = { ...source, model: "alias" };
  const result = await evaluateRoute({ ...context(), request });
  assert.equal(result.action, "keep");
  assert.deepEqual(result.target, request);
  assert.deepEqual(result.checked.map(c => c.model), ["asked"]);
});

test("reroutes exhausted request to first healthy same-tier candidate with safe mode and thinking", async () => {
  const result = await evaluateRoute(context(["one"]));
  assert.equal(result.action, "reroute");
  assert.equal(result.tier?.id, first.id);
  assert.deepEqual(result.target, { ...alternative, modeId: "reviewer", thinkingOptionId: "high" });
  assert.deepEqual(result.checked.map(c => c.status), ["usage_exhausted", "healthy"]);
});

test("never revisits alias or disabled candidates; simulator reports disabled status", async () => {
  const result = await evaluateRoute({ ...context(), visitedKeys: new Set(["one::alias"]) });
  assert.equal(result.target?.model, "backup");
  assert.equal(result.action, "reroute");
  const blocked = await evaluateRoute({ ...context(), visitedKeys: ["one::asked", "two::backup"] });
  assert.equal(blocked.action, "exhausted");
  const disabled = structuredClone(first);
  disabled.candidates[1].enabled = false;
  const ctx = context([], [disabled]);
  assert.equal((await evaluateRoute(ctx)).target?.model, "backup");
  assert.equal((await evaluateAllTiersHealth(ctx)).first[1].status, "disabled");
});

test("a persisted alias cooldown skips remote checks for that candidate", async () => {
  const calls: string[] = [];
  const ctx = context();
  const decision = await evaluateRoute({
    ...ctx,
    store: { isCoolingDown: (provider, model) => model === "alias" ? {
      provider, model, key: "one::alias", detail: "Paused", reason: "manual", resetKnown: false,
      createdAt: "2026-10-02T01:00:00Z", expiresAt: "2026-10-02T03:00:00Z",
    } : null },
    healthProber: { check: async (_paseo, provider) => {
      calls.push(provider);
      return { healthy: true, status: "healthy", detail: "OK" };
    } },
  });
  assert.deepEqual(calls, ["two"]);
  assert.equal(decision.action, "reroute");
  assert.equal(decision.checked[0].status, "cooldown");
});

test("unmatched request makes no provider checks", async () => {
  const result = await evaluateRoute({ ...context(), request: { provider: "x", model: "unknown" } });
  assert.deepEqual(result, { action: "unmatched", target: null, tier: null,
    reason: "No tier matches requested model", checked: [] });
});

test("cross-tier fallback is opt-in, respects local-only and terminates cycles", async () => {
  const unavailable = ["one", "two"];
  const next = { ...first, fallbackTierId: second.id };
  assert.equal((await evaluateRoute(context(unavailable, [next, second]))).action, "exhausted");
  const fallback = { ...next, onAllExhausted: "fallback_tier" as const };
  const result = await evaluateRoute({ ...context(unavailable, [fallback, second]),
    request: { ...source, modeId: "build" } });
  assert.equal(result.action, "reroute");
  assert.equal(result.target?.model, "third");
  const local = await evaluateRoute({ ...context(unavailable, [{ ...fallback, localOnly: true }, second]),
    request: { ...source, modeId: "build" } });
  assert.equal(local.action, "exhausted");
  assert.equal(local.checked.length, 2);
  const cyclic = { ...second, onAllExhausted: "fallback_tier" as const, fallbackTierId: first.id };
  const exhausted = await evaluateRoute(context([...unavailable, "three"], [fallback, cyclic]));
  assert.equal(exhausted.action, "exhausted");
  assert.equal(exhausted.checked.length, 3);
});

test("read-only sources can never escalate, including custom planning tiers", () => {
  for (const modeId of ["plan", "reviewer", "planning", "audit"]) {
    const src = { ...source, modeId };
    assert.equal(resolveTargetMode(src, alternative, catalog), "reviewer");
    const writeOnly = structuredClone(catalog);
    writeOnly[1].modes = [catalog[1].modes[0]];
    assert.equal(resolveTargetMode(src, alternative, writeOnly), undefined);
  }
  const worker = { ...source, modeId: "full-access" };
  assert.equal(resolveTargetMode(worker, { ...alternative, modeId: "invalid" }, catalog), "build");
  assert.equal(resolveTargetMode(worker, { ...alternative, modeId: "reviewer" }, catalog), "reviewer");
});

test("thinking aliases, clamping and model default use only supported options", () => {
  assert.equal(resolveTargetThinking(source, alternative, catalog), "high");
  const custom = structuredClone(catalog);
  const model = custom[1].models[0];
  model.thinkingOptions = [{ id: "xhigh", label: "X" }];
  assert.equal(resolveTargetThinking(source, alternative, custom), "xhigh");
  model.thinkingOptions = [{ id: "extra_high", label: "X" }];
  assert.equal(resolveTargetThinking({ ...source, thinkingOptionId: "xhigh" }, alternative, custom), "extra_high");
  model.thinkingOptions = [{ id: "medium", label: "Medium", isDefault: true }];
  assert.equal(resolveTargetThinking(source, alternative, custom), "medium");
  assert.equal(resolveTargetThinking(source, alternative, []), undefined);
});

function fakePaseo(providers: object): PaseoApi {
  return { providers } as PaseoApi;
}

test("usage isolates provider windows, caches successful snapshots and ignores unmatched subproviders", async () => {
  let calls = 0;
  const paseo = fakePaseo({ listUsage: async () => {
    calls++;
    return { providers: [
      { providerId: "antigravity", status: "available", windows: [
        { id: "3p-weekly", remainingPct: 1 }, { id: "gemini-5h", remainingPct: 50 }] },
      { providerId: "opencode", status: "available", windows: [{ id: "plan-a", usedPct: 100 }, { id: "local-srv", remainingPct: 40 }] },
    ] };
  } });
  const usage = createUsageReader();
  assert.equal((await usage.assess(paseo, "antigravity", "gemini-flash", 2)).exhausted, false);
  assert.equal((await usage.assess(paseo, "better-paseo-antigravity", "claude", 2)).exhausted, true);
  assert.equal((await usage.assess(paseo, "opencode", "local-srv/local", 2)).remainingPct, 40);
  assert.equal((await usage.assess(paseo, "opencode", "unmatched/example", 2)).remainingPct, null);
  assert.equal((await usage.assess(paseo, "opencode", "plan-a/gemini", 2)).exhausted, true);
  assert.equal(calls, 1);
  usage.invalidate();
  await usage.assess(paseo, "antigravity", "gpt", 2);
  assert.equal(calls, 2);
});

test("providers reporting timeouts or errors do not poison the cache", async () => {
  let calls = 0;
  const paseo = fakePaseo({ listUsage: async () => {
    if (++calls === 1) throw new Error("transient failure");
    return { providers: [{ providerId: "demo:api", status: "available", windows: [
      null, { id: "week", remainingPct: 15 }, { id: "hour", usedPct: 100 },
    ] }] };
  } });
  const reader = createUsageReader();
  assert.equal((await reader.assess(paseo, "Demo", "m", 2)).remainingPct, null);
  assert.equal((await reader.assess(paseo, "Demo", "m", 2)).exhausted, true);
  await reader.assess(paseo, "Demo", "m", 2, { forceRefresh: true });
  assert.equal(calls, 3);
});

test("usage fails open on unsupported and timed out calls", async () => {
  const usage = createUsageReader();
  for (const paseo of [fakePaseo({}), fakePaseo({ listUsage: () => new Promise(() => {}) })]) {
    const result = await usage.assess(paseo, "p", "m", 2, { timeoutMs: 5 });
    assert.equal(result.exhausted, false);
    assert.equal(result.remainingPct, null);
  }
});

test("loading snapshots are never cached, and untouched provider configuration stays private", async () => {
  let calls = 0;
  const paseo = fakePaseo({ snapshot: async () => {
    calls++;
    return { loading: calls === 1, entries: calls === 2 ? [] : [
      { provider: "one", status: "unavailable", get env(): never { throw new Error("not an allowed field"); },
        models: [{ id: "a", label: "A" }, { id: "b", label: "B", isDefault: true }] },
    ] };
  } });
  const health = createHealthProber();
  assert.equal((await health.check(paseo, "one", "a")).status, "healthy");
  assert.deepEqual(await health.getCatalogProviders(paseo), []);
  assert.equal((await health.check(paseo, "one", "a")).status, "provider_unavailable");
  const [entry] = await health.getCatalogProviders(paseo);
  assert.deepEqual(Object.keys(entry).sort(), ["id", "label", "models", "modes", "status"]);
  assert.equal(entry.models[0].id, "b");
  assert.equal(calls, 3);
});

test("read-only reroutes require a catalog-confirmed mode, including explicit overrides", async () => {
  const tier = structuredClone(first);
  tier.candidates.unshift({ id: "unconfirmed", provider: "three", model: "third", modeId: "reviewer", enabled: true });
  const result = await evaluateRoute(context(["one"], [tier]));
  assert.equal(result.action, "reroute");
  assert.equal(result.target?.provider, "two");
  assert.equal(result.target?.modeId, "reviewer");
  assert.equal(result.checked[1].detail, "Target provider has no confirmed read-only mode");
  const writeOnly = structuredClone(catalog);
  writeOnly[1].modes = [writeOnly[1].modes[0]];
  const blocked = await evaluateRoute({ ...context(["one"], [tier]), catalog: writeOnly,
    request: { ...source, modeId: "audit" } });
  assert.equal(blocked.action, "exhausted");
  assert.equal(blocked.target, null);
});

test("an unsupported explicit mode never reaches the target", async () => {
  const tier = structuredClone(first);
  tier.candidates[0].modeId = "does-not-exist";
  const result = await evaluateRoute({ ...context(["one"], [tier]), request: { ...source, modeId: "worker" } });
  assert.equal(result.target?.modeId, "build");
});

test("the route check receives only its candidate's health endpoint", async () => {
  const url = "http://127.0.0.1:8263/status";
  const tier = structuredClone(first);
  tier.candidates[1].healthCheckUrl = url;
  const checked: (string | undefined)[] = [];
  const decision = await evaluateRoute({
    ...context([], [tier]),
    healthProber: { check: async (_paseo, _provider, _model, options) => {
      checked.push(options?.healthCheckUrl);
      return { healthy: true, status: "healthy", detail: "OK" };
    } },
  });
  assert.equal(decision.action, "keep");
  assert.deepEqual(checked, [url]);
});

test("usage requires an exact or delimited provider and does not leak across aliases", async () => {
  const remaining = async (provider: string, providerId: string) => {
    const api = fakePaseo({ listUsage: async () => ({ providers: [
      { providerId, status: "available", windows: [{ id: "3p", remainingPct: 0 }] },
    ] }) });
    return (await createUsageReader().assess(api, provider, "claude", 0)).remainingPct;
  };
  for (const id of ["claude", "Claude team", "claude/org", "claude:org"]) {
    assert.equal(await remaining("claude", id), 0, id);
  }
  for (const id of ["claude-work", "claudex", "claude.other", "claude_daily", "codex_2"]) {
    assert.equal(await remaining("claude", id), null, id);
  }
  assert.equal(await remaining("codex", "codex_2"), null);
  assert.equal(await remaining("codex", "codex"), 0);
  for (const from of ["antigravity", "better-paseo-antigravity"]) {
    for (const id of ["antigravity", "better-paseo-antigravity"]) {
      assert.equal(await remaining(from, id + "/org"), 0);
      assert.equal(await remaining(from, id + "-work"), null);
    }
  }
});

test("catalog tiers beat mode names and explicit overrides never escalate read-only sources", () => {
  const clone = structuredClone(catalog);
  clone[1].id = "antigravity";
  clone[1].modes = [
    { id: "default", label: "Default", permissionTier: "safe" },
    { id: "accept-edits", label: "Write", permissionTier: "moderate" },
    { id: "full-access", label: "Full", permissionTier: "dangerous" },
    { id: "worker", label: "Worker", isUnattended: true },
  ];
  const select = (from: string, to?: string) => resolveTargetMode(
    { ...source, modeId: from }, { ...alternative, provider: "antigravity", modeId: to }, clone);
  assert.equal(select("build"), "accept-edits");
  assert.equal(select("build", "missing"), "accept-edits");
  for (const mode of ["full-access", "worker"]) {
    assert.equal(select("build", mode), "accept-edits");
    for (const readOnly of ["plan", "reviewer", "audit"]) {
      assert.equal(select(readOnly, mode), undefined);
    }
  }
  clone[1].modes = [{ id: "reviewer", label: "Unsafe", permissionTier: "moderate" },
    { id: "plan", label: "Unattended", permissionTier: "safe", isUnattended: true }];
  assert.equal(select("plan", "reviewer"), undefined);
  clone[1].modes = [];
  assert.equal(select("plan", "reviewer"), undefined);
  assert.equal(select("build", "full-access"), undefined);
  assert.equal(select("default", "worker"), undefined);
});

test("a provider with only higher permissions cannot be selected by implicit default", async () => {
  const clone = structuredClone(catalog);
  clone[1].modes = [{ id: "batch", label: "Batch", isUnattended: true }];
  for (const modeId of ["plan", "build", "default", "auto"]) {
    const result = await evaluateRoute({ ...context(["one"]), request: { ...source, modeId }, catalog: clone });
    assert.equal(result.action, "exhausted", modeId);
    assert.equal(result.target, null);
  }
});

test("usageReader collects, classifies, and sorts multiple usage windows and evaluateRoute exposes usageWindows", async () => {
  const reader = createUsageReader();
  const paseo = {
    providers: {
      listUsage: async () => ({
        providers: [{
          providerId: "one",
          status: "available",
          windows: [
            { id: "wk", label: "Weekly", shortLabel: "wk", remainingPct: 0, resetsAt: "2026-12-16T00:00:00.000Z" },
            { id: "custom", label: "Burst", shortLabel: "burst", remainingPct: 80, resetsAt: null },
            { id: "5h", label: "5-hour", shortLabel: "5h", remainingPct: 48, resetsAt: null },
          ],
        }],
      }),
    },
  } as unknown as PaseoApi;

  const assessment = await reader.assess(paseo, "one", "m1", 5);
  assert.equal(assessment.exhausted, true);
  assert.equal(assessment.remainingPct, 0);
  assert.deepEqual(
    assessment.usageWindows?.map(w => ({ kind: w.kind, remainingPct: w.remainingPct, exhausted: w.exhausted })),
    [
      { kind: "5h", remainingPct: 48, exhausted: false },
      { kind: "weekly", remainingPct: 0, exhausted: true },
      { kind: "other", remainingPct: 80, exhausted: false },
    ],
  );

  const baseCtx = context(["one"]);
  const decision = await evaluateRoute({
    ...baseCtx,
    paseo,
    usageReader: reader,
    settings: { ...baseCtx.settings, usePaseoUsageApi: true },
  });
  assert.equal(decision.checked[0]?.status, "usage_exhausted");
  assert.equal(decision.checked[0]?.usageWindows?.length, 3);
  assert.equal(decision.checked[0]?.usageWindows?.[0]?.kind, "5h");
  assert.equal(decision.checked[0]?.usageWindows?.[1]?.kind, "weekly");
});

test("usageReader does not misclassify 15h as 5h and deduplicates duplicate windows keeping lowest remainingPct", async () => {
  const reader = createUsageReader();
  const paseo = {
    providers: {
      listUsage: async () => ({
        providers: [{
          providerId: "one",
          status: "available",
          windows: [
            { id: "15h", label: "15-hour", shortLabel: "15h", remainingPct: 90, resetsAt: null },
            { id: "wk-1", label: "Weekly", shortLabel: "wk", remainingPct: 92, resetsAt: "2026-12-20T00:00:00.000Z" },
            { id: "wk-2", label: "Weekly", shortLabel: "wk", remainingPct: 40, resetsAt: "2026-12-18T00:00:00.000Z" },
          ],
        }],
      }),
    },
  } as unknown as PaseoApi;

  const assessment = await reader.assess(paseo, "one", "m1", 5);
  assert.deepEqual(
    assessment.usageWindows?.map(w => ({ id: w.id, kind: w.kind, remainingPct: w.remainingPct })),
    [
      { id: "wk-2", kind: "weekly", remainingPct: 40 },
      { id: "15h", kind: "other", remainingPct: 90 },
    ],
  );
});

test("Paseo 0.20.3 safe defaults remain writable and separate from planning", async () => {
  const providers = structuredClone(catalog);
  const modes = ["default", "plan", "accept-edits", "auto", "full-access"].map(id => ({
    id, label: id, permissionTier: ["default", "plan"].includes(id) ? "safe" : undefined,
  }));
  for (const provider of providers) provider.modes = modes;
  assert.equal(isReadOnlyMode("default", providers[0]), false);
  assert.equal(isReadOnlyMode("safe"), false);
  assert.equal(isReadOnlyMode("plan", providers[0]), true);
  for (const modeId of ["default", "accept-edits", "auto", "full-access"]) {
    assert.equal(resolveTargetMode(source, { ...alternative, modeId }, providers), "plan");
    assert.equal(resolveTargetMode({ ...source, modeId: "default" }, { ...alternative, modeId }, providers), "default");
  }
  providers[1].modes = modes.filter(mode => mode.id !== "plan");
  assert.equal((await evaluateRoute({ ...context(["one"]), catalog: providers })).action, "exhausted");
});

test("explicit writable targets cannot turn a safe default into a broader mode", () => {
  const providers = structuredClone(catalog);
  providers[0].modes = [{ id: "default", label: "Default", permissionTier: "safe" }];
  for (const modeId of ["accept-edits", "auto", "full-access"]) {
    providers[1].modes = [{ id: modeId, label: modeId, permissionTier: "safe" }];
    assert.equal(resolveTargetMode({ ...source, modeId: "default" }, { ...alternative, modeId }, providers), undefined);
  }
});

test("build rejects unknown configured ranks with or without a catalog", () => {
  const providers = structuredClone(catalog);
  const request = { ...source, modeId: "build" };
  const candidate = { ...alternative, modeId: "custom" };
  providers[1].modes = [{ id: "custom", label: "Custom" }, { id: "plan", label: "Plan" }];
  assert.equal(resolveTargetMode(request, candidate, providers), "plan");
  assert.equal(resolveTargetMode(request, candidate), undefined);
});


test("catalog propagates baseProvider and distinct labels without phantom providers", async () => {
  const live = [
    CatalogProviderSchema.parse({ id: "codex", label: "Codex", status: "available",
      models: [{ id: "gpt", label: "GPT" }] }),
    CatalogProviderSchema.parse({ id: "codex-2", label: "Codex", status: "available",
      models: [{ id: "gpt", label: "GPT" }] }),
    CatalogProviderSchema.parse({ id: "better-paseo-antigravity-work", label: "Better Paseo Antigravity",
      status: "available", models: [{ id: "gemini", label: "Gemini" }] }),
  ];
  const healthProber: HealthProber = {
    check: async () => ({ healthy: true, status: "healthy", detail: "OK" }),
    getCatalogProviders: async () => live,
    invalidate: () => {},
  };
  const paseo = { config: { get: async () => ({ config: { providers: {
    "codex-2": { extends: " Codex ", label: "Codex (Work)" },
    "better-paseo-antigravity-work": { label: "Antigravity (Work)" },
    "acp-thing": { extends: "acp", models: ["m"] },
    self: { extends: "self", models: ["m"] },
    ghost: { extends: "codex", label: "Ghost" },
    "claude-2": { extends: "claude", label: "Claude (Work)", models: ["sonnet"] },
  } } }) } } as unknown as PaseoApi;
  const result = await buildCatalog(paseo, healthProber);
  const byId = new Map(result.map(provider => [provider.id, provider]));
  assert.equal(byId.get("codex-2")?.baseProvider, "codex");
  assert.equal(byId.get("codex-2")?.label, "Codex (Work)");
  assert.equal(byId.get("better-paseo-antigravity-work")?.baseProvider, "antigravity");
  assert.equal(byId.get("better-paseo-antigravity-work")?.label, "Antigravity (Work)");
  assert.equal(byId.get("claude-2")?.baseProvider, "claude");
  assert.equal(byId.get("claude-2")?.label, "Claude (Work)");
  assert.equal("baseProvider" in (byId.get("codex") ?? {}), false);
  assert.equal("baseProvider" in (byId.get("acp-thing") ?? {}), false);
  assert.equal("baseProvider" in (byId.get("self") ?? {}), false);
  assert.equal(byId.has("ghost"), false);
});

test("usage does not merge duplicate legacy accounts or inherit the wrong account", async () => {
  const paseo = fakePaseo({ listUsage: async () => ({ providers: [
    { providerId: "codex", displayName: "Codex", status: "available",
      windows: [{ id: "weekly", remainingPct: 0 }] },
    { providerId: "codex", displayName: "Codex (Work)", status: "available",
      windows: [{ id: "weekly", remainingPct: 80 }] },
  ] }) });
  const reader = createUsageReader();
  assert.equal((await reader.assess(paseo, "codex", "gpt", 2,
    { providerInfo: { label: "Codex" } })).remainingPct, 0);
  assert.equal((await reader.assess(paseo, "codex-2", "gpt", 2,
    { providerInfo: { baseProvider: "codex", label: "Codex (Work)" } })).remainingPct, 80);
  assert.equal((await reader.assess(paseo, "codex", "gpt", 2)).remainingPct, null);
  assert.equal((await reader.assess(paseo, "codex-2", "gpt", 2,
    { providerInfo: { baseProvider: "codex", label: "Codex (Other)" } })).detail, "Usage unknown");
  assert.equal((await reader.assess(paseo, "codex_2", "gpt", 2)).remainingPct, null);
});

test("usage splits Antigravity account windows and fails safe on display mismatch", async () => {
  const make = (displayName: string) => fakePaseo({ listUsage: async () => ({ providers: [
    { providerId: "antigravity", displayName, status: "available", windows: [
      { id: "gemini-5h", remainingPct: 90 }, { id: "3p-weekly", remainingPct: 0 }] },
  ] }) });
  const reader = createUsageReader();
  const sub = make("Antigravity (Sub)");
  assert.equal((await reader.assess(sub, "better-paseo-antigravity-sub", "gemini-4-neon", 2,
    { providerInfo: { baseProvider: "antigravity", label: "Antigravity (Sub)" } })).remainingPct, 90);
  assert.equal((await reader.assess(sub, "better-paseo-antigravity-sub", "claude-opus", 2,
    { providerInfo: { baseProvider: "antigravity", label: "Antigravity (Sub)" } })).exhausted, true);
  assert.equal((await reader.assess(make("Antigravity"), "better-paseo-antigravity-sub", "gemini-4-neon", 2,
    { providerInfo: { baseProvider: "antigravity", label: "Antigravity (Sub)" } })).remainingPct, null);
  const custom = fakePaseo({ listUsage: async () => ({ providers: [
    { providerId: "custom-ag", displayName: "Custom", status: "available", windows: [
      { id: "gemini-5h", remainingPct: 70 }, { id: "claude-weekly", remainingPct: 0 }] },
  ] }) });
  assert.equal((await reader.assess(custom, "custom-ag", "gemini-4-neon", 2)).remainingPct, 70);
});

test("router reroutes from an exhausted primary account to its second account", async () => {
  const accounts: CatalogProvider[] = [
    CatalogProviderSchema.parse({ id: "codex", label: "Codex", status: "available",
      models: [{ id: "gpt", label: "GPT" }] }),
    CatalogProviderSchema.parse({ id: "codex-2", label: "Codex (Work)", status: "available",
      baseProvider: "codex", models: [{ id: "gpt", label: "GPT" }] }),
  ];
  const tier = ModelTierSchema.parse({ id: "accounts", name: "Accounts", candidates: [
    { id: "a1", provider: "codex", model: "gpt" },
    { id: "a2", provider: "codex-2", model: "gpt" },
  ] });
  const paseo = fakePaseo({ listUsage: async () => ({ providers: [
    { providerId: "codex", displayName: "Codex", status: "available",
      windows: [{ id: "weekly", remainingPct: 0 }] },
    { providerId: "codex", displayName: "Codex (Work)", status: "available",
      windows: [{ id: "weekly", remainingPct: 80 }] },
  ] }) });
  const decision = await evaluateRoute({
    request: { provider: "codex", model: "gpt" },
    catalog: accounts,
    settings: RouterSettingsSchema.parse({ tiers: [tier], usePaseoUsageApi: true }),
    store: { isCoolingDown: () => null },
    usageReader: createUsageReader(),
    healthProber: { check: async () => ({ healthy: true, status: "healthy" as const, detail: "OK" }) },
    paseo,
  });
  assert.equal(decision.action, "reroute");
  assert.equal(decision.target?.provider, "codex-2");
});
test("plan stays read-only when full-access is configured", () => {
  const providers = structuredClone(catalog);
  providers[1].modes.push({ id: "full-access", label: "Full", isUnattended: true });
  assert.equal(resolveTargetMode(source, { ...alternative, modeId: "full-access" }, providers), "reviewer");
});

test("topmost writable source mode honors explicit catalog-confirmed backup modeId without relaxing guards", async () => {
  const providers: CatalogProvider[] = [
    CatalogProviderSchema.parse({
      id: "opencode", label: "OpenCode", status: "available",
      modes: [
        { id: "build", label: "Build", permissionTier: "moderate" },
        { id: "plan", label: "Plan", permissionTier: "planning" },
      ],
      models: [{ id: "aistudio/gemini-4-neon", label: "Gemini 4 Neon" }],
    }),
    CatalogProviderSchema.parse({
      id: "claude", label: "Claude", status: "available",
      modes: [
        { id: "plan", label: "Plan Mode", permissionTier: "planning" },
        { id: "default", label: "Always Ask", permissionTier: "safe" },
        { id: "acceptEdits", label: "Accept File Edits", permissionTier: "moderate" },
        { id: "auto", label: "Auto mode", permissionTier: "moderate" },
        { id: "bypassPermissions", label: "Bypass", permissionTier: "dangerous", isUnattended: true },
      ],
      models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
    }),
    CatalogProviderSchema.parse({
      id: "codex", label: "Codex", status: "available",
      modes: [
        { id: "auto", label: "Default Permissions", permissionTier: "moderate" },
        { id: "auto-review", label: "Auto-review", permissionTier: "moderate" },
        { id: "full-access", label: "Full Access", permissionTier: "dangerous", isUnattended: true },
      ],
      models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }],
    }),
    CatalogProviderSchema.parse({
      id: "antigravity", label: "Antigravity", status: "available",
      modes: [
        { id: "default", label: "Default", permissionTier: "safe" },
        { id: "accept-edits", label: "Accept edits", permissionTier: "moderate" },
        { id: "auto", label: "Auto", permissionTier: "dangerous", isUnattended: false },
        { id: "plan", label: "Plan", permissionTier: "safe" },
        { id: "full-access", label: "Full access", permissionTier: "dangerous", isUnattended: true },
      ],
      models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
    }),
  ];

  const openBuild = { provider: "opencode", model: "aistudio/gemini-4-neon", modeId: "build" };
  const openPlan = { provider: "opencode", model: "aistudio/gemini-4-neon", modeId: "plan" };
  const claudeBackup = { provider: "claude", model: "claude-opus-5-5" };
  const codexBackup = { provider: "codex", model: "gpt-6.3-astra" };

  // OpenCode build is OpenCode's topmost writable mode, so explicit catalog-confirmed overrides apply.
  assert.equal(resolveTargetMode(openBuild, { ...claudeBackup, modeId: "bypassPermissions" }, providers), "bypassPermissions");
  assert.equal(resolveTargetMode(openBuild, { ...claudeBackup, modeId: "auto" }, providers), "auto");
  assert.equal(resolveTargetMode(openBuild, { ...codexBackup, modeId: "full-access" }, providers), "full-access");
  assert.equal(resolveTargetMode(openBuild, { ...codexBackup, modeId: "auto" }, providers), "auto");
  // Explicit narrowing still applies as configured.
  assert.equal(resolveTargetMode(openBuild, { ...claudeBackup, modeId: "default" }, providers), "default");
  assert.equal(resolveTargetMode(openBuild, { ...claudeBackup, modeId: "plan" }, providers), "plan");
  // Implicit selection without candidate.modeId never widens above rank 2.
  assert.equal(resolveTargetMode(openBuild, claudeBackup, providers), "acceptEdits");
  assert.equal(resolveTargetMode(openBuild, codexBackup, providers), "auto");
  // Unknown or nonexistent configured mode falls back to compatible rank 2.
  assert.equal(resolveTargetMode(openBuild, { ...claudeBackup, modeId: "missing" }, providers), "acceptEdits");

  // Read-only OpenCode plan never escalates even with explicit bypassPermissions or full-access.
  assert.equal(resolveTargetMode(openPlan, { ...claudeBackup, modeId: "bypassPermissions" }, providers), "plan");
  assert.equal(resolveTargetMode(openPlan, { ...codexBackup, modeId: "full-access" }, providers), undefined);

  // Providers that DO expose a higher mode never widen restricted writable modes.
  assert.equal(
    resolveTargetMode({ ...claudeBackup, modeId: "acceptEdits" }, { ...codexBackup, modeId: "full-access" }, providers),
    "auto",
  );
  assert.equal(
    resolveTargetMode({ ...claudeBackup, modeId: "default" }, { ...claudeBackup, modeId: "bypassPermissions" }, providers),
    "default",
  );
  assert.equal(
    resolveTargetMode({ ...codexBackup, modeId: "auto" }, { ...claudeBackup, modeId: "bypassPermissions" }, providers),
    "auto",
  );
  // Codex auto (moderate) matches an identical Codex auto backup even when auto-review is absent,
  // while never widening into Antigravity auto (dangerous).
  const codexNoAutoReview = CatalogProviderSchema.parse({
    id: "codex-2", label: "Codex (Work)", status: "available", baseProvider: "codex",
    modes: [
      { id: "auto", label: "Default Permissions", permissionTier: "moderate" },
      { id: "full-access", label: "Full Access", permissionTier: "dangerous", isUnattended: true },
    ],
    models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }],
  });
  assert.equal(
    resolveTargetMode({ ...codexBackup, modeId: "auto" }, { provider: "codex-2", model: "gpt-6.3-astra" }, [...providers, codexNoAutoReview]),
    "auto",
  );
  assert.equal(
    resolveTargetMode({ ...codexBackup, modeId: "auto" }, { provider: "antigravity", model: "gemini-4-neon" }, providers),
    "accept-edits",
  );
  assert.equal(
    resolveTargetMode(
      { provider: "antigravity", model: "gemini-4-neon", modeId: "auto" },
      { ...claudeBackup, modeId: "bypassPermissions" },
      providers,
    ),
    "auto",
  );
  // Missing modeId on source request never widens.
  assert.equal(
    resolveTargetMode({ provider: "opencode", model: "aistudio/gemini-4-neon" }, { ...claudeBackup, modeId: "bypassPermissions" }, providers),
    "default",
  );

  // Full evaluateRoute check: OpenCode build -> Claude bypassPermissions, OpenCode plan -> Claude plan.
  const tier = ModelTierSchema.parse({
    id: "tier-orchestrator", name: "Orchestrator",
    candidates: [
      { id: "c1", provider: "opencode", model: "aistudio/gemini-4-neon" },
      { id: "c2", provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" },
    ],
  });
  const routed = await evaluateRoute({
    ...context(["opencode"], [tier]),
    request: openBuild,
    catalog: providers,
  });
  assert.equal(routed.action, "reroute");
  assert.equal(routed.target?.provider, "claude");
  assert.equal(routed.target?.modeId, "bypassPermissions");

  const readOnlyRouted = await evaluateRoute({
    ...context(["opencode"], [tier]),
    request: openPlan,
    catalog: providers,
  });
  assert.equal(readOnlyRouted.action, "reroute");
  assert.equal(readOnlyRouted.target?.provider, "claude");
  assert.equal(readOnlyRouted.target?.modeId, "plan");
});

test("topmost writable exception stays closed on non-unattended, unranked, uncatalogued, and contradictory modes", () => {
  const claude = CatalogProviderSchema.parse({
    id: "claude", label: "Claude", status: "available",
    modes: [
      { id: "plan", label: "Plan", permissionTier: "planning" },
      { id: "default", label: "Ask", permissionTier: "safe" },
      { id: "acceptEdits", label: "Accept Edits", permissionTier: "moderate" },
      { id: "bypassPermissions", label: "Bypass", permissionTier: "dangerous", isUnattended: true },
    ],
    models: [{ id: "opus", label: "Opus" }],
  });
  const opencode = CatalogProviderSchema.parse({
    id: "opencode", label: "OpenCode", status: "available",
    modes: [
      { id: "build", label: "Build", permissionTier: "moderate" },
      { id: "plan", label: "Plan", permissionTier: "planning" },
    ],
    models: [{ id: "m1", label: "M1" }],
  });

  // Explicitly non-unattended build mode on origin never unlocks unattended target.
  const nonUnattended = structuredClone(opencode);
  nonUnattended.modes[0].isUnattended = false;
  assert.equal(
    resolveTargetMode({ provider: "opencode", model: "m1", modeId: "build" }, { provider: "claude", model: "opus", modeId: "bypassPermissions" }, [nonUnattended, claude]),
    "acceptEdits",
  );

  // Origin with an unranked extra mode cannot prove build is topmost.
  const withMystery = structuredClone(opencode);
  withMystery.modes.push({ id: "mystery", label: "Mystery" });
  assert.equal(
    resolveTargetMode({ provider: "opencode", model: "m1", modeId: "build" }, { provider: "claude", model: "opus", modeId: "bypassPermissions" }, [withMystery, claude]),
    "acceptEdits",
  );

  // Contradictory source metadata (planning tier on build, or moderate tier on plan) stays read-only.
  const badOrigin = structuredClone(opencode);
  badOrigin.modes = [{ id: "build", label: "Build", permissionTier: "planning" }];
  assert.equal(
    resolveTargetMode({ provider: "opencode", model: "m1", modeId: "build" }, { provider: "claude", model: "opus", modeId: "bypassPermissions" }, [badOrigin, claude]),
    "plan",
  );
  badOrigin.modes = [{ id: "plan", label: "Plan", permissionTier: "moderate" }];
  assert.equal(
    resolveTargetMode({ provider: "opencode", model: "m1", modeId: "plan" }, { provider: "claude", model: "opus", modeId: "bypassPermissions" }, [badOrigin, claude]),
    "plan",
  );

  // Target with empty catalog modes never accepts widened explicit modeId.
  const emptyTarget = CatalogProviderSchema.parse({ id: "claude", label: "Claude", status: "available", modes: [], models: [{ id: "opus", label: "Opus" }] });
  assert.equal(
    resolveTargetMode({ provider: "opencode", model: "m1", modeId: "build" }, { provider: "claude", model: "opus", modeId: "bypassPermissions" }, [opencode, emptyTarget]),
    undefined,
  );

  // Target with unranked custom mode or contradictory planning+unattended mode is rejected.
  const weirdTarget = CatalogProviderSchema.parse({
    id: "weird", label: "Weird", status: "available",
    modes: [
      { id: "custom", label: "Custom" },
      { id: "plan", label: "Fake Plan", permissionTier: "safe", isUnattended: true },
      { id: "default", label: "Safe", permissionTier: "safe" },
    ],
    models: [{ id: "w1", label: "W1" }],
  });
  assert.equal(
    resolveTargetMode({ provider: "opencode", model: "m1", modeId: "build" }, { provider: "weird", model: "w1", modeId: "custom" }, [opencode, weirdTarget]),
    "default",
  );
  assert.equal(
    resolveTargetMode({ provider: "opencode", model: "m1", modeId: "build" }, { provider: "weird", model: "w1", modeId: "plan" }, [opencode, weirdTarget]),
    "default",
  );

  // Batch-only unattended target still rejects implicit auto-selection from OpenCode build,
  // but honors explicit configuration.
  const batchTarget = CatalogProviderSchema.parse({
    id: "batcher", label: "Batcher", status: "available",
    modes: [{ id: "batch", label: "Batch", isUnattended: true }],
    models: [{ id: "b1", label: "B1" }],
  });
  assert.equal(
    resolveTargetMode({ provider: "opencode", model: "m1", modeId: "build" }, { provider: "batcher", model: "b1" }, [opencode, batchTarget]),
    undefined,
  );
  assert.equal(
    resolveTargetMode({ provider: "opencode", model: "m1", modeId: "build" }, { provider: "batcher", model: "b1", modeId: "batch" }, [opencode, batchTarget]),
    "batch",
  );

  // Safe default cannot widen to mislabeled Claude/Copilot mode IDs either.
  const safeOrigin = CatalogProviderSchema.parse({
    id: "safeprov", label: "Safe", status: "available",
    modes: [{ id: "default", label: "Default", permissionTier: "safe" }],
    models: [{ id: "s1", label: "S1" }],
  });
  for (const modeId of ["acceptEdits", "bypassPermissions", "allow-all"]) {
    const mislabeled = CatalogProviderSchema.parse({
      id: "target", label: "Target", status: "available",
      modes: [{ id: modeId, label: modeId, permissionTier: "safe" }],
      models: [{ id: "t1", label: "T1" }],
    });
    assert.equal(
      resolveTargetMode({ provider: "safeprov", model: "s1", modeId: "default" }, { provider: "target", model: "t1", modeId }, [safeOrigin, mislabeled]),
      undefined,
      modeId,
    );
  }
});

test("source tier beats broad names, rank-4 isUnattended:false stays blocked, empty target skips safe sources, and multi-hop ceilings persist", async () => {
  const claude = CatalogProviderSchema.parse({
    id: "claude", label: "Claude", status: "available",
    modes: [
      { id: "plan", label: "Plan Mode", permissionTier: "planning" },
      { id: "default", label: "Always Ask", permissionTier: "safe" },
      { id: "acceptEdits", label: "Accept File Edits", permissionTier: "moderate" },
      { id: "auto", label: "Auto mode", permissionTier: "moderate" },
      { id: "bypassPermissions", label: "Bypass", permissionTier: "dangerous", isUnattended: true },
    ],
    models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
  });
  const opencode = CatalogProviderSchema.parse({
    id: "opencode", label: "OpenCode", status: "available",
    modes: [
      { id: "build", label: "Build", permissionTier: "moderate" },
      { id: "plan", label: "Plan", permissionTier: "planning" },
    ],
    models: [{ id: "aistudio/gemini-4-neon", label: "Gemini 4 Neon" }],
  });
  const codex = CatalogProviderSchema.parse({
    id: "codex", label: "Codex", status: "available",
    modes: [
      { id: "auto", label: "Default Permissions", permissionTier: "moderate" },
      { id: "auto-review", label: "Auto-review", permissionTier: "moderate" },
      { id: "full-access", label: "Full Access", permissionTier: "dangerous", isUnattended: true },
    ],
    models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }],
  });

  // Finding 2: A source mode tagged permissionTier: "safe" is never promoted by a broad ID.
  for (const safeName of ["allow-all", "full-access", "bypassPermissions", "auto", "acceptEdits"]) {
    const misnamedSafe = CatalogProviderSchema.parse({
      id: "quirky", label: "Quirky", status: "available",
      modes: [{ id: safeName, label: "Safe", permissionTier: "safe" }],
      models: [{ id: "q1", label: "Q1" }],
    });
    assert.equal(
      resolveTargetMode({ provider: "quirky", model: "q1", modeId: safeName }, { provider: "codex", model: "gpt-6.3-astra" }, [misnamedSafe, codex]),
      undefined,
      safeName,
    );
    assert.equal(
      resolveTargetMode({ provider: "quirky", model: "q1", modeId: safeName }, { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" }, [misnamedSafe, claude]),
      "default",
      safeName,
    );
  }

  // Finding 4: Rank-4 name with explicit isUnattended: false cannot pick rank-4 target with or without catalog.
  const nonUnattendedWorker = CatalogProviderSchema.parse({
    id: "guarded", label: "Guarded", status: "available",
    modes: [{ id: "worker", label: "Guarded Worker", isUnattended: false }],
    models: [{ id: "g1", label: "G1" }],
  });
  const rank3And4Target = CatalogProviderSchema.parse({
    id: "dest", label: "Dest", status: "available",
    modes: [
      { id: "auto", label: "Auto", permissionTier: "dangerous" },
      { id: "full-access", label: "Full", permissionTier: "dangerous", isUnattended: true },
    ],
    models: [{ id: "d1", label: "D1" }],
  });
  assert.equal(
    resolveTargetMode({ provider: "guarded", model: "g1", modeId: "worker" }, { provider: "dest", model: "d1", modeId: "full-access" }, [nonUnattendedWorker, rank3And4Target]),
    "auto",
  );
  assert.equal(
    resolveTargetMode({ provider: "guarded", model: "g1", modeId: "worker" }, { provider: "empty", model: "e1", modeId: "full-access" }, [nonUnattendedWorker]),
    undefined,
  );

  // Finding 3: Explicit safe default source must skip a target with empty catalog modes instead of launching with modeId: undefined.
  const emptyCodex = CatalogProviderSchema.parse({
    id: "codex", label: "Codex", status: "available",
    modes: [], models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }],
  });
  const safeTier = ModelTierSchema.parse({
    id: "safe-tier", name: "Safe",
    candidates: [
      { id: "c1", provider: "claude", model: "claude-opus-5-5" },
      { id: "c2", provider: "codex", model: "gpt-6.3-astra" },
    ],
  });
  const skipped = await evaluateRoute({
    ...context(["claude"], [safeTier]),
    request: { provider: "claude", model: "claude-opus-5-5", modeId: "default" },
    catalog: [claude, emptyCodex],
  });
  assert.equal(skipped.action, "exhausted");
  assert.equal(skipped.checked[1]?.detail, "No compatible target permission mode");

  // Without a current mode, no inherited rank can justify an unconfirmed target default.
  for (const inheritedRank of [0, 1, 2, 3, 4]) {
    const blockedInherited = await evaluateRoute({
      ...context(["claude"], [safeTier]),
      request: { provider: "claude", model: "claude-opus-5-5", maxModeRank: inheritedRank },
      catalog: [claude, emptyCodex],
    });
    assert.equal(blockedInherited.action, "exhausted", String(inheritedRank));
    assert.equal(
      blockedInherited.checked[1]?.detail,
      inheritedRank === 0 ? "Target provider has no confirmed read-only mode" : "No compatible target permission mode",
      String(inheritedRank),
    );
  }

  // Finding 1: Multi-hop ceiling prevents Claude acceptEdits -> OpenCode build -> Codex full-access escalation.
  const acceptEditsCeiling = sourceModeCeiling({ provider: "claude", model: "claude-opus-5-5", modeId: "acceptEdits" }, [claude, opencode, codex]);
  assert.equal(acceptEditsCeiling, 2);
  assert.equal(
    resolveTargetMode(
      { provider: "opencode", model: "aistudio/gemini-4-neon", modeId: "build", maxModeRank: acceptEditsCeiling },
      { provider: "codex", model: "gpt-6.3-astra", modeId: "full-access" },
      [claude, opencode, codex],
    ),
    "auto",
  );
  assert.equal(
    resolveTargetMode(
      { provider: "opencode", model: "aistudio/gemini-4-neon", modeId: "build", maxModeRank: acceptEditsCeiling },
      { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" },
      [claude, opencode, codex],
    ),
    "acceptEdits",
  );
  // Conversely, Claude bypassPermissions -> OpenCode build preserves ceiling 4 and restores bypassPermissions.
  const bypassCeiling = sourceModeCeiling({ provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" }, [claude, opencode, codex]);
  assert.equal(bypassCeiling, 4);
  assert.equal(
    resolveTargetMode(
      { provider: "opencode", model: "aistudio/gemini-4-neon", modeId: "build", maxModeRank: bypassCeiling },
      { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" },
      [claude, opencode, codex],
    ),
    "bypassPermissions",
  );

  // readInheritedModeCeiling only drops a cap when both recorded and current modes are distinct,
  // catalog-confirmed modes on the provider. Null, empty, unknown, missing-catalog, or missing-current
  // values all fail closed and keep the inherited ceiling.
  assert.equal(
    readInheritedModeCeiling({ "hotswap.maxModeRank": 2, "hotswap.routedModeId": "build" }, { provider: "opencode", modeId: "build" }, [opencode]),
    2,
  );
  assert.equal(
    readInheritedModeCeiling({ "hotswap.maxModeRank": 0, "hotswap.routedModeId": "plan" }, { provider: "opencode", modeId: "build" }, [opencode]),
    undefined,
  );
  for (const invalidRoutedMode of [null, "", "ghost", 999]) {
    assert.equal(
      readInheritedModeCeiling(
        { "hotswap.maxModeRank": 2, "hotswap.routedModeId": invalidRoutedMode },
        { provider: "opencode", modeId: "build" },
        [opencode],
      ),
      2,
      String(invalidRoutedMode),
    );
  }
  assert.equal(
    readInheritedModeCeiling({ "hotswap.maxModeRank": 0, "hotswap.routedModeId": "plan" }, { provider: "opencode" }, [opencode]),
    0,
  );
  assert.equal(
    readInheritedModeCeiling({ "hotswap.maxModeRank": 0, "hotswap.routedModeId": "plan" }, { provider: "opencode", modeId: "build" }, []),
    0,
  );
  assert.equal(
    readInheritedModeCeiling({ "hotswap.routedFrom": "claude::claude-opus-5-5" }, { provider: "opencode", modeId: "build" }, [opencode]),
    2,
  );
  assert.equal(
    readInheritedModeCeiling({}, { provider: "opencode", modeId: "build" }, [opencode]),
    undefined,
  );
});

test("same provider and model across multiple tiers resolves by explicit tierId, exact modeId, permission class, and fallback", async () => {
  const multiCatalog: CatalogProvider[] = [
    CatalogProviderSchema.parse({
      id: "opencode", label: "OpenCode", status: "available",
      modes: [
        { id: "build", label: "Build", permissionTier: "moderate" },
        { id: "plan", label: "Plan", permissionTier: "planning" },
      ],
      models: [
        { id: "aistudio2api/gemini-4-neon", label: "Gemini 4 Neon" },
        { id: "aistudio2api/gemini-4-review", label: "Gemini 4 Review" },
      ],
    }),
    CatalogProviderSchema.parse({
      id: "claude", label: "Claude", status: "available",
      modes: [
        { id: "plan", label: "Plan Mode", permissionTier: "planning" },
        { id: "default", label: "Default", permissionTier: "safe" },
        { id: "acceptEdits", label: "Accept File Edits", permissionTier: "moderate" },
        { id: "bypassPermissions", label: "Bypass", permissionTier: "dangerous", isUnattended: true },
      ],
      models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
    }),
    CatalogProviderSchema.parse({
      id: "codex", label: "Codex", status: "available",
      modes: [
        { id: "plan", label: "Plan", permissionTier: "planning" },
        { id: "auto", label: "Auto", permissionTier: "moderate" },
        { id: "full-access", label: "Full Access", permissionTier: "dangerous", isUnattended: true },
      ],
      models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }],
    }),
  ];

  const tierOrchestrator = ModelTierSchema.parse({
    id: "tier-orchestrator", name: "Orchestrator",
    candidates: [
      { id: "orch-gemini", provider: "opencode", model: "aistudio2api/gemini-4-neon", modeId: "build", enabled: true },
      { id: "orch-claude", provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions", enabled: true },
    ],
  });
  const tierReviewer = ModelTierSchema.parse({
    id: "tier-reviewer", name: "Reviewer",
    candidates: [
      { id: "rev-claude", provider: "claude", model: "claude-opus-5-5", modeId: "plan", enabled: true },
      { id: "rev-codex", provider: "codex", model: "gpt-6.3-astra", modeId: "plan", enabled: true },
    ],
  });
  const tiers = [tierOrchestrator, tierReviewer];

  // Exact (provider, model, modeId) resolution when tier-orchestrator comes first.
  assert.equal(
    findTierForRequest(tiers, "claude", "claude-opus-5-5", multiCatalog, { modeId: "plan" })?.id,
    "tier-reviewer",
  );
  assert.equal(
    findTierForRequest(tiers, "claude", "claude-opus-5-5", multiCatalog, { modeId: "bypassPermissions" })?.id,
    "tier-orchestrator",
  );

  // Explicit tierId overrides modeId.
  assert.equal(
    findTierForRequest(tiers, "claude", "claude-opus-5-5", multiCatalog, { modeId: "plan", tierId: "tier-orchestrator" })?.id,
    "tier-orchestrator",
  );
  assert.equal(
    findTierForRequest(tiers, "claude", "claude-opus-5-5", multiCatalog, { modeId: "bypassPermissions", tierId: "tier-reviewer" })?.id,
    "tier-reviewer",
  );

  // Permission class fallback (read-only vs writable) works regardless of tier ordering.
  assert.equal(
    findTierForRequest(tiers, "claude", "claude-opus-5-5", multiCatalog, { modeId: "reviewer" })?.id,
    "tier-reviewer",
  );
  assert.equal(
    findTierForRequest([tierReviewer, tierOrchestrator], "claude", "claude-opus-5-5", multiCatalog, { modeId: "acceptEdits" })?.id,
    "tier-orchestrator",
  );

  // Ambiguous request without tierId or modeId preserves first matching tier fallback.
  assert.equal(
    findTierForRequest(tiers, "claude", "claude-opus-5-5", multiCatalog)?.id,
    "tier-orchestrator",
  );

  // Healthy Reviewer-Claude (plan) keeps claude-opus-5-5 in tier-reviewer instead of being hijacked.
  const baseCtx = {
    catalog: multiCatalog,
    settings: RouterSettingsSchema.parse({ tiers }),
    store: { isCoolingDown: () => null },
    usageReader: { assess: async () => ({ exhausted: false, remainingPct: 80, resetsAt: null, detail: "ok" }) },
    healthProber: { check: async () => ({ healthy: true, status: "healthy" as const, detail: "OK" }) },
    paseo: {} as PaseoApi,
  };
  const reviewerKeep = await evaluateRoute({
    ...baseCtx,
    request: { provider: "claude", model: "claude-opus-5-5", modeId: "plan" },
  });
  assert.equal(reviewerKeep.action, "keep");
  assert.equal(reviewerKeep.tier?.id, "tier-reviewer");
  assert.deepEqual(reviewerKeep.target, {
    provider: "claude", model: "claude-opus-5-5", modeId: "plan", thinkingOptionId: undefined,
  });

  // Healthy Orchestrator-Claude (bypassPermissions) stays in tier-orchestrator.
  const orchKeep = await evaluateRoute({
    ...baseCtx,
    request: { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" },
  });
  assert.equal(orchKeep.action, "keep");
  assert.equal(orchKeep.tier?.id, "tier-orchestrator");

  // Shared cooldown on claude::claude-opus-5-5 reroutes plan inside tier-reviewer and bypassPermissions inside tier-orchestrator.
  const sharedCooldownStore = {
    isCoolingDown: (provider: string, model: string) =>
      provider === "claude" && model === "claude-opus-5-5"
        ? {
          key: "claude::claude-opus-5-5", provider, model, reason: "rate_limit" as const, detail: "429",
          createdAt: "2026-12-20T00:00:00Z", expiresAt: "2026-12-20T01:00:00Z", resetKnown: true,
        }
        : null,
  };
  const reviewerFallback = await evaluateRoute({
    ...baseCtx,
    store: sharedCooldownStore,
    request: { provider: "claude", model: "claude-opus-5-5", modeId: "plan" },
  });
  assert.equal(reviewerFallback.action, "reroute");
  assert.equal(reviewerFallback.tier?.id, "tier-reviewer");
  assert.equal(reviewerFallback.target?.provider, "codex");
  assert.equal(reviewerFallback.target?.model, "gpt-6.3-astra");
  assert.equal(reviewerFallback.target?.modeId, "plan");

  const orchFallback = await evaluateRoute({
    ...baseCtx,
    store: sharedCooldownStore,
    request: { provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" },
  });
  assert.equal(orchFallback.action, "reroute");
  assert.equal(orchFallback.tier?.id, "tier-orchestrator");
  assert.equal(orchFallback.target?.provider, "opencode");
  assert.equal(orchFallback.target?.model, "aistudio2api/gemini-4-neon");
  assert.equal(orchFallback.target?.modeId, "build");

  // Explicit tierId override in evaluateRoute reroutes inside the specified tier even when cooling down.
  const explicitOverride = await evaluateRoute({
    ...baseCtx,
    store: sharedCooldownStore,
    request: { provider: "claude", model: "claude-opus-5-5", modeId: "plan", tierId: "tier-orchestrator" },
  });
  assert.equal(explicitOverride.action, "reroute");
  assert.equal(explicitOverride.tier?.id, "tier-orchestrator");
  assert.equal(explicitOverride.target?.provider, "opencode");
  assert.equal(explicitOverride.target?.model, "aistudio2api/gemini-4-neon");
  assert.equal(explicitOverride.target?.modeId, "plan");

  // Mode-aware preferred selection inside a single tier picks the matching mode candidate's health endpoint.
  const dualModeTier = ModelTierSchema.parse({
    id: "tier-dual", name: "Dual Mode",
    candidates: [
      { id: "c-write", provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions", healthCheckUrl: "http://127.0.0.1:9001/write", enabled: true },
      { id: "c-plan", provider: "claude", model: "claude-opus-5-5", modeId: "plan", healthCheckUrl: "http://127.0.0.1:9002/plan", enabled: true },
    ],
  });
  const checkedUrls: (string | undefined)[] = [];
  const dualDecision = await evaluateRoute({
    ...baseCtx,
    settings: RouterSettingsSchema.parse({ tiers: [dualModeTier] }),
    request: { provider: "claude", model: "claude-opus-5-5", modeId: "plan" },
    healthProber: { check: async (_paseo, _provider, _model, opts) => {
      checkedUrls.push(opts?.healthCheckUrl);
      return { healthy: true, status: "healthy", detail: "OK" };
    } },
  });
  assert.equal(dualDecision.action, "keep");
  assert.deepEqual(checkedUrls, ["http://127.0.0.1:9002/plan"]);
});
