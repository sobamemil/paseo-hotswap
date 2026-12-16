import assert from "node:assert/strict";
import test from "node:test";
import { CatalogProviderSchema, ModelTierSchema } from "../shared/types";
import { suggestStarterTiers } from "./tier-suggester";

function provider(id: string, ...models: string[]) {
  return CatalogProviderSchema.parse({
    id, label: id, status: "available", models: models.map(model => ({
      id: model, label: "  " + model + "  ",
      thinkingOptions: [{ id: "medium", label: "Medium", isDefault: true },
        { id: "high", label: "High" }, { id: "low", label: "Low" }],
    })),
  });
}

test("empty or unavailable catalogs produce no placeholder tiers", () => {
  assert.deepEqual(suggestStarterTiers([]), { detectedModels: 0, tiers: [] });
  const hidden = provider("cloud", "opus");
  hidden.status = "unavailable";
  assert.deepEqual(suggestStarterTiers([hidden, provider("empty")]), { detectedModels: 0, tiers: [] });
});

test("classifies fast variants before flagship names and uses per-tier thinking choices", () => {
  const input = [provider("cloud", "opus", "gpt-6-astra", "o3", "sonnet", "gpt-5-mini", "flash", "haiku"),
    provider("ollama", "llama-small"), provider("custom", "qwen-4"), provider("opencode", "local/gpt-6")];
  const result = suggestStarterTiers(input);
  assert.deepEqual(result, suggestStarterTiers(input));
  assert.equal(result.detectedModels, 10);
  const [flagship, fast, local] = result.tiers;
  assert.deepEqual(result.tiers.map(tier => tier.id), ["tier-flagship", "tier-fast", "tier-local"]);
  assert.deepEqual(flagship.candidates.map(c => c.model), ["opus", "gpt-6-astra", "o3"]);
  assert.deepEqual(fast.candidates.map(c => c.model), ["sonnet", "gpt-5-mini", "flash", "haiku"]);
  assert.deepEqual(local.candidates.map(c => c.model), ["llama-small", "qwen-4", "local/gpt-6"]);
  assert.equal(flagship.candidates[0].thinkingOptionId, "high");
  assert.equal(fast.candidates[0].thinkingOptionId, "low");
  assert.equal(local.candidates[0].thinkingOptionId, "medium");
  assert.equal(local.localOnly, true);
  assert.equal(local.onAllExhausted, "keep_original");
  assert.equal(local.fallbackTierId, null);
  for (const tier of result.tiers) assert(ModelTierSchema.safeParse(tier).success);
});

test("uses Sonnet as flagship without Opus and respects the actual provider boundary", () => {
  const input = [provider("online", "claude-sonnet", "qwen-4"), provider("lm-studio", "model")];
  const result = suggestStarterTiers(input);
  assert.equal(result.tiers[0].candidates[0].label, "claude-sonnet");
  assert.deepEqual(result.tiers[2].candidates.map(c => c.provider), ["lm-studio"]);
});

test("caps candidates but counts every distinct provider and model pair", () => {
  const cloud = provider("cloud", ...Array.from({ length: 10 }, (_, i) => "mini-" + i));
  const { tiers, detectedModels } = suggestStarterTiers([cloud, cloud, provider("second", "mini-0")]);
  assert.equal(detectedModels, 11);
  assert.equal(tiers.length, 1);
  assert.equal(tiers[0].candidates.length, 6);
  assert.equal(new Set(tiers[0].candidates.map(c => c.id)).size, 6);
});

test("generic local engines and custom open-weight families stay local", () => {
  for (const engine of ["ollama", "lmstudio", "lm-studio", "llamacpp", "llama.cpp", "vllm", "mlx",
    "local", "koboldcpp", "tabbyapi", "jan", "sglang", "localai"]) {
    assert.equal(suggestStarterTiers([provider(engine, "model")]).tiers[0].localOnly, true, engine);
  }
  for (const engine of ["custom"]) {
    const local = suggestStarterTiers([provider(engine, "vendor/qwen-3", "llama-4")]).tiers[0];
    assert(local.localOnly);
    assert.equal(local.candidates.length, 2);
  }
  assert.equal(suggestStarterTiers([provider("other", "model")]).tiers[0].localOnly, false);
});

test("role preset separates orchestrator, worker, reviewer, and local with zero overlap", () => {
  const input = [
    provider("cloud", "gemini-4-neon", "gemini-2.5-pro", "gpt-5", "o3", "o4",
      "gpt-5-codex", "gpt-5-mini", "gpt-5-nano", "o3-mini", "o4-mini", "claude-sonnet",
      "claude-haiku", "gemini-4-hydrogen", "gemini-2.5-flash", "gpt-6-astra", "unclassified-cloud",
      "claude-opus", "gemini-4-carbon", "o1", "deepseek-reasoner", "gpt-5-reviewer", "worker-reviewer"),
    provider("ollama", "llama-small"),
    provider("custom", "qwen-4"),
  ];
  const result = suggestStarterTiers(input, "role");
  assert.equal(result.detectedModels, 24);
  assert.deepEqual(
    result.tiers.map(tier => tier.id),
    ["tier-orchestrator", "tier-worker", "tier-reviewer", "tier-local"],
  );
  const [orchestrator, worker, reviewer, local] = result.tiers;
  assert.deepEqual(orchestrator.candidates.map(c => c.model), ["gemini-4-neon", "gemini-2.5-pro", "gpt-5", "o3", "o4"]);
  assert.deepEqual(
    worker.candidates.map(c => c.model),
    ["gpt-5-codex", "gpt-5-mini", "gpt-5-nano", "o3-mini", "o4-mini", "claude-sonnet"],
  );
  assert.deepEqual(
    reviewer.candidates.map(c => c.model),
    ["claude-opus", "gemini-4-carbon", "o1", "deepseek-reasoner", "gpt-5-reviewer", "worker-reviewer"],
  );
  assert.deepEqual(local.candidates.map(c => c.model), ["llama-small", "qwen-4"]);

  const allIds = result.tiers.flatMap(tier => tier.candidates.map(c => c.id));
  assert.equal(new Set(allIds).size, allIds.length);
  assert.equal(orchestrator.candidates[0].thinkingOptionId, "high");
  assert.equal(worker.candidates[0].thinkingOptionId, "medium");
  assert.equal(reviewer.candidates[0].thinkingOptionId, "high");
  assert.equal(local.candidates[0].thinkingOptionId, "medium");
  assert.equal(local.localOnly, true);
  assert.equal(orchestrator.localOnly, false);
  for (const tier of result.tiers) assert(ModelTierSchema.safeParse(tier).success);
});

test("role preset handles smaller provider sets and routes unclassified cloud models to worker", () => {
  const small = suggestStarterTiers([provider("cloud", "gpt-4o", "claude-sonnet"), provider("mlx", "qwen-3")], "role");
  assert.deepEqual(small.tiers.map(tier => tier.id), ["tier-worker", "tier-local"]);
  assert.deepEqual(small.tiers[0].candidates.map(c => c.model), ["gpt-4o", "claude-sonnet"]);
  assert.equal(small.tiers[1].localOnly, true);
  assert.deepEqual(suggestStarterTiers([], "role"), { tiers: [], detectedModels: 0 });
});

test("OpenCode cloud routes override open-weight family guesses in both presets", () => {
  for (const preset of ["tier", "role"] as const) {
    for (const upstream of [
      "deepseek", "mistral", "openrouter", "groq", "together", "fireworks", "bedrock", "vertex",
      "anthropic", "openai", "google", "xai", "moonshot", "zhipu", "minimax", "dashscope", "alibaba",
      "perplexity", "cohere", "azure", "github-copilot", "OpenRouter",
    ]) {
      const route = upstream + "/deepseek-r1";
      const result = suggestStarterTiers([provider("opencode", route)], preset);
      assert.equal(result.tiers[0].id, preset === "tier" ? "tier-flagship" : "tier-reviewer", route);
    }
    for (const route of ["jan/gpt-4o", "sglang/model", "localai/model", "local/qwen3", "ollama/mistral"]) {
      assert.equal(suggestStarterTiers([provider("opencode", route)], preset).tiers[0].localOnly, true, route);
    }
  }
});

test("cloud model families and fast variants are grouped independently of catalog size", () => {
  const families = {
    flagship: ["gpt-4o", "gpt-4.1", "grok-3", "grok4", "deepseek-r1", "deepseek-v3", "mistral-large",
      "kimi-k2", "glm-4.7", "glm-5", "minimax-m1", "llama-4-maverick", "magistral", "command-a", "nova-pro", "nova-premier"],
    fast: ["gpt-4o-mini", "gpt-4.1-nano", "magistral-small", "grok-4-lite", "nova-pro-micro",
      "llama-4-scout-large", "grok-3-instant", "glm-4-air", "gpt-5-spark"],
    reviewer: ["deepseek-r1", "magistral"],
    worker: ["devstral-large", "codestral-pro", "qwen-coder-pro", "grok-code-pro", "gpt-4.1-mini"],
    orchestrator: ["gpt-4.1", "grok-3", "grok-4", "mistral-large", "kimi-k2", "glm-4.7", "glm-5", "deepseek-v3"],
  };
  for (const [group, models] of Object.entries(families)) {
    const preset = group === "flagship" || group === "fast" ? "tier" : "role";
    for (const model of models) {
      assert.equal(suggestStarterTiers([provider("cloud", model)], preset).tiers[0].id, "tier-" + group, model);
    }
  }
});

test("OpenCode requires local execution evidence in both presets", () => {
  for (const preset of ["tier", "role"] as const) {
    for (const id of ["opencode-go/deepseek-v4.1-flash", "opencode-zen/qwen", "opencode-cloud/llama",
      "custom-engine/qwen3", "deepseek-r1"]) {
      assert.equal(suggestStarterTiers([provider("opencode", id)], preset).tiers[0].localOnly, false, id);
    }
    for (const cloud of ["opencode-go", "opencode-zen", "opencode-cloud"]) {
      const direct = provider(cloud, "ollama/qwen");
      direct.models[0].tags = ["local"];
      assert.equal(suggestStarterTiers([direct], preset).tiers[0].localOnly, false, cloud);
    }
    const tagged = provider("opencode", "engine/qwen");
    tagged.models[0].tags = ["local"];
    assert.equal(suggestStarterTiers([tagged], preset).tiers[0].localOnly, true);
    tagged.models[0].id = "opencode-go/deepseek-v4.1-flash";
    assert.equal(suggestStarterTiers([tagged], preset).tiers[0].localOnly, false);
  }
});


function derivedProvider(id: string, baseProvider: string, label: string, ...models: string[]) {
  const entry = provider(id, ...models);
  entry.baseProvider = baseProvider;
  entry.label = label;
  return entry;
}

test("derived accounts keep base provider cloud and local classification", () => {
  const antigravity = suggestStarterTiers([
    derivedProvider("better-paseo-antigravity-sub", "antigravity", "Antigravity (Sub)", "jan-v1", "qwen-3"),
  ]);
  assert.equal(antigravity.tiers.some(tier => tier.localOnly), false);
  const opencodeLocal = suggestStarterTiers([
    derivedProvider("opencode-2", "opencode", "OpenCode (Work)", "ollama/qwen-3"),
  ]);
  assert.equal(opencodeLocal.tiers[0].localOnly, true);
  const opencodeCloud = suggestStarterTiers([
    derivedProvider("opencode-2", "opencode", "OpenCode (Work)", "anthropic/claude-opus"),
  ]);
  assert.equal(opencodeCloud.tiers[0].id, "tier-flagship");
  const opencodeGo = suggestStarterTiers([
    derivedProvider("opencode-go-2", "opencode-go", "OpenCode Go (Work)", "ollama/qwen-3"),
  ]);
  assert.equal(opencodeGo.tiers.some(tier => tier.localOnly), false);
});

test("suggested tiers keep account pairs adjacent and expand the cap for backups", () => {
  const input = [
    derivedProvider("codex-2", "codex", "Codex (Work)", "gpt-6-astra"),
    provider("codex", "gpt-6-astra"),
    provider("p1", "opus-a"), provider("p2", "opus-b"), provider("p3", "opus-c"),
    provider("p4", "opus-d"), provider("p5", "opus-e"), provider("p6", "opus-f"),
    derivedProvider("claude-2", "claude-code", "Claude (Work)", "claude-opus"),
  ];
  const flagship = suggestStarterTiers(input).tiers[0];
  assert.deepEqual(flagship.candidates.slice(0, 2).map(candidate => candidate.provider), ["codex", "codex-2"]);
  assert.equal(flagship.candidates.length, 7);
  assert.equal(flagship.candidates.some(candidate => candidate.provider === "claude-2"), false);
});
test("known cloud providers never enter localOnly even when model IDs start with local-looking words", () => {
  const knownCloud = [
    "openai", "anthropic", "claude-code", "codex", "google", "gemini", "gemini-cli",
    "google-ai", "google-ai-studio", "aistudio", "vertex", "google-vertex",
    "bedrock", "aws-bedrock", "azure", "azure-openai",
    "copilot", "github-copilot", "cursor", "antigravity", "better-paseo-antigravity",
    "deepseek", "mistral", "openrouter", "groq", "together", "fireworks", "cerebras",
    "xai", "moonshot", "zhipu", "minimax", "dashscope", "alibaba", "perplexity", "cohere",
    "OpenAI", "OpenRouter", "openai:work",
  ];
  const misleadingModels = ["local-preview", "jan-v1", "mlx-community/qwen-3", "ollama-bridge", "vllm-pro"];
  for (const preset of ["tier", "role"] as const) {
    for (const cloud of knownCloud) {
      const result = suggestStarterTiers([provider(cloud, ...misleadingModels)], preset);
      assert.ok(result.tiers.length > 0, `${preset}:${cloud}`);
      assert.equal(result.tiers.some(tier => tier.localOnly || tier.id === "tier-local"), false, `${preset}:${cloud}`);
    }
  }
});
