import type { SuggestionPreset } from "../shared/rpc";
import { candidateKey, type CatalogModel, type CatalogProvider, type ModelTier } from "../shared/types";

export type { SuggestionPreset } from "../shared/rpc";

type TierGroup = "flagship" | "fast" | "local";
type RoleGroup = "orchestrator" | "worker" | "reviewer" | "local";
type Group = TierGroup | RoleGroup;

const labels: Record<Group, readonly [string, string]> = {
  flagship: ["Flagship", "Primary high-capability models with automatic failover."],
  fast: ["Fast", "Lower-latency models for quick tasks, checks, and routine work."],
  orchestrator: ["Orchestrator", "Planning and coordination models with automatic failover."],
  worker: ["Worker", "Implementation and coding models for execution tasks."],
  reviewer: ["Reviewer", "Independent review and verification models."],
  local: ["Local", "Local models kept strictly on-device unless you allow fallback."],
};
const presetOrder: Record<SuggestionPreset, readonly Group[]> = {
  tier: ["flagship", "fast", "local"],
  role: ["orchestrator", "worker", "reviewer", "local"],
};
const localPrefix = /^(?:ollama|lm[ -]?studio|llama\.?cpp|vllm|mlx|local|koboldcpp|tabbyapi)(?:$|[/ :._-])/i;
const localFamily = /(?:^|[/ .:_-])(?:qwen|llama|gemma|mistral|phi|deepseek)(?=$|[^a-z])/i;
const fastName = /\b(?:haiku|flash|mini|nano|lite|fast|hydrogen|argon|small|turbo)\b/i;
const flagshipName = /\b(?:opus|gpt[ -]?[56]|astra|o[134]|pro|neon|carbon|ultra|max|reasoner|coder[ -]large)\b/i;
const reviewerName = /\b(?:reviewer|carbon|opus|o1|reasoner)\b/i;
const workerName = /\b(?:worker|astra|codex|sonnet|haiku|hydrogen|flash|mini|nano|lite|fast|argon|small|turbo)\b/i;
const orchestratorName = /\b(?:neon|pro|gpt[ -]?5|o[34])\b/i;

function isLocalModel(provider: string, model: CatalogModel, normalizedName: string): boolean {
  return localPrefix.test(provider) || localPrefix.test(model.id) ||
    (/^(?:custom|opencode)(?:$|[ .:/_-])/i.test(provider) && localFamily.test(normalizedName));
}

function classifyTier(provider: string, model: CatalogModel, hasOpus: boolean): TierGroup {
  const name = (model.id + " " + model.label).replaceAll("_", "-");
  if (isLocalModel(provider, model, name)) return "local";
  if (fastName.test(name)) return "fast";
  if (/\bsonnet\b/i.test(name)) return hasOpus ? "fast" : "flagship";
  return flagshipName.test(name) ? "flagship" : "fast";
}

function classifyRole(provider: string, model: CatalogModel): RoleGroup {
  const name = (model.id + " " + model.label).replaceAll("_", "-");
  if (isLocalModel(provider, model, name)) return "local";
  if (reviewerName.test(name)) return "reviewer";
  if (workerName.test(name)) return "worker";
  if (orchestratorName.test(name)) return "orchestrator";
  return "worker";
}

function thinking(model: CatalogModel, group: Group) {
  const options = model.thinkingOptions;
  if (group === "worker") {
    return options.find(option => option.id === "medium")?.id
      ?? options.find(option => option.id === "low")?.id
      ?? options.find(option => option.isDefault)?.id;
  }
  const preference = group === "flagship" || group === "orchestrator" || group === "reviewer"
    ? "high"
    : group === "fast"
      ? "low"
      : undefined;
  return options.find(option => option.id === preference)?.id ?? options.find(option => option.isDefault)?.id;
}

export function suggestStarterTiers(
  catalog: readonly CatalogProvider[],
  preset: SuggestionPreset = "tier",
): { tiers: ModelTier[]; detectedModels: number } {
  const unique = new Map<string, { provider: string; model: CatalogModel }>();
  for (const provider of catalog) {
    if (provider.status === "unavailable" || !provider.id.trim()) continue;
    for (const model of provider.models) {
      if (!model.id.trim()) continue;
      const key = candidateKey(provider.id, model.id);
      if (!unique.has(key)) unique.set(key, { provider: provider.id, model });
    }
  }
  const hasOpus = preset === "tier" && [...unique.values()].some(({ model }) => /\bopus\b/i.test(model.id + " " + model.label));
  const order = presetOrder[preset];
  const groups = Object.fromEntries(order.map(group => [group, [] as ModelTier["candidates"]])) as Record<Group, ModelTier["candidates"]>;
  for (const [key, { provider, model }] of unique) {
    const group = preset === "role" ? classifyRole(provider, model) : classifyTier(provider, model, hasOpus);
    if (groups[group].length >= 6) continue;
    const thinkingOptionId = thinking(model, group);
    groups[group].push({
      id: key, provider, model: model.id, label: model.label.trim() || model.id, enabled: true,
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    });
  }
  const tiers: ModelTier[] = [];
  for (const group of order) {
    const candidates = groups[group];
    if (!candidates.length) continue;
    const [name, description] = labels[group];
    tiers.push({
      id: "tier-" + group, name, description, candidates,
      localOnly: group === "local", onAllExhausted: "keep_original", fallbackTierId: null,
    });
  }
  return { tiers, detectedModels: unique.size };
}
