import { createHash, randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookEvents, PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import type { RouterSettings } from "../shared/settings";
import { candidateKey } from "../shared/types";
import { buildCatalog } from "./catalog";
import { appendNotice, executeMidflightHandoff, NS, redactSecrets, type RoutingServices } from "./handoff";
export { NS } from "./handoff";
import { computeCooldownExpiry, detectLimitFailure } from "./limit-detector";
import { evaluateRoute } from "./router-engine";

type BeforeCreate = PluginHookRequests["agent.create.before"];
type Turn = PluginHookEvents["agent.turn.after"];
export interface HookServices extends RoutingServices {
  getSettings(): Promise<RouterSettings>;
}

function defaultModel(catalog: Awaited<ReturnType<typeof buildCatalog>>, provider: string) {
  return catalog.find(p => p.id.toLowerCase() === provider.toLowerCase())?.models[0]?.id;
}

function remember<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  cache.set(key, value);
  if (cache.size > 200) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
}

function background(operation: () => Promise<unknown>) {
  void Promise.resolve().then(operation).catch(() => undefined);
}

export function registerHooks(server: Pick<PluginServerContext, "addHook">, services: HookServices) {
  const { getSettings, store, healthProber, usageReader } = services;
  const pending = new Map<string, { prompt: string; expires: number }>();
  const prompts = new Map<string, string>();
  const processing = new Set<string>();
  let disposed = false;
  const expirePending = () => {
    const now = Date.now();
    for (const [k, row] of pending) if (row.expires <= now) pending.delete(k);
  };
  const expiryTimer = setInterval(expirePending, 60_000);
  expiryTimer.unref();

  async function decide(request: BeforeCreate, paseo: PaseoApi) {
    const { config } = request;
    const settings = await getSettings();
    if (!settings.enabled || !settings.preflightEnabled) return;
    const { provider, cwd } = config;
    const catalog = await buildCatalog(paseo, healthProber, { cwd });
    if (!provider) return;
    const model = config.model?.trim() || defaultModel(catalog, provider);
    if (!model) return;
    const decision = await evaluateRoute({
      request: { provider, model, cwd, modeId: config.modeId, thinkingOptionId: config.thinkingOptionId },
      settings, store, healthProber, usageReader, catalog, paseo, cwd,
    });
    return { decision, fromKey: candidateKey(provider, model) };
  }

  async function before(request: BeforeCreate, paseo: PaseoApi, signal: AbortSignal) {
    if (disposed || signal.aborted || request.config.internal) return;
    // Carry an opaque lookup ID, never the prompt itself, in agent metadata.
    let cached: BeforeCreate | undefined;
    if (request.config.systemPrompt?.trim()) {
      const key = randomUUID();
      remember(pending, key, { prompt: request.config.systemPrompt, expires: Date.now() + 60_000 });
      cached = { ...request, metadata: { ...request.metadata, [NS + "pendingId"]: key } };
    }
    if (request.metadata?.[NS + "pinned"] === true) return cached;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Keep evaluation side-effect free: a late resolution must not report a reroute.
      const timeout = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 1500); });
      const result = await Promise.race([decide(request, paseo), timeout]);
      if (disposed || signal.aborted) return;
      if (!result) return cached;
      const { fromKey, decision } = result;
      const { target, action, tier } = decision;
      const details = { fromKey, tierId: tier?.id ?? null, reason: redactSecrets(decision.reason),
        agentId: null, replacementAgentId: null };
      if (action === "exhausted") {
        background(() => store.recordEvent({ ...details, kind: "preflight_exhausted", toKey: null }));
        return cached;
      }
      if (action !== "reroute" || !target) return cached;
      const toKey = candidateKey(target.provider, target.model);
      const config = { ...request.config, provider: target.provider, model: target.model,
        modeId: target.modeId, thinkingOptionId: target.thinkingOptionId };
      if (config.provider !== request.config.provider) {
        delete config.providerOptions;
        delete config.featureValues;
      }
      const metadata = { ...(cached ?? request).metadata, [NS + "routedFrom"]: fromKey, [NS + "routedTo"]: toKey,
        [NS + "visited"]: [fromKey, toKey], [NS + "tierId"]: details.tierId, [NS + "reason"]: details.reason };
      background(() => store.recordEvent({ ...details, kind: "preflight_reroute", toKey }));
      return { ...request, config, metadata };
    } catch {
      return disposed || signal.aborted ? undefined : cached;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async function afterTurn(event: Turn, paseo: PaseoApi) {
    const { agent, outcome, turnId } = event;
    if (disposed || outcome.kind === "canceled") return;
    const settings = await getSettings();
    if (!settings.enabled) return;
    const handle = paseo.agents.ref(agent.id);
    const page = await handle.timeline.refetch({ direction: "tail", limit: 1, wholeTurns: true });
    const entries = turnId !== null
      ? page.entries.filter(e => e.turnId === turnId)
      : page.entries.slice(page.entries.findLastIndex(e => e.item.type === "user_message") + 1);
    const seq = page.entries.reduce((n, e) => Math.max(n, e.seqEnd ?? 0), page.window?.maxSeq ?? 0);
    const turnKey = turnId ?? (seq > 0 ? seq : [
      Math.floor(Date.now() / 10_000),
      createHash("sha256").update(outcome.kind === "failed" ? outcome.error.message : outcome.kind).digest("hex"),
    ]);
    const dedupKey = JSON.stringify([agent.id, turnKey]);
    if (disposed || processing.has(dedupKey) || store.hasHandledTurn(dedupKey)) return;
    processing.add(dedupKey);
    try {
      const now = new Date();
      const failure = detectLimitFailure({ outcome, turnItems: entries.map(e => e.item),
        includeOverload: settings.overloadTriggersFailover, observedAt: now });
      if (!failure) return;
      const snapshot = (await handle.refresh())?.agent;
      const provider = snapshot?.provider ?? agent.provider;
      if (!provider) return;
      const model = snapshot?.model?.trim() || snapshot?.runtimeInfo?.model?.trim()
        || defaultModel(await buildCatalog(paseo, healthProber, { cwd: snapshot?.cwd }), provider);
      if (!model) return;
      const cooldown = await store.setCooldown({ provider, model, now, reason: failure.reason,
        detail: redactSecrets(failure.detail), expiresAt: computeCooldownExpiry(failure, settings, now) });
      await store.recordEvent({ kind: "cooldown_recorded", agentId: agent.id, fromKey: cooldown.key,
        reason: failure.reason, toKey: null, replacementAgentId: null, tierId: null });
      const skipHandoff = disposed || !settings.midflightFailoverEnabled || snapshot?.internal ||
        (agent.parentAgentId && !settings.failoverSubagents) ||
        (agent.background && !settings.failoverBackgroundAgents);
      if (!skipHandoff) {
        const cachedSystemPrompt = prompts.get(agent.id);
        if (cachedSystemPrompt) remember(prompts, agent.id, cachedSystemPrompt);
        const replacement = await executeMidflightHandoff({
          ...services, paseo, agent, settings, provider, model, cachedSystemPrompt,
        });
        if (replacement && cachedSystemPrompt && !disposed) remember(prompts, replacement, cachedSystemPrompt);
      }
      // A thrown create must remain retryable even though its cooldown is already durable.
      await store.markTurnHandled(dedupKey);
    } finally {
      processing.delete(dedupKey);
    }
  }

  const removers = [
    server.addHook("agent.create.before", async ({ request }, { paseo, signal }) => before(request, paseo, signal)),
    server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
      const metadata = agent.metadata;
      const id = metadata[NS + "pendingId"];
      if (typeof id === "string") {
        const row = pending.get(id);
        pending.delete(id);
        if (row && row.expires > Date.now()) remember(prompts, agent.id, row.prompt);
      }
      const fromKey = metadata[NS + "routedFrom"];
      const toKey = metadata[NS + "routedTo"];
      const reason = metadata[NS + "reason"];
      if (typeof fromKey === "string") {
        background(() => appendNotice(paseo, agent.id, {
          fromKey, toKey: typeof toKey === "string" ? toKey : null, tierName: null,
          at: new Date().toISOString(), replacementAgentId: null,
          kind: metadata[NS + "handoffFrom"] ? "midflight_handoff" : "preflight_reroute",
          reason: typeof reason === "string" ? redactSecrets(reason) : "Continued on an available model",
        }));
      }
    }),
    server.addHook("agent.turn.after", async (event, { paseo }) => {
      background(() => afterTurn(event, paseo));
    }),
    server.addHook("agent.archive.after", async ({ agent }) => { prompts.delete(agent.id); }),
  ];
  return () => {
    disposed = true;
    clearInterval(expiryTimer);
    for (const remove of removers) remove();
    prompts.clear();
    pending.clear();
    processing.clear();
  };
}
