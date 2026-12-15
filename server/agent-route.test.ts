import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { METADATA_NS } from "../shared/constants";
import { getAgentRouteRpc, setManualCooldownRpc, testRouteRpc } from "../shared/rpc";
import { RouterSettingsSchema } from "../shared/settings";
import { readAgentRoute } from "./agent-route";

function mock<T>(value: Partial<T>): T {
  return value as T;
}

function makePaseo(refresh: () => Promise<{ agent: PaseoAgent; project: null } | null>): PaseoApi {
  return mock<PaseoApi>({
    agents: mock<PaseoApi["agents"]>({
      ref: () => mock<PaseoAgentHandle>({ refresh }),
    }),
  });
}

test("getAgentRouteRpc validates inputs and nullable route outputs", () => {
  assert.deepEqual(getAgentRouteRpc.input.parse({ agentId: "agent-1" }), { agentId: "agent-1" });
  assert.throws(() => getAgentRouteRpc.input.parse({ agentId: "" }));
  assert.deepEqual(
    getAgentRouteRpc.output.parse({ provider: null, model: null, routedFrom: null }),
    { provider: null, model: null, routedFrom: null, status: null },
  );
  assert.deepEqual(
    getAgentRouteRpc.output.parse({
      provider: "opencode",
      model: "example-proxy/gemini-4-neon",
      status: "running",
      routedFrom: "antigravity::gemini-4-neon",
    }),
    {
      provider: "opencode",
      model: "example-proxy/gemini-4-neon",
      status: "running",
      routedFrom: "antigravity::gemini-4-neon",
    },
  );
});

test("readAgentRoute prefers runtimeInfo.model and reads routedFrom metadata", async () => {
  const paseo = makePaseo(async () => ({
    agent: mock<PaseoAgent>({
      id: "agent-1",
      status: "running",
      provider: "antigravity",
      model: null,
      runtimeInfo: { provider: "antigravity", sessionId: "s1", model: "gemini-4-neon" },
      metadata: { [METADATA_NS + "routedFrom"]: "opencode::example-proxy/gemini-4-neon" },
    }),
    project: null,
  }));

  const route = await readAgentRoute(paseo, "agent-1");
  assert.deepEqual(route, {
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "running",
    routedFrom: "opencode::example-proxy/gemini-4-neon",
  });
  assert.deepEqual(getAgentRouteRpc.output.parse(route), route);
});

test("readAgentRoute preserves sub-provider prefix when runtimeInfo only echoes the suffix", async () => {
  const paseo = makePaseo(async () => ({
    agent: mock<PaseoAgent>({
      id: "agent-2",
      provider: "opencode",
      model: "example-proxy/gemini-4-neon",
      runtimeInfo: { provider: "opencode", sessionId: "s2", model: "gemini-4-neon" },
      metadata: {},
    }),
    project: null,
  }));

  assert.deepEqual(await readAgentRoute(paseo, "agent-2"), {
    provider: "opencode",
    model: "example-proxy/gemini-4-neon",
    routedFrom: null,
    status: null,
  });
});

test("readAgentRoute falls back to configured model when runtimeInfo is absent", async () => {
  const paseo = makePaseo(async () => ({
    agent: mock<PaseoAgent>({
      id: "agent-3",
      provider: "codex",
      model: "gpt-6.3-astra",
      metadata: { [METADATA_NS + "routedFrom"]: "" },
    }),
    project: null,
  }));

  assert.deepEqual(await readAgentRoute(paseo, "agent-3"), {
    provider: "codex",
    model: "gpt-6.3-astra",
    routedFrom: null,
    status: null,
  });
});

test("readAgentRoute never throws on missing, archived, or rejected agent refresh", async () => {
  const missing = makePaseo(async () => null);
  assert.deepEqual(await readAgentRoute(missing, "missing-agent"), {
    provider: null,
    model: null,
    routedFrom: null,
    status: null,
  });

  const failing = makePaseo(async () => {
    throw new Error("Agent not found");
  });
  assert.deepEqual(await readAgentRoute(failing, "archived-agent"), {
    provider: null,
    model: null,
    routedFrom: null,
    status: null,
  });

  const syncThrow = mock<PaseoApi>({
    agents: mock<PaseoApi["agents"]>({
      ref: () => {
        throw new Error("Disconnected");
      },
    }),
  });
  assert.deepEqual(await readAgentRoute(syncThrow, "offline-agent"), {
    provider: null,
    model: null,
    routedFrom: null,
    status: null,
  });
});

async function rpcFixture(t: TestContext, values = RouterSettingsSchema.parse({})) {
  const prevHome = process.env.PASEO_HOME;
  const home = await mkdtemp(join(tmpdir(), "hotswap-rpc-test-"));
  process.env.PASEO_HOME = home;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.PASEO_HOME;
    else process.env.PASEO_HOME = prevHome;
    await rm(home, { recursive: true, force: true });
  });

  type RpcHandler = (input: unknown, ctx: { paseo: PaseoApi }) => Promise<unknown>;
  const handlers = new Map<unknown, RpcHandler>();
  const server = mock<PluginServerContext>({
    registerSettings: () => mock<ReturnType<PluginServerContext["registerSettings"]>>({
      read: async () => ({ status: "ready", values, revision: "1" }) as never,
      subscribe: () => async () => {},
    }),
    notifications: mock<PluginServerContext["notifications"]>({}),
    addHook: () => () => {},
    handle: ((contract: unknown, handler: RpcHandler) => {
      handlers.set(contract, handler);
    }) as unknown as PluginServerContext["handle"],
  });

  const cleanup = contribute(server);
  t.after(async () => {
    await cleanup();
  });

  return handlers;
}

test("index.server registers getAgentRouteRpc and serves live agent routes", async t => {
  const handlers = await rpcFixture(t);
  const handler = handlers.get(getAgentRouteRpc);
  assert.ok(handler, "getAgentRouteRpc should be registered on server");

  const paseo = makePaseo(async () => ({
    agent: mock<PaseoAgent>({
      id: "bot-agent-1",
      status: "initializing",
      provider: "antigravity",
      model: null,
      runtimeInfo: { provider: "antigravity", sessionId: "s-bot", model: "gemini-4-neon" },
      metadata: { [METADATA_NS + "routedFrom"]: "opencode::provider-plan/gemini-4-neon" },
    }),
    project: null,
  }));

  const result = await handler({ agentId: "bot-agent-1" }, { paseo });
  assert.deepEqual(getAgentRouteRpc.output.parse(result), {
    provider: "antigravity",
    model: "gemini-4-neon",
    status: "initializing",
    routedFrom: "opencode::provider-plan/gemini-4-neon",
  });
});

test("testRouteRpc respects preflight refusal for an unverified backup", async t => {
  const request = { provider: "one", model: "primary" };
  const handlers = await rpcFixture(t, RouterSettingsSchema.parse({
    tiers: [{ id: "demo", name: "Demo", onAllExhausted: "refuse", candidates: [
      { id: "a", ...request }, { id: "b", provider: "two", model: "backup" },
    ] }],
  }));
  const paseo = mock<PaseoApi>({
    providers: mock<PaseoApi["providers"]>({
      snapshot: async () => ({ entries: ["one", "two"].map(provider => ({ provider, status: "ready" })) }) as never,
      listUsage: async () => ({ providers: [] }) as never,
    }),
  });
  const setCooldown = handlers.get(setManualCooldownRpc);
  const preview = handlers.get(testRouteRpc);
  assert(setCooldown && preview);
  await setCooldown(setManualCooldownRpc.input.parse({ ...request, durationMinutes: 5 }), { paseo });
  const result = testRouteRpc.output.parse(await preview(request, { paseo }));
  assert.equal(result.action, "exhausted");
  assert.deepEqual(result.checked.map(row => row.status), ["cooldown", "provider_unavailable"]);
});
