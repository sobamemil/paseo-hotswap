import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { z } from "zod";
import { CooldownEntrySchema, RoutingEventSchema } from "../shared/types";
import { createCooldownStore } from "./cooldown-store";

const now = new Date("2026-01-01T00:00:00Z");
const expiresAt = new Date(now.getTime() + 60_000);
const cooldown = (model: string) => ({ provider: "one", model, reason: "rate_limit" as const,
  detail: "Limited", now, expiresAt });

async function fixture(t: TestContext) {
  const stateDir = await mkdtemp(join(tmpdir(), "router-test-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  return { stateDir, file: join(stateDir, "state.json"), store: createCooldownStore({ stateDir }) };
}

test("atomic persistence, permissions, reload and immutable snapshots", async t => {
  const { stateDir, file, store } = await fixture(t);
  const row = await store.setCooldown(cooldown("a/b"));
  assert.equal(row.key, "one::a/b");
  assert.deepEqual(await readdir(stateDir), ["state.json"]);
  assert.equal((await stat(stateDir)).mode & 0o777, 0o700);
  assert.equal((await stat(file)).mode & 0o777, 0o600);
  const reloaded = createCooldownStore({ stateDir });
  await reloaded.load();
  assert.deepEqual(reloaded.isCoolingDown("one", "a/b", now), row);
  row.detail = "other";
  assert.equal(store.listActive(now)[0].detail, "Limited");
  assert.equal(reloaded.getRevision(), 1);
});

test("serialized writes preserve all concurrent cooldowns and monotonic revisions", async t => {
  const { stateDir, store } = await fixture(t);
  const revisions: number[] = [];
  const off = store.onChange(n => revisions.push(n));
  await Promise.all(Array.from({length: 30}, (_, i) => store.setCooldown(cooldown(String(i)))));
  off();
  const next = createCooldownStore({ stateDir });
  await next.load();
  assert.equal(next.listActive(now).length, 30);
  assert.deepEqual(revisions, Array.from({length: 30}, (_, i) => i + 1));
  await store.setCooldown(cooldown("0"));
  assert.equal(revisions.length, 30);
  assert.equal(store.listActive(now).length, 30);
});

test("expiration boundary and explicit clear operations", async t => {
  const { store } = await fixture(t);
  await store.setCooldown(cooldown("a"));
  await store.setCooldown(cooldown("b"));
  assert.equal(await store.clearCooldown("one::a"), true);
  assert.equal(await store.clearCooldown("one::a"), false);
  assert.equal(store.isCoolingDown("one", "b", expiresAt), null);
  assert.equal(await store.pruneExpired(expiresAt), 1);
  assert.equal(await store.pruneExpired(expiresAt), 0);
  await store.setCooldown(cooldown("c"));
  assert.equal(await store.clearAllCooldowns(), 1);
  assert.equal(store.listActive(now).length, 0);
});

test("handled turns persist, deduplicate and evict oldest; history capped newest first", async t => {
  const { store, stateDir, file } = await fixture(t);
  await writeFile(file, JSON.stringify({ cooldowns: [], history: [],
    handledTurnIds: Array.from({length: 500}, (_, i) => String(i)) }));
  await store.load();
  await store.markTurnHandled("500");
  await store.markTurnHandled("500");
  await Promise.all(Array.from({length: 103}, (_, i) => store.recordEvent({
    kind: "preflight_reroute", tierId: "main", fromKey: null, toKey: null, agentId: null,
    replacementAgentId: null, reason: String(i),
  })));
  const next = createCooldownStore({ stateDir });
  await next.load();
  assert.equal(next.hasHandledTurn("0"), false);
  assert.equal(next.hasHandledTurn("1"), true);
  assert.equal(next.hasHandledTurn("500"), true);
  assert.equal(next.listHistory().length, 100);
  assert.equal(next.listHistory()[0].reason, "102");
  assert.equal(next.listHistory().at(-1)?.reason, "3");
  assert.equal(JSON.parse(await readFile(file, "utf8")).handledTurnIds.length, 500);
});

test("missing, malformed and structurally invalid state recover without leaking contents", async t => {
  const { store, file } = await fixture(t);
  const warn = t.mock.method(console, "warn", () => undefined);
  await store.load();
  await writeFile(file, "corrupt-content");
  await store.load();
  await writeFile(file, '{"history":false}');
  await store.load();
  assert.equal(warn.mock.callCount(), 3);
  assert.doesNotMatch(JSON.stringify(warn.mock.calls.map(c => c.arguments)), /corrupt-content/);
  assert.deepEqual(store.listHistory(), []);
  assert.deepEqual(store.listActive(), []);
  await store.setCooldown(cooldown("ok"));
  assert.equal(store.getRevision(), 1);
});

test("refuses linked state directories without changing the target permissions", async t => {
  const { stateDir } = await fixture(t);
  const actual = join(stateDir, "actual");
  const link = join(stateDir, "linked");
  await mkdir(actual);
  await chmod(actual, 0o750);
  await symlink(actual, link);
  const store = createCooldownStore({ stateDir: link });
  await assert.rejects(store.load(), /Unsafe router state path/);
  await assert.rejects(store.setCooldown(cooldown("a")), /Unsafe router state path/);
  assert.equal((await stat(actual)).mode & 0o777, 0o750);
  assert.deepEqual(await readdir(actual), []);
});

test("refuses linked state files without reading or replacing the target", async t => {
  const { stateDir, store, file } = await fixture(t);
  const actual = join(stateDir, "data.json");
  await writeFile(actual, '{"history":[],"cooldowns":[],"revision":42}');
  await symlink(actual, file);
  await assert.rejects(store.load(), /Unsafe router state path/);
  await assert.rejects(store.setCooldown(cooldown("a")), /Unsafe router state path/);
  assert.equal(store.getRevision(), 0);
  assert.equal(JSON.parse(await readFile(actual, "utf8")).revision, 42);
});

test("an absent parent directory is created privately on first write", async t => {
  const { stateDir } = await fixture(t);
  const dir = join(stateDir, "first-run");
  const store = createCooldownStore({ stateDir: dir });
  await store.load();
  await store.setCooldown(cooldown("a"));
  assert.equal((await stat(dir)).mode & 0o777, 0o700);
});

test("the default store uses the configured Paseo home and HotSwap directory", async t => {
  const { stateDir } = await fixture(t);
  const previous = process.env.PASEO_HOME;
  try {
    process.env.PASEO_HOME = "  " + stateDir + "  ";
    const store = createCooldownStore();
    await store.setCooldown(cooldown("example"));
    const file = join(stateDir, "plugin-data", "hotswap", "state.json");
    assert.equal((await stat(file)).mode & 0o777, 0o600);
    const reloaded = createCooldownStore();
    await reloaded.load();
    assert.equal(reloaded.listActive(now)[0].model, "example");
  } finally {
    if (previous === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = previous;
  }
});

test("mixed-case keys match, replace and clear both new and persisted cooldowns", async t => {
  const { store, file } = await fixture(t);
  const row = await store.setCooldown({ ...cooldown("Model/A"), provider: "One" });
  assert.equal(row.key, "one::model/a");
  assert.equal(store.isCoolingDown("ONE", "MODEL/A", now)?.key, row.key);
  const legacy = { ...row, key: " One::Model/A " };
  await writeFile(file, JSON.stringify({ cooldowns: [legacy], history: [] }));
  await store.load();
  assert(store.isCoolingDown("one", "model/a", now));
  await store.setCooldown(cooldown("MODEL/a"));
  assert.equal(store.listActive(now).length, 1);
  assert.equal(await store.clearCooldown(" oNE::Model/A "), true);
  assert.equal(store.listActive(now).length, 0);
});

test("relayed origin IDs persist, deduplicate, evict oldest at 500, and load legacy state", async t => {
  const { store, file, stateDir } = await fixture(t);
  await writeFile(file, JSON.stringify({ revision: 1, cooldowns: [], history: [], handledTurnIds: [] }));
  await store.load();
  assert.equal(store.hasRelayedOrigin("origin-0"), false);
  const initial = await Promise.all(Array.from({ length: 8 }, () => store.markOriginRelayed("origin-0")));
  assert.equal(initial.filter(Boolean).length, 1);
  for (let i = 1; i < 502; i++) assert.equal(await store.markOriginRelayed(`origin-${i}`), true);
  assert.equal(await store.markOriginRelayed("origin-501"), false);
  const reloaded = createCooldownStore({ stateDir });
  await reloaded.load();
  assert.equal(reloaded.hasRelayedOrigin("origin-0"), false);
  assert.equal(reloaded.hasRelayedOrigin("origin-1"), false);
  assert.equal(reloaded.hasRelayedOrigin("origin-2"), true);
  assert.equal(reloaded.hasRelayedOrigin("origin-501"), true);
  assert.equal(JSON.parse(await readFile(file, "utf8")).relayedOriginIds.length, 500);
});

test("known resets persist and guessed expiries stay unscheduled", async t => {
  const { stateDir, store } = await fixture(t);
  await store.setCooldown({ ...cooldown("known"), resetKnown: true });
  await store.setCooldown(cooldown("guess"));
  const copy = createCooldownStore({ stateDir });
  await copy.load();
  assert.equal(copy.isCoolingDown("one", "known", now)?.resetKnown, true);
  assert.equal(copy.isCoolingDown("one", "guess", now)?.resetKnown, false);
});

test("handoff identity is a defensive snapshot of the route and user turn", async t => {
  const { store } = await fixture(t);
  const context = { lastUserMessageAt: now.toISOString(), fromKey: "one::original" };
  store.recordHandoffTarget("source", "next", context);
  const row = store.getHandoffRecord("source");
  assert(row);
  row.fromKey = "other";
  assert.deepEqual(store.getHandoffRecord("source"), { ...context, replacementAgentId: "next" });
  store.recordHandoffTarget("source", "newer");
  assert.equal(store.getHandoffTarget("source"), "newer");
});

test("v0.2.3 can read cooldowns after recovery events and future kinds are skipped individually", async t => {
  const { store, file, stateDir } = await fixture(t);
  const { resetKnown: _resetKnown, ...active } = await store.setCooldown(cooldown("model"));
  const common = { tierId: "main", fromKey: null, toKey: null, agentId: null, replacementAgentId: null, reason: "" };
  await store.recordEvent({ ...common, kind: "quota_recovered", at: "2026-01-01T00:00:01Z" });
  await store.recordEvent({ ...common, kind: "priority_failback", at: "2026-01-01T00:00:03Z" });
  await store.recordEvent({ ...common, kind: "cooldown_cleared", at: "2026-01-01T00:00:02Z" });
  await store.recordEvent({ ...common, kind: "midflight_exhausted", at: "2026-01-01T00:00:00Z" });
  const raw = JSON.parse(await readFile(file, "utf8"));
  const legacy = z.object({
    revision: z.number().int().nonnegative(),
    cooldowns: z.array(CooldownEntrySchema.omit({ resetKnown: true })),
    history: z.array(RoutingEventSchema.extend({ kind: z.enum([
      "preflight_reroute", "preflight_exhausted", "cooldown_recorded", "midflight_handoff",
      "midflight_skipped", "handoff_relayed", "cooldown_cleared",
    ]) })),
    handledTurnIds: z.array(z.string()), relayedOriginIds: z.array(z.string()),
  });
  const oldState = legacy.parse(raw);
  assert.deepEqual(oldState.cooldowns, [active]);
  assert.equal("recoveryHistory" in oldState, false);
  assert.deepEqual(oldState.history.map(item => item.kind), ["cooldown_cleared"]);
  assert.deepEqual(raw.recoveryHistory.map((event: { kind: string }) => event.kind),
    ["priority_failback", "quota_recovered", "midflight_exhausted"]);
  raw.history.push({ ...raw.history[0], kind: "unknown_future_kind" }, raw.recoveryHistory.pop());
  raw.recoveryHistory.push({ kind: "unknown_future_recovery" });
  await writeFile(file, JSON.stringify(raw));
  const next = createCooldownStore({ stateDir });
  await next.load();
  assert.deepEqual(next.listActive(now), [{ ...active, resetKnown: false }]);
  assert.deepEqual(next.listHistory().map(item => item.kind),
    ["priority_failback", "cooldown_cleared", "quota_recovered", "midflight_exhausted"]);
  await next.markTurnHandled("updated");
  assert.deepEqual(legacy.parse(JSON.parse(await readFile(file, "utf8"))).cooldowns, [active]);
});

test("conditional clear and replace only touch the exact cooldown generation", async t => {
  const { store } = await fixture(t);
  await store.load();
  const first = await store.setCooldown(cooldown("m"));
  const newer = await store.setCooldown({
    ...cooldown("m"), reason: "manual", now: new Date(now.getTime() + 1_000),
  });
  assert.equal(await store.clearCooldownIf(first), false);
  assert.equal(await store.replaceCooldownIf(first, cooldown("m")), null);
  assert.equal(store.listActive(now)[0]?.reason, "manual");
  assert.equal(await store.clearCooldownIf(newer), true);
  assert.deepEqual(store.listActive(now), []);
});

test("preserveLongerExpiry prevents shorter automatic limits from truncating active cooldowns or manual pauses", async t => {
  const { store } = await fixture(t);
  await store.load();
  const longExpiry = new Date(now.getTime() + 4 * 3600_000);
  const shortExpiry = new Date(now.getTime() + 12 * 60_000);
  await store.setCooldown({
    provider: "opencode", model: "aistudio2api/gemini-4-neon", reason: "quota_exhausted",
    detail: "daily limit", now, expiresAt: longExpiry, resetKnown: false, preserveLongerExpiry: true,
  });
  const shortened = await store.setCooldown({
    provider: "opencode", model: "aistudio2api/gemini-4-neon", reason: "quota_exhausted",
    detail: "short proxy timer", now: new Date(now.getTime() + 60_000), expiresAt: shortExpiry,
    resetKnown: true, preserveLongerExpiry: true,
  });
  assert.equal(shortened.expiresAt, longExpiry.toISOString());
  assert.equal(shortened.resetKnown, false);

  // Manual pause cannot be shortened or downgraded to an automatic reason by a shorter automatic limit.
  const manualExpiry = new Date(now.getTime() + 6 * 3600_000);
  await store.setCooldown({
    provider: "opencode", model: "aistudio2api/gemini-4-neon", reason: "manual",
    detail: "paused by user", now, expiresAt: manualExpiry, resetKnown: false,
  });
  const afterAuto = await store.setCooldown({
    provider: "opencode", model: "aistudio2api/gemini-4-neon", reason: "rate_limit",
    detail: "429", now: new Date(now.getTime() + 60_000), expiresAt: shortExpiry,
    resetKnown: true, preserveLongerExpiry: true,
  });
  assert.equal(afterAuto.reason, "manual");
  assert.equal(afterAuto.expiresAt, manualExpiry.toISOString());
  assert.equal(afterAuto.resetKnown, false);
});
