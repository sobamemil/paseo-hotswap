import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { z } from "zod";
import { PLUGIN_ID } from "../shared/constants";
import type { HandoffSignal } from "../shared/rpc";
import {
  candidateKey, CooldownEntrySchema, LegacyRoutingEventKindSchema, RoutingEventSchema,
  type CooldownEntry, type LimitReason, type RoutingEvent,
} from "../shared/types";

export interface CooldownInput {
  provider: string;
  model: string;
  reason: LimitReason;
  detail: string;
  expiresAt: Date;
  now?: Date;
  resetKnown?: boolean;
  /** When true, never shorten an active cooldown or overwrite a longer manual pause. */
  preserveLongerExpiry?: boolean;
}

export interface HandoffRecord {
  replacementAgentId: string;
  lastUserMessageAt: string | null;
  fromKey: string;
}

export interface HandoffRecordContext {
  lastUserMessageAt?: string | null;
  fromKey?: string;
}

export interface CooldownStore {
  load(): Promise<void>;
  isCoolingDown(provider: string, model: string, now?: Date): CooldownEntry | null;
  listActive(now?: Date): CooldownEntry[];
  listHistory(): RoutingEvent[];
  setCooldown(input: CooldownInput): Promise<CooldownEntry>;
  clearCooldown(key: string): Promise<boolean>;
  /** Clears only the exact cooldown generation that was read. A newer cooldown for the key is kept. */
  clearCooldownIf(expected: CooldownEntry): Promise<boolean>;
  /** Replaces only the exact cooldown generation that was read. Resolves null when it changed. */
  replaceCooldownIf(expected: CooldownEntry, input: CooldownInput): Promise<CooldownEntry | null>;
  clearAllCooldowns(): Promise<number>;
  recordEvent(event: Omit<RoutingEvent, "id" | "at"> & { at?: string }): Promise<RoutingEvent>;
  hasHandledTurn(key: string): boolean;
  markTurnHandled(key: string): Promise<void>;
  hasRelayedOrigin(originId: string): boolean;
  markOriginRelayed(originId: string): Promise<boolean>;
  getHandoffTarget(sourceAgentId: string): string | undefined;
  getHandoffRecord(sourceAgentId: string): HandoffRecord | undefined;
  recordHandoffTarget(sourceAgentId: string, replacementAgentId: string, context?: HandoffRecordContext): void;
  getRevision(): number;
  onChange(listener: (revision: number) => void): () => void;
  emitHandoff(signal: HandoffSignal): void;
  onHandoff(listener: (signal: HandoffSignal) => void): () => void;
  pruneExpired(now?: Date): Promise<number>;
}

const normalizeKey = (key: string) => key.trim().toLowerCase();

function sameCooldownGeneration(a: CooldownEntry, b: CooldownEntry): boolean {
  return normalizeKey(a.key) === normalizeKey(b.key) && a.createdAt === b.createdAt
    && a.expiresAt === b.expiresAt && a.reason === b.reason;
}

function cooldownRow({ provider, model, reason, detail, expiresAt, now = new Date(), resetKnown = false }: CooldownInput) {
  return CooldownEntrySchema.parse({
    key: normalizeKey(candidateKey(provider, model)),
    provider,
    model,
    reason,
    detail,
    createdAt: now.toISOString(),
    expiresAt: expiresAt.toISOString(),
    resetKnown: Boolean(resetKnown),
  });
}

const legacyKinds = new Set<string>(LegacyRoutingEventKindSchema.options);

function recentHistory(events: RoutingEvent[]): RoutingEvent[] {
  return events.sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 100);
}

const stateSchema = z.object({
  revision: z.number().int().nonnegative().default(0),
  cooldowns: z.array(CooldownEntrySchema),
  history: z.array(z.unknown()),
  recoveryHistory: z.array(z.unknown()).optional(),
  handledTurnIds: z.array(z.string()).default([]),
  relayedOriginIds: z.array(z.string()).default([]),
}).transform(({ history, recoveryHistory = [], ...state }) => ({
  ...state,
  // One unknown event must not invalidate the cooldowns or the other history entries.
  history: recentHistory([...history, ...recoveryHistory].flatMap(value => {
    const event = RoutingEventSchema.safeParse(value);
    return event.success ? [event.data] : [];
  })),
}));
type State = z.infer<typeof stateSchema>;
function empty(): State {
  return { revision: 0, cooldowns: [], history: [], handledTurnIds: [], relayedOriginIds: [] };
}

export function createCooldownStore(options: { stateDir?: string } = {}): CooldownStore {
  const paseoHome = process.env.PASEO_HOME?.trim() || path.join(homedir(), ".paseo");
  const dir = options.stateDir ?? path.join(paseoHome, "plugin-data", PLUGIN_ID);
  const file = path.join(dir, "state.json");
  const listeners = new Set<(revision: number) => void>();
  const handoffListeners = new Set<(signal: HandoffSignal) => void>();
  const handoffTargets = new Map<string, HandoffRecord>();
  let state = empty();
  let queue = Promise.resolve();
  function enqueue<T>(work: () => Promise<T>): Promise<T> {
    const next = queue.then(work);
    queue = next.then(() => undefined, () => undefined);
    return next;
  }
  async function checkPath(name: string, directory: boolean) {
    const info = await lstat(name).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (info && (info.isSymbolicLink() || !(directory ? info.isDirectory() : info.isFile()))) {
      throw Object.assign(new Error("Unsafe router state path"), { code: "EINVAL" });
    }
  }
  async function readState() {
    await checkPath(dir, true);
    await checkPath(file, false);
    const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
    try { return await handle.readFile("utf8"); } finally { await handle.close(); }
  }
  async function persist(next: State) {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await checkPath(dir, true);
    await checkPath(file, false);
    const directory = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    try { await directory.chmod(0o700); } finally { await directory.close(); }
    const tmp = file + "." + process.pid + "." + randomUUID() + ".tmp";
    try {
      const history = next.history.filter(event => legacyKinds.has(event.kind));
      const recoveryHistory = next.history.filter(event => !legacyKinds.has(event.kind));
      const persisted = { ...next, history, ...(recoveryHistory.length ? { recoveryHistory } : {}) };
      await writeFile(tmp, JSON.stringify(persisted), { mode: 0o600, flag: "wx" });
      await rename(tmp, file);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
    state = next;
    for (const listener of listeners) {
      try { listener(next.revision); } catch { /* A subscriber cannot roll back a committed write. */ }
    }
  }
  function change<T>(apply: (draft: State) => T, dirty: (result: T) => boolean = () => true) {
    return enqueue(async () => {
      const draft = structuredClone(state);
      const result = apply(draft);
      if (dirty(result)) {
        draft.revision++;
        await persist(draft);
      }
      return structuredClone(result);
    });
  }
  function remove(match: (row: CooldownEntry) => boolean) {
    return change(draft => {
      const before = draft.cooldowns.length;
      draft.cooldowns = draft.cooldowns.filter(row => !match(row));
      return before - draft.cooldowns.length;
    }, count => count > 0);
  }
  return {
    load: () => enqueue(async () => {
      try {
        const loaded = stateSchema.parse(JSON.parse(await readState()));
        loaded.handledTurnIds = [...new Set(loaded.handledTurnIds)].slice(-500);
        state = loaded;
      } catch (err) {
        if (err instanceof Error && "code" in err && err.code !== "ENOENT") throw err;
        state = empty();
        console.warn("[hotswap] Missing or invalid state. Starting clean.");
      }
    }),
    isCoolingDown(provider, model, now = new Date()) {
      const key = normalizeKey(candidateKey(provider, model));
      const row = state.cooldowns.find(c => normalizeKey(c.key) === key && Date.parse(c.expiresAt) > now.getTime());
      return row ? { ...row } : null;
    },
    listActive: (now = new Date()) =>
      state.cooldowns.filter(c => Date.parse(c.expiresAt) > now.getTime()).map(c => ({ ...c })),
    listHistory: () => state.history.map(e => ({ ...e })),
    setCooldown: input => change(draft => {
      const row = cooldownRow(input);
      const nowMs = (input.now ?? new Date()).getTime();
      if (input.preserveLongerExpiry) {
        const existing = draft.cooldowns.find(c => normalizeKey(c.key) === row.key);
        const existingExpiresMs = existing ? Date.parse(existing.expiresAt) : NaN;
        const newExpiresMs = Date.parse(row.expiresAt);
        if (existing && Number.isFinite(existingExpiresMs) && existingExpiresMs > nowMs) {
          if (existingExpiresMs > newExpiresMs) {
            if (existing.reason === "manual") return { ...existing };
            row.expiresAt = existing.expiresAt;
            row.resetKnown = existing.resetKnown;
          } else if (existingExpiresMs === newExpiresMs && !existing.resetKnown) {
            row.resetKnown = false;
          }
        }
      }
      draft.cooldowns = [row, ...draft.cooldowns.filter(c => normalizeKey(c.key) !== row.key)];
      return row;
    }),
    replaceCooldownIf: (expected, input) => change(draft => {
      if (!draft.cooldowns.some(c => sameCooldownGeneration(c, expected))) {
        return null;
      }
      const row = cooldownRow(input);
      draft.cooldowns = [row, ...draft.cooldowns.filter(c => normalizeKey(c.key) !== row.key)];
      return row;
    }, result => result !== null),
    clearCooldownIf: async expected => (await remove(row => sameCooldownGeneration(row, expected))) > 0,
    clearCooldown: async key => (await remove(row => normalizeKey(row.key) === normalizeKey(key))) > 0,
    clearAllCooldowns: () => remove(() => true),
    pruneExpired: (now = new Date()) => remove(row => !(Date.parse(row.expiresAt) > now.getTime())),
    recordEvent: event => change(draft => {
      const row = RoutingEventSchema.parse({ ...event, id: randomUUID(), at: event.at ?? new Date().toISOString() });
      draft.history = recentHistory([row, ...draft.history]);
      return row;
    }),
    hasHandledTurn: key => state.handledTurnIds.includes(key),
    markTurnHandled: async key => {
      await change(draft => {
        if (draft.handledTurnIds.includes(key)) return false;
        draft.handledTurnIds.push(key);
        if (draft.handledTurnIds.length > 500) draft.handledTurnIds.shift();
        return true;
      }, Boolean);
    },
    hasRelayedOrigin: originId => state.relayedOriginIds.includes(originId),
    markOriginRelayed: originId => change(draft => {
      if (draft.relayedOriginIds.includes(originId)) return false;
      draft.relayedOriginIds.push(originId);
      if (draft.relayedOriginIds.length > 500) draft.relayedOriginIds.shift();
      return true;
    }, Boolean),
    getHandoffTarget: sourceAgentId => handoffTargets.get(sourceAgentId)?.replacementAgentId,
    getHandoffRecord(sourceAgentId) {
      const record = handoffTargets.get(sourceAgentId);
      return record ? { ...record } : undefined;
    },
    recordHandoffTarget(sourceAgentId, replacementAgentId, context) {
      handoffTargets.delete(sourceAgentId);
      handoffTargets.set(sourceAgentId, {
        replacementAgentId,
        lastUserMessageAt: context?.lastUserMessageAt ?? null,
        fromKey: context?.fromKey ?? "",
      });
      if (handoffTargets.size > 500) {
        const oldest = handoffTargets.keys().next().value;
        if (oldest !== undefined) {
          handoffTargets.delete(oldest);
        }
      }
    },
    getRevision: () => state.revision,
    onChange(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    emitHandoff(signal) {
      for (const listener of handoffListeners) {
        try { listener({ ...signal }); } catch { /* A subscriber cannot fail a committed handoff. */ }
      }
    },
    onHandoff(listener) {
      handoffListeners.add(listener);
      return () => { handoffListeners.delete(listener); };
    },
  };
}
