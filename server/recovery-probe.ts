import type {
  PaseoAgentHandle,
  PaseoApi,
  PaseoWorkspaceAgentCreateOptions,
  PaseoWorkspaceArchiveResult,
  PaseoWorkspaceHandle,
} from "@getpaseo/client";
import type { PluginTurnOutcome } from "@getpaseo/plugin/server";
import { randomBytes } from "node:crypto";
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
export const DEFAULT_CLEANUP_TIMEOUT_MS = 5_000;

const PROJECTLESS_CLIENT_REQUIRED_RE = /projectless\s+workspaces\s+require\s+a\s+newer\s+client/i;

const MANAGED_DIRECTORY_UNSUPPORTED_RE = new RegExp(
  [
    "update\\s+the\\s+host\\s+to\\s+use\\s+projectless\\s+workspaces",
    "projectless\\s+workspaces\\s+require\\s+a\\s+newer\\s+client",
    "unknown\\s+request,\\s*try\\s+upgrading\\s+the\\s+daemon",
    "unexpected\\s+workspace\\s+source",
    "expected\\s+one\\s+of\\s+[\"']directory[\"']\\s*\\|\\s*[\"']worktree[\"']",
    "invalid\\s+discriminator\\s+value.*(?:directory|worktree)",
    "(?:unsupported|unknown|invalid)\\s+(?:workspace\\s+)?source(?:\\s+kind)?[:\\s]+[\"']?managed_directory[\"']?",
    "managed_directory\\s+(?:is\\s+)?(?:not\\s+supported|unsupported)",
  ].join("|"),
  "i",
);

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
  cleanupTimeoutMs?: number;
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

function nonemptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function generateProbeWorkspaceId(): string {
  return "wks_" + randomBytes(8).toString("hex");
}

function isManagedDirectoryUnsupportedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return MANAGED_DIRECTORY_UNSUPPORTED_RE.test(message);
}

function isProjectlessClientRequiredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return PROJECTLESS_CLIENT_REQUIRED_RE.test(message);
}

function resolveWorkspaceId(
  workspace: PaseoWorkspaceHandle | null,
  handle: PaseoAgentHandle | null,
  observedId: string | null,
): string | null {
  return (
    nonemptyString(workspace?.id)
    ?? nonemptyString(handle?.workspaceId)
    ?? nonemptyString(typeof handle?.current === "function" ? handle.current()?.workspaceId : null)
    ?? nonemptyString(observedId)
  );
}

function withCleanupTimeout<T>(work: Promise<T>, limitMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("Probe cleanup timed out")), limitMs);
    timer.unref?.();
  });
  return Promise.race([work, expired]).finally(() => {
    if (timer !== undefined) clearTimeout(timer);
  });
}

async function archiveWorkspace(
  paseo: PaseoApi,
  workspace: PaseoWorkspaceHandle | null,
  workspaceId: string | null,
): Promise<boolean> {
  const verifyResult = (result: PaseoWorkspaceArchiveResult | void): boolean => {
    const error = nonemptyString(result?.error);
    if (error) {
      throw new Error(error);
    }
    return true;
  };
  if (workspace && typeof workspace.archive === "function") {
    return verifyResult(await workspace.archive());
  }
  const targetId = nonemptyString(workspace?.id) ?? nonemptyString(workspaceId);
  if (!targetId) return false;
  if (typeof paseo.workspaces?.ref === "function") {
    const ref = paseo.workspaces.ref(targetId);
    if (typeof ref?.archive === "function") {
      return verifyResult(await ref.archive());
    }
  }
  if (typeof paseo.workspaces?.archive === "function") {
    return verifyResult(await paseo.workspaces.archive(targetId));
  }
  return false;
}

async function isFallbackWorkspaceExclusive(
  paseo: PaseoApi,
  workspaceId: string,
  ownAgentId: string | null,
  cleanupTimeoutMs: number,
): Promise<boolean> {
  if (typeof paseo.agents?.list !== "function") {
    return false;
  }
  try {
    const page = await withCleanupTimeout(
      paseo.agents.list({
        includeBackground: true,
        filter: {
          workspaceId,
          includeBackground: true,
          includeInternal: true,
        },
        page: { limit: 20 },
      }),
      cleanupTimeoutMs,
    );
    if (page.pageInfo?.hasMore || page.pageInfo?.nextCursor) {
      return false;
    }
    const entries = Array.isArray(page.entries) ? page.entries : [];
    for (const entry of entries) {
      const agent = entry?.agent;
      if (!agent) continue;
      if (agent.workspaceId && agent.workspaceId !== workspaceId) continue;
      if (ownAgentId && agent.id === ownAgentId) continue;
      if (!agent.archivedAt && agent.status !== "closed") {
        return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

function withDeadline(
  work: Promise<LiveProbeOutcome>,
  limitMs: number,
  onExpire?: () => void,
): Promise<LiveProbeOutcome> {
  const timer: { id?: NodeJS.Timeout } = {};
  const expired = new Promise<LiveProbeOutcome>(resolve => {
    timer.id = setTimeout(() => {
      onExpire?.();
      resolve({ kind: "unavailable", reason: "Live probe timed out", retryable: true });
    }, limitMs);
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
  const cleanupTimeoutMs = options.cleanupTimeoutMs ?? DEFAULT_CLEANUP_TIMEOUT_MS;
  const currentNow = options.now ?? Date.now;
  const healthyUntil = new Map<string, number>();
  const inFlight = new Map<string, Promise<LiveProbeOutcome>>();
  const unsupportedManagedDirectoryApis = new WeakSet<PaseoApi>();
  const pendingHiddenWorkspaces = new WeakMap<PaseoApi, Set<string>>();
  const activeFallbackProbes = new Set<symbol>();

  const rememberPendingHiddenWorkspace = (paseo: PaseoApi, workspaceId: string): void => {
    let pending = pendingHiddenWorkspaces.get(paseo);
    if (!pending) {
      pending = new Set<string>();
      pendingHiddenWorkspaces.set(paseo, pending);
    }
    if (pending.size >= 20 && !pending.has(workspaceId)) {
      const oldest = pending.values().next().value;
      if (oldest) pending.delete(oldest);
    }
    pending.add(workspaceId);
  };

  const drainPendingHiddenWorkspaces = async (paseo: PaseoApi): Promise<void> => {
    const pending = pendingHiddenWorkspaces.get(paseo);
    if (!pending?.size) return;
    for (const workspaceId of [...pending]) {
      try {
        const archived = await withCleanupTimeout(
          Promise.resolve().then(() => archiveWorkspace(paseo, null, workspaceId)),
          cleanupTimeoutMs,
        );
        if (archived) pending.delete(workspaceId);
      } catch {
        // Keep queued for a future cleanup pass.
      }
    }
  };

  async function runLiveProbe(
    input: RecoveryProbeRequest,
    canonicalKey: string,
    registerCleanup: (cleanup: () => void) => void,
  ): Promise<LiveProbeOutcome> {
    const { paseo, settings, catalog, provider, model } = input;
    const canTryManagedWorkspace =
      typeof paseo.workspaces?.create === "function" && !unsupportedManagedDirectoryApis.has(paseo);
    const canUseLegacyAgentCreate = typeof paseo.agents?.create === "function";
    if (!canTryManagedWorkspace && !canUseLegacyAgentCreate) {
      return { kind: "unavailable", reason: "Agent creation unavailable", retryable: false };
    }
    const fallbackProbeToken = Symbol("fallback-probe");
    let workspace: PaseoWorkspaceHandle | null = null;
    let candidateWorkspaceId: string | null = null;
    let candidateWorkspaceConfirmed = false;
    let ownedWorkspace = false;
    let handle: PaseoAgentHandle | null = null;
    let observedWorkspaceId: string | null = null;
    let agentArchived = false;
    let workspaceArchived = false;
    let agentArchiveInFlight: Promise<boolean> | null = null;
    let candidateArchiveInFlight: Promise<boolean> | null = null;
    let workspaceArchiveInFlight: Promise<boolean> | null = null;
    let timedOut = false;

    const hasOtherActiveFallbackProbes = (): boolean =>
      activeFallbackProbes.size > (activeFallbackProbes.has(fallbackProbeToken) ? 1 : 0);

    const archiveCandidateWorkspace = async (logFailure: boolean): Promise<boolean> => {
      if (!candidateWorkspaceId) return true;
      if (!candidateArchiveInFlight) {
        const targetId = candidateWorkspaceId;
        candidateArchiveInFlight = withCleanupTimeout(
          Promise.resolve().then(() => archiveWorkspace(paseo, null, targetId)),
          cleanupTimeoutMs,
        )
          .then(
            archived => {
              if (archived && candidateWorkspaceId === targetId) {
                candidateWorkspaceId = null;
                candidateWorkspaceConfirmed = false;
              }
              return archived;
            },
            error => {
              if (logFailure) {
                const message = error instanceof Error ? error.message : String(error);
                console.warn("[hotswap] Failed to archive hidden probe workspace:", redactSecrets(message));
              }
              return false;
            },
          )
          .finally(() => {
            candidateArchiveInFlight = null;
          });
      }
      return candidateArchiveInFlight;
    };

    const runWorkspaceArchive = async (
      targetWorkspace: PaseoWorkspaceHandle | null,
      targetWorkspaceId: string | null,
    ): Promise<boolean> => {
      if (!workspaceArchiveInFlight) {
        workspaceArchiveInFlight = withCleanupTimeout(
          Promise.resolve().then(() => archiveWorkspace(paseo, targetWorkspace, targetWorkspaceId)),
          cleanupTimeoutMs,
        )
          .then(
            archived => {
              if (archived) workspaceArchived = true;
              return archived;
            },
            error => {
              const message = error instanceof Error ? error.message : String(error);
              console.warn("[hotswap] Failed to archive probe workspace:", redactSecrets(message));
              return false;
            },
          )
          .finally(() => {
            workspaceArchiveInFlight = null;
          });
      }
      return workspaceArchiveInFlight;
    };

    const cleanup = async (): Promise<void> => {
      if (handle && !agentArchived && typeof handle.archive === "function") {
        if (!agentArchiveInFlight) {
          const currentHandle = handle;
          agentArchiveInFlight = withCleanupTimeout(
            Promise.resolve().then(() => currentHandle.archive()),
            cleanupTimeoutMs,
          )
            .then(
              () => {
                agentArchived = true;
                return true;
              },
              () => false,
            )
            .finally(() => {
              agentArchiveInFlight = null;
            });
        }
        await agentArchiveInFlight;
      }

      if (candidateWorkspaceId) {
        await archiveCandidateWorkspace(candidateWorkspaceConfirmed);
        if (candidateWorkspaceId && candidateWorkspaceConfirmed) {
          rememberPendingHiddenWorkspace(paseo, candidateWorkspaceId);
        }
      }
      await drainPendingHiddenWorkspaces(paseo);

      if (workspaceArchived) {
        return;
      }

      const targetWorkspaceId = resolveWorkspaceId(workspace, handle, observedWorkspaceId);
      if (!workspace && !targetWorkspaceId) {
        return;
      }

      if (!ownedWorkspace) {
        if (hasOtherActiveFallbackProbes() || !targetWorkspaceId) {
          return;
        }
        const exclusive = await isFallbackWorkspaceExclusive(
          paseo,
          targetWorkspaceId,
          handle?.id ?? null,
          cleanupTimeoutMs,
        );
        if (!exclusive || hasOtherActiveFallbackProbes()) {
          return;
        }
      }

      await runWorkspaceArchive(workspace, targetWorkspaceId);
    };

    registerCleanup(() => {
      timedOut = true;
      activeFallbackProbes.delete(fallbackProbeToken);
      void cleanup();
    });

    try {
      const modeId = selectProbeMode(catalog, provider);
      const thinkingOptionId = selectLowestThinking(catalog, provider, model);
      const agentOptions: PaseoWorkspaceAgentCreateOptions = {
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
      };

      if (canTryManagedWorkspace) {
        candidateWorkspaceId = generateProbeWorkspaceId();
        try {
          workspace = await paseo.workspaces.create({
            workspaceId: candidateWorkspaceId,
            source: { kind: "managed_directory" },
            background: true,
            title: "HotSwap recovery probe",
            metadata: {
              [NS + "probe"]: true,
            },
          });
          ownedWorkspace = true;
          candidateWorkspaceId = null;
          candidateWorkspaceConfirmed = false;
        } catch (error) {
          if (!isManagedDirectoryUnsupportedError(error)) {
            throw error;
          }
          unsupportedManagedDirectoryApis.add(paseo);
          // Paseo 0.22 plugin sessions without projectless_workspaces create the workspace before filtering the reply.
          if (candidateWorkspaceId && isProjectlessClientRequiredError(error)) {
            candidateWorkspaceConfirmed = true;
            await archiveCandidateWorkspace(true);
          } else {
            candidateWorkspaceId = null;
            candidateWorkspaceConfirmed = false;
          }
          workspace = null;
          ownedWorkspace = false;
        }
      }

      if (timedOut) {
        return { kind: "unavailable", reason: "Live probe timed out", retryable: true };
      }

      if (workspace) {
        if (typeof workspace.agents?.create !== "function") {
          return { kind: "unavailable", reason: "Agent creation unavailable", retryable: false };
        }
        handle = await workspace.agents.create(agentOptions);
      } else {
        if (!canUseLegacyAgentCreate) {
          return { kind: "unavailable", reason: "Agent creation unavailable", retryable: false };
        }
        activeFallbackProbes.add(fallbackProbeToken);
        const cwd = await prepareProbeDirectory(options.handoffsDir);
        if (timedOut) {
          return { kind: "unavailable", reason: "Live probe timed out", retryable: true };
        }
        handle = await paseo.agents.create({
          cwd,
          ...agentOptions,
        });
      }

      observedWorkspaceId = resolveWorkspaceId(workspace, handle, observedWorkspaceId);
      if (timedOut) {
        return { kind: "unavailable", reason: "Live probe timed out", retryable: true };
      }
      if (typeof handle.waitForFinish !== "function") {
        return { kind: "unavailable", reason: "Probe completion wait unavailable", retryable: false };
      }
      const result = await handle.waitForFinish(input.timeoutMs ?? timeoutMs);
      observedWorkspaceId = resolveWorkspaceId(workspace, handle, result.final?.workspaceId ?? observedWorkspaceId);
      if (timedOut) {
        return { kind: "unavailable", reason: "Live probe timed out", retryable: true };
      }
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
      try {
        await cleanup();
      } finally {
        activeFallbackProbes.delete(fallbackProbeToken);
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
      let expireCleanup: (() => void) | undefined;
      const work = withDeadline(
        runLiveProbe(input, key, fn => { expireCleanup = fn; }),
        hardLimitMs,
        () => expireCleanup?.(),
      ).finally(() => {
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
