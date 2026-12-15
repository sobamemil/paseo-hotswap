import assert from "node:assert/strict";
import test from "node:test";
import { activeModelDisplay, mergeAgentRoute, resolvePillPresentation } from "../client/pill-presentation";
import { CatalogProviderSchema } from "../shared/types";

const uuid = "f44d238e-b5e1-49d1-ab0a-b4c38d369c54";
const catalog = [
  CatalogProviderSchema.parse({
    id: "ag",
    label: "Antigravity",
    status: "available",
    models: [
      { id: uuid, aliases: ["neon"], label: "Gemini 4 Neon" },
      { id: "gemini-pro-orchestrator-neon", aliases: [], label: "Orchestrator (Neon)" },
    ],
  }),
  CatalogProviderSchema.parse({
    id: "opencode",
    label: "OpenCode",
    status: "available",
    models: [
      { id: "aistudio2api/gemini-4-neon", aliases: [], label: "Gemini 4 Neon (AI Studio)" },
      { id: "google-ai-plan/gemini-4-neon", aliases: [], label: "Gemini 4 Neon (Ultra Plan)" },
      { id: "strata/qwen4-35b-a3b-unbound-ultra", aliases: [], label: "Qwen4-35B-A3B Unbound v1.2 Ultra (Strata, local)" },
    ],
  }),
  CatalogProviderSchema.parse({
    id: "dots",
    label: "Dots (GPT-6.3 Astra)",
    status: "available",
    models: [
      { id: "gpt-6.3-astra-persistent", aliases: [], label: "GPT-6.3 Astra (Persistent · Pool)" },
    ],
  }),
  CatalogProviderSchema.parse({
    id: "codex",
    label: "Codex",
    status: "available",
    models: [
      { id: "gpt-6.3-astra", aliases: [], label: "GPT-6.3-Astra" },
    ],
  }),
];

const base = {
  provider: "ag",
  model: "neon",
  source: null,
  isCurrentModelCooling: false,
  alwaysShow: true,
  providers: catalog,
  routedLabel: "Switched",
  coolingLabel: "Paused",
  titleLabel: "HotSwap",
};

test("active pill shows both provider and friendly model alias", () => {
  const expected = {
    visible: true,
    label: "Antigravity · Gemini 4 Neon",
    title: "Antigravity · Gemini 4 Neon",
    iconKind: "default",
  };
  assert.deepEqual(resolvePillPresentation(base), expected);
  assert.deepEqual(resolvePillPresentation({ ...base, model: uuid }), expected);
});

test("opencode sub-providers show the upstream provider name with compact model labels", () => {
  const aiStudio = resolvePillPresentation({ ...base, provider: "opencode", model: "aistudio2api/gemini-4-neon" });
  assert.equal(aiStudio.label, "AI Studio · Gemini 4 Neon");
  assert.equal(aiStudio.title, "AI Studio · Gemini 4 Neon");
  assert.equal(aiStudio.iconKind, "default");

  const googleAi = resolvePillPresentation({ ...base, provider: "opencode", model: "google-ai-plan/gemini-4-neon" });
  assert.equal(googleAi.label, "Google AI · Gemini 4 Neon");
  assert.equal(googleAi.title, "Google AI · Gemini 4 Neon (Ultra Plan)");

  const strata = resolvePillPresentation({ ...base, provider: "opencode", model: "strata/qwen4-35b-a3b-unbound-ultra" });
  assert.equal(strata.label, "Strata · Qwen4 35B");
  assert.match(strata.title, /^Strata · Qwen4 35B/);

  // Works cleanly before the catalog loads as well.
  const uncatalogued = resolvePillPresentation({
    ...base,
    providers: [],
    provider: "opencode",
    model: "strata/qwen4-35b-a3b-instruct",
  });
  assert.equal(uncatalogued.label, "Strata · Qwen4 35B");

  const openRouter = resolvePillPresentation({
    ...base,
    providers: [],
    provider: "openrouter",
    model: "anthropic/claude-sonnet-4",
  });
  assert.equal(openRouter.label, "Anthropic · Claude Sonnet 4");
});

test("dots, codex, and single-word variant labels format cleanly", () => {
  const dots = resolvePillPresentation({ ...base, provider: "dots", model: "gpt-6.3-astra-persistent" });
  assert.equal(dots.label, "Dots · GPT-6.3 Astra");
  assert.equal(dots.title, "Dots · GPT-6.3 Astra (Persistent · Pool)");

  const codex = resolvePillPresentation({ ...base, provider: "codex", model: "gpt-6.3-astra" });
  assert.equal(codex.label, "Codex · GPT-6.3 Astra");

  const orchestrator = resolvePillPresentation({ ...base, provider: "ag", model: "gemini-pro-orchestrator-neon" });
  assert.equal(orchestrator.label, "Antigravity · Orchestrator (Neon)");
});

test("normal pill can be disabled", () => {
  assert.equal(resolvePillPresentation({ ...base, alwaysShow: false }).visible, false);
});

test("routing beats cooldown even if normal display is off", () => {
  const result = resolvePillPresentation({ ...base, source: "other::old", isCurrentModelCooling: true, alwaysShow: false });
  assert.equal(result.visible, true);
  assert.equal(result.iconKind, "routed");
  assert.equal(result.label, "Switched · Antigravity · Gemini 4 Neon");
});

test("cooldown stays visible with provider and model while normal display is off", () => {
  const result = resolvePillPresentation({ ...base, alwaysShow: false, isCurrentModelCooling: true });
  assert.equal(result.visible, true);
  assert.equal(result.iconKind, "cooling");
  assert.equal(result.label, "Antigravity · Gemini 4 Neon · Paused");
});

test("no usable identity hides the normal pill, not a routing notice", () => {
  const empty = { ...base, provider: null, model: "" };
  assert.equal(resolvePillPresentation(empty).visible, false);
  assert.equal(resolvePillPresentation({ ...empty, source: "other::old" }).label, "Switched");
  assert.equal(resolvePillPresentation({ ...empty, isCurrentModelCooling: true }).label, "Paused");
});

test("uncatalogued names omit UUIDs and duplicate provider prefixes", () => {
  const active = (provider: string, model: string) => resolvePillPresentation({ ...base, providers: [], provider, model });
  assert.equal(active("Local", "local::Local / Fast").label, "Local · Fast");
  assert.equal(active("Local", "Local").label, "Local");
  assert.equal(active("Local", "Local").title, "Local");
  assert.equal(active("Local", uuid).label, "Local");
  assert.equal(active(uuid, uuid).visible, false);
  assert.equal(active("", "Fast").iconKind, "default");
  assert.equal(active("", "Fast").label, "Fast");
  assert.equal(active("", "Fast").title, "Fast");
});

test("mergeAgentRoute falls back cleanly when useAgent returns null or missing fields", () => {
  // Bot screen where useAgent returns null for all fields.
  assert.deepEqual(
    mergeAgentRoute(
      { provider: null, model: null, source: null },
      { provider: "antigravity", model: "gemini-4-neon", routedFrom: "opencode::aistudio2api/gemini-4-neon" },
    ),
    {
      provider: "antigravity",
      model: "gemini-4-neon",
      source: "opencode::aistudio2api/gemini-4-neon",
    },
  );

  // Runtime-only model when useAgent has provider but model is null.
  assert.deepEqual(
    mergeAgentRoute(
      { provider: "opencode", model: null, source: null },
      { provider: "opencode", model: "aistudio2api/gemini-4-neon", routedFrom: null },
    ),
    { provider: "opencode", model: "aistudio2api/gemini-4-neon", source: null },
  );

  // Live reactive values win over stale fallback and never mix models across providers.
  assert.deepEqual(
    mergeAgentRoute(
      { provider: "codex", model: null, source: null },
      { provider: "antigravity", model: "gemini-4-neon", routedFrom: null },
    ),
    { provider: "codex", model: null, source: null },
  );

  // Still works when fallback RPC is loading or failed.
  assert.deepEqual(
    mergeAgentRoute({ provider: "ag", model: "neon", source: null }, undefined),
    { provider: "ag", model: "neon", source: null },
  );
  assert.equal(activeModelDisplay({ providers: catalog, provider: "ag", model: null }).label, "Antigravity");
});
