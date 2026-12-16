import type { PaseoApi } from "@getpaseo/client";
import type { RouterSettings } from "../shared/settings";
import { candidateKey, type CatalogProvider, type CooldownEntry, type RouteCandidate } from "../shared/types";
import type { CooldownStore } from "./cooldown-store";
import type { HealthProber } from "./health-probe";
import { redactSecrets } from "./handoff";
import { computeCooldownExpiry } from "./limit-detector";
import type { RecoveryProber } from "./recovery-probe";
import { findModelCooldown, modelInfo, providerInfo } from "./router-engine";
import type { UsageReader } from "./usage-reader";

export const MANUAL_REFRESH_USAGE_TIMEOUT_MILLISECONDS = 5_000;
export const MANUAL_REFRESH_PROBE_TIMEOUT_MILLISECONDS = 20_000;
export const MANUAL_REFRESH_PROBE_CONCURRENCY = 3;
export const MANUAL_REFRESH_MAX_PROBES = 6;
const MIN_PROBE_RE_COOLDOWN_MILLISECONDS = 60_000;
/** Only quota and allowance limits are lifted by Usage API recovery. Overload, outage and manual pauses are not. */
const USAGE_RECOVERABLE_REASONS: ReadonlySet<string> = new Set([
  "monthly_allowance", "weekly_limit", "quota_exhausted", "rate_limit", "spend_cap",
]);

export type UsageRefreshOutcome =
  | "available"
  | "exhausted"
  | "recovered"
  | "still_cooldown"
  | "unverified"
  | "skipped";

export interface UsageRefreshModelResult {
  tierId: string;
  key: string;
  outcome: UsageRefreshOutcome;
  remainingPct: number | null;
}

export interface UsageRefreshSummary {
  checked: number;
  recovered: number;
  stillCoolingDown: number;
  unverified: number;
  results: UsageRefreshModelResult[];
}

export interface UsageRefreshServices {
  store: CooldownStore;
  usageReader: UsageReader;
  recoveryProber: RecoveryProber;
  healthProber: Pick<HealthProber, "check">;
}

export interface UsageRefreshInput {
  services: UsageRefreshServices;
  paseo: PaseoApi;
  settings: RouterSettings;
  catalog: readonly CatalogProvider[];
  /** Restrict to one tier. */
  tierId?: string;
  /** Restrict to a single candidate key (`provider::model`). */
  key?: string;
  /** Allow a live ping for cooled-down models that have no Usage API data. */
  probeUnsupported: boolean;
  /** Skip models that are not cooling down (used by the periodic scheduler). */
  onlyCoolingDown?: boolean;
  onRecovered?: (entry: CooldownEntry) => void;
}

interface Target {
  tierId: string;
  candidate: RouteCandidate;
  cooldown: CooldownEntry | null;
}

type Resolution =
  | { done: UsageRefreshModelResult }
  | { needsProbe: { target: Target; remainingPct: number | null } };

function selectTargets(input: UsageRefreshInput): Target[] {
  const { settings, catalog, services, tierId, key, onlyCoolingDown } = input;
  const seen = new Set<string>();
  const targets: Target[] = [];
  for (const tier of settings.tiers) {
    if (tierId && tier.id !== tierId) {
      continue;
    }
    for (const candidate of tier.candidates) {
      const normalized = candidateKey(candidate.provider, candidate.model).toLowerCase();
      if (!candidate.enabled || seen.has(normalized)) {
        continue;
      }
      if (key && normalized !== key.trim().toLowerCase()) {
        continue;
      }
      const cooldown = findModelCooldown(services.store, candidate.provider, candidate.model, catalog);
      if (onlyCoolingDown && !cooldown) {
        continue;
      }
      seen.add(normalized);
      targets.push({ tierId: tier.id, candidate, cooldown });
    }
  }
  return targets;
}

/** Clears the exact cooldown that was read. A pause or limit recorded meanwhile is left alone. */
async function clearRecovered(
  input: UsageRefreshInput, entry: CooldownEntry, tierId: string, detail: string,
): Promise<boolean> {
  const cleared = await input.services.store.clearCooldownIf(entry);
  if (!cleared) {
    return false;
  }
  await input.services.store.recordEvent({
    kind: "cooldown_cleared", fromKey: entry.key, toKey: null, agentId: null,
    replacementAgentId: null, tierId, reason: detail,
  });
  input.onRecovered?.(entry);
  return true;
}

async function resolveWithoutProbe(input: UsageRefreshInput, target: Target): Promise<Resolution> {
  const { services, paseo, settings, catalog } = input;
  const { candidate, cooldown, tierId } = target;
  const key = candidateKey(candidate.provider, candidate.model);
  const info = modelInfo(catalog, candidate.provider, candidate.model);
  const usage = settings.usePaseoUsageApi
    ? await services.usageReader.assess(paseo, candidate.provider, info?.id ?? candidate.model, settings.minRemainingPct, {
      timeoutMs: MANUAL_REFRESH_USAGE_TIMEOUT_MILLISECONDS,
      catalog,
      providerInfo: providerInfo(catalog, candidate.provider),
    }).catch(() => null)
    : null;
  const remainingPct = usage?.remainingPct ?? null;
  const usageFailed = settings.usePaseoUsageApi && (usage === null || usage.unverified === true);
  const done = (outcome: UsageRefreshOutcome): Resolution => ({
    done: { tierId, key, outcome, remainingPct },
  });

  if (!cooldown) {
    if (usage?.exhausted) {
      return done("exhausted");
    }
    return done(usageFailed ? "unverified" : "available");
  }
  if (!USAGE_RECOVERABLE_REASONS.has(cooldown.reason)) {
    return done("skipped");
  }
  if (remainingPct !== null) {
    if (usage?.exhausted) {
      return done("still_cooldown");
    }
    const cleared = await clearRecovered(
      input, cooldown, tierId, `Usage recovered (${Math.round(remainingPct)}% remaining)`,
    );
    return done(cleared ? "recovered" : "skipped");
  }
  // A failed Usage API read says nothing about support, so never fall through to a paid probe.
  if (usageFailed) {
    return done("unverified");
  }
  if (candidate.healthCheckUrl) {
    // Local servers are verified with the free HTTP check and never with an LLM ping.
    const health = settings.useLocalHealthProbes
      ? await services.healthProber.check(paseo, candidate.provider, info?.id ?? candidate.model, {
        forceRefresh: true, useLocalProbes: true, healthCheckUrl: candidate.healthCheckUrl,
      }).catch(() => null)
      : null;
    if (!health) {
      return done("unverified");
    }
    if (!health.healthy) {
      return done("still_cooldown");
    }
    const cleared = await clearRecovered(input, cooldown, tierId, "Local health check passed");
    return done(cleared ? "recovered" : "skipped");
  }
  if (!input.probeUnsupported) {
    return done("skipped");
  }
  return { needsProbe: { target, remainingPct } };
}

async function probeTarget(input: UsageRefreshInput, target: Target): Promise<UsageRefreshModelResult> {
  const { services, paseo, settings, catalog } = input;
  const { candidate, cooldown, tierId } = target;
  const key = candidateKey(candidate.provider, candidate.model);
  const result = (outcome: UsageRefreshOutcome): UsageRefreshModelResult => ({ tierId, key, outcome, remainingPct: null });
  if (!cooldown) {
    return result("skipped");
  }
  const outcome = await services.recoveryProber.probe({
    paseo, settings, catalog, provider: candidate.provider, model: candidate.model,
    forceRefresh: true, timeoutMs: MANUAL_REFRESH_PROBE_TIMEOUT_MILLISECONDS,
  });
  switch (outcome.kind) {
    case "healthy": {
      const cleared = await clearRecovered(input, cooldown, tierId, "Live probe succeeded");
      return result(cleared ? "recovered" : "skipped");
    }
    case "limited": {
      const observedAt = new Date();
      const floor = observedAt.getTime() + MIN_PROBE_RE_COOLDOWN_MILLISECONDS;
      const expiresAt = new Date(Math.max(computeCooldownExpiry(outcome.detection, settings, observedAt).getTime(), floor));
      const refreshed = await services.store.replaceCooldownIf(cooldown, {
        provider: candidate.provider, model: candidate.model, reason: outcome.detection.reason,
        detail: redactSecrets(outcome.detection.detail), now: observedAt, expiresAt,
        resetKnown: outcome.detection.resetAt !== null && outcome.detection.resetAt > observedAt,
      });
      if (!refreshed) {
        return result("skipped");
      }
      await services.store.recordEvent({
        kind: "cooldown_recorded", fromKey: refreshed.key, toKey: null, agentId: null,
        replacementAgentId: null, tierId, reason: outcome.detection.reason,
      });
      return result("still_cooldown");
    }
    case "unavailable": {
      return result("unverified");
    }
  }
}

async function inBatches<T, R>(items: readonly T[], size: number, run: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += size) {
    const settled = await Promise.all(items.slice(start, start + size).map(run));
    results.push(...settled);
  }
  return results;
}

/**
 * Re-reads live usage for the selected candidates and clears cooldowns that are no longer
 * justified. One Usage API request is shared by all candidates. Paid live probes are only
 * spent on cooled-down models that have neither Usage API data nor a local health check,
 * capped in number and concurrency so a manual refresh always returns in bounded time.
 */
export async function refreshUsage(input: UsageRefreshInput): Promise<UsageRefreshSummary> {
  input.services.usageReader.invalidate();
  const targets = selectTargets(input);
  const failed = (target: Target): UsageRefreshModelResult => ({
    tierId: target.tierId, key: candidateKey(target.candidate.provider, target.candidate.model),
    outcome: "unverified", remainingPct: null,
  });
  const resolutions = await inBatches(targets, MANUAL_REFRESH_PROBE_CONCURRENCY, target =>
    resolveWithoutProbe(input, target).catch((): Resolution => ({ done: failed(target) })));
  const pending = resolutions.flatMap(resolution => "needsProbe" in resolution ? [resolution.needsProbe.target] : []);
  const budgeted = new Set(pending.slice(0, MANUAL_REFRESH_MAX_PROBES));
  const probed = new Map<Target, UsageRefreshModelResult>();
  const probeResults = await inBatches([...budgeted], MANUAL_REFRESH_PROBE_CONCURRENCY, target =>
    probeTarget(input, target).catch(() => failed(target)));
  [...budgeted].forEach((target, index) => probed.set(target, probeResults[index]));
  const results = resolutions.map((resolution): UsageRefreshModelResult => {
    if ("done" in resolution) {
      return resolution.done;
    }
    const { target } = resolution.needsProbe;
    return probed.get(target) ?? {
      tierId: target.tierId, key: candidateKey(target.candidate.provider, target.candidate.model),
      outcome: "skipped", remainingPct: null,
    };
  });
  const count = (outcome: UsageRefreshOutcome) => results.filter(entry => entry.outcome === outcome).length;
  return {
    checked: results.length,
    recovered: count("recovered"),
    stillCoolingDown: count("still_cooldown"),
    unverified: count("unverified"),
    results,
  };
}
