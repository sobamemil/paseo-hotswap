import { candidateKey, type CatalogModel, type CatalogProvider, type ModelTier } from "../shared/types";

type Group = "flagship" | "fast" | "local";
const labels = {
  flagship: ["Flagship", "Primary high-capability models with automatic failover."],
  fast: ["Fast", "Lower-latency models for quick tasks, checks, and routine work."],
  local: ["Local", "Local models kept strictly on-device unless you allow fallback."],
} as const;
const localPrefix = /^(?:ollama|lm[ -]?studio|llama\.?cpp|vllm|mlx|local|koboldcpp|tabbyapi)(?:$|[/ :._-])/i;
const localFamily = /(?:^|[/ .:_-])(?:qwen|llama|gemma|mistral|phi|deepseek)(?=$|[^a-z])/i;
const fastName = /\b(?:haiku|flash|mini|nano|lite|fast|hydrogen|argon|small|turbo)\b/i;
const flagshipName = /\b(?:opus|gpt[ -]?[56]|astra|o[134]|pro|neon|carbon|ultra|max|reasoner|coder[ -]large)\b/i;

function classify(provider: string, model: CatalogModel, hasOpus: boolean): Group {
  const name = (model.id + " " + model.label).replaceAll("_", "-");
  if (localPrefix.test(provider) || localPrefix.test(model.id) ||
      (/^(?:custom|opencode)(?:$|[ .:/_-])/i.test(provider) && localFamily.test(name))) return "local";
  if (fastName.test(name)) return "fast";
  if (/\bsonnet\b/i.test(name)) return hasOpus ? "fast" : "flagship";
  return flagshipName.test(name) ? "flagship" : "fast";
}

function thinking(model: CatalogModel, group: Group) {
  const options = model.thinkingOptions;
  const preference = group === "flagship" ? "high" : group === "fast" ? "low" : undefined;
  return options.find(option => option.id === preference)?.id ?? options.find(option => option.isDefault)?.id;
}

export function suggestStarterTiers(catalog: readonly CatalogProvider[]): { tiers: ModelTier[]; detectedModels: number } {
  const unique = new Map<string, { provider: string; model: CatalogModel }>();
  for (const provider of catalog) {
    if (provider.status === "unavailable" || !provider.id.trim()) continue;
    for (const model of provider.models) {
      if (!model.id.trim()) continue;
      const key = candidateKey(provider.id, model.id);
      if (!unique.has(key)) unique.set(key, { provider: provider.id, model });
    }
  }
  const hasOpus = [...unique.values()].some(({ model }) => /\bopus\b/i.test(model.id + " " + model.label));
  const groups: Record<Group, ModelTier["candidates"]> = { flagship: [], fast: [], local: [] };
  for (const [key, { provider, model }] of unique) {
    const group = classify(provider, model, hasOpus);
    if (groups[group].length >= 6) continue;
    const thinkingOptionId = thinking(model, group);
    groups[group].push({
      id: key, provider, model: model.id, label: model.label.trim() || model.id, enabled: true,
      ...(thinkingOptionId ? { thinkingOptionId } : {}),
    });
  }
  const tiers: ModelTier[] = [];
  for (const group of ["flagship", "fast", "local"] as const) {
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
