import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import type { PaseoAgent, PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import type { PluginHookContext, PluginHookPayload, PluginHookResult, PluginServerContext } from "@getpaseo/plugin/server";
import contribute from "../index.server";
import { METADATA_NS } from "../shared/constants";
import { clearAllCooldownsRpc, getAgentRouteRpc, setManualCooldownRpc, testRouteRpc } from "../shared/rpc";
import { RouterSettingsSchema } from "../shared/settings";
import { readAgentRoute, resolvePrefixedModel } from "./agent-route";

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

test("resolvePrefixedModel preserves sub-provider prefixes without guessing across ambiguous prefixes", () => {
  assert.equal(
    resolvePrefixedModel({ configuredModel: "aistudio2api/gemini-helium", runtimeModel: "gemini-helium" }),
    "aistudio2api/gemini-helium",
  );
  assert.equal(
    resolvePrefixedModel({ configuredModel: "gemini-helium", runtimeModel: "gemini-helium", routedModel: "aistudio2api/gemini-helium" }),
    "aistudio2api/gemini-helium",
  );
  assert.equal(
    resolvePrefixedModel({
      configuredModel: "gemini-helium",
      fallbackModels: ["aistudio2api/gemini-helium", "deploy/deepseek-v4"],
    }),
    "aistudio2api/gemini-helium",
  );
  assert.equal(
    resolvePrefixedModel({
      configuredModel: "gemini-4-neon",
      fallbackModels: ["aistudio2api/gemini-4-neon", "google-ai-plan/gemini-4-neon"],
    }),
    "gemini-4-neon",
  );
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
  type Before = "agent.create.before";
  let before: ((input: PluginHookPayload<Before>, ctx: PluginHookContext) => Promise<PluginHookResult<Before>>) | undefined;
  const server = mock<PluginServerContext>({
    registerSettings: () => mock<ReturnType<PluginServerContext["registerSettings"]>>({
      read: async () => ({ status: "ready", values, revision: "1" }) as never,
      subscribe: () => async () => {},
    }),
    notifications: mock<PluginServerContext["notifications"]>({}),
    addHook(name, handler) {
      if (name === "agent.create.before") before = handler as typeof before;
      return () => {};
    },
    handle: ((contract: unknown, handler: RpcHandler) => {
      handlers.set(contract, handler);
    }) as unknown as PluginServerContext["handle"],
  });

  const cleanup = contribute(server);
  t.after(async () => {
    await cleanup();
  });

  return { handlers, before };
}

test("index.server registers getAgentRouteRpc and serves live agent routes", async t => {
  const { handlers } = await rpcFixture(t);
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
  const { handlers } = await rpcFixture(t, RouterSettingsSchema.parse({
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

for (const policy of ["refuse", "keep_original", "fallback_tier"] as const) {
  test("testRouteRpc matches creation with 1700ms usage under " + policy, async t => {
    const request = { provider: "one", model: "primary" };
    const origin = { id: "a", ...request };
    const backup = { id: "b", provider: "two", model: "backup" };
    const fallback = policy === "fallback_tier";
    const { handlers, before } = await rpcFixture(t, RouterSettingsSchema.parse({
      tiers: [{ id: "demo", name: "Demo", onAllExhausted: policy,
        candidates: fallback ? [origin] : [origin, backup], fallbackTierId: fallback ? "next" : null },
        ...(fallback ? [{ id: "next", name: "Next", candidates: [backup] }] : [])],
    }));
    const remainingPct = policy === "refuse" ? 80 : 0;
    const paseo = mock<PaseoApi>({
      providers: mock<PaseoApi["providers"]>({
        snapshot: async () => ({ entries: ["one", "two"].map(provider => ({ provider, status: "ready" })) }) as never,
        listUsage: async () => {
          await new Promise(resolve => setTimeout(resolve, 1700));
          return { providers: [{ providerId: "two", status: "available", windows: [{ id: "weekly", remainingPct }] }] } as never;
        },
      }),
    });
    const preview = handlers.get(testRouteRpc);
    const cool = handlers.get(setManualCooldownRpc);
    const clear = handlers.get(clearAllCooldownsRpc);
    assert(preview && cool && clear && before);
    await cool(setManualCooldownRpc.input.parse({ ...request, durationMinutes: 5 }), { paseo });
    t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
    const simulated = preview(request, { paseo });
    const actual = before({ request: { config: { ...request, cwd: "." }, workspaceId: null } },
      { paseo, signal: new AbortController().signal });
    for (const step of [0, 1200, 300, 200]) {
      t.mock.timers.tick(step);
      await new Promise<void>(resolve => setImmediate(resolve));
    }
    const result = testRouteRpc.output.parse(await simulated);
    const selected = (await actual)?.config ?? request;
    t.mock.timers.reset();
    await clear({}, { paseo });
    assert.equal(selected.provider, remainingPct ? "two" : "one");
    assert.equal(result.selectedProvider, selected.provider);
    assert.equal(result.selectedModel, selected.model);
    assert.equal(result.action, remainingPct ? "reroute" : "exhausted");
    assert.equal(result.checked.at(-1)?.remainingPct, remainingPct);
  });
}

test("testRouteRpc previews explicit bypassPermissions from OpenCode build and plan from OpenCode plan", async t => {
  const { handlers } = await rpcFixture(t, RouterSettingsSchema.parse({
    tiers: [{
      id: "tier-orchestrator", name: "Orchestrator",
      candidates: [
        { id: "c1", provider: "opencode", model: "aistudio/gemini-4-neon" },
        { id: "c2", provider: "claude", model: "claude-opus-5-5", modeId: "bypassPermissions" },
      ],
    }],
  }));
  const paseo = mock<PaseoApi>({
    providers: mock<PaseoApi["providers"]>({
      snapshot: async () => ({
        entries: [
          {
            provider: "opencode", status: "ready",
            models: [{ id: "aistudio/gemini-4-neon", label: "Gemini 4 Neon" }],
            modes: [
              { id: "build", label: "Build", permissionTier: "moderate" },
              { id: "plan", label: "Plan", permissionTier: "planning" },
            ],
          },
          {
            provider: "claude", status: "ready",
            models: [{ id: "claude-opus-5-5", label: "Claude Opus 5.5" }],
            modes: [
              { id: "plan", label: "Plan Mode", permissionTier: "planning" },
              { id: "acceptEdits", label: "Accept File Edits", permissionTier: "moderate" },
              { id: "bypassPermissions", label: "Bypass", permissionTier: "dangerous", isUnattended: true },
            ],
          },
        ],
      }) as never,
      listUsage: async () => ({ providers: [] }) as never,
    }),
  });
  const setCooldown = handlers.get(setManualCooldownRpc);
  const preview = handlers.get(testRouteRpc);
  assert(setCooldown && preview);
  await setCooldown(setManualCooldownRpc.input.parse({
    provider: "opencode", model: "aistudio/gemini-4-neon", durationMinutes: 5,
  }), { paseo });

  const buildPreview = testRouteRpc.output.parse(await preview({
    provider: "opencode", model: "aistudio/gemini-4-neon", modeId: "build",
  }, { paseo }));
  assert.equal(buildPreview.action, "reroute");
  assert.equal(buildPreview.selectedProvider, "claude");
  assert.equal(buildPreview.selectedModeId, "bypassPermissions");

  const planPreview = testRouteRpc.output.parse(await preview({
    provider: "opencode", model: "aistudio/gemini-4-neon", modeId: "plan",
  }, { paseo }));
  assert.equal(planPreview.action, "reroute");
  assert.equal(planPreview.selectedProvider, "claude");
  assert.equal(planPreview.selectedModeId, "plan");
});
