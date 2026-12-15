import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PaseoAgent, PaseoApi, PaseoWorkspaceAgentCreateOptions } from "@getpaseo/client";
import { RouterSettingsSchema } from "../shared/settings";
import { CatalogProviderSchema } from "../shared/types";
import { createCooldownStore } from "./cooldown-store";
import { NS, readValidatedFailbackContext, writeFailbackContextFile } from "./handoff";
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
  const controls = {
    onRead: () => {}, onList: () => {}, onRecordEvent: (_kind: string, _toKey: string | null) => {},
    probeThrows: false, replacement: "live", usageFailure: "",
    pageTwo: false, cursorLoop: false, listFailures: 0, noticesOnly: false,
  };
  const cursors: (string | undefined)[] = [];
  const reader = createUsageReader();
  const failedApi = { providers: { listUsage: async () => {
    if (controls.usageFailure === "timeout") return new Promise(() => {});
    throw new Error("Usage RPC failed");
  } } } as unknown as PaseoApi;
  let observe: UsageResetObserver | undefined;
  const paseo = { agents: {
    list: async ({ page }: { page?: { cursor?: string } }) => {
      counts.list++;
      cursors.push(page?.cursor);
      if (controls.listFailures > 0) {
        controls.listFailures--;
        throw new Error("Agent list temporarily unavailable");
      }
      controls.onList();
      if (controls.pageTwo && !page?.cursor) return { entries: [], pageInfo: { nextCursor: "next" } };
      return { entries: [{ agent: snapshot }], pageInfo: { nextCursor: controls.cursorLoop ? "next" : null } };
    },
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
          if (controls.noticesOnly) return { entries: [{ item: { type: "plugin", kind: "priority_failback" } }] };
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
  const schedulerStore: typeof store = {
    ...store,
    recordEvent: async event => {
      controls.onRecordEvent(event.kind, event.toKey);
      return store.recordEvent(event);
    },
  };
  const scheduler = createRecoveryScheduler({
    store: schedulerStore, handoffsDir, getSettings: async () => settings,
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
    handoffsDir, blocked, exhausted, cooldown, observeUsage, fire, cursors };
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

test("consecutive failbacks preserve earlier context with or without intervening turns", async t => {
  for (const noticesOnly of [true, false]) {
    const f = await fixture(t);
    const prior = await writeFailbackContextFile("original", [
      { type: "user_message", text: "keep the original design" },
    ], f.handoffsDir);
    f.controls.noticesOnly = noticesOnly;
    f.snapshot.provider = "beta";
    f.snapshot.model = "middle";
    f.snapshot.metadata = { ...f.snapshot.metadata, [NS + "failbackFrom"]: "original",
      [NS + "failbackContextPath"]: prior.contextPath };
    await f.cooldown();
    await f.fire();
    assert.equal(f.created[0].config.provider, "alpha/high");
    const file = f.created[0].metadata?.[NS + "failbackContextPath"];
    assert.notEqual(file, prior.contextPath);
    const value = await readValidatedFailbackContext(file, f.handoffsDir, f.snapshot.id);
    assert.ok(value?.includes("keep the original design"));
    assert.equal(value?.includes("find the diagram"), !noticesOnly);
    if (noticesOnly) assert.equal(value, await readValidatedFailbackContext(prior.contextPath, f.handoffsDir, "original"));
  }
});

test("list pagination reaches later chats and terminates on repeated cursors", async t => {
  const f = await fixture(t);
  f.controls.pageTwo = true;
  f.controls.cursorLoop = true;
  await f.cooldown();
  await f.fire();
  assert.deepEqual(f.cursors, [undefined, "next"]);
  assert.equal(f.created.length, 1);
});

test("transient usage, health and listing failures retain due resets without duplicate events", async t => {
  for (const failure of ["usage", "probe", "list"]) {
    const f = await fixture(t);
    if (failure === "usage") f.controls.usageFailure = "error";
    if (failure === "probe") f.controls.probeThrows = true;
    if (failure === "list") f.controls.listFailures = 1;
    await f.cooldown();
    await f.fire();
    assert.equal(f.scheduler.getNextScheduledAt(), f.clock.now + 15_000, failure);
    assert.equal(f.created.length, 0);
    f.controls.usageFailure = "";
    f.controls.probeThrows = false;
    f.clock.now += 15_000;
    await f.scheduler.tick();
    assert.equal(f.created.length, 1);
    assert.deepEqual(f.store.listHistory().map(event => event.kind), ["priority_failback", "quota_recovered"]);
    assert.equal(f.scheduler.getNextScheduledAt(), null);
  }
});

test("repeated listing errors back off three times and stop", async t => {
  const f = await fixture(t);
  f.controls.listFailures = 10;
  f.observeUsage();
  await f.fire();
  for (const delay of [15_000, 30_000, 60_000]) {
    assert.equal(f.scheduler.getNextScheduledAt(), f.clock.now + delay);
    f.clock.now += delay;
    await f.scheduler.tick();
  }
  assert.equal(f.counts.list, 4);
  assert.equal(f.scheduler.getNextScheduledAt(), null);
  assert.equal(f.created.length, 0);
});

test("clearing a reset while agent listing is in flight prevents stale recovery events, queuing and failback", async t => {
  for (const scenario of ["clearIdle", "clearAllIdle", "clearBusy", "partialClear"] as const) {
    const f = await fixture(t);
    if (scenario === "clearBusy") f.snapshot.status = "running";
    if (scenario === "partialClear") {
      f.snapshot.provider = "beta";
      f.snapshot.model = "middle";
    }
    await f.cooldown(true, 0);
    if (scenario === "partialClear") await f.cooldown(true, 1);
    f.controls.onList = () => {
      if (scenario === "clearAllIdle") f.scheduler.clearAllResets();
      else f.scheduler.clearReset("alpha::high");
    };
    await f.fire();
    if (scenario === "partialClear") {
      const recovered = f.store.listHistory().filter(event => event.kind === "quota_recovered");
      assert.deepEqual(recovered.map(event => event.toKey), ["beta::middle"]);
      assert.equal(f.created.length, 0);
    } else {
      assert.deepEqual(f.store.listHistory(), [], scenario);
      assert.equal(f.created.length, 0, scenario);
      assert.equal(f.scheduler.hasPendingFailback(f.snapshot.id), false, scenario);
    }
    assert.equal(f.scheduler.getNextScheduledAt(), null, scenario);
  }
});

test("transient persistence failure retries unfinished recoveries without dropping resets or duplicating events", async t => {
  const f = await fixture(t);
  await f.cooldown(true, 0);
  await f.cooldown(true, 1);
  let failSecond = true;
  let quotaCalls = 0;
  f.controls.onRecordEvent = (kind) => {
    if (kind !== "quota_recovered") return;
    quotaCalls++;
    if (failSecond && quotaCalls === 2) {
      failSecond = false;
      throw new Error("Disk temporarily unavailable");
    }
  };
  await f.fire();
  const afterFirst = f.store.listHistory().filter(event => event.kind === "quota_recovered");
  assert.deepEqual(afterFirst.map(event => event.toKey), ["alpha::high"]);
  assert.equal(f.created.length, 0);
  assert.equal(f.scheduler.getNextScheduledAt(), f.clock.now + 15_000);

  f.clock.now += 15_000;
  await f.scheduler.tick();
  const afterRetry = f.store.listHistory().filter(event => event.kind === "quota_recovered");
  assert.deepEqual(afterRetry.map(event => event.toKey).sort(), ["alpha::high", "beta::middle"]);
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0].config.provider, "alpha/high");
  assert.equal(f.scheduler.getNextScheduledAt(), null);
});

test("inherited context stays within 64 KB across turns and ignores oversized inputs", async t => {
  for (const oversized of [false, true]) {
    const f = await fixture(t);
    const prior = await writeFailbackContextFile("original", [], f.handoffsDir);
    const content = "previous: " + "가".repeat(oversized ? 22_000 : 21_840);
    await writeFile(prior.contextPath, content);
    f.snapshot.metadata = { ...f.snapshot.metadata, [NS + "failbackFrom"]: "original",
      [NS + "failbackContextPath"]: prior.contextPath };
    await f.cooldown();
    await f.fire();
    const file = f.created[0].metadata?.[NS + "failbackContextPath"];
    const value = await readValidatedFailbackContext(file, f.handoffsDir, f.snapshot.id);
    assert.ok(value && value.includes("find the diagram"));
    assert.equal(value.includes("previous: "), !oversized);
    assert.ok(Buffer.byteLength(value) <= 64 * 1024);
    assert.ok(!value.includes("�"));
  }
});
