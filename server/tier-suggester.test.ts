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

test("generic local engines and custom or opencode open-weight families stay local", () => {
  for (const engine of ["ollama", "lmstudio", "lm-studio", "llamacpp", "llama.cpp", "vllm", "mlx",
    "local", "koboldcpp", "tabbyapi"]) {
    assert.equal(suggestStarterTiers([provider(engine, "model")]).tiers[0].localOnly, true, engine);
  }
  for (const engine of ["opencode", "custom"]) {
    const local = suggestStarterTiers([provider(engine, "vendor/qwen-3", "llama-4")]).tiers[0];
    assert(local.localOnly);
    assert.equal(local.candidates.length, 2);
  }
  assert.equal(suggestStarterTiers([provider("other", "model")]).tiers[0].localOnly, false);
});
