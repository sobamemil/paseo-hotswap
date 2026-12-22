import type { PaseoApi } from "@getpaseo/client";
import { METADATA_NS } from "../shared/constants";

export interface AgentRouteSnapshot {
  provider: string | null;
  model: string | null;
  routedFrom: string | null;
  status: string | null;
}

export interface ResolvePrefixedModelOptions {
  configuredModel?: string | null;
  runtimeModel?: string | null;
  routedModel?: string | null;
  fallbackModels?: readonly string[];
}

function sameModelSuffix(prefixed: string, bare: string): boolean {
  return prefixed.toLowerCase().endsWith(`/${bare.toLowerCase()}`);
}

/**
 * Resolve an agent's authoritative model ID while preserving any sub-provider prefix
 * (for example `aistudio2api/gemini-helium`) when runtimeInfo or snapshot only echoes the bare suffix.
 */
export function resolvePrefixedModel(options: ResolvePrefixedModelOptions): string | null {
  const runtimeModel = options.runtimeModel?.trim() || null;
  const configuredModel = options.configuredModel?.trim() || null;
  const routedModel = options.routedModel?.trim() || null;

  let chosen: string | null;
  if (runtimeModel) {
    if (configuredModel && sameModelSuffix(configuredModel, runtimeModel)) {
      chosen = configuredModel;
    } else if (routedModel && sameModelSuffix(routedModel, runtimeModel)) {
      chosen = routedModel;
    } else {
      chosen = runtimeModel;
    }
  } else if (configuredModel) {
    if (routedModel && sameModelSuffix(routedModel, configuredModel)) {
      chosen = routedModel;
    } else {
      chosen = configuredModel;
    }
  } else {
    chosen = routedModel;
  }

  if (!chosen || chosen.includes("/")) {
    return chosen;
  }

  // Recover a unique prefixed match from configured tiers or catalog models without guessing across multiple prefixes.
  const matches = new Map<string, string>();
  for (const candidate of options.fallbackModels ?? []) {
    const trimmed = candidate.trim();
    if (!trimmed || !sameModelSuffix(trimmed, chosen)) continue;
    const key = trimmed.toLowerCase();
    if (!matches.has(key)) matches.set(key, trimmed);
  }
  return matches.size === 1 ? [...matches.values()][0] : chosen;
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
  const rawRoutedTo = agent.metadata?.[METADATA_NS + "routedTo"];
  let routedModel: string | null = null;
  if (typeof rawRoutedTo === "string" && provider) {
    const split = rawRoutedTo.indexOf("::");
    if (split > 0 && rawRoutedTo.slice(0, split).trim().toLowerCase() === provider.toLowerCase()) {
      routedModel = rawRoutedTo.slice(split + 2).trim() || null;
    }
  }
  const model = resolvePrefixedModel({
    configuredModel: agent.model,
    runtimeModel: agent.runtimeInfo?.model,
    routedModel,
  });
  const rawRoutedFrom = agent.metadata?.[METADATA_NS + "routedFrom"];
  const routedFrom = typeof rawRoutedFrom === "string" && rawRoutedFrom.trim() ? rawRoutedFrom.trim() : null;
  return { provider, model, routedFrom, status: agent.status ?? null };
}
