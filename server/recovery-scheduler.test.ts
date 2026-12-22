import assert from "node:assert/strict";
import { mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PaseoAgent, PaseoApi, PaseoWorkspaceAgentCreateOptions } from "@getpaseo/client";
import { RouterSettingsSchema } from "../shared/settings";
import { CatalogProviderSchema } from "../shared/types";
import { createCooldownStore } from "./cooldown-store";
import { NS, readValidatedFailbackContext, writeFailbackContextFile } from "./handoff";
import {
  AUTO_RESUME_RECENCY_MS, createRecoveryScheduler, evaluateFailbackAutoResume,
} from "./recovery-scheduler";
import { createUsageReader, type UsageResetObserver } from "./usage-reader";

async function fixture(t: TestContext, options: { usageRecheckIntervalMilliseconds?: number } = {}) {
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
  const assessed = { count: 0 };
  const blocked = new Set<string>();
  const exhausted = new Set<string>();
  const controls = {
    onRead: () => {}, onList: () => {}, onRecordEvent: (_kind: string, _toKey: string | null) => {},
    probeThrows: false, replacement: "live", usageFailure: "", usageUnsupported: false,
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
          return { entries: [
            { item: { type: "user_message", text: "find the diagram" } },
            { item: { type: "assistant_message", text: "Found the diagram." } },
          ] };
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
    usageRecheckIntervalMilliseconds: options.usageRecheckIntervalMilliseconds ?? 0,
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
      assess: async (_api, provider, model, threshold) => {
        assessed.count++;
        if (controls.usageUnsupported) {
          return { exhausted: false, remainingPct: null, resetsAt: null, detail: "Usage unknown" };
        }
        return controls.usageFailure
          ? reader.assess(failedApi, provider, model, threshold, { timeoutMs: 2 })
          : {
            exhausted: exhausted.has(provider), remainingPct: exhausted.has(provider) ? 0 : 80,
            resetsAt: null, detail: "",
          };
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
  return { scheduler, snapshot, settings, store, catalog, created, notices, controls, counts, assessed, clock, resetAt,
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


test("usage-unsupported model must probe before failback and re-cooldown when still limited", async t => {
  const f = await fixture(t);
  let probeCalls = 0;
  // Simulate a provider like opencode::aistudio2api that reports no Usage API percentage.
  const usageUnsupportedApi = {
    agents: {
      list: async () => ({ entries: [{ agent: f.snapshot }], pageInfo: { nextCursor: null } }),
      ref: () => ({
        refresh: async () => ({ agent: f.snapshot }),
        timeline: {
          refetch: async () => ({ entries: [
            { item: { type: "user_message", text: "continue task" } },
            { item: { type: "assistant_message", text: "Done." } },
          ] }),
          append: async () => {},
        },
        setMetadata: async () => {},
      }),
      create: async (opts: PaseoWorkspaceAgentCreateOptions) => {
        if (opts.metadata?.[NS + "probe"]) {
          probeCalls++;
          return {
            id: "probe-1",
            waitForFinish: async () => ({
              status: "error" as const,
              final: null,
              error: "Quota exceeded. Please retry in 19h51m49s.",
              lastMessage: null,
            }),
            timeline: { refetch: async () => ({ entries: [] }) },
            archive: async () => ({ archivedAt: new Date(f.clock.now).toISOString() }),
          };
        }
        f.created.push(opts);
        return { id: "restored" };
      },
    },
  } as unknown as PaseoApi;

  const dir = await mkdtemp(join(process.cwd(), ".hotswap-probe-repro-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createCooldownStore({ stateDir: dir });
  const scheduler = createRecoveryScheduler({
    store,
    handoffsDir: join(dir, "handoffs"),
    getSettings: async () => f.settings,
    now: () => f.clock.now,
    bufferMilliseconds: 100,
    healthProber: {
      invalidate() {},
      getCatalogProviders: async () => f.settings.tiers[0].candidates.map(c => CatalogProviderSchema.parse({
        id: c.provider, label: c.provider, status: "available", models: [{ id: c.model, label: c.model }],
        modes: [{ id: "plan", label: "Read", permissionTier: "safe" }],
      })),
      check: async () => ({ healthy: true, status: "healthy", detail: "Available" }),
    },
    usageReader: {
      invalidate() {},
      assess: async () => ({ exhausted: false, remainingPct: null, resetsAt: null, detail: "Usage unknown" }),
    },
    notifications: { send: async () => ({ status: "sent", notificationId: "n1" }) },
  });
  t.after(() => scheduler.dispose());
  scheduler.attachPaseo(usageUnsupportedApi);
  await store.setCooldown({
    provider: "alpha",
    model: "high",
    reason: "quota_exhausted",
    detail: "quota exhausted",
    now: new Date(f.clock.now),
    expiresAt: new Date(f.resetAt),
    resetKnown: true,
  });

  f.clock.now = f.resetAt + 100;
  await scheduler.tick();
  assert.equal(probeCalls, 1, "must send a live probe before restoring a usage-unsupported model");
  assert.equal(f.created.length, 0, "must not failback when live probe is still limited");
  assert.equal(store.listHistory().some(e => e.kind === "quota_recovered"), false);
  const reCooled = store.isCoolingDown("alpha", "high", new Date(f.clock.now));
  assert.ok(reCooled, "must re-record cooldown from failed probe");
});

test("failback auto-resumes recent interrupted chat with a continuation prompt", async t => {
  const f = await fixture(t);
  f.snapshot.status = "error";
  f.snapshot.updatedAt = new Date(f.clock.now - 10_000).toISOString();
  await f.cooldown();
  await f.fire();
  assert.equal(f.created.length, 1);
  assert.equal(typeof f.created[0].prompt, "string");
  assert.match(f.created[0].prompt ?? "", /continue|resume/i);
  assert.equal(f.created[0].metadata?.[NS + "failbackAutoResumed"], true);
  assert.equal(f.created[0].metadata?.[NS + "failbackResumes"], 1);
  assert.equal(f.created[0].metadata?.[NS + "failbackResumesTotal"], 1);
});

test("usage-unsupported model confirms recovery after healthy probe, skips probe when idle/disabled, and backs off repeated limits", async t => {
  // 1. Healthy live probe allows recovery and shares one cached probe across multiple chats.
  const f = await fixture(t);
  const secondSnapshot = { ...f.snapshot, id: "source-2" } as PaseoAgent;
  let probeCalls = 0;
  let probeStatus: "healthy" | "short_limit" | "timeout" = "healthy";
  const multiApi = {
    agents: {
      list: async () => ({
        entries: [{ agent: f.snapshot }, { agent: secondSnapshot }],
        pageInfo: { nextCursor: null },
      }),
      ref: (id: string) => ({
        refresh: async () => ({ agent: id === "source-2" ? secondSnapshot : f.snapshot }),
        timeline: {
          refetch: async () => ({ entries: [
            { item: { type: "user_message", text: "continue task" } },
            { item: { type: "assistant_message", text: "Completed." } },
          ] }),
          append: async () => {},
        },
        setMetadata: async () => {},
      }),
      create: async (opts: PaseoWorkspaceAgentCreateOptions) => {
        if (opts.metadata?.[NS + "probe"]) {
          probeCalls++;
          return {
            id: "probe-" + probeCalls,
            waitForFinish: async () => {
              if (probeStatus === "short_limit") {
                return {
                  status: "error" as const,
                  final: null,
                  error: `Rate limit 429; earliest available at ${new Date(f.clock.now + 30_000).toISOString()}`,
                  lastMessage: null,
                };
              }
              if (probeStatus === "timeout") {
                return { status: "timeout" as const, final: null, error: null, lastMessage: null };
              }
              return { status: "idle" as const, final: null, error: null, lastMessage: "OK" };
            },
            timeline: { refetch: async () => ({ entries: [] }) },
            archive: async () => ({ archivedAt: new Date(f.clock.now).toISOString() }),
          };
        }
        f.created.push(opts);
        return { id: "restored-" + f.created.length };
      },
    },
  } as unknown as PaseoApi;

  const dir = await mkdtemp(join(process.cwd(), ".hotswap-probe-multi-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const store = createCooldownStore({ stateDir: dir });
  const scheduler = createRecoveryScheduler({
    store,
    handoffsDir: join(dir, "handoffs"),
    getSettings: async () => f.settings,
    now: () => f.clock.now,
    bufferMilliseconds: 100,
    healthProber: {
      invalidate() {},
      getCatalogProviders: async () => f.settings.tiers[0].candidates.map(c => CatalogProviderSchema.parse({
        id: c.provider, label: c.provider, status: "available", models: [{ id: c.model, label: c.model }],
        modes: [{ id: "plan", label: "Read", permissionTier: "safe" }],
      })),
      check: async () => ({ healthy: true, status: "healthy", detail: "Available" }),
    },
    usageReader: {
      invalidate() {},
      assess: async () => ({ exhausted: false, remainingPct: null, resetsAt: null, detail: "Usage unknown" }),
    },
    notifications: { send: async () => ({ status: "sent", notificationId: "n1" }) },
  });
  t.after(() => scheduler.dispose());
  scheduler.attachPaseo(multiApi);

  await store.setCooldown({
    provider: "alpha", model: "high", reason: "rate_limit", detail: "limit",
    now: new Date(f.clock.now), expiresAt: new Date(f.resetAt), resetKnown: true,
  });
  f.clock.now = f.resetAt + 100;
  await scheduler.tick();
  assert.equal(probeCalls, 1, "single live probe should verify recovery for all waiting chats");
  assert.equal(f.created.length, 2);
  assert.equal(store.listHistory().filter(e => e.kind === "quota_recovered").length, 1);

  // 2. When autoFailbackEnabled is false, no live probe is burned.
  f.settings.autoFailbackEnabled = false;
  await store.setCooldown({
    provider: "alpha", model: "high", reason: "rate_limit", detail: "limit",
    now: new Date(f.clock.now), expiresAt: new Date(f.clock.now + 60_000), resetKnown: true,
  });
  f.clock.now += 60_100;
  await scheduler.tick();
  assert.equal(probeCalls, 1);

  // 3. Repeated short-reset probe failures escalate backoff and stop rapid auto-probing after cap.
  f.settings.autoFailbackEnabled = true;
  f.store.clearAllCooldowns();
  const fBackoff = await fixture(t);
  let backoffProbes = 0;
  const backoffApi = {
    ...multiApi,
    agents: {
      ...multiApi.agents,
      list: async () => ({ entries: [{ agent: fBackoff.snapshot }], pageInfo: { nextCursor: null } }),
      ref: () => ({
        refresh: async () => ({ agent: fBackoff.snapshot }),
        timeline: { refetch: async () => ({ entries: [] }), append: async () => {} },
        setMetadata: async () => {},
      }),
      create: async (opts: PaseoWorkspaceAgentCreateOptions) => {
        if (opts.metadata?.[NS + "probe"]) {
          backoffProbes++;
          return {
            id: "bp-" + backoffProbes,
            waitForFinish: async () => ({
              status: "error" as const,
              final: null,
              error: `Rate limit 429; earliest available at ${new Date(fBackoff.clock.now + 30_000).toISOString()}`,
              lastMessage: null,
            }),
            timeline: { refetch: async () => ({ entries: [] }) },
            archive: async () => ({ archivedAt: new Date(fBackoff.clock.now).toISOString() }),
          };
        }
        fBackoff.created.push(opts);
        return { id: "never" };
      },
    },
  } as unknown as PaseoApi;
  const dir2 = await mkdtemp(join(process.cwd(), ".hotswap-probe-backoff-"));
  t.after(() => rm(dir2, { recursive: true, force: true }));
  const store2 = createCooldownStore({ stateDir: dir2 });
  const sched2 = createRecoveryScheduler({
    store: store2,
    handoffsDir: join(dir2, "handoffs"),
    getSettings: async () => fBackoff.settings,
    now: () => fBackoff.clock.now,
    bufferMilliseconds: 100,
    healthProber: {
      invalidate() {},
      getCatalogProviders: async () => fBackoff.settings.tiers[0].candidates.map(c => CatalogProviderSchema.parse({
        id: c.provider, label: c.provider, status: "available", models: [{ id: c.model, label: c.model }],
        modes: [{ id: "plan", label: "Read", permissionTier: "safe" }],
      })),
      check: async () => ({ healthy: true, status: "healthy", detail: "Available" }),
    },
    usageReader: {
      invalidate() {},
      assess: async () => ({ exhausted: false, remainingPct: null, resetsAt: null, detail: "Usage unknown" }),
    },
    notifications: { send: async () => ({ status: "sent", notificationId: "n1" }) },
  });
  t.after(() => sched2.dispose());
  sched2.attachPaseo(backoffApi);
  await store2.setCooldown({
    provider: "alpha", model: "high", reason: "rate_limit", detail: "limit",
    now: new Date(fBackoff.clock.now), expiresAt: new Date(fBackoff.clock.now + 60_000), resetKnown: true,
  });
  const expectedFloors = [60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];
  for (let i = 0; i < expectedFloors.length; i++) {
    const due = sched2.getNextScheduledAt();
    assert.ok(due !== null, `attempt ${i + 1} should be scheduled`);
    fBackoff.clock.now = due;
    await sched2.tick();
    const active = store2.isCoolingDown("alpha", "high", new Date(fBackoff.clock.now));
    assert.ok(active);
    assert.ok(Date.parse(active.expiresAt) >= fBackoff.clock.now + expectedFloors[i], `attempt ${i + 1} backoff`);
    assert.equal(active.resetKnown, i < 3, `attempt ${i + 1} resetKnown`);
  }
  assert.equal(sched2.getNextScheduledAt(), null, "must stop auto-probing after repeated short-reset failures");
  assert.equal(fBackoff.created.length, 0);

  // 4. Retryable probe timeout marks reset unverified and schedules retry without failing back.
  probeStatus = "timeout";
  const dir3 = await mkdtemp(join(process.cwd(), ".hotswap-probe-timeout-"));
  t.after(() => rm(dir3, { recursive: true, force: true }));
  const store3 = createCooldownStore({ stateDir: dir3 });
  const sched3 = createRecoveryScheduler({
    store: store3,
    handoffsDir: join(dir3, "handoffs"),
    getSettings: async () => f.settings,
    now: () => f.clock.now,
    bufferMilliseconds: 100,
    healthProber: {
      invalidate() {},
      getCatalogProviders: async () => f.settings.tiers[0].candidates.map(c => CatalogProviderSchema.parse({
        id: c.provider, label: c.provider, status: "available", models: [{ id: c.model, label: c.model }],
        modes: [{ id: "plan", label: "Read", permissionTier: "safe" }],
      })),
      check: async () => ({ healthy: true, status: "healthy", detail: "Available" }),
    },
    usageReader: {
      invalidate() {},
      assess: async () => ({ exhausted: false, remainingPct: null, resetsAt: null, detail: "Usage unknown" }),
    },
    notifications: { send: async () => ({ status: "sent", notificationId: "n1" }) },
  });
  t.after(() => sched3.dispose());
  sched3.attachPaseo(multiApi);
  const createdBefore = f.created.length;
  await store3.setCooldown({
    provider: "alpha", model: "high", reason: "rate_limit", detail: "limit",
    now: new Date(f.clock.now), expiresAt: new Date(f.clock.now + 60_000), resetKnown: true,
  });
  f.clock.now += 60_100;
  await sched3.tick();
  assert.equal(f.created.length, createdBefore);
  assert.equal(sched3.getNextScheduledAt(), f.clock.now + 15_000);
});

test("evaluateFailbackAutoResume distinguishes unfinished work from completed, waiting-for-user, stale and looped chats", () => {
  const nowMs = Date.parse("2026-12-15T12:30:00Z");
  const baseSnapshot = {
    id: "ag-1",
    provider: "gamma",
    model: "low",
    cwd: "/tmp",
    status: "idle",
    updatedAt: new Date(nowMs - 60_000).toISOString(),
    lastActivityAt: new Date(nowMs - 60_000).toISOString(),
    lastUserMessageAt: new Date(nowMs - 120_000).toISOString(),
    metadata: {},
  } as unknown as PaseoAgent;

  // Completed normal Q&A stays idle.
  assert.deepEqual(evaluateFailbackAutoResume({
    snapshot: baseSnapshot,
    timelineItems: [
      { type: "user_message", text: "Explain the bug." },
      { type: "assistant_message", text: "Here is the root cause." },
    ],
    nowMs,
  }), { shouldResume: false, skipReason: "completed" });

  // Unanswered user prompt resumes.
  assert.deepEqual(evaluateFailbackAutoResume({
    snapshot: baseSnapshot,
    timelineItems: [{ type: "user_message", text: "Implement the fix." }],
    nowMs,
  }), { shouldResume: true, reason: "unanswered_prompt" });

  // Trailing error or dangling tool call resumes.
  assert.deepEqual(evaluateFailbackAutoResume({
    snapshot: baseSnapshot,
    timelineItems: [
      { type: "user_message", text: "Run tests." },
      { type: "tool_call", name: "shell", status: "running", callId: "c1" } as unknown as import("@getpaseo/protocol/agent-types").AgentTimelineItem,
    ],
    nowMs,
  }), { shouldResume: true, reason: "interrupted_turn" });

  // Failed lastTurnOutcome resumes even if an earlier assistant message exists.
  assert.deepEqual(evaluateFailbackAutoResume({
    snapshot: baseSnapshot,
    timelineItems: [
      { type: "user_message", text: "Refactor module." },
      { type: "assistant_message", text: "Starting step 1." },
    ],
    nowMs,
    lastTurnOutcome: { kind: "failed", error: { message: "stream dropped" } },
  }), { shouldResume: true, reason: "interrupted_turn" });

  // Incomplete current-turn todo resumes unless the assistant asked the user to confirm.
  assert.deepEqual(evaluateFailbackAutoResume({
    snapshot: baseSnapshot,
    timelineItems: [
      { type: "user_message", text: "Finish both tasks." },
      { type: "todo", items: [{ text: "Step 1", completed: true }, { text: "Step 2", completed: false }] },
      { type: "assistant_message", text: "Completed step 1." },
    ],
    nowMs,
  }), { shouldResume: true, reason: "pending_todos" });

  assert.deepEqual(evaluateFailbackAutoResume({
    snapshot: baseSnapshot,
    timelineItems: [
      { type: "user_message", text: "Draft spec?" },
      { type: "todo", items: [{ text: "Write spec", completed: false }] },
      { type: "assistant_message", text: "초안을 작성할까요?" },
    ],
    nowMs,
  }), { shouldResume: false, skipReason: "awaiting_user" });

  // Stale unfinished chat (>30m old) never wakes up.
  assert.deepEqual(evaluateFailbackAutoResume({
    snapshot: {
      ...baseSnapshot,
      status: "error",
      lastActivityAt: new Date(nowMs - AUTO_RESUME_RECENCY_MS - 1000).toISOString(),
      updatedAt: new Date(nowMs - AUTO_RESUME_RECENCY_MS - 1000).toISOString(),
    } as unknown as PaseoAgent,
    timelineItems: [{ type: "user_message", text: "Old failed task" }],
    nowMs,
  }), { shouldResume: false, skipReason: "stale" });

  // Same-turn repeat and total cap prevent ping-pong loops.
  assert.deepEqual(evaluateFailbackAutoResume({
    snapshot: {
      ...baseSnapshot,
      status: "error",
      metadata: {
        [NS + "failbackResumes"]: 1,
        [NS + "failbackResumesTotal"]: 1,
        [NS + "failbackResumeUserAt"]: baseSnapshot.lastUserMessageAt,
      },
    } as unknown as PaseoAgent,
    timelineItems: [{ type: "user_message", text: "Fix bug" }],
    nowMs,
  }), { shouldResume: false, skipReason: "resume_limit" });

  assert.deepEqual(evaluateFailbackAutoResume({
    snapshot: {
      ...baseSnapshot,
      status: "error",
      metadata: { [NS + "failbackResumesTotal"]: 1 },
    } as unknown as PaseoAgent,
    timelineItems: [{ type: "user_message", text: "Continue the interrupted task in this workspace.\n..." }],
    nowMs,
  }), { shouldResume: false, skipReason: "resume_limit" });

  // Empty / notice-only chat never wakes up.
  assert.deepEqual(evaluateFailbackAutoResume({
    snapshot: { ...baseSnapshot, status: "error" } as unknown as PaseoAgent,
    timelineItems: [],
    nowMs,
  }), { shouldResume: false, skipReason: "empty" });
});

test("queued pending failback auto-resumes when the active turn fails", async t => {
  const f = await fixture(t);
  f.snapshot.status = "running";
  f.snapshot.updatedAt = new Date(f.clock.now).toISOString();
  await f.cooldown();
  await f.fire();
  assert.equal(f.scheduler.hasPendingFailback(f.snapshot.id), true);
  f.snapshot.status = "idle";
  const resumed = await f.scheduler.runPendingFailback(
    f.snapshot.id,
    undefined,
    { kind: "failed", error: { message: "provider reset" } },
  );
  assert.equal(resumed, true);
  assert.equal(f.created.length, 1);
  assert.equal(typeof f.created[0].prompt, "string");
});

test("failback auto-resume also forwards recent validated images", async t => {
  const dir = await mkdtemp(join(process.cwd(), ".hotswap-failback-img-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const { mkdir } = await import("node:fs/promises");
  const uploadsDir = join(dir, "uploads", "u3");
  await mkdir(uploadsDir, { recursive: true });
  const pngBytes = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==",
    "base64",
  );
  const imagePath = join(uploadsDir, "shot.png");
  await writeFile(imagePath, pngBytes);
  const f = await fixture(t);
  const previous = process.env.PASEO_HOME;
  try {
    process.env.PASEO_HOME = dir;
    const store = createCooldownStore({ stateDir: dir });
    const created: PaseoWorkspaceAgentCreateOptions[] = [];
    const snap = { ...f.snapshot, status: "error", updatedAt: new Date(f.clock.now).toISOString() } as PaseoAgent;
    const paseo = {
      agents: {
        list: async () => ({ entries: [{ agent: snap }], pageInfo: { nextCursor: null } }),
        ref: () => ({
          refresh: async () => ({ agent: snap }),
          timeline: {
            refetch: async () => ({
              entries: [{
                item: {
                  type: "user_message",
                  text: "fix this UI bug",
                  images: [{ id: "i1", fileName: "shot.png", mimeType: "image/png", size: pngBytes.length, path: imagePath }],
                },
              }],
            }),
            append: async () => {},
          },
          setMetadata: async () => {},
        }),
        create: async (opts: PaseoWorkspaceAgentCreateOptions) => { created.push(opts); return { id: "restored-img" }; },
      },
    } as unknown as PaseoApi;
    const sched = createRecoveryScheduler({
      store,
      handoffsDir: join(dir, "handoffs"),
      getSettings: async () => f.settings,
      now: () => f.clock.now,
      bufferMilliseconds: 100,
      healthProber: {
        invalidate() {},
        getCatalogProviders: async () => f.settings.tiers[0].candidates.map(c => CatalogProviderSchema.parse({
          id: c.provider, label: c.provider, status: "available", models: [{ id: c.model, label: c.model }],
          modes: [{ id: "plan", label: "Read", permissionTier: "safe" }],
        })),
        check: async () => ({ healthy: true, status: "healthy", detail: "Available" }),
      },
      usageReader: {
        invalidate() {},
        assess: async () => ({ exhausted: false, remainingPct: 90, resetsAt: null, detail: "Usage available" }),
      },
      notifications: { send: async () => ({ status: "sent", notificationId: "n1" }) },
    });
    t.after(() => sched.dispose());
    sched.attachPaseo(paseo);
    await store.setCooldown({
      provider: "alpha", model: "high", reason: "rate_limit", detail: "limit",
      now: new Date(f.clock.now), expiresAt: new Date(f.resetAt), resetKnown: true,
    });
    f.clock.now = f.resetAt + 100;
    await sched.tick();
    assert.equal(created.length, 1);
    assert.deepEqual(created[0].images, [{ data: pngBytes.toString("base64"), mimeType: "image/png" }]);
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  }
});

async function until(predicate: () => boolean) {
  for (let attempt = 0; attempt < 200 && !predicate(); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test("periodic usage recheck clears a paid-back cooldown without waiting for expiresAt and fails back", async t => {
  const f = await fixture(t, { usageRecheckIntervalMilliseconds: 20 });
  await f.cooldown(false);
  assert.equal(f.store.listActive().length, 1);
  await until(() => f.created.length > 0);
  assert.deepEqual(f.store.listActive(), []);
  assert.ok(f.store.listHistory().some(event => event.kind === "cooldown_cleared" && /Usage recovered/.test(event.reason)));
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0].config.provider, "alpha/high");
});

test("periodic usage recheck keeps re-reading usage on every interval while still exhausted", async t => {
  const f = await fixture(t, { usageRecheckIntervalMilliseconds: 20 });
  f.exhausted.add("alpha");
  await f.cooldown(false);
  await until(() => f.assessed.count >= 3);
  assert.ok(f.assessed.count >= 3, "usage is re-read repeatedly, not once");
  assert.equal(f.store.listActive().length, 1);
  assert.equal(f.created.length, 0);
  // Payback arrives later: the very next interval releases the cooldown.
  f.exhausted.delete("alpha");
  await until(() => f.store.listActive().length === 0);
  assert.deepEqual(f.store.listActive(), []);
  await until(() => f.created.length > 0);
  assert.equal(f.created[0].config.provider, "alpha/high");
});

test("periodic usage recheck never pings models whose Usage API response has no data", async t => {
  const f = await fixture(t, { usageRecheckIntervalMilliseconds: 20 });
  f.controls.usageUnsupported = true;
  await f.cooldown(false);
  await until(() => f.assessed.count >= 3);
  assert.ok(f.assessed.count >= 3);
  assert.equal(f.store.listActive().length, 1);
  // A live probe would have created a probe agent.
  assert.equal(f.created.length, 0);
});

test("periodic usage recheck does not treat a failed Usage API read as recovery", async t => {
  const f = await fixture(t, { usageRecheckIntervalMilliseconds: 20 });
  f.controls.usageFailure = "timeout";
  await f.cooldown(false);
  await until(() => f.assessed.count >= 2);
  assert.equal(f.store.listActive().length, 1);
  assert.equal(f.created.length, 0);
});

test("periodic usage recheck leaves overload and manual cooldowns alone", async t => {
  const f = await fixture(t, { usageRecheckIntervalMilliseconds: 20 });
  const { provider, model } = f.settings.tiers[0].candidates[0];
  await f.store.setCooldown({ provider, model, reason: "provider_overload", detail: "busy",
    expiresAt: new Date(Date.now() + 60_000) });
  await until(() => f.assessed.count >= 3);
  assert.equal(f.store.listActive()[0]?.reason, "provider_overload");
});

test("failback from OpenCode build honors origin ceiling and fails closed on restricted or legacy sessions", async t => {
  const cases = [
    {
      name: "origin bypassPermissions (ceiling 4) restores bypassPermissions",
      sourceMode: "build",
      extraMeta: { [NS + "maxModeRank"]: 4, [NS + "routedModeId"]: "build" },
      expectedMode: "bypassPermissions",
      expectedCeiling: 4,
    },
    {
      name: "origin acceptEdits (ceiling 2) stays acceptEdits without widening",
      sourceMode: "build",
      extraMeta: { [NS + "maxModeRank"]: 2, [NS + "routedModeId"]: "build" },
      expectedMode: "acceptEdits",
      expectedCeiling: 2,
    },
    {
      name: "legacy routed OpenCode build without maxModeRank fails closed at acceptEdits",
      sourceMode: "build",
      extraMeta: {},
      expectedMode: "acceptEdits",
      expectedCeiling: 2,
    },
    {
      name: "user-narrowed OpenCode plan stays read-only plan even with prior ceiling 4",
      sourceMode: "plan",
      extraMeta: { [NS + "maxModeRank"]: 4, [NS + "routedModeId"]: "build" },
      expectedMode: "plan",
      expectedCeiling: 0,
    },
    {
      name: "user-promoted OpenCode build after routed plan honors explicit bypassPermissions",
      sourceMode: "build",
      extraMeta: { [NS + "maxModeRank"]: 0, [NS + "routedModeId"]: "plan" },
      expectedMode: "bypassPermissions",
      expectedCeiling: 4,
    },
  ] as const;

  for (const scenario of cases) {
    const f = await fixture(t);
    f.settings.tiers = [{
      id: "group", name: "Orchestrator", localOnly: false, onAllExhausted: "keep_original", fallbackTierId: null,
      candidates: [
        { id: "c1", provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions", enabled: true },
        { id: "c2", provider: "opencode", model: "aistudio/gemini-4-neon", enabled: true },
      ],
    }];
    f.catalog.splice(0, f.catalog.length,
      CatalogProviderSchema.parse({
        id: "claude", label: "Claude", status: "available",
        models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
        modes: [
          { id: "plan", label: "Plan Mode", permissionTier: "planning" },
          { id: "default", label: "Always Ask", permissionTier: "safe" },
          { id: "acceptEdits", label: "Accept File Edits", permissionTier: "moderate" },
          { id: "auto", label: "Auto mode", permissionTier: "moderate" },
          { id: "bypassPermissions", label: "Bypass", permissionTier: "dangerous", isUnattended: true },
        ],
      }),
      CatalogProviderSchema.parse({
        id: "opencode", label: "OpenCode", status: "available",
        models: [{ id: "aistudio/gemini-4-neon", label: "Gemini 4 Neon" }],
        modes: [
          { id: "build", label: "Build", permissionTier: "moderate" },
          { id: "plan", label: "Plan", permissionTier: "planning" },
        ],
      }),
    );
    f.snapshot.provider = "opencode";
    f.snapshot.model = "aistudio/gemini-4-neon";
    f.snapshot.currentModeId = scenario.sourceMode;
    f.snapshot.metadata = {
      [NS + "tierId"]: "group",
      [NS + "routedFrom"]: "claude::claude-opus-5-5",
      ...scenario.extraMeta,
    };
    await f.store.setCooldown({
      provider: "claude", model: "claude-opus-5-5", reason: "rate_limit", detail: "limit",
      now: new Date(f.clock.now), expiresAt: new Date(f.resetAt), resetKnown: true,
    });
    await f.fire();
    assert.equal(f.created.length, 1, scenario.name);
    assert.equal(f.created[0].config.provider, "claude/claude-opus-5-5", scenario.name);
    assert.equal(f.created[0].config.modeId, scenario.expectedMode, scenario.name);
    assert.equal(f.created[0].metadata?.[NS + "maxModeRank"], scenario.expectedCeiling, scenario.name);
    assert.equal(f.created[0].metadata?.[NS + "routedModeId"], scenario.expectedMode, scenario.name);
  }
});

test("recovery does not hijack a legacy plan-mode Reviewer-Claude chat when tier-orchestrator primary recovers", async t => {
  const f = await fixture(t);
  f.settings.tiers = [
    {
      id: "tier-orchestrator", name: "Orchestrator", localOnly: false, onAllExhausted: "keep_original", fallbackTierId: null,
      candidates: [
        { id: "orch-gemini", provider: "opencode", model: "aistudio2api/gemini-4-neon", modeId: "build", enabled: true },
        { id: "orch-claude", provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions", enabled: true },
      ],
    },
    {
      id: "tier-reviewer", name: "Reviewer", localOnly: false, onAllExhausted: "keep_original", fallbackTierId: null,
      candidates: [
        { id: "rev-claude", provider: "claude", model: "claude-opus-5-5", modeId: "plan", enabled: true },
        { id: "rev-codex", provider: "codex", model: "gpt-6.3-astra", modeId: "plan", enabled: true },
      ],
    },
  ];
  f.catalog.splice(0, f.catalog.length,
    CatalogProviderSchema.parse({
      id: "opencode", label: "OpenCode", status: "available",
      models: [{ id: "aistudio2api/gemini-4-neon", label: "Gemini 4 Neon" }],
      modes: [
        { id: "build", label: "Build", permissionTier: "moderate" },
        { id: "plan", label: "Plan", permissionTier: "planning" },
      ],
    }),
    CatalogProviderSchema.parse({
      id: "claude", label: "Claude", status: "available",
      models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
      modes: [
        { id: "plan", label: "Plan", permissionTier: "planning" },
        { id: "bypassPermissions", label: "Bypass", permissionTier: "dangerous", isUnattended: true },
      ],
    }),
    CatalogProviderSchema.parse({
      id: "codex", label: "Codex", status: "available",
      models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }],
      modes: [{ id: "plan", label: "Plan", permissionTier: "planning" }],
    }),
  );

  // Legacy routed Reviewer-Claude chat without hotswap.tierId must stay in tier-reviewer.
  f.snapshot.provider = "claude";
  f.snapshot.model = "claude-opus-5-5";
  f.snapshot.currentModeId = "plan";
  f.snapshot.metadata = { [NS + "routedFrom"]: "codex::gpt-6.3-astra" };
  await f.store.setCooldown({
    provider: "opencode", model: "aistudio2api/gemini-4-neon", reason: "rate_limit", detail: "429",
    now: new Date(f.clock.now), expiresAt: new Date(f.resetAt), resetKnown: true,
  });
  await f.fire();
  assert.equal(f.created.length, 0);

  // When shared claude/claude-opus-5-5 recovers, a tier-reviewer backup fails back to claude-opus-5-5 in plan mode.
  f.snapshot.provider = "codex";
  f.snapshot.model = "gpt-6.3-astra";
  f.snapshot.currentModeId = "plan";
  f.snapshot.metadata = {
    [NS + "tierId"]: "tier-reviewer",
    [NS + "routedFrom"]: "claude::claude-opus-5-5",
    [NS + "maxModeRank"]: 0,
    [NS + "routedModeId"]: "plan",
  };
  await f.store.setCooldown({
    provider: "claude", model: "claude-opus-5-5", reason: "rate_limit", detail: "429",
    now: new Date(f.clock.now), expiresAt: new Date(f.clock.now + 60_000), resetKnown: true,
  });
  f.clock.now += 65_000;
  await f.scheduler.tick();
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0].config.provider, "claude/claude-opus-5-5");
  assert.equal(f.created[0].config.modeId, "plan");
  assert.equal(f.created[0].metadata?.[NS + "tierId"], "tier-reviewer");
});

test("recordFailbackBounce cancels scheduled recovery, escalates backoff, and resets after a clean turn", async t => {
  const f = await fixture(t);
  await f.cooldown(true, 0);
  assert.notEqual(f.scheduler.getNextScheduledAt(), null);

  const first = f.scheduler.recordFailbackBounce("alpha", "high", f.settings, f.clock.now);
  assert.equal(first, f.clock.now + 60 * 60_000);
  assert.equal(f.scheduler.getNextScheduledAt(), null);

  const second = f.scheduler.recordFailbackBounce("alpha", "high", f.settings, f.clock.now);
  assert.equal(second, f.clock.now + 120 * 60_000);

  f.scheduler.clearFailbackBounce("alpha", "high");
  const afterClear = f.scheduler.recordFailbackBounce("alpha", "high", f.settings, f.clock.now);
  assert.equal(afterClear, f.clock.now + 60 * 60_000);
});

test("recovery preserves opencode sub-provider prefix when snapshot.model echoes bare suffix", async t => {
  const f = await fixture(t);
  f.settings.tiers = [{
    id: "tier-worker", name: "Worker", localOnly: false, onAllExhausted: "keep_original", fallbackTierId: null,
    candidates: [
      { id: "c1", provider: "antigravity", model: "claude-sonnet-5-5", enabled: true },
      { id: "c2", provider: "opencode", model: "aistudio2api/gemini-helium", modeId: "build", enabled: true },
    ],
  }];
  f.catalog.splice(0, f.catalog.length,
    CatalogProviderSchema.parse({
      id: "antigravity", label: "Antigravity", status: "available",
      models: [{ id: "claude-sonnet-5-5", label: "Sonnet" }],
      modes: [
        { id: "accept-edits", label: "Accept edits", permissionTier: "moderate" },
        { id: "full-access", label: "Full", permissionTier: "dangerous", isUnattended: true },
      ],
    }),
    CatalogProviderSchema.parse({
      id: "opencode", label: "OpenCode", status: "available",
      models: [{ id: "aistudio2api/gemini-helium", label: "Helium" }],
      modes: [{ id: "build", label: "Build", permissionTier: "moderate" }],
    }),
  );
  f.snapshot.provider = "opencode";
  f.snapshot.model = "gemini-helium";
  f.snapshot.runtimeInfo = { provider: "opencode", sessionId: "s1", model: "gemini-helium" };
  f.snapshot.currentModeId = "build";
  f.snapshot.metadata = {
    [NS + "tierId"]: "tier-worker",
    [NS + "routedFrom"]: "antigravity::claude-sonnet-5-5",
    [NS + "routedTo"]: "opencode::aistudio2api/gemini-helium",
    [NS + "maxModeRank"]: 4,
    [NS + "routedModeId"]: "build",
  };
  await f.store.setCooldown({
    provider: "antigravity", model: "claude-sonnet-5-5", reason: "rate_limit", detail: "429",
    now: new Date(f.clock.now), expiresAt: new Date(f.resetAt), resetKnown: true,
  });
  await f.fire();
  assert.equal(f.created.length, 1);
  assert.equal(f.created[0].config.provider, "antigravity/claude-sonnet-5-5");
});
