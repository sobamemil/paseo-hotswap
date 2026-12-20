import type { PaseoApi } from "@getpaseo/client";
import { METADATA_NS } from "../shared/constants";
import type { RouterSettings } from "../shared/settings";
import {
  candidateKey, type CandidateHealth, type CatalogMode, type CatalogProvider,
  type ModelTier, type RouteCandidate,
} from "../shared/types";
import type { CooldownStore } from "./cooldown-store";
import type { HealthProber } from "./health-probe";
import type { UsageReader } from "./usage-reader";

export interface RouteRequest {
  provider: string;
  model: string;
  modeId?: string;
  thinkingOptionId?: string;
  cwd?: string;
  /** Explicit or inherited HotSwap tier ID (`hotswap.tierId`). */
  tierId?: string;
  /** Inherited upper permission rank (0 to 4) preserved across HotSwap hops and failbacks. */
  maxModeRank?: number;
}
export interface FindTierOptions {
  modeId?: string;
  tierId?: string;
  maxModeRank?: number;
}
export interface RouteDecision {
  action: "unmatched" | "keep" | "reroute" | "exhausted";
  tier: ModelTier | null;
  target: RouteRequest | null;
  reason: string;
  checked: CandidateHealth[];
}
export interface RouteContext {
  settings: RouterSettings;
  catalog: readonly CatalogProvider[];
  store: Pick<CooldownStore, "isCoolingDown">;
  usageReader: Pick<UsageReader, "assess">;
  healthProber: Pick<HealthProber, "check">;
  paseo: PaseoApi;
  forceRefresh?: boolean;
  /** Absolute deadline shared by all usage reads during an extended preflight. */
  usageDeadline?: number;
  cwd?: string;
}
type Catalog = readonly CatalogProvider[];
const lower = (value: string) => value.trim().toLowerCase();
export const providerInfo = (catalog: Catalog, id: string) => catalog.find(p => lower(p.id) === lower(id));
export function modelInfo(catalog: Catalog, provider: string, name: string) {
  const models = providerInfo(catalog, provider)?.models;
  return models?.find(m => lower(m.id) === lower(name))
    ?? models?.find(m => m.aliases.some(alias => lower(alias) === lower(name)));
}

export function findModelCooldown(
  store: RouteContext["store"], provider: string, model: string, catalog: Catalog = [],
) {
  const info = modelInfo(catalog, provider, model);
  for (const name of new Set([model, ...(info ? [info.id, ...info.aliases] : [])])) {
    const cooldown = store.isCoolingDown(provider, name);
    if (cooldown) return cooldown;
  }
  return null;
}

function keyFor(catalog: Catalog, provider: string, name: string) {
  return candidateKey(lower(provider), lower(modelInfo(catalog, provider, name)?.id ?? name));
}

function candidatePermissionClass(candidate: RouteCandidate, catalog: Catalog): "read_only" | "writable" | null {
  const modeId = candidate.modeId?.trim();
  if (!modeId) return null;
  return isReadOnlyMode(modeId, providerInfo(catalog, candidate.provider)) ? "read_only" : "writable";
}

function requestPermissionClass(
  provider: string, options: FindTierOptions | undefined, catalog: Catalog,
): "read_only" | "writable" | null {
  const inherited = validModeRank(options?.maxModeRank);
  if (inherited === 0) return "read_only";
  const modeId = options?.modeId?.trim();
  if (!modeId) {
    return inherited !== undefined ? "writable" : null;
  }
  return isReadOnlyMode(modeId, providerInfo(catalog, provider)) ? "read_only" : "writable";
}

function findMatchingTierInFallbackChain(
  tiers: readonly ModelTier[],
  start: ModelTier,
  matchingIds: ReadonlySet<string>,
): ModelTier | null {
  const visited = new Set<string>([start.id]);
  let cursor: ModelTier | undefined = start;
  while (cursor && !cursor.localOnly && cursor.onAllExhausted === "fallback_tier" && cursor.fallbackTierId) {
    const next = tiers.find(tier => tier.id === cursor!.fallbackTierId);
    if (!next || visited.has(next.id)) break;
    visited.add(next.id);
    if (matchingIds.has(next.id)) return next;
    cursor = next;
  }
  return null;
}

export function findCandidateIndexInTier(
  tier: ModelTier,
  provider: string,
  model: string,
  catalog: Catalog = [],
  options?: Pick<FindTierOptions, "modeId" | "maxModeRank">,
  onlyEnabled = false,
): number {
  const key = keyFor(catalog, provider, model);
  const matchingIndices: number[] = [];
  for (let i = 0; i < tier.candidates.length; i++) {
    if (keyFor(catalog, tier.candidates[i].provider, tier.candidates[i].model) === key) {
      matchingIndices.push(i);
    }
  }
  if (matchingIndices.length === 0) return -1;

  const pick = (indices: readonly number[]): number => {
    if (indices.length === 0) return -1;
    if (!onlyEnabled) return indices[0];
    return indices.find(i => tier.candidates[i].enabled) ?? -1;
  };

  const modeId = options?.modeId?.trim();
  if (modeId) {
    const desiredMode = lower(modeId);
    const exact = matchingIndices.filter(i => {
      const candidateMode = tier.candidates[i].modeId;
      return Boolean(candidateMode) && lower(candidateMode!) === desiredMode;
    });
    if (exact.length > 0) return pick(exact);
  }

  const reqClass = requestPermissionClass(provider, options, catalog);
  if (reqClass) {
    const sameClass = matchingIndices.filter(i => candidatePermissionClass(tier.candidates[i], catalog) === reqClass);
    if (sameClass.length > 0) return pick(sameClass);
    const neutral = matchingIndices.filter(i => candidatePermissionClass(tier.candidates[i], catalog) === null);
    if (neutral.length > 0) return pick(neutral);
  }

  return pick(matchingIndices);
}

export function findTierForRequest(
  tiers: readonly ModelTier[],
  provider: string,
  model: string,
  catalog: Catalog = [],
  options?: FindTierOptions,
): ModelTier | null {
  const key = keyFor(catalog, provider, model);
  const matching = tiers.filter(tier => tier.candidates.some(c => keyFor(catalog, c.provider, c.model) === key));
  if (matching.length === 0) return null;

  // 1. Explicit hotswap.tierId metadata if provided or inherited.
  const explicitTierId = options?.tierId?.trim();
  if (explicitTierId) {
    const direct = matching.find(tier => tier.id === explicitTierId);
    if (direct) return direct;
    const explicitTier = tiers.find(tier => tier.id === explicitTierId);
    if (explicitTier) {
      const chained = findMatchingTierInFallbackChain(tiers, explicitTier, new Set(matching.map(t => t.id)));
      if (chained) return chained;
    }
  }

  if (matching.length === 1) return matching[0];

  // 2. Exact (provider, model, modeId) match.
  const modeId = options?.modeId?.trim();
  if (modeId) {
    const desiredMode = lower(modeId);
    const exact = matching.find(tier =>
      tier.candidates.some(c =>
        keyFor(catalog, c.provider, c.model) === key && Boolean(c.modeId) && lower(c.modeId!) === desiredMode,
      ),
    );
    if (exact) return exact;
  }

  // 3. Same permission class (read-only vs writable).
  const reqClass = requestPermissionClass(provider, options, catalog);
  if (reqClass) {
    const sameClass = matching.find(tier =>
      tier.candidates.some(c =>
        keyFor(catalog, c.provider, c.model) === key && candidatePermissionClass(c, catalog) === reqClass,
      ),
    );
    if (sameClass) return sameClass;
    const neutral = matching.find(tier =>
      tier.candidates.some(c =>
        keyFor(catalog, c.provider, c.model) === key && candidatePermissionClass(c, catalog) === null,
      ),
    );
    if (neutral) return neutral;
  }

  // 4. First matching tier fallback (preserve existing behavior when ambiguous).
  return matching[0];
}

const planningId = /^(plan|reviewer|planning|read[-_ ]?only|review)$/i;
const planningTier = /^(planning|read[-_ ]?only)$/i;

export function isReadOnlyMode(id: string | undefined, provider?: CatalogProvider): boolean {
  const source = provider?.modes.find(mode => mode.id === id);
  return planningId.test(id ?? "") || planningTier.test(source?.permissionTier ?? "");
}

function targetModeRank(id: string, mode?: CatalogMode): number | undefined {
  const tier = mode?.permissionTier;
  // Conflicting writable metadata or broad names disqualify a target conservatively.
  if (mode?.isUnattended || /^(full-access|worker|allow[-_]?all|bypass[-_]?permissions)$/i.test(id)) return 4;
  if (tier === "dangerous") return 3;
  if (tier === "moderate" || /^(build|accept[-_]?edits|code)$/i.test(id)) return 2;
  if (/^auto$/i.test(id)) return 3;
  if (planningTier.test(tier ?? "") || planningId.test(id)) return 0;
  if (tier === "safe" || /^(default|safe)$/i.test(id)) return 1;
  return undefined;
}

function sourceModeRank(id: string, mode?: CatalogMode): number | undefined {
  const tier = mode?.permissionTier;
  // Never let a broad mode name promote a source above its declared catalog tier.
  if (planningTier.test(tier ?? "") || planningId.test(id)) return 0;
  if (tier === "safe") return 1;
  if (tier === "moderate") return 2;
  if (mode?.isUnattended) return 4;
  if (tier === "dangerous") return 3;
  if (tier !== undefined) return undefined;
  const fallback = targetModeRank(id);
  return mode?.isUnattended === false && fallback === 4 ? 3 : fallback;
}

function validModeRank(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 4 ? value : undefined;
}

function isTopmostWritableSourceMode(
  from: string,
  origin: CatalogProvider | undefined,
  source: CatalogMode | undefined,
  readOnly: boolean,
  limit: number,
): boolean {
  if (!from || readOnly || !origin?.modes.length || !source || limit < 2 || source.isUnattended === false) {
    return false;
  }
  return origin.modes.every(mode => {
    const rank = targetModeRank(mode.id, mode);
    return rank !== undefined && rank <= limit;
  });
}

export function sourceModeCeiling(request: RouteRequest, catalog: Catalog = []): number {
  const from = request.modeId ?? "";
  const origin = providerInfo(catalog, request.provider);
  const source = origin?.modes.find(mode => mode.id === from);
  const readOnly = isReadOnlyMode(from, origin);
  const baseLimit = readOnly ? 0 : sourceModeRank(from, source) ?? 1;
  const current = isTopmostWritableSourceMode(from, origin, source, readOnly, baseLimit) ? 4 : baseLimit;
  const inherited = validModeRank(request.maxModeRank);
  return inherited !== undefined ? Math.min(inherited, current) : current;
}

export function readInheritedModeCeiling(
  metadata: Record<string, unknown> | undefined,
  request: Pick<RouteRequest, "provider" | "modeId">,
  catalog: Catalog = [],
): number | undefined {
  if (!metadata) return undefined;
  const inherited = validModeRank(metadata[METADATA_NS + "maxModeRank"]);
  const routedMode = metadata[METADATA_NS + "routedModeId"];
  const currentMode = request.modeId ?? "";
  const origin = providerInfo(catalog, request.provider);
  if (inherited !== undefined) {
    // Only drop the inherited cap when both the recorded routed mode and the current mode
    // are distinct, catalog-confirmed modes on this provider (indicating an explicit user switch).
    if (
      typeof routedMode === "string" && routedMode.length > 0 &&
      currentMode.length > 0 && routedMode !== currentMode &&
      origin?.modes.some(mode => mode.id === routedMode) &&
      origin.modes.some(mode => mode.id === currentMode)
    ) {
      return undefined;
    }
    return inherited;
  }
  const hasLineage = [
    metadata[METADATA_NS + "routedFrom"],
    metadata[METADATA_NS + "handoffFrom"],
    metadata[METADATA_NS + "failbackFrom"],
  ].some(value => typeof value === "string" && value.length > 0);
  if (!hasLineage) {
    return undefined;
  }
  // Legacy HotSwap-routed chats created before maxModeRank was recorded cannot prove a higher
  // original ceiling, so cap them at their current mode rank without topmost widening.
  const source = origin?.modes.find(mode => mode.id === currentMode);
  return isReadOnlyMode(currentMode, origin) ? 0 : sourceModeRank(currentMode, source) ?? 1;
}

export function requiresTargetMode(
  request: RouteRequest, target: CatalogProvider | undefined, catalog: Catalog = [],
): boolean {
  const from = request.modeId ?? "";
  const origin = providerInfo(catalog, request.provider);
  const inherited = validModeRank(request.maxModeRank);
  if (isReadOnlyMode(from, origin) || (target?.modes.length ?? 0) > 0) {
    return true;
  }
  if (inherited !== undefined && inherited <= 1) {
    return true;
  }
  if (!from) {
    // An inherited cap still applies even when this hop cannot confirm its current mode.
    return inherited !== undefined;
  }
  const source = origin?.modes.find(mode => mode.id === from);
  const baseLimit = sourceModeRank(from, source) ?? 1;
  const limit = inherited !== undefined ? Math.min(baseLimit, inherited) : baseLimit;
  return limit <= 1;
}

export function resolveTargetMode(
  request: RouteRequest, candidate: RouteRequest, catalog: Catalog = [],
): string | undefined {
  const from = request.modeId ?? "";
  const origin = providerInfo(catalog, request.provider);
  const source = origin?.modes.find(mode => mode.id === from);
  const target = providerInfo(catalog, candidate.provider);
  const modes = target?.modes ?? [];
  const readOnly = isReadOnlyMode(from, origin);
  const baseLimit = readOnly ? 0 : sourceModeRank(from, source) ?? 1;
  const inherited = validModeRank(request.maxModeRank);
  const limit = inherited !== undefined ? Math.min(baseLimit, inherited) : baseLimit;
  if (!modes.length) {
    if (limit <= 1 || !candidate.modeId) return undefined;
    const rank = targetModeRank(candidate.modeId);
    return rank !== undefined && rank <= limit ? candidate.modeId : undefined;
  }

  const compatible = modes.filter(mode => {
    const rank = targetModeRank(mode.id, mode);
    return rank !== undefined && rank <= limit;
  });
  if (candidate.modeId) {
    const configured = compatible.find(mode => mode.id === candidate.modeId);
    if (configured) {
      return configured.id;
    }
    const ceiling = sourceModeCeiling(request, catalog);
    if (isTopmostWritableSourceMode(from, origin, source, readOnly, baseLimit)) {
      const explicit = modes.find(mode => mode.id === candidate.modeId);
      const rank = explicit ? targetModeRank(explicit.id, explicit) : undefined;
      if (explicit && rank !== undefined && rank <= ceiling && !isReadOnlyMode(explicit.id, target)) {
        return explicit.id;
      }
    }
  }
  for (let rank = limit; rank >= 0; rank--) {
    const atRank = compatible.filter(mode => targetModeRank(mode.id, mode) === rank);
    const matched = atRank.find(mode => mode.id === from) ?? atRank[0];
    if (matched) {
      return matched.id;
    }
  }
  return undefined;
}

export function resolveTargetThinking(
  request: RouteRequest, candidate: RouteRequest, catalog: Catalog = [],
): string | undefined {
  const options = modelInfo(catalog, candidate.provider, candidate.model)?.thinkingOptions ?? [];
  const desired = candidate.thinkingOptionId ?? request.thinkingOptionId;
  if (!desired) return undefined;
  const has = (id: string) => options.some(option => option.id === id);
  if (has(desired)) return desired;
  if (desired === "extra_high" && has("xhigh")) return "xhigh";
  if (desired === "xhigh" && has("extra_high")) return "extra_high";
  return has("high") ? "high" : options.find(option => option.isDefault)?.id;
}

export async function assessCandidateHealth(ctx: RouteContext, candidate: RouteCandidate): Promise<CandidateHealth & { unverified?: boolean }> {
  return assess(ctx, candidate, "recovery");
}

async function assess(
  ctx: RouteContext, candidate: RouteCandidate, verification?: "recovery" | "refuse",
): Promise<CandidateHealth & { unverified?: boolean }> {
  const { provider, model } = candidate;
  const { settings, catalog, store, paseo, usageReader, healthProber, cwd, forceRefresh } = ctx;
  const base = { key: candidateKey(provider, model), provider, model, cooldownExpiresAt: null, remainingPct: null };
  if (!candidate.enabled) return { ...base, status: "disabled", detail: "Disabled" };
  const cooldown = findModelCooldown(store, provider, model, catalog);
  if (cooldown) return { ...base, status: "cooldown", detail: cooldown.detail || cooldown.reason,
    cooldownExpiresAt: cooldown.expiresAt };
  if (providerInfo(catalog, provider)?.status === "unavailable") {
    return { ...base, status: "provider_unavailable", detail: "Provider unavailable" };
  }
  const info = modelInfo(catalog, provider, model);
  const [usage, probe] = await Promise.all([
    settings.usePaseoUsageApi
      ? usageReader.assess(paseo, provider, info?.id ?? model, settings.minRemainingPct, {
        forceRefresh, timeoutMs: ctx.usageDeadline === undefined ? undefined : Math.max(0, ctx.usageDeadline - Date.now()),
        catalog, providerInfo: providerInfo(catalog, provider),
      }).catch(() => null)
      : null,
    healthProber.check(paseo, provider, info?.id ?? model, {
      cwd, forceRefresh, useLocalProbes: settings.useLocalHealthProbes, healthCheckUrl: candidate.healthCheckUrl,
    }).catch(() => null),
  ]);
  const remainingPct = usage?.remainingPct ?? null;
  const usageWindows = usage?.usageWindows;
  if (usage?.exhausted) return { ...base, status: "usage_exhausted", detail: usage.detail, remainingPct,
    ...(usageWindows ? { usageWindows } : {}), cooldownExpiresAt: usage.resetsAt };
  // A successful usage request can still have no matching window for the backup.
  const unknownUsage = settings.usePaseoUsageApi &&
    (!usage || usage.unverified || (verification === "refuse" && remainingPct === null));
  if (verification && (!probe?.healthy || probe.detail === "Availability unknown" || unknownUsage)) {
    return { ...base, status: "provider_unavailable", detail: "Health unknown", unverified: true, remainingPct };
  }
  return { ...base, status: probe?.status ?? "healthy", detail: probe?.detail ?? "Health unknown", remainingPct,
    ...(usageWindows ? { usageWindows } : {}) };
}

export async function evaluateRoute(input: RouteContext & {
  request: RouteRequest;
  applyPreflightRefusal?: boolean;
  visitedKeys?: ReadonlySet<string> | readonly string[];
  visitedTierIds?: ReadonlySet<string>;
}): Promise<RouteDecision> {
  const { request, settings, catalog } = input;
  const initial = findTierForRequest(settings.tiers, request.provider, request.model, catalog, {
    modeId: request.modeId,
    tierId: request.tierId,
    maxModeRank: request.maxModeRank,
  });
  const checked: CandidateHealth[] = [];
  if (!initial) return { action: "unmatched", tier: null, target: null, reason: "No tier matches requested model", checked };
  const readOnly = isReadOnlyMode(request.modeId, providerInfo(catalog, request.provider)) ||
    validModeRank(request.maxModeRank) === 0;
  const visitedModels = new Set<string>();
  for (const key of input.visitedKeys ?? []) {
    const split = key.indexOf("::");
    visitedModels.add(split === -1 ? lower(key) : keyFor(catalog, key.slice(0, split), key.slice(split + 2)));
  }
  const seenCandidates = new Set<string>();
  const ctx = { ...input, cwd: input.cwd ?? request.cwd };
  const tiers = new Set(input.visitedTierIds);
  let tier: ModelTier | undefined = initial;
  while (tier && !tiers.has(tier.id)) {
    tiers.add(tier.id);
    const preferredIndex = tier === initial
      ? findCandidateIndexInTier(tier, request.provider, request.model, catalog, {
        modeId: request.modeId,
        maxModeRank: request.maxModeRank,
      }, true)
      : -1;
    const preferred = preferredIndex >= 0 ? tier.candidates[preferredIndex] : undefined;
    const candidates = preferred ? [preferred, ...tier.candidates] : tier.candidates;
    for (const candidate of candidates) {
      if (!candidate.enabled) continue;
      const modelKey = keyFor(catalog, candidate.provider, candidate.model);
      const candKey = candidate.id || `${modelKey}::${lower(candidate.modeId ?? "")}`;
      if (seenCandidates.has(candKey) || visitedModels.has(modelKey)) continue;
      seenCandidates.add(candKey);
      const modeId = resolveTargetMode(request, candidate, catalog);
      const targetProvider = providerInfo(catalog, candidate.provider);
      if (candidate !== preferred && !modeId && requiresTargetMode(request, targetProvider, catalog)) {
        checked.push({ key: candidateKey(candidate.provider, candidate.model), provider: candidate.provider,
          model: candidate.model, status: "disabled",
          detail: readOnly ? "Target provider has no confirmed read-only mode" : "No compatible target permission mode",
          cooldownExpiresAt: null, remainingPct: null });
        continue;
      }
      visitedModels.add(modelKey);
      const verifyBackup = input.applyPreflightRefusal && candidate !== preferred && tier.onAllExhausted === "refuse";
      const health = await assess(ctx, candidate, verifyBackup ? "refuse" : undefined);
      checked.push(health);
      if (health.status !== "healthy") continue;
      if (candidate === preferred) {
        const { provider, model, modeId, thinkingOptionId } = request;
        return { action: "keep", tier, target: { provider, model, modeId, thinkingOptionId },
          reason: "Requested model is healthy", checked };
      }
      return { action: "reroute", tier, target: {
        provider: candidate.provider, model: candidate.model,
        modeId,
        thinkingOptionId: resolveTargetThinking(request, candidate, catalog),
      }, reason: "Selected first healthy alternative", checked };
    }
    // A local-only tier never crosses the privacy boundary, even with a stale fallback ID.
    if (tier.localOnly || tier.onAllExhausted !== "fallback_tier" || !tier.fallbackTierId) break;
    const fallbackId: string = tier.fallbackTierId;
    tier = settings.tiers.find(t => t.id === fallbackId);
  }
  return { action: "exhausted", tier: input.applyPreflightRefusal && tier?.onAllExhausted === "refuse" ? tier : initial,
    target: null, reason: "No healthy candidates available", checked };
}

export async function evaluateAllTiersHealth(ctx: RouteContext): Promise<Record<string, CandidateHealth[]>> {
  const pairs = await Promise.all(ctx.settings.tiers.map(async tier =>
    [tier.id, await Promise.all(tier.candidates.map(c => assess(ctx, c)))] as const));
  return Object.fromEntries(pairs);
}
