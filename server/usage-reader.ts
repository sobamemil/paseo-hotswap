import type { PaseoApi, PaseoProviderUsageResult } from "@getpaseo/client";

export interface UsageAssessment {
  exhausted: boolean;
  remainingPct: number | null;
  resetsAt: string | null;
  detail: string;
}
interface ReadOptions { forceRefresh?: boolean; timeoutMs?: number }
export interface UsageReader {
  assess(paseo: PaseoApi, provider: string, model: string, minRemainingPct: number, options?: ReadOptions): Promise<UsageAssessment>;
  invalidate(): void;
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

function assessWindows(entries: Usage[], provider: string, model: string, threshold: number): UsageAssessment {
  const result = unknown();
  const aliases = /^(better-paseo-)?antigravity$/.test(provider)
    ? ["antigravity", "better-paseo-antigravity"] : [provider];
  for (const entry of entries) {
    const id = entry.providerId.trim().toLowerCase();
    if (!aliases.some(name => id === name || (id.startsWith(name) && /^[\s/:_]/.test(id.slice(name.length))))) continue;
    if (entry.status === "unavailable" || entry.status === "error") continue;
    for (const win of entry.windows) {
      if (!win || !matchesWindow(provider, model, entry, win)) continue;
      const used = win.usedPct, left = win.remainingPct;
      const remaining = used != null && used >= 100 ? 0 : (left ?? (used == null ? null : 100 - used));
      if (remaining == null || !Number.isFinite(remaining)) continue;
      if (result.remainingPct != null && result.remainingPct <= remaining) continue;
      result.remainingPct = Math.max(0, Math.min(100, remaining));
      result.exhausted = remaining <= threshold;
      result.resetsAt = win.resetsAt ?? null;
      result.detail = result.exhausted ? "Usage limit reached" : "Usage available";
    }
  }
  return result;
}

export function createUsageReader({ cacheTtlMs = 15_000 }: { cacheTtlMs?: number } = {}): UsageReader {
  type Cached = { request: Promise<Usage[]>; until: number };
  let cache = new WeakMap<PaseoApi, Cached>();
  function read(paseo: PaseoApi, refresh?: boolean) {
    const current = cache.get(paseo);
    if (current && current.until > Date.now() && (!refresh || current.until === Infinity)) return current;
    const request = Promise.resolve().then(() => paseo.providers.listUsage()).then(result => result.providers);
    const entry = { request, until: Infinity };
    cache.set(paseo, entry);
    request.then(() => { entry.until = Date.now() + cacheTtlMs; }, () => {
      if (cache.get(paseo) === entry) cache.delete(paseo);
    });
    return entry;
  }
  return {
    invalidate() { cache = new WeakMap(); },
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
        return assessWindows(entries, id, name, minRemainingPct);
      } catch {
        if (cache.get(paseo) === entry) cache.delete(paseo);
        return unknown();
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
