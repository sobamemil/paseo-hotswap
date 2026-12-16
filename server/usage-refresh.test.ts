import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PaseoApi } from "@getpaseo/client";
import { RouterSettingsSchema } from "../shared/settings";
import { CatalogProviderSchema } from "../shared/types";
import { createCooldownStore } from "./cooldown-store";
import type { ProbeResult } from "./health-probe";
import type { LiveProbeOutcome, RecoveryProber } from "./recovery-probe";
import { refreshUsage, type UsageRefreshServices } from "./usage-refresh";
import type { UsageAssessment, UsageReader } from "./usage-reader";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-refresh-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createCooldownStore({ stateDir: dir });
  await store.load();
  const settings = RouterSettingsSchema.parse({ minRemainingPct: 5, tiers: [
    { id: "one", name: "One", candidates: [
      { id: "a", provider: "alpha", model: "high" },
      { id: "b", provider: "beta", model: "mid" },
    ] },
    { id: "two", name: "Two", candidates: [{ id: "c", provider: "gamma", model: "low" }] },
  ] });
  const catalog = ["alpha", "beta", "gamma"].map(provider => CatalogProviderSchema.parse({
    id: provider, label: provider, status: "available",
    models: [{ id: settings.tiers.flatMap(tier => tier.candidates).find(c => c.provider === provider)?.model, label: provider }],
    modes: [],
  }));
  const usage = new Map<string, UsageAssessment>();
  const calls = { invalidate: 0, assess: 0 };
  const probes: string[] = [];
  const probeResult = { current: { kind: "healthy", detail: "ok" } as LiveProbeOutcome };
  const usageReader: UsageReader = {
    invalidate() { calls.invalidate++; },
    assess: async (_api, provider) => {
      calls.assess++;
      return usage.get(provider) ?? { exhausted: false, remainingPct: null, resetsAt: null, detail: "Usage unknown" };
    },
  };
  const recoveryProber: RecoveryProber = {
    probe: async input => { probes.push(input.provider); return probeResult.current; },
    invalidate() {}, clearAll() {},
  };
  const health = { result: { healthy: true, status: "healthy", detail: "Available" } as ProbeResult, calls: 0 };
  const healthProber = {
    check: async () => { health.calls++; return health.result; },
  };
  const services: UsageRefreshServices = { store, usageReader, recoveryProber, healthProber };
  const cool = (provider: string, model: string, reason: "rate_limit" | "manual" | "provider_overload" = "rate_limit") =>
    store.setCooldown({ provider, model, reason, detail: "limit", expiresAt: new Date(Date.now() + 3_600_000) });
  const run = (extra: Partial<Parameters<typeof refreshUsage>[0]> = {}) => refreshUsage({
    services, paseo: {} as PaseoApi, settings, catalog, probeUnsupported: true, ...extra,
  });
  return { store, usage, calls, probes, probeResult, cool, run, settings, health, usageReader };
}

test("tier refresh clears a cooldown whose usage was paid back and records an event", async t => {
  const f = await fixture(t);
  await f.cool("alpha", "high");
  f.usage.set("alpha", { exhausted: false, remainingPct: 60, resetsAt: null, detail: "" });
  f.usage.set("beta", { exhausted: false, remainingPct: 90, resetsAt: null, detail: "" });
  const recovered: string[] = [];
  const summary = await f.run({ tierId: "one", onRecovered: entry => recovered.push(entry.key) });
  assert.equal(summary.checked, 2);
  assert.equal(summary.recovered, 1);
  assert.deepEqual(recovered, ["alpha::high"]);
  assert.deepEqual(f.store.listActive(), []);
  assert.ok(f.store.listHistory().some(event => event.kind === "cooldown_cleared" && event.tierId === "one"));
  assert.ok(f.calls.invalidate >= 1);
  assert.deepEqual(f.probes, []);
});

test("refresh keeps a cooldown while usage is still below minRemainingPct", async t => {
  const f = await fixture(t);
  await f.cool("alpha", "high");
  f.usage.set("alpha", { exhausted: true, remainingPct: 3, resetsAt: null, detail: "" });
  const summary = await f.run({ tierId: "one" });
  assert.equal(summary.recovered, 0);
  assert.equal(summary.stillCoolingDown, 1);
  assert.equal(f.store.listActive().length, 1);
});

test("refresh without a tier checks every tier once per model", async t => {
  const f = await fixture(t);
  const summary = await f.run();
  assert.equal(summary.checked, 3);
  assert.deepEqual(summary.results.map(result => result.tierId), ["one", "one", "two"]);
});

test("unsupported models are probed: healthy resumes, limited renews the cooldown", async t => {
  const f = await fixture(t);
  await f.cool("gamma", "low");
  const healthy = await f.run({ tierId: "two" });
  assert.equal(healthy.recovered, 1);
  assert.deepEqual(f.probes, ["gamma"]);
  assert.deepEqual(f.store.listActive(), []);

  await f.cool("gamma", "low");
  f.probeResult.current = {
    kind: "limited",
    detection: { reason: "rate_limit", detail: "still limited", resetAt: null },
  };
  const limited = await f.run({ tierId: "two" });
  assert.equal(limited.recovered, 0);
  assert.equal(limited.stillCoolingDown, 1);
  const [entry] = f.store.listActive();
  assert.equal(entry.detail, "still limited");
});

test("periodic mode never probes unsupported models", async t => {
  const f = await fixture(t);
  await f.cool("gamma", "low");
  const summary = await f.run({ probeUnsupported: false, onlyCoolingDown: true });
  assert.deepEqual(f.probes, []);
  assert.equal(summary.checked, 1);
  assert.equal(f.store.listActive().length, 1);
});

test("a manual pause is not cleared by a usage refresh", async t => {
  const f = await fixture(t);
  await f.cool("alpha", "high", "manual");
  f.usage.set("alpha", { exhausted: false, remainingPct: 90, resetsAt: null, detail: "" });
  const summary = await f.run({ key: "alpha::high" });
  assert.equal(summary.recovered, 0);
  assert.equal(summary.results[0].outcome, "skipped");
  assert.equal(f.store.listActive().length, 1);
});

test("single-model refresh by key only touches that model", async t => {
  const f = await fixture(t);
  await f.cool("alpha", "high");
  await f.cool("beta", "mid");
  f.usage.set("alpha", { exhausted: false, remainingPct: 70, resetsAt: null, detail: "" });
  f.usage.set("beta", { exhausted: false, remainingPct: 70, resetsAt: null, detail: "" });
  const summary = await f.run({ key: "beta::mid" });
  assert.equal(summary.checked, 1);
  assert.deepEqual(f.store.listActive().map(entry => entry.key), ["alpha::high"]);
});

test("a manual pause recorded while usage was being read is not cleared", async t => {
  const f = await fixture(t);
  await f.cool("alpha", "high");
  const baseAssess = f.usageReader.assess;
  f.usageReader.assess = async (...args) => {
    const result = await baseAssess(...args);
    // The user pauses the model while the Usage API request is in flight.
    await f.cool("alpha", "high", "manual");
    return result;
  };
  f.usage.set("alpha", { exhausted: false, remainingPct: 90, resetsAt: null, detail: "" });
  const summary = await f.run({ key: "alpha::high" });
  assert.equal(summary.recovered, 0);
  assert.equal(summary.results[0].outcome, "skipped");
  assert.equal(f.store.listActive()[0]?.reason, "manual");
});

test("a newer limit recorded during a live probe is not overwritten", async t => {
  const f = await fixture(t);
  await f.cool("gamma", "low");
  f.probeResult.current = {
    kind: "limited",
    detection: { reason: "rate_limit", detail: "probe limited", resetAt: null },
  };
  const original = f.store.replaceCooldownIf;
  f.store.replaceCooldownIf = async (expected, input) => {
    await f.store.setCooldown({
      provider: "gamma", model: "low", reason: "weekly_limit", detail: "newer", expiresAt: new Date(Date.now() + 7_200_000),
    });
    return original(expected, input);
  };
  const summary = await f.run({ tierId: "two" });
  assert.equal(summary.results[0].outcome, "skipped");
  assert.equal(f.store.listActive()[0]?.detail, "newer");
});

test("a failed Usage API read is unverified and never triggers a paid probe", async t => {
  const f = await fixture(t);
  await f.cool("gamma", "low");
  f.usageReader.assess = async () => ({
    unverified: true, exhausted: false, remainingPct: null, resetsAt: null, detail: "Usage unknown",
  });
  const summary = await f.run({ tierId: "two" });
  assert.equal(summary.results[0].outcome, "unverified");
  assert.deepEqual(f.probes, []);
  assert.equal(f.store.listActive().length, 1);
});

test("models with a healthCheckUrl use the free local check and never an LLM probe", async t => {
  const f = await fixture(t);
  f.settings.tiers[1].candidates[0].healthCheckUrl = "http://127.0.0.1:11434/health";
  await f.cool("gamma", "low");
  f.health.result = { healthy: false, status: "probe_offline", detail: "Local health check unreachable" };
  const down = await f.run({ tierId: "two" });
  assert.equal(down.results[0].outcome, "still_cooldown");
  f.health.result = { healthy: true, status: "healthy", detail: "Available" };
  const up = await f.run({ tierId: "two" });
  assert.equal(up.results[0].outcome, "recovered");
  assert.deepEqual(f.probes, []);
  assert.equal(f.health.calls, 2);
  assert.deepEqual(f.store.listActive(), []);
});

test("overload and outage cooldowns are not lifted by plentiful usage", async t => {
  const f = await fixture(t);
  await f.cool("alpha", "high", "provider_overload");
  f.usage.set("alpha", { exhausted: false, remainingPct: 95, resetsAt: null, detail: "" });
  const summary = await f.run({ key: "alpha::high" });
  assert.equal(summary.results[0].outcome, "skipped");
  assert.equal(f.store.listActive().length, 1);
});

test("probe budget goes only to cooled-down unsupported models, not to the first candidates", async t => {
  const f = await fixture(t);
  const many = Array.from({ length: 10 }, (_, index) => ({ id: `m${index}`, provider: "gamma", model: `low${index}` }));
  const healthyFirst = [
    { id: "h1", provider: "alpha", model: "high" },
    { id: "h2", provider: "beta", model: "mid" },
    ...many,
  ];
  const wide = RouterSettingsSchema.parse({ minRemainingPct: 5, tiers: [{ id: "wide", name: "Wide", candidates: healthyFirst }] });
  f.usage.set("alpha", { exhausted: false, remainingPct: 90, resetsAt: null, detail: "" });
  f.usage.set("beta", { exhausted: false, remainingPct: 90, resetsAt: null, detail: "" });
  for (const entry of many) {
    await f.cool(entry.provider, entry.model);
  }
  const summary = await f.run({ settings: wide });
  assert.equal(f.probes.length, 6);
  assert.equal(summary.recovered, 6);
  assert.equal(summary.results.filter(result => result.outcome === "skipped").length, 4);
  assert.equal(summary.results[0].outcome, "available");
});
