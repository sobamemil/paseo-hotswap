import { createHash, randomUUID } from "node:crypto";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginHookEvents, PluginHookRequests, PluginServerContext } from "@getpaseo/plugin/server";
import type { RouterSettings } from "../shared/settings";
import { candidateKey, type CandidateHealth, type CatalogProvider } from "../shared/types";
import { resolvePrefixedModel } from "./agent-route";
import { buildCatalog } from "./catalog";
import {
  appendNotice, executeMidflightHandoff, NS, readValidatedFailbackContext, redactSecrets, relayHandoffResultToParent,
  waitForHandoffTarget, type RelayStatus, type RoutingServices,
} from "./handoff";
export { NS } from "./handoff";
import { computeCooldownExpiry, detectLimitFailure } from "./limit-detector";
import {
  evaluateRoute, findModelCooldown, findTierForRequest, sourceModeCeiling, type RouteRequest,
} from "./router-engine";
import type { RecoveryScheduler } from "./recovery-scheduler";

const PREFLIGHT_TIMEOUT_MS = 1500;
const PREFLIGHT_HARD_CAP_MS = 6000;

type BeforeCreate = PluginHookRequests["agent.create.before"];
type Turn = PluginHookEvents["agent.turn.after"];
export interface HookServices extends RoutingServices {
  getSettings(): Promise<RouterSettings>;
  recovery?: RecoveryScheduler;
  systemPrompts?: Map<string, string>;
}

class PreflightRefusal extends Error {}

function resetMessage(checked: CandidateHealth[]) {
  const now = Date.now();
  let earliest = Infinity;
  for (const candidate of checked) {
    const windows = candidate.usageWindows?.filter(window => window.exhausted) ?? [];
    for (const value of [candidate.cooldownExpiresAt, ...windows.map(window => window.resetsAt)]) {
      const time = value ? Date.parse(value) : NaN;
      if (time > now && time < earliest) earliest = time;
    }
  }
  return Number.isFinite(earliest) ? "Earliest reset at " + new Date(earliest).toISOString() : "Reset time unknown";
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

function hasHandoffLineage(metadata: Record<string, unknown>): boolean {
  return [metadata[NS + "handoffFrom"], metadata[NS + "failbackFrom"], metadata[NS + "relayOriginAgentId"]]
    .some(value => typeof value === "string" && value.length > 0);
}

function relayRoute(value: unknown): { provider: string; model: string } | undefined {
  if (typeof value !== "string") return undefined;
  const separator = value.indexOf("::");
  if (separator < 0) return undefined;
  const provider = value.slice(0, separator).trim();
  const model = value.slice(separator + 2).trim();
  return provider && model ? { provider, model } : undefined;
}

function background(operation: () => Promise<unknown>) {
  void Promise.resolve().then(operation).catch(() => undefined);
}

// The SDK normally supplies Paseo only in hook and RPC contexts.
export function createPreflightWarmer({ getSettings, healthProber, usageReader }: HookServices) {
  let started = false;
  return (paseo: PaseoApi, cwd?: string) => {
    if (started) return;
    background(async () => {
      const settings = await getSettings();
      if (started || !settings.enabled || !settings.preflightEnabled) return;
      started = true;
      const catalog = await buildCatalog(paseo, healthProber, { cwd }).catch(() => []);
      // One assessment populates the shared usage snapshot for all providers.
      const first = settings.tiers.flatMap(tier => tier.candidates).find(c => c.enabled);
      if (settings.usePaseoUsageApi && first) {
        await usageReader.assess(paseo, first.provider, first.model, settings.minRemainingPct,
          { timeoutMs: PREFLIGHT_HARD_CAP_MS, catalog,
            providerInfo: catalog.find(entry => entry.id.toLowerCase() === first.provider.toLowerCase()) });
      }
    });
  };
}

// Both callers wait for the same decision. Only the creation hook records events.
export async function decidePreflight(
  { getSettings, store, healthProber, usageReader }: HookServices,
  paseo: PaseoApi, config: Partial<RouteRequest>, canceled: () => boolean = () => false,
) {
  const { provider, cwd } = config;
  if (!provider) return;
  const deadline = Date.now() + PREFLIGHT_HARD_CAP_MS;
  let model: string | undefined;
  let catalog: CatalogProvider[] = [];
  // Until the catalog resolves, the request may name an alias or omit the model.
  const cooling = () => model
    ? findModelCooldown(store, provider, model, catalog)
    : store.listActive().some(row => row.provider.toLowerCase() === provider.toLowerCase());

  const evaluate = async () => {
    const settings = await getSettings();
    if (!settings.enabled || !settings.preflightEnabled) return;
    catalog = await buildCatalog(paseo, healthProber, { cwd });
    model = config.model?.trim() || defaultModel(catalog, provider);
    if (!model) return;
    const routeRequest: RouteRequest = {
      provider, model, cwd, modeId: config.modeId, thinkingOptionId: config.thinkingOptionId,
      ...(config.tierId ? { tierId: config.tierId } : {}),
      ...(config.maxModeRank !== undefined ? { maxModeRank: config.maxModeRank } : {}),
    };
    const decision = await evaluateRoute({
      request: routeRequest,
      settings, store, healthProber, usageReader, catalog, paseo, cwd, applyPreflightRefusal: true,
      // Leave time to handle a reader timeout before the outer deadline.
      usageDeadline: cooling() ? deadline - 100 : undefined,
    });
    return { decision, fromKey: candidateKey(provider, model),
      modeCeiling: sourceModeCeiling(routeRequest, catalog),
      originalTier: findTierForRequest(settings.tiers, provider, model, catalog, {
        modeId: routeRequest.modeId,
        tierId: routeRequest.tierId,
        maxModeRank: routeRequest.maxModeRank,
      }) };
  };

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = Symbol("timeout");
  const timeout = (ms: number) => new Promise<typeof timedOut>(resolve => {
    timer = setTimeout(() => resolve(timedOut), ms);
  });
  try {
    const pending = evaluate();
    let result = await Promise.race([pending, timeout(PREFLIGHT_TIMEOUT_MS)]);
    if (canceled()) return;
    if (result === timedOut && cooling()) {
      const remaining = deadline - Date.now();
      if (remaining <= 0) return;
      result = await Promise.race([pending, timeout(remaining)]);
    }
    if (result !== timedOut && Date.now() < deadline) return result;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function registerHooks(
  server: Pick<PluginServerContext, "addHook"> & { paseo?: PaseoApi },
  services: HookServices, warm = createPreflightWarmer(services),
) {
  if (server.paseo) warm(server.paseo);
  const { getSettings, store, healthProber } = services;
  const pending = new Map<string, { prompt: string; expires: number }>();
  const prompts = services.systemPrompts ?? new Map<string, string>();
  const { recovery } = services;
  const processing = new Set<string>();
  const relaying = new Set<string>();
  let disposed = false;
  const expirePending = () => {
    const now = Date.now();
    for (const [k, row] of pending) if (row.expires <= now) pending.delete(k);
  };
  const expiryTimer = setInterval(expirePending, 60_000);
  expiryTimer.unref();

  async function before(request: BeforeCreate, paseo: PaseoApi, signal: AbortSignal) {
    if (disposed || signal.aborted || request.config.internal || request.metadata?.[NS + "probe"] === true) return;
    // Carry an opaque lookup ID, never the prompt itself, in agent metadata.
    let cached: BeforeCreate | undefined;
    if (request.config.systemPrompt?.trim()) {
      const key = randomUUID();
      remember(pending, key, { prompt: request.config.systemPrompt, expires: Date.now() + 60_000 });
      cached = { ...request, metadata: { ...request.metadata, [NS + "pendingId"]: key } };
    }
    if (request.metadata?.[NS + "pinned"] === true) return cached;
    try {
      const rawTierId = request.metadata?.[NS + "tierId"];
      const explicitTierId = typeof rawTierId === "string" && rawTierId.trim() ? rawTierId.trim() : undefined;
      const result = await decidePreflight(
        services,
        paseo,
        explicitTierId ? { ...request.config, tierId: explicitTierId } : request.config,
        () => disposed || signal.aborted,
      );
      if (disposed || signal.aborted) return;
      if (!result) return cached;
      const { fromKey, decision } = result;
      const { target, action, tier } = decision;
      const details = { fromKey, tierId: tier?.id ?? null, reason: redactSecrets(decision.reason),
        agentId: null, replacementAgentId: null };
      if (action === "exhausted" && tier?.onAllExhausted === "refuse") {
        const origin = result.originalTier;
        const name = origin && origin.id !== tier.id ? origin.name + " → " + tier.name : tier.name;
        const message = "No model available in " + name + ". " + resetMessage(decision.checked) + ".";
        const pendingId = cached?.metadata?.[NS + "pendingId"];
        if (typeof pendingId === "string") pending.delete(pendingId);
        background(() => store.recordEvent({ ...details, kind: "preflight_refused", toKey: null }));
        throw new PreflightRefusal(message);
      }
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
        [NS + "visited"]: [fromKey, toKey], [NS + "tierId"]: result.originalTier?.id ?? details.tierId,
        [NS + "maxModeRank"]: result.modeCeiling, [NS + "routedModeId"]: target.modeId ?? null,
        ...(tier?.name ? { [NS + "tierName"]: tier.name } : {}),
        [NS + "reason"]: details.reason };
      background(() => store.recordEvent({ ...details, kind: "preflight_reroute", toKey }));
      return { ...request, config, metadata };
    } catch (error) {
      if (error instanceof PreflightRefusal) throw error;
      return disposed || signal.aborted ? undefined : cached;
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
      const tryRelay = async (
        status: RelayStatus,
        snap: NonNullable<Awaited<ReturnType<typeof handle.refresh>>>["agent"] | undefined,
        failureMessage?: string,
        resolvedModel?: string,
      ) => {
        if (disposed || !settings.relaySubagentResultToParent || !snap || snap.archivedAt ||
          snap.internal || snap.status === "running" || snap.activeTurn ||
          (snap.pendingPermissions?.length ?? 0) > 0) return;
        const meta = { ...agent.metadata, ...snap.metadata };
        const handoffFrom = meta[NS + "handoffFrom"] ?? meta[NS + "failbackFrom"];
        const handoffTo = meta[NS + "handoffTo"];
        const relayParentId = meta[NS + "relayParentId"];
        const originAgentId = meta[NS + "relayOriginAgentId"];
        if (typeof handoffFrom !== "string" || !handoffFrom) return;
        if ((typeof handoffTo === "string" && handoffTo) || await waitForHandoffTarget(store, agent.id) || disposed) return;
        if (typeof relayParentId !== "string" || !relayParentId) return;
        if (typeof originAgentId !== "string" || !originAgentId) return;
        if (meta[NS + "relayedToParent"] || store.hasRelayedOrigin(originAgentId) || relaying.has(originAgentId)) return;
        const route = relayRoute(meta[NS + "routedTo"]);
        const prov = snap.provider || agent.provider || route?.provider || "unknown";
        const routeModel = route?.provider.toLowerCase() === prov.toLowerCase() ? route.model : undefined;
        const mod = resolvePrefixedModel({
          configuredModel: snap.model,
          runtimeModel: snap.runtimeInfo?.model,
          routedModel: resolvedModel || routeModel,
        }) || "unknown";
        relaying.add(originAgentId);
        try {
          await relayHandoffResultToParent({
            store, paseo, agent, originAgentId, relayParentId,
            provider: prov, model: mod, status, entries, failureMessage,
          });
        } finally {
          relaying.delete(originAgentId);
        }
      };

      if (!failure) {
        if (outcome.kind === "completed" && typeof agent.metadata[NS + "failbackFrom"] === "string" &&
          agent.metadata[NS + "failbackFrom"]) {
          const prov = agent.provider;
          const route = relayRoute(agent.metadata[NS + "routedTo"]);
          const mod = route?.provider.toLowerCase() === prov.toLowerCase() ? route.model : undefined;
          if (prov && mod) recovery?.clearFailbackBounce(prov, mod);
        }
        if (!settings.relaySubagentResultToParent || !hasHandoffLineage(agent.metadata) ||
          (outcome.kind !== "completed" && outcome.kind !== "failed")) return;
        const snapshot = (await handle.refresh())?.agent;
        await tryRelay(
          outcome.kind === "completed" ? "completed" : "failed",
          snapshot,
          outcome.kind === "failed" ? outcome.error.message : undefined,
        );
        return;
      }
      const snapshot = (await handle.refresh())?.agent;
      const provider = snapshot?.provider ?? agent.provider;
      if (!provider) return;
      const mergedMeta = { ...agent.metadata, ...snapshot?.metadata };
      const route = relayRoute(mergedMeta[NS + "routedTo"]);
      const routeModel = route?.provider.toLowerCase() === provider.toLowerCase() ? route.model : undefined;
      const tierModelsForProvider = settings.tiers
        .flatMap(tier => tier.candidates)
        .filter(candidate => candidate.provider.toLowerCase() === provider.toLowerCase())
        .map(candidate => candidate.model);
      const model = resolvePrefixedModel({
        configuredModel: snapshot?.model,
        runtimeModel: snapshot?.runtimeInfo?.model,
        routedModel: routeModel,
        fallbackModels: tierModelsForProvider,
      }) || defaultModel(await buildCatalog(paseo, healthProber, { cwd: snapshot?.cwd }), provider);
      if (!model) return;
      recovery?.cancelPendingFailback(agent.id);
      services.recoveryProber?.invalidate(candidateKey(provider, model));
      let isFailbackBounce = false;
      if (typeof mergedMeta[NS + "failbackFrom"] === "string" && mergedMeta[NS + "failbackFrom"]) {
        const historyPage = await handle.timeline.refetch({ direction: "tail", limit: 2, wholeTurns: true }).catch(() => null);
        const allEntries = historyPage?.entries ?? page.entries;
        const lastUserIndex = allEntries.findLastIndex(entry => entry.item.type === "user_message");
        const priorEntries = lastUserIndex >= 0 ? allEntries.slice(0, lastUserIndex) : allEntries;
        const hasPriorAssistantReply = priorEntries.some(entry =>
          entry.item.type === "assistant_message" &&
          typeof entry.item.text === "string" &&
          entry.item.text.trim().length > 0,
        );
        isFailbackBounce = !hasPriorAssistantReply;
      }
      const baseExpiry = computeCooldownExpiry(failure, settings, now);
      let expiresAt = baseExpiry;
      let resetKnown = failure.resetAt !== null && failure.resetAt > now;
      if (isFailbackBounce) {
        const bounceFloorMs = recovery
          ? recovery.recordFailbackBounce(provider, model, settings, now.getTime())
          : now.getTime() + Math.max(60, settings.defaultRateLimitCooldownMin * 4) * 60_000;
        expiresAt = new Date(Math.max(baseExpiry.getTime(), bounceFloorMs));
        resetKnown = false;
      }
      const cooldown = await store.setCooldown({ provider, model, now, reason: failure.reason,
        resetKnown, detail: redactSecrets(failure.detail), expiresAt, preserveLongerExpiry: true });
      await store.recordEvent({ kind: "cooldown_recorded", agentId: agent.id, fromKey: cooldown.key,
        reason: failure.reason, toKey: null, replacementAgentId: null, tierId: null });
      const skippedByPolicy = !settings.midflightFailoverEnabled ||
        (agent.parentAgentId && !settings.failoverSubagents) ||
        (agent.background && !settings.failoverBackgroundAgents);
      let outcomeMessage: string | undefined;
      if (!disposed && !snapshot?.internal) {
        if (skippedByPolicy) {
          if (hasHandoffLineage({ ...agent.metadata, ...snapshot?.metadata })) outcomeMessage = failure.detail;
        } else {
          const cachedSystemPrompt = prompts.get(agent.id);
          if (cachedSystemPrompt) remember(prompts, agent.id, cachedSystemPrompt);
          const result = await executeMidflightHandoff({
            ...services, paseo, agent, settings, provider, model, cachedSystemPrompt,
          });
          if (result.kind === "handed_off" && cachedSystemPrompt && !disposed) {
            remember(prompts, result.replacementAgentId, cachedSystemPrompt);
          }
          if (result.kind === "exhausted") outcomeMessage = failure.detail || result.reason;
        }
      }
      if (outcomeMessage !== undefined && settings.relaySubagentResultToParent) {
        try {
          const latest = (await handle.refresh())?.agent;
          await tryRelay("exhausted", latest, outcomeMessage, model);
        } catch (error) {
          console.warn("[hotswap] Failed to relay exhausted handoff:", redactSecrets(
            error instanceof Error ? error.message : String(error),
          ));
        }
      }
      // A thrown create must remain retryable even though its cooldown is already durable.
      await store.markTurnHandled(dedupKey);
    } finally {
      processing.delete(dedupKey);
    }
  }

  const removers = [
    server.addHook("agent.create.before", async ({ request }, { paseo, signal }) => {
      warm(paseo, request.config.cwd);
      recovery?.attachPaseo(paseo);
      return before(request, paseo, signal);
    }),
    server.addHook("agent.open.before", async ({ request }, { paseo, signal }) => {
      if (disposed || signal.aborted || request.purpose !== "interactive") return;
      warm(paseo);
      recovery?.attachPaseo(paseo);
      const sourceId = request.metadata[NS + "failbackFrom"];
      if (request.metadata[NS + "pinned"] !== true || typeof sourceId !== "string" || !sourceId) return;
      const context = await readValidatedFailbackContext(
        request.metadata[NS + "failbackContextPath"], services.handoffsDir, sourceId,
      );
      if (!context || disposed || signal.aborted || request.appendSystemPrompt?.includes(context)) return;
      return { ...request, appendSystemPrompt: [...(request.appendSystemPrompt ?? []), context] };
    }),
    server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
      warm(paseo);
      recovery?.attachPaseo(paseo);
      const metadata = agent.metadata;
      if (metadata[NS + "probe"] === true) return;
      const id = metadata[NS + "pendingId"];
      if (typeof id === "string") {
        const row = pending.get(id);
        pending.delete(id);
        if (row && row.expires > Date.now()) remember(prompts, agent.id, row.prompt);
      }
      const fromKey = metadata[NS + "routedFrom"];
      const toKey = metadata[NS + "routedTo"];
      const reason = metadata[NS + "reason"];
      const tierName = metadata[NS + "tierName"];
      if (typeof fromKey === "string" && !metadata[NS + "failbackFrom"]) {
        background(() => appendNotice(paseo, agent.id, {
          fromKey, toKey: typeof toKey === "string" ? toKey : null,
          tierName: typeof tierName === "string" && tierName.trim() ? tierName : null,
          at: new Date().toISOString(), replacementAgentId: null,
          kind: metadata[NS + "handoffFrom"] ? "midflight_handoff" : "preflight_reroute",
          reason: typeof reason === "string" ? redactSecrets(reason) : "Continued on an available model",
        }));
      }
    }),
    server.addHook("agent.turn.after", async (event, { paseo }) => {
      warm(paseo);
      recovery?.attachPaseo(paseo);
      if (event.agent.metadata[NS + "probe"] === true) return;
      if (event.outcome.kind === "canceled") {
        recovery?.cancelPendingFailback(event.agent.id);
        return;
      }
      background(async () => {
        await afterTurn(event, paseo);
        if (!disposed && recovery?.hasPendingFailback(event.agent.id)) {
          await recovery.runPendingFailback(event.agent.id, paseo, event.outcome);
        }
      });
    }),
    server.addHook("agent.archive.after", async ({ agent }) => {
      prompts.delete(agent.id);
      recovery?.cancelPendingFailback(agent.id);
    }),
  ];
  return () => {
    disposed = true;
    clearInterval(expiryTimer);
    for (const remove of removers) remove();
    prompts.clear();
    pending.clear();
    processing.clear();
    relaying.clear();
  };
}
