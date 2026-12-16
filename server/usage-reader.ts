import type { PaseoApi, PaseoProviderUsageResult } from "@getpaseo/client";
import { splitAccountTag, type CatalogProvider, type UsageWindowKind, type UsageWindowSnapshot } from "../shared/types.js";

export interface UsageAssessment {
  /** Failed verification is distinct from a successful lookup without quota data. */
  unverified?: boolean;
  exhausted: boolean;
  remainingPct: number | null;
  usageWindows?: UsageWindowSnapshot[];
  resetsAt: string | null;
  detail: string;
}
export interface UsageProviderInfo {
  baseProvider?: string;
  label?: string;
}
interface ReadOptions {
  forceRefresh?: boolean;
  timeoutMs?: number;
  providerInfo?: UsageProviderInfo;
  catalog?: readonly CatalogProvider[];
}
export interface UsageResetObservation {
  provider: string;
  model: string;
  resetsAt: string;
}
export type UsageResetObserver = (observation: UsageResetObservation) => void;
export interface UsageReader {
  assess(paseo: PaseoApi, provider: string, model: string, minRemainingPct: number, options?: ReadOptions): Promise<UsageAssessment>;
  invalidate(): void;
  onExhaustedReset?(observer: UsageResetObserver): () => void;
}

type Usage = PaseoProviderUsageResult["providers"][number];
type Window = Usage["windows"][number];

const unknown = (): UsageAssessment => ({
  exhausted: false, remainingPct: null, resetsAt: null, detail: "Usage unknown",
});

function windowLabel(window: Window): string {
  if (!window) return "";
  return [window.id, window.label, window.shortLabel].filter(Boolean).join(" ").toLowerCase();
}

function isAntigravityFamily(provider: string, baseProvider?: string): boolean {
  return provider === "antigravity"
    || provider === "better-paseo-antigravity"
    || provider.startsWith("better-paseo-antigravity-")
    || baseProvider === "antigravity";
}

function matchesWindow(
  provider: string,
  model: string,
  entry: Usage,
  window: Window,
  baseProvider?: string,
): boolean {
  const label = windowLabel(window);
  const labels = entry.windows.map(windowLabel);
  const dataDrivenAntigravity = labels.some(text => text.includes("gemini"))
    && labels.some(text => /3p|claude|gpt/.test(text));
  if (isAntigravityFamily(provider, baseProvider) || dataDrivenAntigravity) {
    if (/claude|gpt/.test(model)) return /3p|claude|gpt/.test(label);
    if (model.includes("gemini")) return label.includes("gemini");
  }
  if ((provider === "opencode" || baseProvider === "opencode") && model.includes("/")) {
    const sub = model.split("/")[0];
    const entryId = entry.providerId.toLowerCase();
    const sourceBase = entryId.startsWith("opencode") ? "opencode" : provider;
    const source = entryId.slice(sourceBase.length).replace(/^[\s/:]+/, "");
    if (source) return source === sub || source.startsWith(sub + "/");
    const normalized = label.replace(/[\s_-]+/g, "");
    return normalized.includes(sub.replace(/[\s_-]+/g, ""));
  }
  return true;
}

function normalizeHint(value: string): string {
  return value.trim().toLowerCase().replace(/[\s_-]+/g, " ");
}

function labelHints(provider: string, label?: string, baseProvider?: string): string[] {
  const hints = new Set<string>();
  const suffix = provider.startsWith("better-paseo-antigravity-")
    ? provider.slice("better-paseo-antigravity-".length)
    : baseProvider && provider.startsWith(baseProvider + "-")
      ? provider.slice(baseProvider.length + 1)
      : null;
  if (label?.trim()) {
    const { base, tag } = splitAccountTag(label);
    if (tag || !suffix) {
      hints.add(normalizeHint(label));
    }
    if (tag) {
      hints.add(normalizeHint(tag));
      hints.add(normalizeHint(`${base} ${tag}`));
      hints.add(normalizeHint(`${base} (${tag})`));
    }
  }
  if (suffix) {
    hints.add(normalizeHint(suffix));
    if (label?.trim()) {
      const { base } = splitAccountTag(label);
      hints.add(normalizeHint(`${base} ${suffix}`));
      hints.add(normalizeHint(`${base} (${suffix})`));
    }
    if (baseProvider) {
      hints.add(normalizeHint(`${baseProvider} ${suffix}`));
      hints.add(normalizeHint(`${baseProvider} (${suffix})`));
    }
  }
  return [...hints].filter(Boolean);
}

function displayMatchesHint(entry: Usage, hints: readonly string[]): boolean {
  const display = normalizeHint(entry.displayName ?? "");
  if (!display) {
    return false;
  }
  return hints.some(hint => display === hint || display === normalizeHint(hint.replace(/[()]/g, " ")));
}

function uniqueDisplayMatch(entries: Usage[], hints: readonly string[]): Usage | null {
  const matched = entries.filter(entry => displayMatchesHint(entry, hints));
  return matched.length === 1 ? matched[0] : null;
}

function matchesSource(entry: Usage, source: string): boolean {
  const id = entry.providerId.trim().toLowerCase();
  return id === source || (id.startsWith(source) && /^[\s/:]/.test(id.slice(source.length)));
}

function selectEntries(
  entries: Usage[],
  provider: string,
  baseProvider: string | undefined,
  label: string | undefined,
): Usage[] | null {
  const directSources = provider === "antigravity" || provider === "better-paseo-antigravity"
    ? ["antigravity", "better-paseo-antigravity"]
    : [provider];
  const direct = entries.filter(entry => directSources.some(source => matchesSource(entry, source)));
  const hints = labelHints(provider, label, baseProvider);
  if (direct.length > 0) {
    const bySource = new Map<string, Usage[]>();
    for (const entry of direct) {
      const key = entry.providerId.trim().toLowerCase();
      bySource.set(key, [...(bySource.get(key) ?? []), entry]);
    }
    const duplicated = [...bySource.values()].filter(group => group.length > 1);
    if (duplicated.length === 0) {
      return direct;
    }
    const matched = uniqueDisplayMatch(direct, hints);
    return matched ? [matched] : null;
  }
  const inferredBase = baseProvider
    ?? (provider.startsWith("better-paseo-antigravity-") ? "antigravity" : undefined);
  if (!inferredBase || inferredBase === provider) {
    return [];
  }
  const baseSources = inferredBase === "antigravity"
    ? ["antigravity", "better-paseo-antigravity"]
    : [inferredBase];
  const baseEntries = entries.filter(entry => baseSources.some(source => matchesSource(entry, source)));
  if (baseEntries.length === 0) {
    return [];
  }
  const matched = uniqueDisplayMatch(baseEntries, hints);
  return matched ? [matched] : null;
}

const WINDOW_KIND_ORDER: Record<UsageWindowKind, number> = {
  "5h": 0,
  daily: 1,
  weekly: 2,
  monthly: 3,
  other: 4,
};

function classifyWindowKind(win: Window): UsageWindowKind {
  const text = [win.id, win.label, win.shortLabel].filter(Boolean).join(" ").toLowerCase();
  if (/(?:^|[^0-9])5\s*-?\s*h(?:ours?|r)?(?:$|[^a-z0-9])/.test(text)) return "5h";
  if (/\b(?:24h|daily|day)\b/.test(text)) return "daily";
  if (/\b(?:weekly|week|wk|7d)\b/.test(text)) return "weekly";
  if (/\b(?:monthly|month|mo|30d)\b/.test(text)) return "monthly";
  return "other";
}

function isMoreRestrictive(candidate: UsageWindowSnapshot, existing: UsageWindowSnapshot): boolean {
  if (candidate.remainingPct !== existing.remainingPct) {
    return candidate.remainingPct < existing.remainingPct;
  }
  if (candidate.resetsAt && existing.resetsAt) {
    return candidate.resetsAt < existing.resetsAt;
  }
  return Boolean(candidate.resetsAt && !existing.resetsAt);
}

function assessWindows(
  entries: Usage[],
  provider: string,
  model: string,
  threshold: number,
  options: ReadOptions = {},
): UsageAssessment {
  const result = unknown();
  const deduped = new Map<string, UsageWindowSnapshot>();
  const catalogProvider = options.catalog?.find(entry => entry.id.trim().toLowerCase() === provider);
  const baseProvider = (options.providerInfo?.baseProvider ?? catalogProvider?.baseProvider)
    ?.trim().toLowerCase() || undefined;
  const label = options.providerInfo?.label ?? catalogProvider?.label;
  const selected = selectEntries(entries, provider, baseProvider, label);
  if (selected === null) {
    return unknown();
  }
  for (const entry of selected) {
    if (entry.status === "unavailable" || entry.status === "error") {
      result.unverified = true;
      continue;
    }
    for (const win of entry.windows) {
      if (!win || !matchesWindow(provider, model, entry, win, baseProvider)) continue;
      const used = win.usedPct, left = win.remainingPct;
      const remaining = used != null && used >= 100 ? 0 : (left ?? (used == null ? null : 100 - used));
      if (remaining == null || !Number.isFinite(remaining)) continue;
      const clamped = Math.max(0, Math.min(100, remaining));
      const kind = classifyWindowKind(win);
      const shortLabel = (win.shortLabel || win.label || win.id || kind).trim();
      const snapshot: UsageWindowSnapshot = {
        id: win.id || shortLabel,
        kind,
        shortLabel,
        remainingPct: clamped,
        resetsAt: win.resetsAt ?? null,
        exhausted: clamped <= threshold,
      };
      const groupKey = kind === "other"
        ? `other:${(win.id || shortLabel).trim().toLowerCase()}`
        : kind;
      const existing = deduped.get(groupKey);
      if (!existing || isMoreRestrictive(snapshot, existing)) {
        deduped.set(groupKey, snapshot);
      }
      if (result.remainingPct != null && result.remainingPct <= remaining) continue;
      result.remainingPct = clamped;
      result.exhausted = clamped <= threshold;
      result.resetsAt = win.resetsAt ?? null;
      result.detail = result.exhausted ? "Usage limit reached" : "Usage available";
    }
  }
  if (deduped.size > 0) {
    const seenIds = new Set<string>();
    const windows = Array.from(deduped.values())
      .sort((a, b) => WINDOW_KIND_ORDER[a.kind] - WINDOW_KIND_ORDER[b.kind])
      .map((w, idx) => {
        const uniqueId = seenIds.has(w.id) ? `${w.id}-${idx}` : w.id;
        seenIds.add(uniqueId);
        return uniqueId === w.id ? w : { ...w, id: uniqueId };
      });
    result.usageWindows = windows;
  }
  return result;
}

export function createUsageReader({ cacheTtlMs = 15_000 }: { cacheTtlMs?: number } = {}): UsageReader {
  type Cached = { request: Promise<Usage[]>; until: number };
  const state = { cache: new WeakMap<PaseoApi, Cached>() };
  const observers = new Set<UsageResetObserver>();
  function read(paseo: PaseoApi, refresh?: boolean) {
    const current = state.cache.get(paseo);
    if (current && current.until > Date.now() && (!refresh || current.until === Infinity)) return current;
    const request = Promise.resolve().then(() => paseo.providers.listUsage()).then(result => result.providers);
    const entry = { request, until: Infinity };
    state.cache.set(paseo, entry);
    request.then(() => { entry.until = Date.now() + cacheTtlMs; }, () => {
      if (state.cache.get(paseo) === entry) state.cache.delete(paseo);
    });
    return entry;
  }
  function notifyExhaustedResets(provider: string, model: string, assessment: UsageAssessment): void {
    if (!assessment.exhausted || observers.size === 0) {
      return;
    }
    const timestamps = new Set<string>();
    if (assessment.resetsAt) {
      timestamps.add(assessment.resetsAt);
    }
    for (const window of assessment.usageWindows ?? []) {
      if (window.exhausted && window.resetsAt) {
        timestamps.add(window.resetsAt);
      }
    }
    for (const resetsAt of timestamps) {
      for (const observer of observers) {
        try {
          observer({ provider, model, resetsAt });
        } catch {
          // Observer errors must not fail usage assessments.
        }
      }
    }
  }
  return {
    invalidate() { state.cache = new WeakMap(); },
    onExhaustedReset(observer) {
      observers.add(observer);
      return () => {
        observers.delete(observer);
      };
    },
    async assess(paseo, provider, model, minRemainingPct, options = {}) {
      const id = provider.trim().toLowerCase();
      const name = model.trim().toLowerCase();
      const entry = read(paseo, options.forceRefresh);
      let timer: NodeJS.Timeout | undefined;
      try {
        const entries = await Promise.race([
          entry.request,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error("Usage timeout")), options.timeoutMs ?? 1200);
          }),
        ]);
        const assessment = assessWindows(entries, id, name, minRemainingPct, options);
        notifyExhaustedResets(id, name, assessment);
        return assessment;
      } catch {
        if (state.cache.get(paseo) === entry) state.cache.delete(paseo);
        return { ...unknown(), unverified: true };
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
