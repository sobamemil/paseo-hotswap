import type { PaseoApi } from "@getpaseo/client";
import { METADATA_NS } from "../shared/constants";

export interface AgentRouteSnapshot {
  provider: string | null;
  model: string | null;
  routedFrom: string | null;
  status: string | null;
}

/** Read the authoritative provider, active model, route source, and status for one agent without throwing. */
export async function readAgentRoute(paseo: PaseoApi, agentId: string): Promise<AgentRouteSnapshot> {
  const refreshed = await Promise.resolve()
    .then(() => paseo.agents.ref(agentId).refresh())
    .catch(() => null);
  const agent = refreshed?.agent ?? null;
  if (!agent) {
    return { provider: null, model: null, routedFrom: null, status: null };
  }
  const provider = agent.provider?.trim() || agent.runtimeInfo?.provider?.trim() || null;
  const runtimeModel = agent.runtimeInfo?.model?.trim() || null;
  const configuredModel = agent.model?.trim() || null;
  // Preserve sub-provider prefix (e.g. prefix/model) when runtimeInfo only echoes the bare model suffix.
  const model = runtimeModel && configuredModel?.toLowerCase().endsWith(`/${runtimeModel.toLowerCase()}`)
    ? configuredModel
    : runtimeModel || configuredModel;
  const rawRoutedFrom = agent.metadata?.[METADATA_NS + "routedFrom"];
  const routedFrom = typeof rawRoutedFrom === "string" && rawRoutedFrom.trim() ? rawRoutedFrom.trim() : null;
  return { provider, model, routedFrom, status: agent.status ?? null };
}
