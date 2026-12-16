import { distinctProviderLabel, resolveFriendlyDisplay, splitAccountTag, type CatalogProvider } from "../shared/types";

type ActiveModel = {
  provider?: string | null;
  model?: string | null;
  providers: readonly CatalogProvider[];
};

type PillInput = ActiveModel & {
  source: unknown;
  isCurrentModelCooling: boolean;
  isRunning?: boolean;
  runningLabel: string;
  alwaysShow: boolean;
  routedLabel: string;
  coolingLabel: string;
  titleLabel: string;
};

export interface LiveAgentRoute {
  status?: string | null;
  provider: string | null | undefined;
  model: string | null | undefined;
  source: unknown;
}

export interface FallbackAgentRoute {
  status?: string | null;
  provider: string | null;
  model: string | null;
  routedFrom: string | null;
}

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SUBPROVIDER_SLUG_RE = /^([a-z0-9][a-z0-9._-]*)\/(.+)$/i;
const AGGREGATOR_PROVIDERS = new Set(["opencode", "openrouter", "litellm", "gateway", "proxy", "router"]);

const PROVIDER_ALIASES: Readonly<Record<string, string>> = {
  "claude-code": "Claude Code",
  "better-paseo-antigravity": "Antigravity",
  "gemini-cli": "Gemini CLI",
  "azure-openai": "Azure OpenAI",
  "amazon-bedrock": "Bedrock",
  "vertex-ai": "Vertex",
  "together-ai": "Together",
  "fireworks-ai": "Fireworks",
  "moonshot-ai": "Moonshot",
  zhipuai: "Zhipu",
  dashscope: "DashScope",
  minimax: "MiniMax",
  mlx: "MLX",
  aistudio: "AI Studio",
  "ai-studio": "AI Studio",
  "google-ai-studio": "AI Studio",
  "google-ai": "Google AI",
  "google-vertex": "Vertex",
  vertex: "Vertex",
  "aws-bedrock": "Bedrock",
  bedrock: "Bedrock",
  "github-copilot": "Copilot",
  copilot: "Copilot",
  openai: "OpenAI",
  anthropic: "Anthropic",
  openrouter: "OpenRouter",
  opencode: "OpenCode",
  deepseek: "DeepSeek",
  xai: "xAI",
  lmstudio: "LM Studio",
  "lm-studio": "LM Studio",
  llamacpp: "llama.cpp",
  "llama-cpp": "llama.cpp",
  "llama.cpp": "llama.cpp",
  vllm: "vLLM",
  ollama: "Ollama",
};

const PROVIDER_WORDS: Readonly<Record<string, string>> = {
  ai: "AI",
  api: "API",
  cli: "CLI",
  mlx: "MLX",
  minimax: "MiniMax",
  dashscope: "DashScope",
  aws: "AWS",
  deepseek: "DeepSeek",
  gcp: "GCP",
  gpt: "GPT",
  lm: "LM",
  llm: "LLM",
  openai: "OpenAI",
  opencode: "OpenCode",
  openrouter: "OpenRouter",
  vllm: "vLLM",
  xai: "xAI",
};

const MODEL_WORDS: Readonly<Record<string, string>> = {
  chatgpt: "ChatGPT",
  gguf: "GGUF",
  mlx: "MLX",
  fp8: "FP8",
  bf16: "BF16",
  llama: "Llama",
  kimi: "Kimi",
  grok: "Grok",
  gemma: "Gemma",
  mistral: "Mistral",
  deepseek: "DeepSeek",
  glm: "GLM",
  gpt: "GPT",
  minimax: "MiniMax",
  qwen: "Qwen",
};

function readable(value: string): string {
  return UUID_RE.test(value) ? "" : value.trim();
}

function isAggregatorProvider(providerId: string, providerLabel: string): boolean {
  const id = providerId.trim().toLowerCase();
  const label = providerLabel.trim().toLowerCase();
  if (!id) return true;
  if (AGGREGATOR_PROVIDERS.has(id) || AGGREGATOR_PROVIDERS.has(label)) return true;
  return id.startsWith("opencode") || id.startsWith("openrouter") || id.startsWith("litellm")
    || id.endsWith("-proxy") || id.endsWith("-gateway") || id.endsWith("-router");
}

function stripTrailingParenthetical(value: string): string {
  const { base, tag } = splitAccountTag(value);
  return tag ? value.trim() : base.replace(/\s*\([^()]*\)\s*$/, "").trim();
}

export function formatProviderLabel(raw: string): string {
  const clean = readable(raw);
  if (!clean) return "";
  const { base: taggedBase, tag } = splitAccountTag(clean);
  if (tag) {
    return `${formatProviderLabel(taggedBase)} (${tag})`;
  }
  const slug = clean.trim().toLowerCase();
  if (slug.startsWith("better-paseo-antigravity-")) {
    return `Antigravity (${slug.slice("better-paseo-antigravity-".length)})`;
  }
  const base = stripTrailingParenthetical(clean) || clean;
  const lower = base.toLowerCase();
  if (lower === "better paseo antigravity" || lower === "better-paseo-antigravity") return "Antigravity";
  if (/[A-Z]/.test(base) && /\s/.test(base)) return base;

  if (Object.hasOwn(PROVIDER_ALIASES, lower)) return PROVIDER_ALIASES[lower];

  const stripped = lower
    .replace(/2api$/i, "")
    .replace(/[-_](?:plan|proxy)$/i, "")
    .trim();
  const normalized = stripped || lower;
  if (Object.hasOwn(PROVIDER_ALIASES, normalized)) return PROVIDER_ALIASES[normalized];

  if (/[A-Z]/.test(base) && !/[-_]/.test(base)) return base;

  return normalized
    .split(/[-_]+/)
    .filter(Boolean)
    .map(word => Object.hasOwn(PROVIDER_WORDS, word) ? PROVIDER_WORDS[word] : word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

function humanizeModelSlug(value: string): string {
  if (!value || /\s/.test(value)) return value;
  if (/^o\d+(?:-mini)?$/i.test(value)) return value.toLowerCase();
  const tokens = value.split("-").filter(Boolean).flatMap(part =>
    /^q\d_[a-z0-9_]+$/i.test(part) ? [part] : part.split("_").filter(Boolean),
  ).map(token => {
    const lower = token.toLowerCase();
    if (/^q\d_/.test(lower)) return lower.toUpperCase();
    if (Object.hasOwn(MODEL_WORDS, lower)) return MODEL_WORDS[lower];
    if (/^o\d+$/.test(lower) || /^\d+(?:\.\d+)*$/.test(lower) || lower === "4o") return lower;
    if (/^\d+(?:\.\d+)?[bm]$/.test(lower) || /^a\d+b$/.test(lower)) return lower.toUpperCase();
    return token[0].toUpperCase() + token.slice(1);
  });
  return tokens.join(" ")
    .replace(/\bGPT (?=\d)/g, "GPT-")
    .replace(/^(Claude (?:Opus|Sonnet|Haiku) \d+) (\d{1,2})\b/i, "$1.$2");
}

function normalizeModelText(value: string): string {
  return value
    .replace(/(\d)-([A-Z])/g, "$1 $2")
    .replace(/([A-Za-z0-9])-(\d+(?:\.\d+)?[bB]\b)/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
}

function shouldStripModelParenthetical(base: string, note: string, providerNames: readonly string[]): boolean {
  const trimmedNote = note.trim().toLowerCase();
  if (!trimmedNote) return true;
  if (/[·,/:]|\s/.test(trimmedNote)) return true;
  if (providerNames.some(name => {
    const lower = name.trim().toLowerCase();
    return Boolean(lower) && (trimmedNote === lower || trimmedNote.includes(lower) || lower.includes(trimmedNote));
  })) {
    return true;
  }
  return base.trim().split(/\s+/).length >= 2;
}

function stripRedundantProviderNote(value: string, providerNames: readonly string[]): string {
  const match = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(value);
  if (!match) return value;
  const note = match[2].trim().toLowerCase();
  const duplicatesProvider = providerNames.some(name => {
    const lower = name.trim().toLowerCase();
    return Boolean(lower) && (note === lower || note.startsWith(lower + ",") || note.startsWith(lower + " "));
  });
  return duplicatesProvider ? match[1].trim() : value;
}

function compactModelLabel(value: string, providerNames: readonly string[]): string {
  let text = value.trim();
  const paren = /^(.+?)\s*\(([^()]+)\)\s*$/.exec(text);
  if (paren && shouldStripModelParenthetical(paren[1], paren[2], providerNames)) {
    text = paren[1].trim();
  }
  const paramTail = /^(.+?[A-Za-z].*?\b\d+(?:\.\d+)?[bB])(?:[\s_-]+.+)$/.exec(text);
  if (paramTail) {
    text = paramTail[1].trim();
  }
  return normalizeModelText(text);
}

function joinIdentity(providerName: string, modelName: string): string {
  if (providerName && modelName && providerName.toLowerCase() !== modelName.toLowerCase()) {
    return `${providerName} · ${modelName}`;
  }
  return modelName || providerName;
}

const lastRevisions = new WeakMap<object, Map<string, number>>();

// Query clients have independent caches. A daemon restart can reset revisions to a smaller value.
export function shouldInvalidateRevision(
  client: object, hostId: string, revision: number, cachedRevision?: number,
): boolean {
  let byHost = lastRevisions.get(client);
  if (!byHost) {
    byHost = new Map();
    lastRevisions.set(client, byHost);
  }
  if (byHost.get(hostId) === revision) return false;
  byHost.set(hostId, revision);
  return cachedRevision !== revision;
}

/** Merge live reactive agent store fields with the authoritative server RPC fallback. */
export function mergeAgentRoute(live: LiveAgentRoute, fallback?: FallbackAgentRoute | null) {
  const liveProvider = live.provider?.trim() || null;
  const fallbackProvider = fallback?.provider?.trim() || null;
  const sameProvider = !liveProvider || !fallbackProvider
    || liveProvider.toLowerCase() === fallbackProvider.toLowerCase();
  const provider = liveProvider || fallbackProvider;
  const liveModel = live.model?.trim() || null;
  const fallbackModel = sameProvider ? (fallback?.model?.trim() || null) : null;
  const prefixed = liveModel && fallbackModel && liveModel.toLowerCase().endsWith("/" + fallbackModel.toLowerCase());
  const model = prefixed ? liveModel : fallbackModel || liveModel;
  const liveSource = typeof live.source === "string" && live.source.trim() ? live.source.trim() : null;
  const fallbackSource = typeof fallback?.routedFrom === "string" && fallback.routedFrom.trim()
    ? fallback.routedFrom.trim()
    : null;
  const status = live.status || fallback?.status || null;
  return { provider, model, source: liveSource || fallbackSource, status };
}

/** Share the same readable provider and model identity between the composer pill and its popover. */
export function activeModelDisplay({ providers, provider, model }: ActiveModel) {
  const id = provider?.trim() ?? "";
  const raw = model?.trim() ?? "";
  const catalogProvider = providers.find(entry => entry.id.toLowerCase() === id.toLowerCase());
  const catalogModel = catalogProvider?.models.find(
    entry => entry.id.toLowerCase() === raw.toLowerCase()
      || entry.aliases.some(alias => alias.toLowerCase() === raw.toLowerCase()),
  );
  const { providerLabel: resolvedProvider, modelLabel: resolvedModel } = resolveFriendlyDisplay(providers, id, raw);

  const slash = isAggregatorProvider(id, resolvedProvider) ? SUBPROVIDER_SLUG_RE.exec(raw) : null;
  const subProviderRaw = slash && readable(slash[1]) ? slash[1] : "";
  const rawModelRemainder = slash && subProviderRaw ? slash[2] : raw;

  const upstream = formatProviderLabel(subProviderRaw);
  const host = catalogProvider
    ? formatProviderLabel(distinctProviderLabel(providers, catalogProvider))
    : formatProviderLabel(id);
  // OpenRouter namespaces identify model publishers. OpenCode prefixes identify the active provider.
  const publisher = id.toLowerCase() === "openrouter" && upstream !== host ? upstream : "";
  const shortProvider = publisher ? host : upstream || host;

  let value = (catalogModel?.label.trim() ? resolvedModel.trim() : rawModelRemainder) || raw;
  const prefixes = [id, resolvedProvider, shortProvider, upstream, subProviderRaw]
    .filter(Boolean)
    .map(prefix => prefix.toLowerCase());
  for (let match; (match = /^(.+?)\s*(?:::|\/|·)\s*/.exec(value));) {
    if (!prefixes.includes(match[1].toLowerCase())) break;
    value = value.slice(match[0].length);
  }

  const cleanValue = readable(value) || readable(rawModelRemainder) || readable(raw);
  const fromCatalog = Boolean(catalogModel?.label.trim());
  const providerNames = [shortProvider, subProviderRaw, id, resolvedProvider].filter(Boolean);
  const readableModel = fromCatalog && cleanValue !== rawModelRemainder
    ? cleanValue
    : humanizeModelSlug(cleanValue);
  const fullModel = readableModel
    ? normalizeModelText(stripRedundantProviderNote(readableModel, providerNames))
    : "";
  const shortModel = readableModel
    ? compactModelLabel(readableModel, providerNames)
    : "";

  const label = joinIdentity(shortProvider, shortModel);
  const showPublisher = publisher && !fullModel.toLowerCase().startsWith(publisher.toLowerCase() + " ");
  const combined = joinIdentity(showPublisher ? joinIdentity(shortProvider, publisher) : shortProvider, fullModel || shortModel);
  return { providerLabel: shortProvider, modelLabel: shortModel, label, combined };
}

const PILL_LIMIT = 17;
const PILL_PROVIDERS = new Map([
  ["antigravity", "AG"], ["ai studio", "AIS"], ["google ai", "G-AI"], ["google ai plan", "G-AI"],
  ["claude code", "Claude"], ["gemini cli", "Gemini"], ["azure openai", "Azure"],
  ["github copilot", "Copilot"], ["google vertex", "Vertex"], ["aws bedrock", "Bedrock"],
  ["dashscope", "Alibaba"], ["google ai studio", "AIS"],
  ["opencode", "OC"], ["openrouter", "OR"], ["lm studio", "LMS"], ["anthropic", "Claude"], ["openai", "OAI"],
]);

// Prefer whole words and avoid splitting a Unicode character in a long, unbroken name.
function fitPillText(text: string, limit: number): string {
  const chars = Array.from(text);
  if (chars.length <= limit) return text;
  const prefix = chars.slice(0, limit).join("");
  return chars[limit] === " " ? prefix : prefix.replace(/\s+\S*$/, "");
}

// Slugs may already have been split into words by the catalog formatter.
const variantSuffix = /(?:[\s_-]+(?:instruct|chat|it|gguf|mlx|fp8|bf16|q\d_[a-z0-9_]+|persistent|preview|latest|free|exp|experimental|a\d+b|\d{8}|versatile))+$/i;

function compactModelName(label: string): string {
  return humanizeModelSlug(label.trim().replace(variantSuffix, ""));
}

function fits(text: string): boolean {
  return Array.from(text).length <= PILL_LIMIT;
}

/** Shorten only the outside label. The tooltip and popover retain the full identity. */
export function compactPillLabel(providerLabel: string, modelLabel: string): string {
  const name = formatProviderLabel(providerLabel);
  const { base: taggedBase, tag } = splitAccountTag(name);
  if (tag) {
    const provider = PILL_PROVIDERS.get(taggedBase.toLowerCase()) ?? taggedBase;
    let taggedModel = compactModelName(modelLabel)
      .replace(/\s+Codex\b/i, "")
      .replace(/^Claude\s+/i, "")
      .replace(/^Gemini\s+(\d+(?:\.\d+)*)/i, "G$1")
      .replace(/^(G[\d.]+ )Hydrogen\b/i, "$1Hydro")
      .replace(/^GPT-(\d+(?:\.\d+)*[a-z]?)\s+(?=\S)/i, "$1 ");
    if (!taggedModel || taggedBase.toLowerCase() === taggedModel.toLowerCase()) {
      return fitPillText(`${provider}(${tag})`, PILL_LIMIT);
    }
    const withoutVersion = taggedModel.replace(/^\d+(?:\.\d+)*\s+/, "");
    const shortProvider = provider === "Codex" ? "CDX"
      : provider.split(/[\s_-]+/).filter(Boolean).length > 1
        ? provider.split(/[\s_-]+/).filter(Boolean).map(word => Array.from(word)[0]).join("")
        : provider.slice(0, 3);
    const candidates = [
      `${provider}(${tag})·${taggedModel}`,
      `${provider}(${tag})·${withoutVersion}`,
      `${shortProvider}(${tag})·${taggedModel}`,
      `${shortProvider}(${tag})·${withoutVersion}`,
    ];
    const fitted = candidates.find(candidate => fits(candidate));
    if (fitted) {
      return fitted;
    }
    const prefix = `${shortProvider}(${tag})·`;
    return prefix + fitPillText(withoutVersion, Math.max(1, PILL_LIMIT - Array.from(prefix).length));
  }
  let provider = PILL_PROVIDERS.get(name.toLowerCase()) ?? name;
  let model = compactModelName(modelLabel);
  if (!provider) return fitPillText(model, PILL_LIMIT);
  if (!model || name.toLowerCase() === model.toLowerCase()) return fitPillText(provider, PILL_LIMIT);

  const nativeFamily = model.toLowerCase().startsWith(provider.toLowerCase() + " ")
    || (provider === "Google" && /^Gemini\b/i.test(model))
    || (provider === "Mistral" && /^(?:Codestral|Devstral|Magistral)\b/i.test(model));
  if (nativeFamily && fits(model)) return model;
  if (nativeFamily && /^Claude\s/i.test(model)) {
    const compact = fitPillText(model, PILL_LIMIT);
    if (/\s\d+(?:\.\d+)*$/.test(compact)) return compact;
  }
  if (provider === "Codex") model = model.replace(/\s+Codex\b/i, "");
  model = model
    .replace(/^Claude\s+/i, "")
    .replace(/^Gemini\s+(\d+(?:\.\d+)*)/i, "G$1")
    .replace(/^(G[\d.]+ )Hydrogen\b/i, "$1Hydro")
    .replace(/^GPT-(\d+(?:\.\d+)*[a-z]?)\s+(?=\S)/i, "$1 ");
  if (nativeFamily) return fitPillText(model, PILL_LIMIT);
  if (fits(joinIdentity(provider, model))) return joinIdentity(provider, model);

  if (provider === "Bedrock") provider = "AWS";
  if (provider === "Copilot" && !fits(provider + " " + model)) provider = "GH";
  if (fits(joinIdentity(provider, model))) return joinIdentity(provider, model);
  if (fits(provider + " " + model)) return provider + " " + model;

  const words = provider.split(/[\s_-]+/).filter(Boolean);
  if (words.length > 1) provider = words.map(word => Array.from(word)[0]).join("");
  const available = PILL_LIMIT - Array.from(provider).length - 3;
  if (available < 4) return fitPillText(model, PILL_LIMIT);
  const short = fitPillText(model, available);
  // Keep a version or parameter count when the provider would leave only a family name.
  if (fits(model) && ((!/\d/.test(short) && /\d/.test(model)) || /\b(?:Ultra|Pro|Max|Mini)$/i.test(model))) {
    return model;
  }
  return joinIdentity(provider, short);
}

export function resolvePillPresentation(input: PillInput) {
  const { source, isCurrentModelCooling, alwaysShow, routedLabel, coolingLabel, titleLabel } = input;
  const { providerLabel, modelLabel, combined } = activeModelDisplay(input);
  const compact = compactPillLabel(providerLabel, modelLabel);
  const iconKind = input.isRunning ? "running" : source ? "routed" : isCurrentModelCooling ? "cooling" : "default";
  const routeLabel = source ? routedLabel : isCurrentModelCooling ? coolingLabel : "";
  const status = input.isRunning ? joinIdentity(input.runningLabel, routeLabel) : routeLabel;
  return {
    visible: iconKind !== "default" || (alwaysShow && Boolean(compact)),
    iconKind,
    label: compact || routeLabel || status,
    title: joinIdentity(status, combined) || titleLabel,
  } as const;
}
