import type { PaseoAgent, PaseoApi, PaseoWorkspaceAgentCreateOptions } from "@getpaseo/client";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import { PARENT_AGENT_ID_LABEL } from "@getpaseo/protocol/agent-labels";
import type { AgentTimelineItem } from "@getpaseo/protocol/agent-types";
import type { RouterSettings } from "../shared/settings";
import {
  candidateKey, canonicalModelKey, resolveFriendlyDisplay, splitCandidateKey,
  type CatalogProvider, type ModelTier, type RouteCandidate,
} from "../shared/types";
import { resolvePrefixedModel } from "./agent-route";
import { buildCatalog } from "./catalog";
import {
  appendNotice, createAgentWithImageFallback, extractHandoffImages, hasLiveReplacement, NS,
  readValidatedFailbackContext, redactSecrets, safeMetadata, writeFailbackContextFile,
  type RoutingServices,
} from "./handoff";
import { computeCooldownExpiry, type LimitDetection } from "./limit-detector";
import { createRecoveryProber, type RecoveryProber } from "./recovery-probe";
import { refreshUsage } from "./usage-refresh";
import {
  assessCandidateHealth, findCandidateIndexInTier, findTierForRequest, readInheritedModeCeiling,
  requiresTargetMode, resolveTargetMode, resolveTargetThinking, sourceModeCeiling, type RouteRequest,
} from "./router-engine";
import type { UsageResetObservation } from "./usage-reader";

const DEFAULT_RESET_BUFFER_MILLISECONDS = 5_000;
const DEFAULT_MAX_TIMER_CHUNK_MILLISECONDS = 24 * 60 * 60 * 1_000;
const DEFAULT_USAGE_RECHECK_INTERVAL_MILLISECONDS = 4 * 60_000;
const SYSTEM_PROMPT_CACHE_LIMIT = 200;
const MAX_AGENT_PAGES = 25;
const RETRY_DELAYS = [15_000, 30_000, 60_000] as const;
export const AUTO_RESUME_RECENCY_MS = 30 * 60_000;
export const MAX_FAILBACK_AUTO_RESUMES_PER_TURN = 1;
export const MAX_FAILBACK_AUTO_RESUMES_TOTAL = 3;
const MIN_PROBE_RE_COOLDOWN_MS = 60_000;
const MAX_RAPID_PROBE_RETRIES = 3;
const FAILBACK_RESUME_PREFIX = "HotSwap restored the higher-priority model for this session.";
const HANDOFF_CONTINUE_PREFIX = "Continue the interrupted task in this workspace.";
const AWAITING_USER_RE = /(?:\?|？|말씀해\s*주(?:세요|시면)|알려\s*주(?:세요|시면)|확인해\s*주(?:세요|시면)|입력해\s*주(?:세요|시면)|승인해\s*주(?:세요|시면)|let me know|please confirm|would you like|shall i|waiting for your|reply when ready)[.)\]"'”’\s]*$/i;

export type FailbackResumeReason = "interrupted_turn" | "unanswered_prompt" | "pending_todos";
export type FailbackResumeSkipReason = "empty" | "stale" | "completed" | "awaiting_user" | "resume_limit";
export type FailbackResumeDecision =
  | { shouldResume: true; reason: FailbackResumeReason }
  | { shouldResume: false; skipReason: FailbackResumeSkipReason };

export function buildFailbackResumePrompt(reason: FailbackResumeReason): string {
  const detail = reason === "pending_todos"
    ? "There are unfinished items remaining in the task checklist."
    : "The previous turn was interrupted before completion.";
  return [
    FAILBACK_RESUME_PREFIX,
    detail,
    "Review the prior conversation context and existing workspace state, then continue the unfinished work without repeating completed steps.",
    "If the task is already complete or requires user input, report the current status concisely and stop.",
  ].join("\n");
}

function isSyntheticHandoffPrompt(text: string): boolean {
  const trimmed = text.trim();
  return trimmed.startsWith(FAILBACK_RESUME_PREFIX) || trimmed.startsWith(HANDOFF_CONTINUE_PREFIX);
}

function positiveInt(value: unknown): number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : 0;
}

export function evaluateFailbackAutoResume(input: {
  snapshot: PaseoAgent;
  timelineItems: readonly AgentTimelineItem[];
  nowMs: number;
  lastTurnOutcome?: PluginTurnOutcome;
  recencyMs?: number;
}): FailbackResumeDecision {
  const { snapshot, timelineItems, nowMs, lastTurnOutcome, recencyMs = AUTO_RESUME_RECENCY_MS } = input;
  const lastUserIdx = timelineItems.findLastIndex(
    item => item.type === "user_message" && item.text.trim().length > 0,
  );
  if (lastUserIdx < 0) {
    return { shouldResume: false, skipReason: "empty" };
  }
  const lastUserItem = timelineItems[lastUserIdx];
  const lastUserText = lastUserItem.type === "user_message" ? lastUserItem.text : "";

  const metadata = snapshot.metadata ?? {};
  const priorResumes = positiveInt(metadata[NS + "failbackResumes"]);
  const priorTotal = positiveInt(metadata[NS + "failbackResumesTotal"]) || priorResumes;
  const priorUserAt = nonemptyString(metadata[NS + "failbackResumeUserAt"]) ?? null;
  const currentUserAt = snapshot.lastUserMessageAt ?? null;
  const sameTurn = priorUserAt !== null && priorUserAt === currentUserAt;
  if (
    priorTotal >= MAX_FAILBACK_AUTO_RESUMES_TOTAL ||
    (sameTurn && priorResumes >= MAX_FAILBACK_AUTO_RESUMES_PER_TURN) ||
    lastUserText.trim().startsWith(FAILBACK_RESUME_PREFIX) ||
    (priorTotal > 0 && isSyntheticHandoffPrompt(lastUserText))
  ) {
    return { shouldResume: false, skipReason: "resume_limit" };
  }

  const lastActiveMs = [snapshot.updatedAt, snapshot.lastUserMessageAt]
    .map(value => (typeof value === "string" ? Date.parse(value) : Number.NaN))
    .find(Number.isFinite);
  if (lastActiveMs === undefined || nowMs - lastActiveMs > recencyMs) {
    return { shouldResume: false, skipReason: "stale" };
  }

  const tail = timelineItems.slice(lastUserIdx + 1);
  let lastAssistantIdx = -1;
  let lastErrorIdx = -1;
  let lastToolIdx = -1;
  let lastTodoWithPending = false;
  for (let i = 0; i < tail.length; i++) {
    const item = tail[i];
    if (item.type === "assistant_message" && item.text.trim().length > 0) {
      lastAssistantIdx = i;
    } else if (item.type === "error") {
      lastErrorIdx = i;
    } else if (item.type === "tool_call") {
      lastToolIdx = i;
    } else if (item.type === "todo") {
      lastTodoWithPending = item.items.some(task => !task.completed);
    }
  }

  if (
    lastTurnOutcome?.kind === "failed" ||
    snapshot.status === "error" ||
    Boolean(snapshot.lastError) ||
    (lastErrorIdx >= 0 && lastErrorIdx > lastAssistantIdx) ||
    (lastToolIdx >= 0 && lastToolIdx > lastAssistantIdx)
  ) {
    return { shouldResume: true, reason: "interrupted_turn" };
  }
  if (lastAssistantIdx < 0) {
    return { shouldResume: true, reason: "unanswered_prompt" };
  }
  if (lastTodoWithPending) {
    const closing = tail[lastAssistantIdx];
    const closingText = closing?.type === "assistant_message" ? closing.text.trim() : "";
    if (AWAITING_USER_RE.test(closingText)) {
      return { shouldResume: false, skipReason: "awaiting_user" };
    }
    return { shouldResume: true, reason: "pending_todos" };
  }
  return { shouldResume: false, skipReason: "completed" };
}

interface TrackedReset {
  key: string;
  provider: string;
  model: string;
  resetAtMilliseconds: number;
  retryAt?: number;
  retries?: number;
  processing?: boolean;
  recoveryRecorded?: boolean;
  source: "cooldown" | "usage";
}

interface PendingFailbackEntry {
  tierId: string;
  resetKey: string;
}

export interface RecoverySchedulerOptions extends RoutingServices {
  getSettings(): Promise<RouterSettings>;
  recoveryProber?: RecoveryProber;
  systemPrompts?: Map<string, string>;
  now?: () => number;
  bufferMilliseconds?: number;
  maxTimerChunkMilliseconds?: number;
  /** How often cooled-down models are re-checked against live usage. 0 disables it. */
  usageRecheckIntervalMilliseconds?: number;
}

export interface RecoveryScheduler {
  attachPaseo(paseo: PaseoApi): void;
  sync(): void;
  recordUsageReset(observation: UsageResetObservation): void;
  /** A cooldown was cleared early because usage recovered. Queues a failback check. */
  markRecovered(provider: string, model: string): void;
  /** Records an immediate limit failure on a failback chat and returns the escalated backoff expiry (ms). */
  recordFailbackBounce(provider: string, model: string, settings: RouterSettings, nowMs?: number): number;
  /** Clears failback bounce backoff after a restored chat completes a turn normally. */
  clearFailbackBounce(provider: string, model: string): void;
  clearReset(key: string): void;
  clearAllResets(): void;
  runPendingFailback(agentId: string, paseo?: PaseoApi, lastTurnOutcome?: PluginTurnOutcome): Promise<boolean>;
  cancelPendingFailback(agentId: string): void;
  hasPendingFailback(agentId: string): boolean;
  getNextScheduledAt(): number | null;
  tick(): Promise<void>;
  dispose(): void;
}

interface SchedulerRuntimeState {
  paseo: PaseoApi | null;
  disposed: boolean;
  initialUsageScanned: boolean;
  timer: ReturnType<typeof setTimeout> | null;
  scheduledDueMilliseconds: number | null;
  queue: Promise<void>;
  usageRecheckTimer: ReturnType<typeof setInterval> | null;
}

function normalizeCandidateKey(key: string): string {
  return key.trim().toLowerCase();
}

function rememberBoundedPrompt(cache: Map<string, string>, agentId: string, prompt: string): void {
  cache.delete(agentId);
  cache.set(agentId, prompt);
  if (cache.size > SYSTEM_PROMPT_CACHE_LIMIT) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) {
      cache.delete(oldest);
    }
  }
}

function nonemptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

function extractParentAgentId(agent: PaseoAgent): string | null {
  const fromLabels = agent.labels?.[PARENT_AGENT_ID_LABEL];
  if (typeof fromLabels === "string" && fromLabels.trim().length > 0) {
    return fromLabels.trim();
  }
  const fromMetadata = agent.metadata?.[NS + "relayParentId"];
  if (typeof fromMetadata === "string" && fromMetadata.trim().length > 0) {
    return fromMetadata.trim();
  }
  if ("parentAgentId" in agent && typeof agent.parentAgentId === "string" && agent.parentAgentId.trim().length > 0) {
    return agent.parentAgentId.trim();
  }
  return null;
}

function resolveAgentModel(
  agent: PaseoAgent,
  catalog: readonly CatalogProvider[],
  tiers?: readonly ModelTier[],
): string | undefined {
  const routedTo = agent.metadata?.[NS + "routedTo"];
  let routedModel: string | undefined;
  if (typeof routedTo === "string") {
    const parsed = splitCandidateKey(routedTo);
    if (parsed && parsed.provider.toLowerCase() === agent.provider.toLowerCase()) {
      routedModel = parsed.model;
    }
  }
  const catalogEntry = catalog.find(provider => provider.id.toLowerCase() === agent.provider.toLowerCase());
  const tierModels = tiers
    ? tiers.flatMap(tier => tier.candidates)
      .filter(candidate => candidate.provider.toLowerCase() === agent.provider.toLowerCase())
      .map(candidate => candidate.model)
    : [];
  const catalogModels = catalogEntry?.models.map(model => model.id) ?? [];
  const resolved = resolvePrefixedModel({
    configuredModel: agent.model,
    runtimeModel: agent.runtimeInfo?.model,
    routedModel,
    fallbackModels: [...tierModels, ...catalogModels],
  });
  return resolved ?? catalogEntry?.models[0]?.id;
}

function isAgentBusy(agent: PaseoAgent): boolean {
  return (
    agent.status === "running" ||
    agent.status === "initializing" ||
    Boolean(agent.activeTurn) ||
    (agent.pendingPermissions?.length ?? 0) > 0
  );
}

function isModelInFallbackChain(
  allTiers: readonly ModelTier[],
  originTier: ModelTier,
  targetCanonicalKey: string,
  catalog: readonly CatalogProvider[],
): boolean {
  if (originTier.localOnly || originTier.onAllExhausted !== "fallback_tier" || !originTier.fallbackTierId) {
    return false;
  }
  const visited = new Set<string>([originTier.id]);
  const cursor: { currentTier: ModelTier | undefined } = {
    currentTier: allTiers.find(tier => tier.id === originTier.fallbackTierId),
  };
  while (cursor.currentTier && !visited.has(cursor.currentTier.id)) {
    const activeTier = cursor.currentTier;
    visited.add(activeTier.id);
    // Do not carry context out of a local-only fallback tier.
    if (activeTier.localOnly) return false;
    if (activeTier.candidates.some(
      candidate => canonicalModelKey(catalog, candidate.provider, candidate.model) === targetCanonicalKey,
    )) {
      return true;
    }
    if (activeTier.onAllExhausted !== "fallback_tier" || !activeTier.fallbackTierId) {
      return false;
    }
    cursor.currentTier = allTiers.find(tier => tier.id === activeTier.fallbackTierId);
  }
  return false;
}

async function listRecoveryAgents(paseo: PaseoApi, includeBackground: boolean): Promise<PaseoAgent[]> {
  const agents = new Map<string, PaseoAgent>();
  const seen = new Set<string>();
  let cursor: string | undefined;
  for (let count = 0; count < MAX_AGENT_PAGES; count++) {
    const page = await paseo.agents.list({ includeBackground, page: { limit: 200, cursor } });
    for (const { agent } of page.entries) agents.set(agent.id, agent);
    const next = page.pageInfo?.nextCursor;
    if (!next || seen.has(next)) break;
    seen.add(next);
    cursor = next;
  }
  return [...agents.values()];
}

export function createRecoveryScheduler(options: RecoverySchedulerOptions): RecoveryScheduler {
  const {
    store,
    usageReader,
    healthProber,
    notifications,
    getSettings,
    systemPrompts,
    handoffsDir,
  } = options;
  const currentNow = options.now ?? Date.now;
  const recoveryProber = options.recoveryProber ?? createRecoveryProber({ handoffsDir, now: currentNow });
  const bufferMilliseconds = options.bufferMilliseconds ?? DEFAULT_RESET_BUFFER_MILLISECONDS;
  const maxTimerChunkMilliseconds = options.maxTimerChunkMilliseconds ?? DEFAULT_MAX_TIMER_CHUNK_MILLISECONDS;
  const usageRecheckIntervalMilliseconds = options.usageRecheckIntervalMilliseconds ?? DEFAULT_USAGE_RECHECK_INTERVAL_MILLISECONDS;

  const trackedResets = new Map<string, TrackedReset>();
  const pendingFailbacks = new Map<string, PendingFailbackEntry>();
  const inFlightFailbacks = new Set<string>();
  const keyClearGenerations = new Map<string, number>();
  const consecutiveProbeLimits = new Map<string, number>();
  const failbackBounces = new Map<string, number>();
  let clearAllGeneration = 0;
  const runtime: SchedulerRuntimeState = {
    paseo: null,
    disposed: false,
    initialUsageScanned: false,
    timer: null,
    scheduledDueMilliseconds: null,
    queue: Promise.resolve(),
    usageRecheckTimer: null,
  };

  function isActiveResetEntry(entry: TrackedReset): boolean {
    return trackedResets.get(entry.key) === entry;
  }

  function clearScheduledTimer(): void {
    if (runtime.timer !== null) {
      clearTimeout(runtime.timer);
      runtime.timer = null;
    }
    runtime.scheduledDueMilliseconds = null;
  }

  function enqueue(operation: () => Promise<void>): Promise<void> {
    const next = runtime.queue.then(async () => {
      if (!runtime.disposed) {
        await operation();
      }
    });
    runtime.queue = next.then(() => undefined, () => undefined);
    return next;
  }

  function dueTime(entry: TrackedReset): number {
    return entry.retryAt ?? entry.resetAtMilliseconds + bufferMilliseconds;
  }

  function earliestDueMilliseconds(): number | null {
    let earliest: number | null = null;
    for (const tracked of trackedResets.values()) {
      if (tracked.processing) continue;
      const dueAt = dueTime(tracked);
      if (earliest === null || dueAt < earliest) {
        earliest = dueAt;
      }
    }
    return earliest;
  }

  function scheduleNextTimer(): void {
    if (runtime.disposed) {
      clearScheduledTimer();
      return;
    }
    const nextDue = earliestDueMilliseconds();
    if (nextDue === null) {
      clearScheduledTimer();
      return;
    }
    if (runtime.timer !== null && runtime.scheduledDueMilliseconds === nextDue) {
      return;
    }
    clearScheduledTimer();
    const nowMilliseconds = currentNow();
    const remaining = Math.max(0, nextDue - nowMilliseconds);
    const delayMilliseconds = Math.min(maxTimerChunkMilliseconds, remaining);
    runtime.scheduledDueMilliseconds = nextDue;
    const timer = setTimeout(() => {
      runtime.timer = null;
      runtime.scheduledDueMilliseconds = null;
      if (runtime.disposed) {
        return;
      }
      if (currentNow() < nextDue) {
        scheduleNextTimer();
        return;
      }
      void enqueue(processDueRecoveries).catch(() => undefined);
    }, delayMilliseconds);
    timer.unref?.();
    runtime.timer = timer;
  }

  function syncCooldownResets(): void {
    if (runtime.disposed) {
      return;
    }
    const nowMilliseconds = currentNow();
    const activeKnownKeys = new Set<string>();
    for (const entry of store.listActive(new Date(0))) {
      if (!entry.resetKnown) {
        continue;
      }
      const resetAtMilliseconds = Date.parse(entry.expiresAt);
      if (!Number.isFinite(resetAtMilliseconds)) {
        continue;
      }
      const key = "cooldown:" + normalizeCandidateKey(entry.key);
      activeKnownKeys.add(key);
      if (trackedResets.get(key)?.resetAtMilliseconds === resetAtMilliseconds) continue;
      trackedResets.set(key, {
        key,
        provider: entry.provider,
        model: entry.model,
        resetAtMilliseconds,
        source: "cooldown",
      });
    }
    for (const [key, existing] of trackedResets) {
      if (
        existing.source === "cooldown" &&
        !activeKnownKeys.has(key) &&
        nowMilliseconds < existing.resetAtMilliseconds
      ) {
        trackedResets.delete(key);
      }
    }
    scheduleNextTimer();
  }

  function recordUsageReset(observation: UsageResetObservation): void {
    if (runtime.disposed) {
      return;
    }
    const resetAtMilliseconds = Date.parse(observation.resetsAt);
    const nowMilliseconds = currentNow();
    if (!Number.isFinite(resetAtMilliseconds) || resetAtMilliseconds <= nowMilliseconds) {
      return;
    }
    const key = "usage:" + normalizeCandidateKey(candidateKey(observation.provider, observation.model));
    const existing = trackedResets.get(key);
    if (existing && existing.resetAtMilliseconds <= resetAtMilliseconds && existing.resetAtMilliseconds > nowMilliseconds) {
      return;
    }
    trackedResets.set(key, {
      key,
      provider: observation.provider,
      model: observation.model,
      resetAtMilliseconds,
      source: "usage",
    });
    scheduleNextTimer();
  }

  function markRecovered(provider: string, model: string): void {
    if (runtime.disposed) {
      return;
    }
    const normalized = normalizeCandidateKey(candidateKey(provider, model));
    trackedResets.delete("cooldown:" + normalized);
    consecutiveProbeLimits.delete(normalized);
    recoveryProber.invalidate(normalized);
    const key = "usage:" + normalized;
    // Due immediately, so the regular recovery pass verifies and fails back waiting chats.
    trackedResets.set(key, {
      key, provider, model, resetAtMilliseconds: currentNow() - bufferMilliseconds, source: "usage",
    });
    scheduleNextTimer();
  }

  /** Catches early resets and paybacks that never change `expiresAt`. Usage API models only. */
  async function recheckCooldownUsage(): Promise<void> {
    const paseo = runtime.paseo;
    if (runtime.disposed || !paseo || store.listActive().length === 0) {
      return;
    }
    const settings = await getSettings().catch(() => null);
    if (!settings || !settings.enabled || !settings.usePaseoUsageApi) {
      return;
    }
    const catalog = await buildCatalog(paseo, healthProber).catch(() => []);
    await refreshUsage({
      services: { store, usageReader, recoveryProber, healthProber },
      paseo, settings, catalog,
      probeUnsupported: false,
      onlyCoolingDown: true,
      onRecovered: entry => markRecovered(entry.provider, entry.model),
    });
  }

  function startUsageRecheck(): void {
    if (runtime.usageRecheckTimer !== null || usageRecheckIntervalMilliseconds <= 0) {
      return;
    }
    const timer = setInterval(() => {
      void enqueue(recheckCooldownUsage).catch(() => undefined);
    }, usageRecheckIntervalMilliseconds);
    timer.unref?.();
    runtime.usageRecheckTimer = timer;
  }

  function recordFailbackBounce(
    provider: string,
    model: string,
    settings: RouterSettings,
    nowMs = currentNow(),
  ): number {
    const normalized = normalizeCandidateKey(candidateKey(provider, model));
    const bounces = (failbackBounces.get(normalized) ?? 0) + 1;
    failbackBounces.set(normalized, bounces);
    trackedResets.delete("cooldown:" + normalized);
    trackedResets.delete("usage:" + normalized);
    recoveryProber.invalidate(normalized);
    for (const [agentId, pending] of pendingFailbacks) {
      if (pending.resetKey === normalized) pendingFailbacks.delete(agentId);
    }
    scheduleNextTimer();
    const baseMinutes = Math.max(60, settings.defaultRateLimitCooldownMin * 4);
    const maxMinutes = Math.max(baseMinutes, settings.defaultMonthlyCooldownHours * 60);
    const backoffMinutes = Math.min(baseMinutes * (2 ** (bounces - 1)), maxMinutes);
    return nowMs + backoffMinutes * 60_000;
  }

  function clearFailbackBounce(provider: string, model: string): void {
    const normalized = normalizeCandidateKey(candidateKey(provider, model));
    failbackBounces.delete(normalized);
  }

  function clearReset(key: string): void {
    const normalized = normalizeCandidateKey(key);
    keyClearGenerations.set(normalized, (keyClearGenerations.get(normalized) ?? 0) + 1);
    trackedResets.delete("cooldown:" + normalized);
    trackedResets.delete("usage:" + normalized);
    consecutiveProbeLimits.delete(normalized);
    failbackBounces.delete(normalized);
    recoveryProber.invalidate(normalized);
    for (const [agentId, pending] of pendingFailbacks) {
      if (pending.resetKey === normalized) pendingFailbacks.delete(agentId);
    }
    scheduleNextTimer();
  }

  function clearAllResets(): void {
    clearAllGeneration++;
    trackedResets.clear();
    pendingFailbacks.clear();
    consecutiveProbeLimits.clear();
    failbackBounces.clear();
    recoveryProber.clearAll();
    clearScheduledTimer();
  }

  async function recordProbeLimitCooldown(params: {
    canonicalKey: string;
    provider: string;
    model: string;
    tierId: string | null;
    detection: LimitDetection;
    settings: RouterSettings;
    nowMs: number;
  }): Promise<void> {
    const { canonicalKey, provider, model, tierId, detection, settings, nowMs } = params;
    const normalizedCanonical = normalizeCandidateKey(canonicalKey);
    const failures = (consecutiveProbeLimits.get(normalizedCanonical) ?? 0) + 1;
    consecutiveProbeLimits.set(normalizedCanonical, failures);
    const observedAt = new Date(nowMs);
    const baseExpiryMs = computeCooldownExpiry(detection, settings, observedAt).getTime();
    const backoffFloorMs = failures === 1
      ? nowMs + MIN_PROBE_RE_COOLDOWN_MS
      : failures === 2
        ? nowMs + 5 * 60_000
        : nowMs + Math.min(settings.defaultRateLimitCooldownMin * (2 ** (failures - 3)), 60) * 60_000;
    const expiresAtMs = Math.max(baseExpiryMs, backoffFloorMs);
    const explicitResetMs = detection.resetAt && detection.resetAt.getTime() > nowMs
      ? detection.resetAt.getTime()
      : null;
    // Stop auto-probing a pool that repeatedly returns short resets and still fails.
    const resetKnown = explicitResetMs !== null && (failures <= MAX_RAPID_PROBE_RETRIES || explicitResetMs >= backoffFloorMs);
    const cooldown = await store.setCooldown({
      provider,
      model,
      reason: detection.reason,
      detail: redactSecrets(detection.detail),
      now: observedAt,
      expiresAt: new Date(expiresAtMs),
      resetKnown,
      preserveLongerExpiry: true,
    });
    await store.recordEvent({
      kind: "cooldown_recorded",
      tierId,
      fromKey: cooldown.key,
      toKey: null,
      agentId: null,
      replacementAgentId: null,
      reason: detection.reason,
    });
  }

  async function scanInitialUsageResets(paseo: PaseoApi): Promise<void> {
    if (runtime.disposed || typeof paseo.providers?.listUsage !== "function") {
      return;
    }
    const settings = await getSettings().catch(() => null);
    if (!settings || !settings.enabled || !settings.usePaseoUsageApi) {
      return;
    }
    const catalog = await buildCatalog(paseo, healthProber).catch(() => []);
    const seen = new Set<string>();
    for (const tier of settings.tiers) {
      for (const candidate of tier.candidates) {
        if (runtime.disposed) return;
        if (!candidate.enabled) {
          continue;
        }
        const key = normalizeCandidateKey(candidateKey(candidate.provider, candidate.model));
        if (seen.has(key)) {
          continue;
        }
        seen.add(key);
        await usageReader.assess(paseo, candidate.provider, candidate.model, settings.minRemainingPct, {
          catalog,
          providerInfo: catalog.find(entry => entry.id.toLowerCase() === candidate.provider.toLowerCase()),
        }).catch(() => null);
      }
    }
  }

  async function isSupersededByActiveAgent(paseo: PaseoApi, agent: PaseoAgent): Promise<boolean> {
    const metadata = agent.metadata ?? {};
    const metadataTarget = nonemptyString(metadata[NS + "handoffTo"]);
    const handoffToId = store.getHandoffTarget(agent.id) ?? metadataTarget;
    if (!handoffToId) {
      return false;
    }
    return hasLiveReplacement(paseo, handoffToId);
  }

  async function selectFailbackCandidate(params: {
    paseo: PaseoApi;
    settings: RouterSettings;
    catalog: readonly CatalogProvider[];
    tier: ModelTier;
    snapshot: PaseoAgent;
    currentProvider: string;
    currentModel: string;
    maxCandidateIndex: number;
  }): Promise<{
    candidate: RouteCandidate;
    modeId: string | undefined;
    modeCeiling: number;
    thinkingOptionId: string | undefined;
  } | null> {
    const { paseo, settings, catalog, tier, snapshot, currentProvider, currentModel, maxCandidateIndex } = params;
    const inheritedModeCeiling = readInheritedModeCeiling(
      snapshot.metadata, { provider: currentProvider, modeId: snapshot.currentModeId ?? undefined }, catalog,
    );
    const request: RouteRequest = {
      provider: currentProvider,
      model: currentModel,
      modeId: snapshot.currentModeId ?? undefined,
      thinkingOptionId: snapshot.thinkingOptionId ?? undefined,
      cwd: snapshot.cwd,
      tierId: tier.id,
      ...(inheritedModeCeiling !== undefined ? { maxModeRank: inheritedModeCeiling } : {}),
    };
    const nextModeCeiling = sourceModeCeiling(request, catalog);
    const upperBound = Math.min(maxCandidateIndex, tier.candidates.length);
    for (let index = 0; index < upperBound; index++) {
      const candidate = tier.candidates[index];
      if (!candidate.enabled) {
        continue;
      }
      const modeId = resolveTargetMode(request, candidate, catalog);
      const targetProvider = catalog.find(provider => provider.id.toLowerCase() === candidate.provider.toLowerCase());
      if (!modeId && requiresTargetMode(request, targetProvider, catalog)) {
        continue;
      }
      const health = await assessCandidateHealth({
        settings,
        catalog,
        store,
        usageReader,
        healthProber,
        paseo,
        cwd: snapshot.cwd,
        forceRefresh: true,
      }, candidate);
      if (health.status !== "healthy") {
        continue;
      }
      if (health.remainingPct === null) {
        const probeOutcome = await recoveryProber.probe({
          paseo,
          settings,
          catalog,
          provider: candidate.provider,
          model: candidate.model,
        });
        const canonical = normalizeCandidateKey(canonicalModelKey(catalog, candidate.provider, candidate.model));
        if (probeOutcome.kind === "limited") {
          await recordProbeLimitCooldown({
            canonicalKey: canonical,
            provider: candidate.provider,
            model: candidate.model,
            tierId: tier.id,
            detection: probeOutcome.detection,
            settings,
            nowMs: currentNow(),
          }).catch(() => undefined);
          continue;
        }
        if (probeOutcome.kind !== "healthy") {
          continue;
        }
        consecutiveProbeLimits.delete(canonical);
      }
      return {
        candidate,
        modeId,
        modeCeiling: nextModeCeiling,
        thinkingOptionId: resolveTargetThinking(request, candidate, catalog),
      };
    }
    return null;
  }

  async function performAgentFailback(
    paseo: PaseoApi,
    settings: RouterSettings,
    catalog: readonly CatalogProvider[],
    tier: ModelTier,
    agentId: string,
    resetKey: string,
    isStillValid?: () => boolean,
    lastTurnOutcome?: PluginTurnOutcome,
  ): Promise<boolean> {
    if (runtime.disposed || inFlightFailbacks.has(agentId) || (isStillValid && !isStillValid())) {
      return false;
    }
    inFlightFailbacks.add(agentId);
    const unclaimedPaths: string[] = [];
    try {
      const source = paseo.agents.ref(agentId);
      const snapshot = (await source.refresh().catch(() => null))?.agent;
      if (!snapshot || snapshot.archivedAt || snapshot.internal || snapshot.status === "closed" || snapshot.metadata?.[NS + "probe"] === true) {
        return false;
      }
      if (isStillValid && !isStillValid()) {
        return false;
      }
      if (Boolean(snapshot.background) && !settings.failoverBackgroundAgents) {
        return false;
      }
      const parentAgentId = extractParentAgentId(snapshot);
      if (parentAgentId && !settings.failoverSubagents) {
        return false;
      }
      if (await isSupersededByActiveAgent(paseo, snapshot)) {
        return false;
      }
      if (isStillValid && !isStillValid()) {
        return false;
      }
      if (isAgentBusy(snapshot)) {
        pendingFailbacks.set(agentId, { tierId: tier.id, resetKey });
        return false;
      }
      const currentProvider = snapshot.provider;
      if (!currentProvider) {
        return false;
      }
      const currentModel = resolveAgentModel(snapshot, catalog, settings.tiers);
      if (!currentModel) {
        return false;
      }
      const currentCanonical = canonicalModelKey(catalog, currentProvider, currentModel);
      const inheritedModeCeiling = readInheritedModeCeiling(
        snapshot.metadata, { provider: currentProvider, modeId: snapshot.currentModeId ?? undefined }, catalog,
      );
      const directIndex = findCandidateIndexInTier(tier, currentProvider, currentModel, catalog, {
        modeId: snapshot.currentModeId ?? undefined,
        maxModeRank: inheritedModeCeiling,
      });
      const effectiveIndex = directIndex >= 0
        ? directIndex
        : (snapshot.metadata?.[NS + "tierId"] === tier.id &&
            isModelInFallbackChain(settings.tiers, tier, currentCanonical, catalog)
          ? tier.candidates.length
          : -1);
      if (effectiveIndex <= 0) {
        return false;
      }
      const selected = await selectFailbackCandidate({
        paseo,
        settings,
        catalog,
        tier,
        snapshot,
        currentProvider,
        currentModel,
        maxCandidateIndex: effectiveIndex,
      });
      if (!selected) {
        return false;
      }
      const timelinePage = await source.timeline.refetch({
        direction: "tail",
        limit: 120,
        projection: "projected",
      }).catch(() => null);
      if (!timelinePage || timelinePage.error) {
        return false;
      }
      const timelineItems = timelinePage.entries.map(entry => entry.item);
      const priorSource = nonemptyString(snapshot.metadata?.[NS + "failbackFrom"]);
      const inherited = priorSource
        ? await readValidatedFailbackContext(snapshot.metadata?.[NS + "failbackContextPath"], handoffsDir, priorSource)
        : null;
      const written = await writeFailbackContextFile(agentId, timelineItems, handoffsDir, inherited);
      unclaimedPaths.push(written.contextPath);
      if (written.overflowPath) {
        unclaimedPaths.push(written.overflowPath);
      }
      const latest = (await source.refresh().catch(() => null))?.agent;
      if (runtime.disposed || !latest || latest.archivedAt || latest.internal || latest.status === "closed" ||
        latest.currentModeId !== snapshot.currentModeId || latest.provider !== currentProvider ||
        resolveAgentModel(latest, catalog, settings.tiers) !== currentModel || latest.workspaceId !== snapshot.workspaceId ||
        latest.cwd !== snapshot.cwd || latest.background !== snapshot.background ||
        extractParentAgentId(latest) !== parentAgentId) {
        return false;
      }
      if (isStillValid && !isStillValid()) {
        return false;
      }
      if (isAgentBusy(latest) || latest.lastUserMessageAt !== snapshot.lastUserMessageAt) {
        if (isAgentBusy(latest)) {
          pendingFailbacks.set(agentId, { tierId: tier.id, resetKey });
        }
        return false;
      }
      if (await isSupersededByActiveAgent(paseo, latest)) {
        return false;
      }
      const fromKey = candidateKey(currentProvider, currentModel);
      const toKey = candidateKey(selected.candidate.provider, selected.candidate.model);
      const cachedSystemPrompt = systemPrompts?.get(agentId);
      const latestMetadata = latest.metadata ?? {};
      const relayOriginAgentId = typeof latestMetadata[NS + "relayOriginAgentId"] === "string" && latestMetadata[NS + "relayOriginAgentId"]
        ? latestMetadata[NS + "relayOriginAgentId"]
        : undefined;
      const relayParentId = typeof latestMetadata[NS + "relayParentId"] === "string" && latestMetadata[NS + "relayParentId"]
        ? latestMetadata[NS + "relayParentId"]
        : undefined;
      const resumeDecision = evaluateFailbackAutoResume({
        snapshot: latest,
        timelineItems,
        nowMs: currentNow(),
        lastTurnOutcome,
      });
      const images = resumeDecision.shouldResume
        ? await extractHandoffImages(timelineItems, { allowedDirs: options.allowedImageDirs })
        : [];
      const priorResumes = positiveInt(latestMetadata[NS + "failbackResumes"]);
      const priorTotal = positiveInt(latestMetadata[NS + "failbackResumesTotal"]) || priorResumes;
      const priorUserAt = nonemptyString(latestMetadata[NS + "failbackResumeUserAt"]) ?? null;
      const currentUserAt = latest.lastUserMessageAt ?? null;
      const sameResumeTurn = priorUserAt !== null && priorUserAt === currentUserAt;
      const nextResumes = resumeDecision.shouldResume ? (sameResumeTurn ? priorResumes + 1 : 1) : priorResumes;
      const nextTotal = resumeDecision.shouldResume ? priorTotal + 1 : priorTotal;
      const createOptions: PaseoWorkspaceAgentCreateOptions = {
        config: {
          provider: selected.candidate.provider + "/" + selected.candidate.model,
          ...(selected.modeId ? { modeId: selected.modeId } : {}),
          ...(selected.thinkingOptionId ? { thinkingOptionId: selected.thinkingOptionId } : {}),
          ...(cachedSystemPrompt ? { systemPrompt: cachedSystemPrompt } : {}),
        },
        ...(latest.title ? { title: latest.title } : {}),
        ...(parentAgentId ? { parent: parentAgentId } : {}),
        ...(latest.background !== undefined ? { background: latest.background } : {}),
        ...(resumeDecision.shouldResume ? { prompt: buildFailbackResumePrompt(resumeDecision.reason) } : {}),
        ...(images.length ? { images } : {}),
        metadata: {
          ...safeMetadata(latestMetadata),
          [NS + "pinned"]: true,
          [NS + "failbackFrom"]: agentId,
          [NS + "failbackContextPath"]: written.contextPath,
          [NS + "tierId"]: tier.id,
          [NS + "routedFrom"]: fromKey,
          [NS + "routedTo"]: toKey,
          [NS + "maxModeRank"]: selected.modeCeiling,
          [NS + "routedModeId"]: selected.modeId ?? null,
          ...(nextTotal > 0 ? { [NS + "failbackResumesTotal"]: nextTotal } : {}),
          ...(resumeDecision.shouldResume ? {
            [NS + "failbackResumes"]: nextResumes,
            [NS + "failbackResumeUserAt"]: currentUserAt,
            [NS + "failbackAutoResumed"]: true,
          } : {}),
          ...(relayOriginAgentId ? { [NS + "relayOriginAgentId"]: relayOriginAgentId } : {}),
          ...(relayParentId ? { [NS + "relayParentId"]: relayParentId } : {}),
        },
      };
      const freshSettings = await getSettings();
      if (runtime.disposed || (isStillValid && !isStillValid()) ||
        !freshSettings.enabled || !freshSettings.autoFailbackEnabled ||
        (latest.background && !freshSettings.failoverBackgroundAgents) ||
        (parentAgentId && !freshSettings.failoverSubagents) ||
        JSON.stringify(freshSettings.tiers.find(item => item.id === tier.id)) !== JSON.stringify(tier) ||
        store.isCoolingDown(selected.candidate.provider, selected.candidate.model)) return false;
      const created = await createAgentWithImageFallback(paseo, latest.workspaceId, latest.cwd, createOptions);
      unclaimedPaths.length = 0;
      const restoredAgentId = created.id;
      if (cachedSystemPrompt && systemPrompts) {
        rememberBoundedPrompt(systemPrompts, restoredAgentId, cachedSystemPrompt);
      }
      store.recordHandoffTarget(agentId, restoredAgentId, {
        lastUserMessageAt: latest.lastUserMessageAt ?? null,
        fromKey,
      });
      const reason = "Restored higher-priority model";
      const noticeAt = new Date(currentNow()).toISOString();
      const fromDisplay = resolveFriendlyDisplay(catalog, currentProvider, currentModel);
      const toDisplay = resolveFriendlyDisplay(catalog, selected.candidate.provider, selected.candidate.model);
      await Promise.allSettled([
        Promise.resolve().then(() => source.setMetadata?.({ [NS + "handoffTo"]: restoredAgentId })).catch(() => undefined),
        store.recordEvent({
          kind: "priority_failback",
          tierId: tier.id,
          fromKey,
          toKey,
          agentId,
          replacementAgentId: restoredAgentId,
          reason,
        }),
        appendNotice(paseo, agentId, {
          kind: "priority_failback",
          fromKey,
          toKey,
          tierName: tier.name,
          reason,
          replacementAgentId: restoredAgentId,
          at: noticeAt,
        }),
        appendNotice(paseo, restoredAgentId, {
          kind: "priority_failback",
          fromKey,
          toKey,
          tierName: tier.name,
          reason,
          replacementAgentId: null,
          at: noticeAt,
        }),
        Promise.resolve().then(() => notifications.send({
          title: "HotSwap restored priority model",
          body: fromDisplay.combined + " → " + toDisplay.combined,
          open: { type: "agent", agentId: restoredAgentId },
        })),
      ]);
      store.emitHandoff({
        kind: "priority_failback",
        sourceAgentId: agentId,
        replacementAgentId: restoredAgentId,
        workspaceId: latest.workspaceId ?? null,
        autoResumed: resumeDecision.shouldResume,
      });
      return true;
    } finally {
      inFlightFailbacks.delete(agentId);
      if (unclaimedPaths.length > 0) {
        const { unlink } = await import("node:fs/promises");
        await Promise.allSettled(unclaimedPaths.map(filePath => unlink(filePath)));
      }
    }
  }

  async function processDueRecoveries(): Promise<void> {
    if (runtime.disposed) {
      return;
    }
    const paseo = runtime.paseo;
    if (!paseo) {
      return;
    }
    const nowMilliseconds = currentNow();
    const dueEntries: TrackedReset[] = [];
    for (const entry of trackedResets.values()) {
      if (!entry.processing && dueTime(entry) <= nowMilliseconds) {
        entry.processing = true;
        dueEntries.push(entry);
      }
    }
    if (dueEntries.length === 0) {
      scheduleNextTimer();
      return;
    }
    const unverified = new Set<TrackedReset>();
    const completedEntries = new Set<TrackedReset>();
    let verifiedAndListed = false;
    try {
      await store.pruneExpired(new Date(nowMilliseconds));
      usageReader.invalidate();
      healthProber.invalidate();
      const settings = await getSettings();
      if (runtime.disposed || !settings.enabled) {
        verifiedAndListed = true;
        return;
      }
      const catalog = await buildCatalog(paseo, healthProber, { forceRefresh: true });

      interface RecoveryRecord {
        canonicalKey: string;
        provider: string;
        model: string;
        tierId: string | null;
        toKey: string;
        needsLiveProbe: boolean;
        entries: TrackedReset[];
        tierIndices: Array<{ tierId: string; index: number }>;
      }
      const recoveries = new Map<string, RecoveryRecord>();
      for (const due of dueEntries) {
        if (runtime.disposed || !isActiveResetEntry(due)) {
          continue;
        }
        const dueCanonical = canonicalModelKey(catalog, due.provider, due.model);
        let matchedAnyTier = false;
        let healthyCandidateKey: string | null = null;
        let healthyProvider = due.provider;
        let healthyModel = due.model;
        let firstHealthyTierId: string | null = null;
        let sawVerifiedQuota = false;
        const tierIndices: Array<{ tierId: string; index: number }> = [];

        for (const tier of settings.tiers) {
          for (let index = 0; index < tier.candidates.length; index++) {
            const candidate = tier.candidates[index];
            if (canonicalModelKey(catalog, candidate.provider, candidate.model) !== dueCanonical) {
              continue;
            }
            matchedAnyTier = true;
            const health = await assessCandidateHealth({
              settings,
              catalog,
              store,
              usageReader,
              healthProber,
              paseo,
              forceRefresh: true,
            }, candidate);
            if (health.unverified || (due.source === "usage" && health.status === "healthy" && health.remainingPct === null)) {
              unverified.add(due);
              continue;
            }
            if (health.status !== "healthy") continue;
            if (health.remainingPct !== null) {
              sawVerifiedQuota = true;
            }
            if (!healthyCandidateKey) {
              healthyCandidateKey = candidateKey(candidate.provider, candidate.model);
              healthyProvider = candidate.provider;
              healthyModel = candidate.model;
              firstHealthyTierId = tier.id;
            }
            tierIndices.push({ tierId: tier.id, index });
          }
        }

        if (!matchedAnyTier) {
          const fallbackProbe: RouteCandidate = {
            id: "recovered-probe",
            provider: due.provider,
            model: due.model,
            enabled: true,
          };
          const health = await assessCandidateHealth({
            settings,
            catalog,
            store,
            usageReader,
            healthProber,
            paseo,
            forceRefresh: true,
          }, fallbackProbe);
          if (health.unverified || (due.source === "usage" && health.status === "healthy" && health.remainingPct === null)) {
            unverified.add(due);
          } else if (health.status === "healthy") {
            if (health.remainingPct !== null) {
              sawVerifiedQuota = true;
            }
            healthyCandidateKey = candidateKey(due.provider, due.model);
          }
        }

        if (healthyCandidateKey && isActiveResetEntry(due)) {
          unverified.delete(due);
          const existing = recoveries.get(dueCanonical);
          if (existing) {
            existing.entries.push(due);
            existing.tierIndices.push(...tierIndices);
            if (sawVerifiedQuota) existing.needsLiveProbe = false;
          } else {
            recoveries.set(dueCanonical, {
              canonicalKey: dueCanonical,
              provider: healthyProvider,
              model: healthyModel,
              tierId: firstHealthyTierId,
              toKey: healthyCandidateKey,
              needsLiveProbe: !sawVerifiedQuota,
              entries: [due],
              tierIndices,
            });
          }
        }
      }

      const activeTierMinRecoveries = () => {
        const result = new Map<string, { index: number; entries: TrackedReset[] }>();
        for (const recovery of recoveries.values()) {
          const activeEntries = recovery.entries.filter(isActiveResetEntry);
          if (activeEntries.length === 0) continue;
          for (const { tierId, index } of recovery.tierIndices) {
            const prior = result.get(tierId);
            if (!prior || index < prior.index) {
              result.set(tierId, { index, entries: [...activeEntries] });
            } else if (index === prior.index) {
              prior.entries.push(...activeEntries);
            }
          }
        }
        return result;
      };

      const hasWaitingCandidateAgent = async (recovery: RecoveryRecord, listed: readonly PaseoAgent[]): Promise<boolean> => {
        if (!settings.autoFailbackEnabled || recovery.tierIndices.length === 0) return false;
        const tierMin = new Map<string, number>();
        for (const { tierId, index } of recovery.tierIndices) {
          const prev = tierMin.get(tierId);
          if (prev === undefined || index < prev) tierMin.set(tierId, index);
        }
        for (const candidate of listed) {
          if (candidate.archivedAt || candidate.internal || candidate.status === "closed") continue;
          if (candidate.metadata?.[NS + "probe"] === true) continue;
          if (Boolean(candidate.background) && !settings.failoverBackgroundAgents) continue;
          if (extractParentAgentId(candidate) && !settings.failoverSubagents) continue;
          if (!candidate.provider) continue;
          const model = resolveAgentModel(candidate, catalog, settings.tiers);
          if (!model) continue;
          const currentCanonical = canonicalModelKey(catalog, candidate.provider, model);
          const meta = candidate.metadata ?? {};
          const explicitTierId = nonemptyString(meta[NS + "tierId"]);
          const inheritedModeCeiling = readInheritedModeCeiling(
            meta, { provider: candidate.provider, modeId: candidate.currentModeId ?? undefined }, catalog,
          );
          const inferredTierId = explicitTierId ?? findTierForRequest(
            settings.tiers, candidate.provider, model, catalog, {
              modeId: candidate.currentModeId ?? undefined,
              maxModeRank: inheritedModeCeiling,
            },
          )?.id;
          for (const [tierId, recoveredIndex] of tierMin) {
            if (inferredTierId && inferredTierId !== tierId) continue;
            const tier = settings.tiers.find(item => item.id === tierId);
            if (!tier) continue;
            const directIndex = findCandidateIndexInTier(tier, candidate.provider, model, catalog, {
              modeId: candidate.currentModeId ?? undefined,
              maxModeRank: inheritedModeCeiling,
            });
            const currentIndex = directIndex >= 0
              ? directIndex
              : (explicitTierId === tier.id && isModelInFallbackChain(settings.tiers, tier, currentCanonical, catalog)
                ? tier.candidates.length
                : -1);
            if (currentIndex <= recoveredIndex) continue;
            if (!explicitTierId && !["routedFrom", "handoffFrom", "failbackFrom"].some(
              field => nonemptyString(meta[NS + field]),
            )) continue;
            if (await isSupersededByActiveAgent(paseo, candidate)) break;
            return true;
          }
        }
        return false;
      };

      // Read every page before emitting events so a retry cannot duplicate a partial scan.
      let agents: PaseoAgent[] = [];
      if (settings.autoFailbackEnabled && activeTierMinRecoveries().size > 0) {
        try {
          agents = await listRecoveryAgents(paseo, settings.failoverBackgroundAgents);
        } catch {
          return;
        }
      }
      if (runtime.disposed) return;

      // Models without Paseo Usage API telemetry must pass a live ping probe before failback.
      for (const [canonicalKey, recovery] of [...recoveries.entries()]) {
        if (runtime.disposed) return;
        if (!recovery.needsLiveProbe) continue;
        const activeEntries = recovery.entries.filter(isActiveResetEntry);
        if (activeEntries.length === 0) {
          recoveries.delete(canonicalKey);
          continue;
        }
        if (!(await hasWaitingCandidateAgent(recovery, agents))) {
          // Do not burn a live probe or emit an unconfirmed recovery when no chat is waiting.
          recoveries.delete(canonicalKey);
          for (const entry of activeEntries) completedEntries.add(entry);
          continue;
        }
        const probeOutcome = await recoveryProber.probe({
          paseo,
          settings,
          catalog,
          provider: recovery.provider,
          model: recovery.model,
          forceRefresh: true,
        });
        if (runtime.disposed) return;
        const stillActive = recovery.entries.filter(isActiveResetEntry);
        if (stillActive.length === 0) {
          recoveries.delete(canonicalKey);
          continue;
        }
        if (probeOutcome.kind === "healthy") {
          consecutiveProbeLimits.delete(normalizeCandidateKey(canonicalKey));
          continue;
        }
        recoveries.delete(canonicalKey);
        if (probeOutcome.kind === "limited") {
          await recordProbeLimitCooldown({
            canonicalKey,
            provider: recovery.provider,
            model: recovery.model,
            tierId: recovery.tierId,
            detection: probeOutcome.detection,
            settings,
            nowMs: currentNow(),
          }).catch(() => undefined);
          for (const entry of stillActive) completedEntries.add(entry);
        } else if (probeOutcome.retryable) {
          for (const entry of stillActive) unverified.add(entry);
        } else {
          for (const entry of stillActive) completedEntries.add(entry);
        }
      }
      if (runtime.disposed) return;

      for (const recovery of recoveries.values()) {
        if (runtime.disposed) return;
        const activeEntries = recovery.entries.filter(isActiveResetEntry);
        if (activeEntries.length === 0) continue;
        if (!recovery.entries.some(entry => entry.recoveryRecorded)) {
          try {
            await store.recordEvent({
              kind: "quota_recovered",
              tierId: recovery.tierId,
              fromKey: null,
              toKey: recovery.toKey,
              agentId: null,
              replacementAgentId: null,
              reason: "Quota reset confirmed",
            });
          } catch {
            return;
          }
        }
        for (const entry of recovery.entries) {
          entry.recoveryRecorded = true;
          if (!settings.autoFailbackEnabled || recovery.tierIndices.length === 0) {
            completedEntries.add(entry);
          }
        }
      }
      if (runtime.disposed) return;
      verifiedAndListed = true;

      for (const listedAgent of agents) {
        if (runtime.disposed) break;
        if (activeTierMinRecoveries().size === 0) break;
        if (listedAgent.archivedAt || listedAgent.internal || listedAgent.metadata?.[NS + "probe"] === true || inFlightFailbacks.has(listedAgent.id)) {
          continue;
        }
        const snapshot = (await paseo.agents.ref(listedAgent.id).refresh().catch(() => null))?.agent ?? listedAgent;
        if (snapshot.archivedAt || snapshot.internal || snapshot.status === "closed" || snapshot.metadata?.[NS + "probe"] === true) {
          continue;
        }
        if (Boolean(snapshot.background) && !settings.failoverBackgroundAgents) {
          continue;
        }
        const parentAgentId = extractParentAgentId(snapshot);
        if (parentAgentId && !settings.failoverSubagents) {
          continue;
        }
        if (await isSupersededByActiveAgent(paseo, snapshot)) {
          continue;
        }
        const currentProvider = snapshot.provider;
        if (!currentProvider) {
          continue;
        }
        const currentModel = resolveAgentModel(snapshot, catalog, settings.tiers);
        if (!currentModel) {
          continue;
        }
        const currentCanonical = canonicalModelKey(catalog, currentProvider, currentModel);
        const metadata = snapshot.metadata ?? {};
        const explicitTierId = nonemptyString(metadata[NS + "tierId"]);
        const inheritedModeCeiling = readInheritedModeCeiling(
          metadata, { provider: currentProvider, modeId: snapshot.currentModeId ?? undefined }, catalog,
        );
        const inferredTierId = explicitTierId ?? findTierForRequest(
          settings.tiers, currentProvider, currentModel, catalog, {
            modeId: snapshot.currentModeId ?? undefined,
            maxModeRank: inheritedModeCeiling,
          },
        )?.id;
        const currentTierRecoveries = activeTierMinRecoveries();
        if (currentTierRecoveries.size === 0) {
          break;
        }

        let matchedTier: ModelTier | undefined;
        let resetKey: string | undefined;
        let matchedEntries: TrackedReset[] | undefined;
        for (const [tierId, { index: recoveredIndex, entries }] of currentTierRecoveries) {
          if (inferredTierId && inferredTierId !== tierId) {
            continue;
          }
          const tier = settings.tiers.find(item => item.id === tierId);
          if (!tier) {
            continue;
          }
          const directIndex = findCandidateIndexInTier(tier, currentProvider, currentModel, catalog, {
            modeId: snapshot.currentModeId ?? undefined,
            maxModeRank: inheritedModeCeiling,
          });
          const currentIndex = directIndex >= 0
            ? directIndex
            : (explicitTierId === tier.id && isModelInFallbackChain(settings.tiers, tier, currentCanonical, catalog)
              ? tier.candidates.length
              : -1);
          if (currentIndex <= recoveredIndex) {
            continue;
          }
          // A recently active chat may have deliberately chosen a lower-ranked model.
          // Only restore chats that HotSwap previously routed or handed off.
          if (!explicitTierId && !["routedFrom", "handoffFrom", "failbackFrom"].some(
            field => nonemptyString(metadata[NS + field]),
          )) continue;
          const recovered = tier.candidates[recoveredIndex];
          resetKey = normalizeCandidateKey(candidateKey(recovered.provider, recovered.model));
          matchedTier = tier;
          matchedEntries = entries;
          break;
        }

        if (!matchedTier || !resetKey || !matchedEntries) {
          continue;
        }
        const isStillValid = () => matchedEntries.some(isActiveResetEntry);
        if (!isStillValid()) {
          continue;
        }
        if (isAgentBusy(snapshot)) {
          pendingFailbacks.set(snapshot.id, { tierId: matchedTier.id, resetKey });
          continue;
        }
        // An unavailable workspace must not prevent recovery for other chats.
        await performAgentFailback(
          paseo, settings, catalog, matchedTier, snapshot.id, resetKey, isStillValid,
        ).catch(() => false);
      }
    } finally {
      for (const entry of dueEntries) {
        // An explicit clear or a newer observation takes priority over an in-flight retry.
        if (trackedResets.get(entry.key) !== entry) continue;
        const attempts = entry.retries ?? 0;
        const delay = RETRY_DELAYS[attempts];
        if (delay !== undefined && ((!verifiedAndListed && !completedEntries.has(entry)) || unverified.has(entry))) {
          trackedResets.set(entry.key, {
            ...entry, processing: false, retries: attempts + 1, retryAt: currentNow() + delay,
          });
        } else {
          trackedResets.delete(entry.key);
        }
      }
      scheduleNextTimer();
    }
  }

  async function runPendingFailback(
    agentId: string,
    providedPaseo?: PaseoApi,
    lastTurnOutcome?: PluginTurnOutcome,
  ): Promise<boolean> {
    if (providedPaseo) {
      runtime.paseo = providedPaseo;
    }
    const pending = pendingFailbacks.get(agentId);
    const paseo = providedPaseo ?? runtime.paseo;
    if (runtime.disposed || !pending || !paseo) {
      return false;
    }
    pendingFailbacks.delete(agentId);
    const expectedAllGen = clearAllGeneration;
    const expectedKeyGen = keyClearGenerations.get(pending.resetKey) ?? 0;
    const isStillValid = () =>
      clearAllGeneration === expectedAllGen &&
      (keyClearGenerations.get(pending.resetKey) ?? 0) === expectedKeyGen;
    const settings = await getSettings().catch(() => null);
    if (!settings || !settings.enabled || !settings.autoFailbackEnabled || !isStillValid()) {
      return false;
    }
    const tier = settings.tiers.find(item => item.id === pending.tierId);
    if (!tier) {
      return false;
    }
    const catalog = await buildCatalog(paseo, healthProber);
    return performAgentFailback(paseo, settings, catalog, tier, agentId, pending.resetKey, isStillValid, lastTurnOutcome);
  }

  const unsubscribeStore = store.onChange(() => {
    syncCooldownResets();
  });
  const unsubscribeUsage = usageReader.onExhaustedReset?.(observation => {
    recordUsageReset(observation);
  });

  syncCooldownResets();

  return {
    attachPaseo(paseo) {
      if (runtime.disposed) {
        return;
      }
      const wasUnattached = runtime.paseo === null;
      runtime.paseo = paseo;
      startUsageRecheck();
      syncCooldownResets();
      if (!runtime.initialUsageScanned) {
        runtime.initialUsageScanned = true;
        void scanInitialUsageResets(paseo).catch(() => undefined);
      }
      const nextDue = earliestDueMilliseconds();
      if (wasUnattached && nextDue !== null && nextDue <= currentNow()) {
        void enqueue(processDueRecoveries).catch(() => undefined);
      }
    },
    sync() {
      syncCooldownResets();
      if (runtime.paseo && !runtime.disposed) {
        void scanInitialUsageResets(runtime.paseo).catch(() => undefined);
      }
    },
    recordUsageReset,
    markRecovered,
    recordFailbackBounce,
    clearFailbackBounce,
    clearReset,
    clearAllResets,
    runPendingFailback,
    cancelPendingFailback(agentId) {
      pendingFailbacks.delete(agentId);
    },
    hasPendingFailback(agentId) {
      return pendingFailbacks.has(agentId);
    },
    getNextScheduledAt() {
      return runtime.scheduledDueMilliseconds;
    },
    tick() {
      syncCooldownResets();
      return enqueue(processDueRecoveries);
    },
    dispose() {
      runtime.disposed = true;
      clearScheduledTimer();
      if (runtime.usageRecheckTimer !== null) {
        clearInterval(runtime.usageRecheckTimer);
        runtime.usageRecheckTimer = null;
      }
      unsubscribeStore();
      unsubscribeUsage?.();
      trackedResets.clear();
      pendingFailbacks.clear();
      inFlightFailbacks.clear();
      consecutiveProbeLimits.clear();
      recoveryProber.clearAll();
      runtime.paseo = null;
    },
  };
}
