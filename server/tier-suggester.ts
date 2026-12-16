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

function providerFamily(provider: CatalogProvider): string {
  const id = provider.id.trim().toLowerCase();
  if (provider.baseProvider?.trim()) {
    return provider.baseProvider.trim().toLowerCase();
  }
  return id.startsWith("better-paseo-antigravity-") ? "antigravity" : id;
}

function isDerivedProvider(provider: CatalogProvider): boolean {
  const id = provider.id.trim().toLowerCase();
  return id.startsWith("better-paseo-antigravity-")
    || Boolean(provider.baseProvider?.trim() && provider.baseProvider.trim().toLowerCase() !== id);
}

function isLocalModel(provider: CatalogProvider, model: CatalogModel, normalizedName: string): boolean {
  const id = provider.id.trim().toLowerCase();
  const base = provider.baseProvider?.trim().toLowerCase();
  const family = providerFamily(provider);
  if (/^opencode-(go|zen|cloud)(?:$|[ .:/_-])/i.test(id)
    || (base !== undefined && /^opencode-(go|zen|cloud)$/.test(base))) return false;
  if (family === "antigravity" || id.startsWith("better-paseo-antigravity-")) return false;
  if (localPrefix.test(id) || (base !== undefined && localPrefix.test(base))) return true;
  if (id === "opencode" || base === "opencode" || /^opencode(?:$|[ .:/_-])/i.test(id)) {
    const upstream = model.id.split("/", 1)[0].toLowerCase();
    if (model.id.includes("/") && cloudProviders.has(upstream)) return false;
    return (model.id.includes("/") && localPrefix.test(upstream)) ||
      model.tags?.some(tag => tag.toLowerCase() === "local") === true ||
      /[(,]\s*local\s*[,)]/i.test(model.label);
  }
  if (cloudProviders.has(id) || cloudProviders.has(id.split(/[:/]/, 1)[0])
    || (base !== undefined && cloudProviders.has(base))) {
    return false;
  }
  return localPrefix.test(model.id) ||
    (/^custom(?:$|[ .:/_-])/i.test(id) && localFamily.test(normalizedName));
}

function classifyTier(provider: CatalogProvider, model: CatalogModel, hasOpus: boolean): TierGroup {
  const name = (model.id + " " + model.label).replaceAll("_", "-");
  if (isLocalModel(provider, model, name)) return "local";
  if (fastName.test(name)) return "fast";
  if (/\bsonnet\b/i.test(name)) return hasOpus ? "fast" : "flagship";
  return flagshipName.test(name) ? "flagship" : "fast";
}

function classifyRole(provider: CatalogProvider, model: CatalogModel): RoleGroup {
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

interface SuggestionEntry {
  key: string;
  provider: CatalogProvider;
  model: CatalogModel;
  index: number;
  derived: boolean;
  family: string;
}

function orderGroupEntries(entries: SuggestionEntry[]): SuggestionEntry[] {
  const clusterOf = (entry: SuggestionEntry) =>
    entry.family + "::" + entry.model.id.trim().toLowerCase();
  const clusterFirst = new Map<string, number>();
  const clusterHasPrimary = new Set<string>();
  for (const entry of entries) {
    const cluster = clusterOf(entry);
    if (!entry.derived) {
      clusterHasPrimary.add(cluster);
      clusterFirst.set(cluster, Math.min(clusterFirst.get(cluster) ?? entry.index, entry.index));
    } else if (!clusterFirst.has(cluster)) {
      clusterFirst.set(cluster, entry.index);
    }
  }
  return [...entries].sort((a, b) => {
    const aCluster = clusterOf(a);
    const bCluster = clusterOf(b);
    const aRank = isDerivedProvider(a.provider) && !clusterHasPrimary.has(aCluster) ? 1 : 0;
    const bRank = isDerivedProvider(b.provider) && !clusterHasPrimary.has(bCluster) ? 1 : 0;
    return aRank - bRank
      || (clusterFirst.get(aCluster) ?? a.index) - (clusterFirst.get(bCluster) ?? b.index)
      || Number(a.derived) - Number(b.derived)
      || a.index - b.index;
  });
}

function groupCap(entries: SuggestionEntry[]): number {
  const primaryClusters = new Set(entries
    .filter(entry => !entry.derived)
    .map(entry => entry.family + "::" + entry.model.id.trim().toLowerCase()));
  const pairedBackups = entries.filter(entry => entry.derived
    && primaryClusters.has(entry.family + "::" + entry.model.id.trim().toLowerCase())).length;
  return Math.min(12, 6 + pairedBackups);
}

export function suggestStarterTiers(
  catalog: readonly CatalogProvider[],
  preset: SuggestionPreset = "tier",
): { tiers: ModelTier[]; detectedModels: number } {
  const catalogIds = new Set(catalog.map(provider => provider.id.trim().toLowerCase()));
  const unique = new Map<string, SuggestionEntry>();
  for (const provider of catalog) {
    if (provider.status === "unavailable" || !provider.id.trim()) continue;
    for (const model of provider.models) {
      if (!model.id.trim()) continue;
      const key = candidateKey(provider.id, model.id);
      if (!unique.has(key)) {
        const id = provider.id.trim().toLowerCase();
        const dash = id.lastIndexOf("-");
        const suffixDerived = dash > 0 && catalogIds.has(id.slice(0, dash));
        unique.set(key, {
          key, provider, model, index: unique.size,
          derived: isDerivedProvider(provider) || suffixDerived,
          family: provider.baseProvider?.trim()
            ? providerFamily(provider)
            : suffixDerived ? id.slice(0, dash) : providerFamily(provider),
        });
      }
    }
  }
  const hasOpus = preset === "tier" && [...unique.values()].some(({ model }) => /\bopus\b/i.test(model.id + " " + model.label));
  const order = presetOrder[preset];
  const buckets = Object.fromEntries(order.map(group => [group, [] as SuggestionEntry[]])) as Record<Group, SuggestionEntry[]>;
  for (const entry of unique.values()) {
    const group = preset === "role"
      ? classifyRole(entry.provider, entry.model)
      : classifyTier(entry.provider, entry.model, hasOpus);
    buckets[group].push(entry);
  }
  const groups = Object.fromEntries(order.map(group => {
    const ordered = orderGroupEntries(buckets[group]);
    const candidates = ordered.slice(0, groupCap(ordered)).map(({ key, provider, model }) => {
      const thinkingOptionId = thinking(model, group);
      return {
        id: key, provider: provider.id, model: model.id, label: model.label.trim() || model.id, enabled: true,
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
      };
    });
    return [group, candidates];
  })) as Record<Group, ModelTier["candidates"]>;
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
