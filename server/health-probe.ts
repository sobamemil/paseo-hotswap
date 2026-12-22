import { get } from "node:http";
import type { PaseoApi, PaseoProviderSnapshotResult } from "@getpaseo/client";
import { isLoopbackHttpUrl } from "../shared/constants";
import type { CatalogProvider } from "../shared/types";

export interface ProbeResult {
  healthy: boolean;
  status: "healthy" | "usage_exhausted" | "provider_unavailable" | "probe_offline";
  detail: string;
}
interface Refresh { forceRefresh?: boolean; cwd?: string }
export interface HealthProber {
  check(paseo: PaseoApi, provider: string, model: string, options?: Refresh & { useLocalProbes?: boolean; healthCheckUrl?: string }): Promise<ProbeResult>;
  getCatalogProviders(paseo: PaseoApi, options?: Refresh): Promise<CatalogProvider[]>;
  invalidate(): void;
}

function timed<T>(request: Promise<T>, timeout: number, fallback: T): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    request.catch(() => fallback),
    new Promise<T>(resolve => { timer = setTimeout(() => resolve(fallback), timeout); }),
  ]).finally(() => clearTimeout(timer));
}

function catalog(snapshot: PaseoProviderSnapshotResult): CatalogProvider[] {
  if (("loading" in snapshot && snapshot.loading) || !snapshot.entries?.length) return [];
  return snapshot.entries.map((entry): CatalogProvider => {
    const status: string = entry.status;
    const id = entry.provider;
    return {
      id, label: entry.label ?? id,
      status: status === "unavailable" || status === "error" || entry.enabled === false ? "unavailable"
        : status === "ready" || status === "available" ? "available" : "unknown",
      models: [...(entry.models ?? [])]
        .sort((a, b) => Number(b.isDefault === true) - Number(a.isDefault === true))
        .map(model => ({
          ...("tags" in model && Array.isArray(model.tags) && model.tags.includes("local") ? { tags: ["local"] } : {}),
          id: model.id, label: model.label ?? model.id, aliases: [...(model.aliases ?? [])],
          thinkingOptions: (model.thinkingOptions ?? []).map(option => ({
            id: option.id, label: option.label ?? option.id,
            isDefault: option.id === model.defaultThinkingOptionId || option.isDefault,
          })),
        })),
      modes: (entry.modes ?? []).map(mode => ({
        id: mode.id, label: mode.label ?? mode.id, isUnattended: mode.isUnattended,
        permissionTier: "permissionTier" in mode && typeof mode.permissionTier === "string"
          ? mode.permissionTier : mode.colorTier,
      })),
    };
  });
}

type LoopbackProbe = { ok: boolean; statusCode: number };

function loopbackGet(url: URL, timeoutMs: number): Promise<LoopbackProbe> {
  return new Promise<LoopbackProbe>(resolve => {
    // Never resolve a local alias through user-configured DNS or follow a redirect.
    if (url.hostname === "localhost") url.hostname = "127.0.0.1";
    const request = get(url, { agent: false }, response => {
      const code = response.statusCode ?? 0;
      response.destroy();
      finish({ ok: code >= 200 && code < 400, statusCode: code });
    });
    const finish = (result: LoopbackProbe) => {
      clearTimeout(timer);
      request.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, statusCode: 0 }), Math.min(timeoutMs, 400));
    request.once("error", () => finish({ ok: false, statusCode: 0 }));
  }).catch(() => ({ ok: false, statusCode: 0 }));
}

type CacheEntry<T> = { pending: Promise<T>; until: number };
function cached<T>(cache: Map<string, CacheEntry<T>>, key: string, refresh: boolean | undefined,
  ttl: number, load: () => Promise<T>, usable: (value: T) => boolean): Promise<T> {
  const old = cache.get(key);
  if (old && old.until > Date.now() && (!refresh || old.until === Infinity)) return old.pending;
  const next = { pending: load(), until: Infinity };
  cache.set(key, next);
  next.pending.then(value => {
    next.until = usable(value) ? Date.now() + ttl : 0;
    if (!next.until && cache.get(key) === next) cache.delete(key);
  });
  return next.pending;
}

export function createHealthProber({ cacheTtlMs = 15_000, probeTimeoutMs = 400 }: {
  cacheTtlMs?: number; probeTimeoutMs?: number;
} = {}): HealthProber {
  let snapshots = new WeakMap<PaseoApi, Map<string, CacheEntry<CatalogProvider[]>>>();
  const probes = new Map<string, CacheEntry<LoopbackProbe>>();
  function getCatalogProviders(paseo: PaseoApi, options: Refresh = {}) {
    const cache = snapshots.get(paseo) ?? new Map<string, CacheEntry<CatalogProvider[]>>();
    snapshots.set(paseo, cache);
    return cached(cache, options.cwd ?? "", options.forceRefresh, cacheTtlMs,
      () => timed(Promise.resolve().then(() => paseo.providers.snapshot({ cwd: options.cwd })).then(catalog), 1200, []),
      value => value.length > 0 && value.every(p => p.status !== "unknown"));
  }
  function probe(value?: string, refresh?: boolean) {
    if (!value || !isLoopbackHttpUrl(value)) return null;
    const url = new URL(value.trim());
    url.hash = "";
    return cached(probes, url.href, refresh, 10_000, () => loopbackGet(url, probeTimeoutMs), () => true);
  }
  return {
    getCatalogProviders,
    invalidate() { snapshots = new WeakMap(); probes.clear(); },
    async check(paseo, provider, _model, options = {}) {
      const id = provider.trim().toLowerCase();
      const [providers, localProbe] = await Promise.all([
        getCatalogProviders(paseo, options),
        options.useLocalProbes === false ? null : probe(options.healthCheckUrl, options.forceRefresh),
      ]);
      const entry = providers.find(p => p.id.toLowerCase() === id);
      if (entry?.status === "unavailable") {
        return { healthy: false, status: "provider_unavailable", detail: "Provider unavailable" };
      }
      if (localProbe && !localProbe.ok) {
        if (localProbe.statusCode === 429) {
          return { healthy: false, status: "usage_exhausted", detail: "Local health check rate limited (429)" };
        }
        if (localProbe.statusCode === 503) {
          return { healthy: false, status: "provider_unavailable", detail: "Local health check unavailable (503)" };
        }
        return { healthy: false, status: "probe_offline", detail: "Local health check unreachable" };
      }
      return { healthy: true, status: "healthy", detail: entry?.status === "available" ? "Available" : "Availability unknown" };
    },
  };
}
