import type {
  PluginOpenScreenInput,
  PluginWorkspaceLayout,
  PluginWorkspaceLayoutState,
} from "@getpaseo/plugin/client";
import type { HandoffSignal } from "../shared/rpc";

export const ARCHIVE_RACE_WINDOW_MS = 5_000;
const MAX_FOLLOWED_HANDOFFS = 200;

export function buildPaseoAgentLink(hostId: string, agentId: string): string | null {
  const host = hostId.trim();
  const agent = agentId.trim();
  if (!host || !agent) return null;
  return `paseo://h/${encodeURIComponent(host)}/agent/${encodeURIComponent(agent)}`;
}

export interface OpenAgentDirectInput {
  hostId: string;
  agentId: string;
  workspaceId?: string | null;
  openExternalUrl?: (url: string) => Promise<void>;
  workspaceLayout?: (workspaceId: string) => PluginWorkspaceLayout;
  openScreen: (input: PluginOpenScreenInput) => void;
}

export async function openAgentDirect(input: OpenAgentDirectInput): Promise<"link" | "layout" | "screen"> {
  const { hostId, agentId, workspaceId, openExternalUrl, workspaceLayout, openScreen } = input;
  const link = buildPaseoAgentLink(hostId, agentId);
  if (link && typeof openExternalUrl === "function") {
    try {
      await openExternalUrl(link);
      return "link";
    } catch {
      // Fall through to workspace layout or dashboard fallback.
    }
  }
  if (workspaceId && typeof workspaceLayout === "function") {
    try {
      workspaceLayout(workspaceId).open(
        { panelId: "paseo/agent", params: { agentId } },
        { intent: "reveal" },
      );
      return "layout";
    } catch {
      // Fall through to dashboard fallback.
    }
  }
  openScreen({ screenId: "status", params: { agentId } });
  return "screen";
}

interface TrackedVisibility {
  workspaceId: string;
  agentId: string;
  paneId: string | null;
  focused: boolean;
  wasVisibleInMain: boolean;
  mountedCount: number;
  unmountedAt: number | null;
  unsubscribe: (() => void) | null;
}

export interface HandoffFollower {
  trackVisibleAgent(workspaceId: string, agentId: string): () => void;
  handleHandoff(signal: HandoffSignal): boolean;
  dispose(): void;
}

function isAgentTab(tab: PluginWorkspaceLayoutState["tabs"][number] | undefined, agentId: string): boolean {
  return tab?.panelId === "paseo/agent" && tab.params.agentId === agentId;
}

function readAgentTabPresence(state: PluginWorkspaceLayoutState, agentId: string) {
  const focusedTab = state.focusedTabId
    ? state.tabs.find(tab => tab.id === state.focusedTabId)
    : undefined;
  if (isAgentTab(focusedTab, agentId)) {
    return { present: true, focused: true, visibleInMain: true, paneId: focusedTab?.paneId ?? null };
  }
  for (const pane of state.panes) {
    if (pane.kind !== "main" || !pane.activeTabId) continue;
    const activeTab = state.tabs.find(tab => tab.id === pane.activeTabId);
    if (isAgentTab(activeTab, agentId)) {
      return { present: true, focused: false, visibleInMain: true, paneId: pane.id };
    }
  }
  const anyTab = state.tabs.find(tab => isAgentTab(tab, agentId));
  return { present: Boolean(anyTab), focused: false, visibleInMain: false, paneId: anyTab?.paneId ?? null };
}

function trackKey(workspaceId: string, agentId: string): string {
  return workspaceId + "\0" + agentId;
}

export function createHandoffFollower(
  workspaceLayout?: (workspaceId: string) => PluginWorkspaceLayout,
  now: () => number = Date.now,
): HandoffFollower {
  const tracked = new Map<string, TrackedVisibility>();
  const followed = new Set<string>();
  let disposed = false;

  function pruneTracked(currentNow: number) {
    for (const [key, entry] of tracked) {
      if (entry.mountedCount <= 0 && entry.unmountedAt !== null && currentNow - entry.unmountedAt > ARCHIVE_RACE_WINDOW_MS) {
        entry.unsubscribe?.();
        tracked.delete(key);
      }
    }
  }

  function rememberFollowed(key: string) {
    followed.delete(key);
    followed.add(key);
    if (followed.size > MAX_FOLLOWED_HANDOFFS) {
      const oldest = followed.values().next().value;
      if (oldest !== undefined) followed.delete(oldest);
    }
  }

  return {
    trackVisibleAgent(workspaceId: string, agentId: string) {
      if (disposed || !workspaceId || !agentId || typeof workspaceLayout !== "function") {
        return () => {};
      }
      const key = trackKey(workspaceId, agentId);
      pruneTracked(now());
      let entry = tracked.get(key);
      if (!entry) {
        entry = {
          workspaceId,
          agentId,
          paneId: null,
          focused: true,
          wasVisibleInMain: true,
          mountedCount: 0,
          unmountedAt: null,
          unsubscribe: null,
        };
        tracked.set(key, entry);
      }
      entry.mountedCount += 1;
      entry.unmountedAt = null;
      const currentEntry = entry;
      const syncFromLayout = () => {
        try {
          const presence = readAgentTabPresence(workspaceLayout(workspaceId).get(), agentId);
          if (presence.present) {
            currentEntry.focused = presence.focused;
            currentEntry.wasVisibleInMain = presence.visibleInMain;
            currentEntry.paneId = presence.paneId;
          } else if (currentEntry.unmountedAt === null) {
            // Preserve last known pane and focus if auto-archive pruned the tab before unmount.
            currentEntry.unmountedAt = now();
          }
        } catch {
          // Ignore unavailable workspace reads during hydration.
        }
      };
      syncFromLayout();
      if (!currentEntry.unsubscribe) {
        try {
          currentEntry.unsubscribe = workspaceLayout(workspaceId).subscribe(syncFromLayout);
        } catch {
          currentEntry.unsubscribe = null;
        }
      }
      let released = false;
      return () => {
        if (released) return;
        released = true;
        currentEntry.mountedCount = Math.max(0, currentEntry.mountedCount - 1);
        if (currentEntry.mountedCount === 0) {
          if (currentEntry.unmountedAt === null) currentEntry.unmountedAt = now();
          currentEntry.unsubscribe?.();
          currentEntry.unsubscribe = null;
        }
      };
    },

    handleHandoff(signal: HandoffSignal) {
      const shouldFollow = signal.kind === "midflight_handoff"
        || (signal.kind === "priority_failback" && signal.autoResumed === true);
      if (disposed || !shouldFollow || !signal.workspaceId) return false;
      if (typeof workspaceLayout !== "function") return false;
      const dedupKey = signal.sourceAgentId + "->" + signal.replacementAgentId;
      if (followed.has(dedupKey)) return false;
      const currentNow = now();
      pruneTracked(currentNow);
      try {
        const layout = workspaceLayout(signal.workspaceId);
        const state = layout.get();
        const live = readAgentTabPresence(state, signal.sourceAgentId);
        let shouldOpen = false;
        let intent: "reveal" | "background" = "reveal";
        let targetPaneId: string | null = null;

        if (live.focused) {
          shouldOpen = true;
          intent = "reveal";
          targetPaneId = live.paneId;
        } else if (live.visibleInMain) {
          shouldOpen = true;
          intent = "background";
          targetPaneId = live.paneId;
        } else if (!live.present) {
          const recent = tracked.get(trackKey(signal.workspaceId, signal.sourceAgentId));
          const withinWindow = recent
            && recent.wasVisibleInMain
            && (recent.mountedCount > 0 || (recent.unmountedAt !== null && currentNow - recent.unmountedAt <= ARCHIVE_RACE_WINDOW_MS));
          if (withinWindow) {
            shouldOpen = true;
            intent = recent.focused ? "reveal" : "background";
            targetPaneId = recent.paneId;
          }
        }

        if (!shouldOpen) return false;
        const validPane = targetPaneId && state.panes.some(pane => pane.kind === "main" && pane.id === targetPaneId)
          ? targetPaneId
          : null;
        layout.open(
          { panelId: "paseo/agent", params: { agentId: signal.replacementAgentId } },
          validPane ? { placement: { type: "pane", paneId: validPane }, intent } : { intent },
        );
        rememberFollowed(dedupKey);
        return true;
      } catch {
        return false;
      }
    },

    dispose() {
      disposed = true;
      for (const entry of tracked.values()) {
        entry.unsubscribe?.();
      }
      tracked.clear();
      followed.clear();
    },
  };
}
