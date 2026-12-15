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
const localPrefix = /^(?:ollama|lm[ -]?studio|llama\.?cpp|vllm|mlx|local|koboldcpp|tabbyapi|jan|sglang|localai)(?:$|[/ :._-])/i;
const localFamily = /(?:^|[/ .:_-])(?:qwen|llama|gemma|mistral|phi|deepseek)(?=$|[^a-z])/i;
const cloudProviders = new Set([
  "openai", "anthropic", "claude-code", "codex", "google", "gemini", "gemini-cli",
  "google-ai", "google-ai-studio", "aistudio", "vertex", "google-vertex",
  "bedrock", "amazon-bedrock", "aws-bedrock", "azure", "azure-openai",
  "copilot", "github-copilot", "cursor", "antigravity", "better-paseo-antigravity",
  "deepseek", "mistral", "openrouter", "groq", "together", "fireworks", "cerebras",
  "xai", "moonshot", "zhipu", "minimax", "dashscope", "alibaba", "perplexity", "cohere",
  "opencode", "opencode-go", "opencode-zen", "opencode-cloud",
]);
const fastName = /\b(?:haiku|flash|mini|nano|lite|fast|hydrogen|argon|small|turbo|micro|scout|instant|air|spark)\b/i;
const flagshipName = /\b(?:opus|gpt[ -]?(?:[56]|4o|4\.1)|astra|o[134]|pro|neon|carbon|ultra|max|reasoner|grok[ -]?[34]|r1|v3|large|kimi[ -]?k\d|glm[ -]?[45]|minimax[ -]?m\d|maverick|magistral|command[ -]?a|nova[ -]?(?:pro|premier))\b/i;
const reviewerName = /\b(?:reviewer|carbon|opus|o1|reasoner|r1|magistral)\b/i;
const workerName = /\b(?:worker|astra|codex|sonnet|devstral|codestral|coder|grok[ -]?code)\b/i;
const orchestratorName = /\b(?:neon|pro|gpt[ -]?(?:5|4\.1)|o[34]|grok[ -]?[34]|mistral[ -]?large|kimi[ -]?k\d|glm[ -]?[45]|v3)\b/i;

function isLocalModel(provider: string, model: CatalogModel, normalizedName: string): boolean {
  if (/^opencode-(go|zen|cloud)(?:$|[ .:/_-])/i.test(provider)) return false;
  if (localPrefix.test(provider)) return true;
  if (/^opencode(?:$|[ .:/_-])/i.test(provider)) {
    const upstream = model.id.split("/", 1)[0].toLowerCase();
    if (model.id.includes("/") && cloudProviders.has(upstream)) return false;
    return (model.id.includes("/") && localPrefix.test(upstream)) ||
      model.tags?.some(tag => tag.toLowerCase() === "local") === true ||
      /[(,]\s*local\s*[,)]/i.test(model.label);
  }
  const normalizedProvider = provider.trim().toLowerCase();
  if (cloudProviders.has(normalizedProvider) || cloudProviders.has(normalizedProvider.split(/[:/]/, 1)[0])) {
    return false;
  }
  return localPrefix.test(model.id) ||
    (/^custom(?:$|[ .:/_-])/i.test(provider) && localFamily.test(normalizedName));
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
  if (fastName.test(name) || workerName.test(name)) return "worker";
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
