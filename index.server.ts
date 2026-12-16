import type { PluginServerContext } from "@getpaseo/plugin/server";
import {
  changesSubscription, clearAllCooldownsRpc, clearCooldownRpc, getAgentRouteRpc, getCatalogRpc, getStateRpc,
  refreshUsageRpc, setManualCooldownRpc, suggestTiersRpc, testRouteRpc,
} from "./shared/rpc";
import { routerSettings } from "./shared/settings";
import { candidateKey } from "./shared/types";
import { readAgentRoute } from "./server/agent-route";
import { buildCatalog } from "./server/catalog";
import { createCooldownStore } from "./server/cooldown-store";
import { pruneHandoffs, redactSecrets } from "./server/handoff";
import { createHealthProber } from "./server/health-probe";
import { createPreflightWarmer, decidePreflight, registerHooks } from "./server/hooks";
import { createRecoveryProber } from "./server/recovery-probe";
import { createRecoveryScheduler } from "./server/recovery-scheduler";
import { evaluateAllTiersHealth, type RouteDecision } from "./server/router-engine";
import { suggestStarterTiers } from "./server/tier-suggester";
import { refreshUsage } from "./server/usage-refresh";
import { createUsageReader } from "./server/usage-reader";

export default function contribute(server: PluginServerContext) {
  const preferences = server.registerSettings(routerSettings);
  const store = createCooldownStore();
  const usageReader = createUsageReader();
  const healthProber = createHealthProber();
  const recoveryProber = createRecoveryProber();
  const services = { store, usageReader, healthProber, recoveryProber };
  const loaded = store.load();
  // Keep plugin startup synchronous. Hooks fail open if state could not be loaded.
  void loaded.catch(() => undefined);
  async function getSettings() {
    const [, state] = await Promise.all([loaded, preferences.read()]);
    if (state.status !== "ready") throw new Error("Invalid HotSwap settings");
    return state.values;
  }
  const hookServices = { ...services, getSettings, notifications: server.notifications,
    systemPrompts: new Map<string, string>() };
  const recovery = createRecoveryScheduler(hookServices);
  void loaded.then(() => recovery.sync()).catch(() => undefined);
  const warm = createPreflightWarmer(hookServices);
  const unregister = registerHooks(server, { ...hookServices, recovery }, warm);
  const listeners = new Set<() => void>();
  const unsubscribe = preferences.subscribe(() => {
    healthProber.invalidate();
    usageReader.invalidate();
    recoveryProber.clearAll();
    recovery.sync();
  });

  server.handle(getCatalogRpc, async ({ refresh }, { paseo }) => {
    warm(paseo);
    recovery.attachPaseo(paseo);
    return {
      providers: await buildCatalog(paseo, healthProber, { forceRefresh: refresh }),
      fetchedAt: new Date().toISOString(),
    };
  });
  server.handle(getAgentRouteRpc, async ({ agentId }, { paseo }) => {
    warm(paseo);
    recovery.attachPaseo(paseo);
    return readAgentRoute(paseo, agentId);
  });
  server.handle(suggestTiersRpc, async ({ refresh, preset }, { paseo }) => {
    warm(paseo);
    recovery.attachPaseo(paseo);
    const providers = await buildCatalog(paseo, healthProber, { forceRefresh: refresh });
    return suggestStarterTiers(providers, preset ?? "tier");
  });
  server.handle(getStateRpc, async ({ refreshHealth }, { paseo }) => {
    warm(paseo);
    recovery.attachPaseo(paseo);
    const settings = await getSettings();
    const catalog = await buildCatalog(paseo, healthProber, { forceRefresh: refreshHealth });
    const tierHealth = await evaluateAllTiersHealth({
      ...services, paseo, settings, catalog, forceRefresh: refreshHealth,
    });
    return {
      tierHealth, enabled: settings.enabled, revision: store.getRevision(),
      cooldowns: store.listActive(), history: store.listHistory(), generatedAt: new Date().toISOString(),
    };
  });
  server.handle(refreshUsageRpc, async ({ tierId, key }, { paseo }) => {
    warm(paseo);
    recovery.attachPaseo(paseo);
    await loaded;
    const settings = await getSettings();
    healthProber.invalidate();
    const catalog = await buildCatalog(paseo, healthProber, { forceRefresh: true });
    return refreshUsage({
      services, paseo, settings, catalog, tierId, key, probeUnsupported: true,
      onRecovered: entry => recovery.markRecovered(entry.provider, entry.model),
    });
  });
  server.handle(clearCooldownRpc, async ({ key }) => {
    await loaded;
    const cleared = await store.clearCooldown(key);
    recovery.clearReset(key);
    if (cleared) await store.recordEvent({
      kind: "cooldown_cleared", fromKey: key, toKey: null, agentId: null, replacementAgentId: null,
      tierId: null, reason: "Manual reset",
    });
    return { cleared };
  });
  server.handle(clearAllCooldownsRpc, async () => {
    await loaded;
    const clearedCount = await store.clearAllCooldowns();
    recovery.clearAllResets();
    if (clearedCount) await store.recordEvent({
      kind: "cooldown_cleared", fromKey: null, toKey: null, agentId: null, replacementAgentId: null,
      tierId: null, reason: "Cleared all cooldowns",
    });
    return { clearedCount };
  });
  server.handle(setManualCooldownRpc, async ({ provider, model, reason, detail, durationMinutes }) => {
    await loaded;
    const { key, expiresAt } = await store.setCooldown({
      provider, model, reason, detail: redactSecrets(detail), expiresAt: new Date(Date.now() + durationMinutes * 60_000),
    });
    await store.recordEvent({
      kind: "cooldown_recorded", fromKey: key, toKey: null, agentId: null, replacementAgentId: null,
      tierId: null, reason,
    });
    return { key, expiresAt };
  });
  server.handle(testRouteRpc, async (request, { paseo }) => {
    warm(paseo);
    recovery.attachPaseo(paseo);
    const result = await decidePreflight(hookServices, paseo, request);
    const decision: RouteDecision = result?.decision ?? {
      action: "keep", tier: null, target: null, reason: "Preflight skipped or timed out", checked: [],
    };
    const selected = decision.target ?? request;
    return {
      action: decision.action, tierId: decision.tier?.id ?? null, tierName: decision.tier?.name ?? null,
      requestedKey: candidateKey(request.provider, request.model),
      selectedProvider: selected.provider, selectedModel: selected.model,
      selectedModeId: selected.modeId ?? null, selectedThinkingOptionId: selected.thinkingOptionId ?? null,
      reason: redactSecrets(decision.reason), checked: decision.checked,
    };
  });
  server.handle(changesSubscription, (_input, { push, signal, paseo }) => {
    if (signal.aborted) return;
    warm(paseo);
    const offChange = store.onChange(revision => { void push({ revision }).catch(() => undefined); });
    const offHandoff = store.onHandoff(handoff => {
      void push({ revision: store.getRevision(), handoff }).catch(() => undefined);
    });
    const disconnect = () => {
      offChange();
      offHandoff();
      listeners.delete(disconnect);
      signal.removeEventListener("abort", disconnect);
    };
    listeners.add(disconnect);
    signal.addEventListener("abort", disconnect, { once: true });
  });
  let minutes = 0;
  const timer = setInterval(() => {
    void loaded.then(() => store.pruneExpired()).catch(() => undefined);
    if (++minutes % 60 === 0) void pruneHandoffs().catch(() => undefined);
  }, 60_000);
  timer.unref();
  void pruneHandoffs().catch(() => undefined);
  return async () => {
    clearInterval(timer);
    recovery.dispose();
    unregister();
    for (const disconnect of listeners) disconnect();
    await unsubscribe();
  };
}
