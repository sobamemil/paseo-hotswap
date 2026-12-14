import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PaseoAgent, PaseoApi, PaseoWorkspaceAgentCreateOptions } from "@getpaseo/client";
import { RouterSettingsSchema } from "../shared/settings";
import { CatalogProviderSchema } from "../shared/types";
import { createCooldownStore } from "./cooldown-store";
import { NS, readValidatedFailbackContext } from "./handoff";
import { createRecoveryScheduler } from "./recovery-scheduler";
import { createUsageReader, type UsageResetObserver } from "./usage-reader";

async function fixture(t: TestContext) {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-recovery-"));
  const handoffsDir = join(dir, "handoffs");
  const store = createCooldownStore({ stateDir: dir });
  const settings = RouterSettingsSchema.parse({ tiers: [{ id: "group", name: "Group", candidates: [
    { id: "first", provider: "alpha", model: "high", modeId: "worker" },
    { id: "second", provider: "beta", model: "middle" },
    { id: "third", provider: "gamma", model: "low" },
  ] }] });
  const catalog = settings.tiers[0].candidates.map(c => CatalogProviderSchema.parse({
    id: c.provider, label: c.provider, status: "available", models: [{ id: c.model, label: c.model }],
    modes: [{ id: "plan", label: "Read", permissionTier: "safe" },
      { id: "worker", label: "Worker", isUnattended: true }],
  }));
  const now = Date.now();
  const clock = { now };
  const resetAt = now + 60_000;
  const snapshot = {
    id: "source", provider: "gamma", model: "low", currentModeId: "plan", title: "Keep title",
    cwd: dir, status: "idle", background: false, updatedAt: new Date(now).toISOString(),
    lastUserMessageAt: new Date(now - 1000).toISOString(),
    metadata: { [NS + "tierId"]: "group", [NS + "routedFrom"]: "alpha::high" },
  } as PaseoAgent;
  const created: PaseoWorkspaceAgentCreateOptions[] = [];
  const notices: string[] = [];
  const counts = { usage: 0, health: 0, list: 0 };
  const blocked = new Set<string>();
  const exhausted = new Set<string>();
  const controls = { onRead: () => {}, probeThrows: false, replacement: "live", usageFailure: "" };
  const reader = createUsageReader();
  const failedApi = { providers: { listUsage: async () => {
    if (controls.usageFailure === "timeout") return new Promise(() => {});
    throw new Error("Usage RPC failed");
  } } } as unknown as PaseoApi;
  let observe: UsageResetObserver | undefined;
  const paseo = { agents: {
    list: async () => { counts.list++; return { entries: [{ agent: snapshot }] }; },
    ref: (id: string) => ({
      refresh: async () => {
        if (id === "other") {
          if (controls.replacement === "error") throw new Error("RPC timeout");
          if (controls.replacement === "missing") return null;
          if (controls.replacement === "archived") return { agent: { ...snapshot, id, archivedAt: "2026-01-01" } };
          if (controls.replacement === "closed") return { agent: { ...snapshot, id, status: "closed" } };
        }
        return { agent: { ...snapshot, id } };
      },
      timeline: {
        refetch: async () => {
          controls.onRead();
          return { entries: [{ item: { type: "user_message", text: "find the diagram" } }] };
        },
        append: async (item: { data: { kind: string } }) => { notices.push(item.data.kind); },
      },
      setMetadata: async () => {},
    }),
    create: async (opts: PaseoWorkspaceAgentCreateOptions) => {
      created.push(opts);
      return { id: "restored" };
    },
  } } as unknown as PaseoApi;
  const scheduler = createRecoveryScheduler({
    store, handoffsDir, getSettings: async () => settings,
    now: () => clock.now, bufferMilliseconds: 100,
    systemPrompts: new Map([[snapshot.id, "original system prompt"]]),
    healthProber: {
      invalidate() { counts.health++; },
      getCatalogProviders: async () => catalog,
      check: async (_api, provider) => {
        if (controls.probeThrows) throw new Error("provider offline");
        return blocked.has(provider)
          ? { healthy: false, status: "provider_unavailable", detail: "Unavailable" }
          : { healthy: true, status: "healthy", detail: "Available" };
      },
    },
    usageReader: {
      invalidate() { counts.usage++; },
      assess: async (_api, provider, model, threshold) => controls.usageFailure
        ? reader.assess(failedApi, provider, model, threshold, { timeoutMs: 2 })
        : {
          exhausted: exhausted.has(provider), remainingPct: exhausted.has(provider) ? 0 : 80,
          resetsAt: null, detail: "",
        },
      onExhaustedReset(observer) { observe = observer; return () => { observe = undefined; }; },
    },
    notifications: { send: async () => { throw new Error("notifications unavailable"); } },
  });
  t.after(async () => {
    scheduler.dispose();
    await rm(dir, { recursive: true, force: true });
  });
  scheduler.attachPaseo(paseo);
  const cooldown = (resetKnown = true, index = 0) => {
    const { provider, model } = settings.tiers[0].candidates[index];
    return store.setCooldown({ provider, model, reason: "rate_limit", detail: "limit", now: new Date(now),
      expiresAt: new Date(resetAt), resetKnown });
  };
  const observeUsage = () => observe?.({ provider: "alpha", model: "high", resetsAt: new Date(resetAt).toISOString() });
  const fire = async () => { clock.now = resetAt + 100; await scheduler.tick(); };
  return { scheduler, snapshot, settings, store, created, notices, controls, counts, clock, resetAt,
    handoffsDir, blocked, exhausted, cooldown, observeUsage, fire };
}

test("precision reset prunes, invalidates, verifies and restores an idle read-only chat without a prompt", async t => {
  const f = await fixture(t);
  await f.cooldown();
  f.observeUsage();
  assert.equal(f.scheduler.getNextScheduledAt(), f.resetAt + 100);
  f.clock.now = f.resetAt + 99;
  await f.scheduler.tick();
  assert.equal(f.created.length, 0);
  await f.fire();
  await f.scheduler.tick();
  assert.equal(f.scheduler.getNextScheduledAt(), null);
  assert.deepEqual(f.store.listActive(new Date(0)), []);
  assert.deepEqual(f.counts, { usage: 1, health: 1, list: 1 });
  assert.equal(f.created.length, 1);
  const [created] = f.created;
  assert.equal(created.config.provider, "alpha/high");
  assert.equal(created.config.modeId, "plan");
  assert.equal(created.config.systemPrompt, "original system prompt");
  assert.equal(created.title, f.snapshot.title);
  assert.equal("prompt" in created, false);
  assert.equal(created.metadata?.[NS + "failbackFrom"], f.snapshot.id);
  const file = created.metadata?.[NS + "failbackContextPath"];
  assert(typeof file === "string");
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  assert.match((await readValidatedFailbackContext(file, f.handoffsDir, f.snapshot.id)) ?? "", /find the diagram/);
  assert.deepEqual(f.notices, ["priority_failback", "priority_failback"]);
  assert.equal(f.store.getHandoffTarget(f.snapshot.id), "restored");
  assert.deepEqual(f.store.listHistory().map(event => event.kind), ["priority_failback", "quota_recovered"]);
});

test("observed usage recovery promotes to the first healthy candidate in priority order", async t => {
  const f = await fixture(t);
  f.observeUsage();
  assert.equal(f.scheduler.getNextScheduledAt(), f.resetAt + 100);
  await f.fire();
  assert.equal(f.created[0].config.provider, "alpha/high");
});

test("busy chats wait for turn completion and select the highest healthy option once", async t => {
  const f = await fixture(t);
  f.snapshot.status = "running";
  f.blocked.add("alpha");
  await f.cooldown(true, 1);
  await f.fire();
  assert(f.scheduler.hasPendingFailback(f.snapshot.id));
  assert.equal(f.created.length, 0);
  f.snapshot.status = "idle";
  assert(await f.scheduler.runPendingFailback(f.snapshot.id));
  assert.equal(await f.scheduler.runPendingFailback(f.snapshot.id), false);
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0].config.provider, "beta/middle");
});

test("unverified recovery, missing usage allowance and disabled failback do not create chats", async t => {
  for (const reason of ["probe", "exhausted", "disabled"]) {
    const f = await fixture(t);
    if (reason === "probe") f.controls.probeThrows = true;
    if (reason === "exhausted") f.exhausted.add("alpha");
    if (reason === "disabled") f.settings.autoFailbackEnabled = false;
    await f.cooldown();
    await f.fire();
    assert.equal(f.created.length, 0);
    assert.equal(f.counts.list, 0);
    assert.deepEqual(f.store.listHistory().map(event => event.kind), reason === "disabled" ? ["quota_recovered"] : []);
  }
});

test("replacement refresh only allows failback for a confirmed missing or archived replacement", async t => {
  for (const scenario of ["error", "closed", "missing", "archived"]) {
    const f = await fixture(t);
    f.controls.replacement = scenario;
    f.store.recordHandoffTarget(f.snapshot.id, "other");
    await f.cooldown();
    await f.fire();
    assert.equal(f.created.length, scenario === "missing" || scenario === "archived" ? 1 : 0, scenario);
  }
});

test("unverified usage cannot confirm a cooldown reset, even with a healthy provider", async t => {
  for (const failure of ["timeout", "error"]) {
    const f = await fixture(t);
    f.controls.usageFailure = failure;
    await f.cooldown();
    f.observeUsage();
    await f.fire();
    assert.deepEqual(f.store.listHistory(), [], failure);
    assert.equal(f.counts.list, 0);
    assert.equal(f.created.length, 0);
  }
});

test("unverified usage blocks a queued failback on turn completion", async t => {
  const f = await fixture(t);
  f.snapshot.status = "running";
  f.observeUsage();
  await f.fire();
  assert(f.scheduler.hasPendingFailback(f.snapshot.id));
  f.snapshot.status = "idle";
  f.controls.usageFailure = "timeout";
  assert.equal(await f.scheduler.runPendingFailback(f.snapshot.id), false);
  assert.equal(f.created.length, 0);
});

test("manual reset clears cooldown and usage timers while preserving unrelated keys", async t => {
  const f = await fixture(t);
  await f.cooldown();
  f.observeUsage();
  f.scheduler.recordUsageReset({ provider: "beta", model: "middle", resetsAt: new Date(f.resetAt + 5000).toISOString() });
  await f.store.clearCooldown("alpha::high");
  f.scheduler.clearReset(" ALPHA::high ");
  assert.equal(f.scheduler.getNextScheduledAt(), f.resetAt + 5100);
  await f.fire();
  assert.equal(f.counts.list, 0);
  // Keep the second cooldown in the future when clearing both sources.
  await f.store.setCooldown({ provider: "beta", model: "middle", reason: "rate_limit", detail: "limit",
    now: new Date(f.clock.now), expiresAt: new Date(f.resetAt + 5000), resetKnown: true });
  await f.store.clearAllCooldowns();
  f.scheduler.clearAllResets();
  assert.equal(f.scheduler.getNextScheduledAt(), null);
  f.clock.now += 6000;
  await f.scheduler.tick();
  assert.deepEqual(f.store.listHistory(), []);
  assert.equal(f.created.length, 0);
});

test("pending failbacks survive unrelated manual clears but not clearing the target or all", async t => {
  for (const clearAll of [false, true]) {
    const f = await fixture(t);
    f.snapshot.status = "running";
    f.observeUsage();
    await f.fire();
    f.scheduler.clearReset("beta::middle");
    assert(f.scheduler.hasPendingFailback(f.snapshot.id));
    if (clearAll) f.scheduler.clearAllResets();
    else f.scheduler.clearReset("alpha::high");
    assert(!f.scheduler.hasPendingFailback(f.snapshot.id));
    f.snapshot.status = "idle";
    assert.equal(await f.scheduler.runPendingFailback(f.snapshot.id), false);
    assert.equal(f.created.length, 0);
  }
});

test("unknown cooldown durations, manual clears and disposal never trigger a timed swap", async t => {
  const f = await fixture(t);
  await f.cooldown();
  await f.cooldown(false);
  assert.equal(f.scheduler.getNextScheduledAt(), null);
  await f.cooldown();
  await f.store.clearAllCooldowns();
  assert.equal(f.scheduler.getNextScheduledAt(), null);
  f.observeUsage();
  f.scheduler.dispose();
  f.observeUsage();
  await f.fire();
  assert.equal(f.scheduler.getNextScheduledAt(), null);
  assert.equal(f.created.length, 0);
});

test("never replace unrelated, superseded, archived or stale agents, even during transcript loading", async t => {
  for (const scenario of ["unrelated", "replaced", "archived", "stale", "busy"]) {
    const f = await fixture(t);
    if (scenario === "unrelated") f.snapshot.metadata = {};
    if (scenario === "replaced") f.store.recordHandoffTarget(f.snapshot.id, "other");
    if (scenario === "archived") f.snapshot.archivedAt = new Date().toISOString();
    if (scenario === "stale") f.controls.onRead = () => { f.snapshot.lastUserMessageAt = new Date().toISOString(); };
    if (scenario === "busy") f.controls.onRead = () => { f.snapshot.status = "running"; };
    await f.cooldown();
    await f.fire();
    assert.equal(f.created.length, 0, scenario);
    assert.equal(f.scheduler.hasPendingFailback(f.snapshot.id), scenario === "busy");
    if (scenario === "busy" || scenario === "stale") assert.deepEqual(await readdir(f.handoffsDir), []);
  }
});

test("usage reader reports exhausted windows with known reset times and stops after unsubscribe", async () => {
  const reader = createUsageReader();
  const reset = new Date(Date.now() + 60_000).toISOString();
  const api = { providers: { listUsage: async () => ({ providers: [
    { providerId: "alpha", status: "available", windows: [
      { id: "weekly", remainingPct: 0, resetsAt: reset }, { id: "daily", remainingPct: 80, resetsAt: reset },
    ] },
  ] }) } } as unknown as PaseoApi;
  const seen: string[] = [];
  const off = reader.onExhaustedReset?.(value => seen.push(value.resetsAt));
  await reader.assess(api, "alpha", "high", 2);
  off?.();
  await reader.assess(api, "alpha", "high", 2);
  assert.deepEqual(seen, [reset]);
});

test("restore across a configured fallback chain but never cross a local-only boundary", async t => {
  for (const localOnly of [false, true]) {
    const f = await fixture(t);
    const tier = f.settings.tiers[0];
    f.settings.tiers.push({ ...tier, id: "backup", name: "Backup", localOnly, candidates: tier.candidates.splice(2) });
    tier.onAllExhausted = "fallback_tier";
    tier.fallbackTierId = "backup";
    await f.cooldown();
    await f.fire();
    assert.equal(f.created.length, localOnly ? 0 : 1);
  }
});
