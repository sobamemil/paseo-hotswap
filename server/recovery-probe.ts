import type { PaseoAgentHandle, PaseoApi } from "@getpaseo/client";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import { chmod, lstat, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { RouterSettings } from "../shared/settings";
import { canonicalModelKey, type CatalogProvider } from "../shared/types";
import { NS, redactSecrets, resolveHandoffsDir } from "./handoff";
import { detectLimitFailure, type LimitDetection } from "./limit-detector";
import { isReadOnlyMode } from "./router-engine";

export const DEFAULT_PROBE_TIMEOUT_MS = 25_000;
export const DEFAULT_PROBE_CACHE_TTL_MS = 60_000;
/** Extra time for creating, reading and archiving the probe agent around the model wait. */
export const PROBE_OVERHEAD_MS = 5_000;

export type LiveProbeOutcome =
  | { kind: "healthy"; detail: string }
  | { kind: "limited"; detection: LimitDetection }
  | { kind: "unavailable"; reason: string; retryable: boolean };

export interface RecoveryProbeRequest {
  paseo: PaseoApi;
  settings: RouterSettings;
  catalog: readonly CatalogProvider[];
  provider: string;
  model: string;
  forceRefresh?: boolean;
  timeoutMs?: number;
}

export interface RecoveryProber {
  probe(input: RecoveryProbeRequest): Promise<LiveProbeOutcome>;
  invalidate(key?: string): void;
  clearAll(): void;
}

export interface RecoveryProberOptions {
  handoffsDir?: string;
  timeoutMs?: number;
  cacheTtlMs?: number;
  overheadMs?: number;
  now?: () => number;
}

async function prepareProbeDirectory(handoffsDir?: string): Promise<string> {
  const dir = join(dirname(resolveHandoffsDir(handoffsDir)), "probe");
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const info = await lstat(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error("Unsafe probe directory");
  }
  await chmod(dir, 0o700);
  return dir;
}

function selectProbeMode(catalog: readonly CatalogProvider[], providerId: string): string | undefined {
  const provider = catalog.find(entry => entry.id.toLowerCase() === providerId.toLowerCase());
  if (!provider?.modes.length) return undefined;
  const readOnly = provider.modes.find(mode => isReadOnlyMode(mode.id, provider));
  if (readOnly) return readOnly.id;
  const safe = provider.modes.find(mode => mode.permissionTier === "safe" || /^(?:default|safe)$/i.test(mode.id));
  return safe?.id;
}

function selectLowestThinking(
  catalog: readonly CatalogProvider[],
  providerId: string,
  modelId: string,
): string | undefined {
  const provider = catalog.find(entry => entry.id.toLowerCase() === providerId.toLowerCase());
  const model = provider?.models.find(
    entry => entry.id.toLowerCase() === modelId.toLowerCase()
      || entry.aliases.some(alias => alias.toLowerCase() === modelId.toLowerCase()),
  );
  const options = model?.thinkingOptions ?? [];
  if (!options.length) return undefined;
  for (const pattern of [/^(?:off|none|disabled)$/i, /^minimal$/i, /^low$/i]) {
    const matched = options.find(option => pattern.test(option.id));
    if (matched) return matched.id;
  }
  return undefined;
}

function withDeadline(work: Promise<LiveProbeOutcome>, limitMs: number): Promise<LiveProbeOutcome> {
  const timer: { id?: NodeJS.Timeout } = {};
  const expired = new Promise<LiveProbeOutcome>(resolve => {
    timer.id = setTimeout(
      () => resolve({ kind: "unavailable", reason: "Live probe timed out", retryable: true }),
      limitMs,
    );
  });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer.id));
}

function normalizeKey(key: string): string {
  return key.trim().toLowerCase();
}

export function createRecoveryProber(options: RecoveryProberOptions = {}): RecoveryProber {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const cacheTtlMs = options.cacheTtlMs ?? DEFAULT_PROBE_CACHE_TTL_MS;
  const overheadMs = options.overheadMs ?? PROBE_OVERHEAD_MS;
  const currentNow = options.now ?? Date.now;
  const healthyUntil = new Map<string, number>();
  const inFlight = new Map<string, Promise<LiveProbeOutcome>>();

  async function runLiveProbe(input: RecoveryProbeRequest, canonicalKey: string): Promise<LiveProbeOutcome> {
    const { paseo, settings, catalog, provider, model } = input;
    if (typeof paseo.agents?.create !== "function") {
      return { kind: "unavailable", reason: "Agent creation unavailable", retryable: false };
    }
    let handle: PaseoAgentHandle | null = null;
    try {
      const cwd = await prepareProbeDirectory(options.handoffsDir);
      const modeId = selectProbeMode(catalog, provider);
      const thinkingOptionId = selectLowestThinking(catalog, provider, model);
      handle = await paseo.agents.create({
        cwd,
        background: true,
        autoArchive: true,
        title: "HotSwap recovery probe",
        config: {
          provider: `${provider}/${model}`,
          ...(modeId ? { modeId } : {}),
          ...(thinkingOptionId ? { thinkingOptionId } : {}),
          systemPrompt: "You are a health check probe. Reply with exactly OK. Do not use any tools or access files.",
        },
        metadata: {
          [NS + "pinned"]: true,
          [NS + "probe"]: true,
        },
        prompt: "Reply with OK.",
      });
      if (typeof handle.waitForFinish !== "function") {
        return { kind: "unavailable", reason: "Probe completion wait unavailable", retryable: false };
      }
      const result = await handle.waitForFinish(input.timeoutMs ?? timeoutMs);
      const observedAt = new Date(currentNow());
      const page = typeof handle.timeline?.refetch === "function"
        ? await handle.timeline.refetch({ direction: "tail", limit: 20 }).catch(() => null)
        : null;
      const turnItems: unknown[] = (page?.entries ?? []).map(entry => entry.item);
      const replyText = result.lastMessage?.trim() ?? "";
      const hasAssistantInTimeline = turnItems.some(
        item => typeof item === "object" && item !== null
          && (item as { type?: unknown }).type === "assistant_message"
          && typeof (item as { text?: unknown }).text === "string"
          && (item as { text: string }).text.trim().length > 0,
      );
      if (replyText && !hasAssistantInTimeline) {
        turnItems.push({ type: "assistant_message", text: replyText });
      }
      const rawError = result.error?.trim() || result.final?.lastError?.trim() || "";
      const outcome: PluginTurnOutcome = result.status === "error" || rawError
        ? { kind: "failed", error: { message: rawError || "Probe failed" } }
        : { kind: "completed" };
      const detection = detectLimitFailure({
        outcome,
        turnItems,
        includeOverload: settings.overloadTriggersFailover,
        observedAt,
      });
      if (detection) {
        healthyUntil.delete(canonicalKey);
        return { kind: "limited", detection };
      }
      if (result.status === "timeout") {
        return { kind: "unavailable", reason: "Live probe timed out", retryable: true };
      }
      if (result.status === "error" || result.status === "permission" || rawError) {
        return {
          kind: "unavailable",
          reason: redactSecrets(rawError || `Probe ended with status ${result.status}`),
          retryable: false,
        };
      }
      if (!replyText && !hasAssistantInTimeline) {
        return { kind: "unavailable", reason: "Live probe returned empty response", retryable: true };
      }
      healthyUntil.set(canonicalKey, currentNow() + cacheTtlMs);
      return { kind: "healthy", detail: "Live probe succeeded" };
    } catch (error) {
      const rawMessage = error instanceof Error ? error.message : String(error);
      const detection = detectLimitFailure({
        outcome: { kind: "failed", error: { message: rawMessage } },
        turnItems: [],
        includeOverload: settings.overloadTriggersFailover,
        observedAt: new Date(currentNow()),
      });
      if (detection) {
        healthyUntil.delete(canonicalKey);
        return { kind: "limited", detection };
      }
      return { kind: "unavailable", reason: redactSecrets(rawMessage), retryable: true };
    } finally {
      if (handle && typeof handle.archive === "function") {
        await Promise.resolve().then(() => handle!.archive()).catch(() => undefined);
      }
    }
  }

  return {
    async probe(input) {
      const key = normalizeKey(canonicalModelKey(input.catalog, input.provider, input.model));
      const nowMs = currentNow();
      if (!input.forceRefresh) {
        const cachedExpiry = healthyUntil.get(key);
        if (cachedExpiry !== undefined && cachedExpiry > nowMs) {
          return { kind: "healthy", detail: "Live probe cached" };
        }
      }
      const existing = inFlight.get(key);
      if (existing) {
        return existing;
      }
      const hardLimitMs = (input.timeoutMs ?? timeoutMs) + overheadMs;
      const work = withDeadline(runLiveProbe(input, key), hardLimitMs).finally(() => {
        if (inFlight.get(key) === work) {
          inFlight.delete(key);
        }
      });
      inFlight.set(key, work);
      return work;
    },
    invalidate(key?: string) {
      if (!key) {
        healthyUntil.clear();
        return;
      }
      healthyUntil.delete(normalizeKey(key));
    },
    clearAll() {
      healthyUntil.clear();
    },
  };
}
