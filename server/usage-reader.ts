import type { PaseoApi, PaseoProviderUsageResult } from "@getpaseo/client";
import type { UsageWindowKind, UsageWindowSnapshot } from "../shared/types.js";

export interface UsageAssessment {
  /** Failed verification is distinct from a successful lookup without quota data. */
  unverified?: boolean;
  exhausted: boolean;
  remainingPct: number | null;
  usageWindows?: UsageWindowSnapshot[];
  resetsAt: string | null;
  detail: string;
}
interface ReadOptions { forceRefresh?: boolean; timeoutMs?: number }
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

function matchesWindow(provider: string, model: string, entry: Usage, window: Window): boolean {
  const label = [window.id, window.label, window.shortLabel].join(" ").toLowerCase();
  if (provider === "antigravity" || provider === "better-paseo-antigravity") {
    if (/claude|gpt/.test(model)) return /3p|claude|gpt/.test(label);
    if (model.includes("gemini")) return label.includes("gemini");
  }
  if (provider === "opencode" && model.includes("/")) {
    const sub = model.split("/")[0];
    const source = entry.providerId.toLowerCase().slice(provider.length).replace(/^[\s/:_]+/, "");
    if (source) return source === sub || source.startsWith(sub + "/");
    const normalized = label.replace(/[\s_-]+/g, "");
    return normalized.includes(sub.replace(/[\s_-]+/g, ""));
  }
  return true;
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

function assessWindows(entries: Usage[], provider: string, model: string, threshold: number): UsageAssessment {
  const result = unknown();
  const deduped = new Map<string, UsageWindowSnapshot>();
  const aliases = /^(better-paseo-)?antigravity$/.test(provider)
    ? ["antigravity", "better-paseo-antigravity"] : [provider];
  for (const entry of entries) {
    const id = entry.providerId.trim().toLowerCase();
    if (!aliases.some(name => id === name || (id.startsWith(name) && /^[\s/:_]/.test(id.slice(name.length))))) continue;
    if (entry.status === "unavailable" || entry.status === "error") {
      result.unverified = true;
      continue;
    }
    for (const win of entry.windows) {
      if (!win || !matchesWindow(provider, model, entry, win)) continue;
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
        const assessment = assessWindows(entries, id, name, minRemainingPct);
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
