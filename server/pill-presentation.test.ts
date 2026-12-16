import assert from "node:assert/strict";
import test from "node:test";
import { activeModelDisplay, compactPillLabel, formatProviderLabel, mergeAgentRoute, resolvePillPresentation, shouldInvalidateRevision } from "../client/pill-presentation";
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
      { id: "ai-studio-proxy/gemini-4-neon", aliases: [], label: "Gemini 4 Neon (AI Studio)" },
      { id: "google-ai-plan/gemini-4-neon", aliases: [], label: "Gemini 4 Neon (Ultra Plan)" },
      { id: "engine/qwen4-35b-a3b-instruct-q4_k_m", aliases: [], label: "Qwen4-35B-A3B Instruct Q4_K_M (Engine, local)" },
    ],
  }),
  CatalogProviderSchema.parse({
    id: "pool",
    label: "Pool (GPT-6.3 Astra)",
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
  runningLabel: "Running",
  routedLabel: "Switched",
  coolingLabel: "Paused",
  titleLabel: "HotSwap",
};

test("raw routes keep full popover and tooltip names alongside compact pill labels", () => {
  const cases = [
    ["antigravity", "gemini-4-neon", "AG · G4 Neon", "Antigravity · Gemini 4 Neon"],
    ["opencode", "ai-studio-proxy/gemini-4-hydrogen", "AIS · G4 Hydro", "AI Studio · Gemini 4 Hydrogen"],
    ["opencode", "google-ai-plan/gemini-4-carbon", "G-AI · G4 Carbon", "Google AI · Gemini 4 Carbon"],
    ["codex", "gpt-6.3-astra", "Codex · 6.3 Astra", "Codex · GPT-6.3 Astra"],
    ["pool", "gpt-6.3-astra-persistent", "Pool · 6.3 Astra", "Pool · GPT-6.3 Astra Persistent"],
    ["opencode", "engine/qwen4-35b-a3b-instruct-gguf", "Engine Qwen4 35B",
      "Engine · Qwen4 35B A3B Instruct GGUF"],
    ["anthropic", "claude-opus-4-6", "Claude Opus 4.6", "Anthropic · Claude Opus 4.6"],
    ["openrouter", "deepseek/deepseek-r1", "OR · DeepSeek R1", "OpenRouter · DeepSeek R1"],
    ["mlx", "phi-4-instruct-q4_k_m", "MLX · Phi 4", "MLX · Phi 4 Instruct Q4_K_M"],
  ];
  for (const [provider, model, label, full] of cases) {
    const input = { ...base, providers: [], provider, model };
    assert.equal(activeModelDisplay(input).combined, full);
    const pill = resolvePillPresentation(input);
    assert.equal(pill.label, label);
    assert.ok(pill.label.length <= 17);
    assert.equal(pill.title, full);
  }
});

test("compact names keep useful versions, tiers and parameter counts when they fit", () => {
  assert.equal(compactPillLabel("Google AI Plan", "Gemini 2.5 Pro"), "G-AI · G2.5 Pro");
  assert.equal(compactPillLabel("OpenCode", "Gemini 2.5 Flash"), "OC · G2.5 Flash");
  assert.equal(compactPillLabel("OpenRouter", "Qwen4 35B A3B"), "OR · Qwen4 35B");
  assert.equal(compactPillLabel("LM Studio", "Qwen4 35B"), "LMS · Qwen4 35B");
  assert.equal(compactPillLabel("OpenAI", "GPT-5.4"), "OAI · GPT-5.4");
  assert.equal(compactPillLabel("Codex", "GPT-5.4"), "Codex · GPT-5.4");
  assert.equal(compactPillLabel("", "GPT-6.3 Astra"), "GPT-6.3 Astra");
  for (const provider of ["Ollama", "Gemini", "Cursor"]) {
    for (const suffix of ["-persistent", "-preview-latest-free", "-20250514", "-instruct", "-chat", "-it", "-gguf",
      "-mlx", "-fp8", "-bf16", "-q4_k_m", "-q8_0", "-exp", "-experimental", "-a3b", "-instruct-q4_k_m-gguf"]) {
      assert.equal(compactPillLabel(provider, "Fast" + suffix), provider + " · Fast");
    }
  }
  assert.equal(compactPillLabel("Example Cloud Service", "Long Model Name"), "ECS · Long Model");
});

test("compact provider and model families preserve distinctive names within 17 characters", () => {
  const cases = [
    ["anthropic", "claude-opus-4-6", "Claude Opus 4.6"],
    ["claude-code", "claude-sonnet-4-6", "Claude Sonnet 4.6"],
    ["antigravity", "claude-opus-4-6", "AG · Opus 4.6"],
    ["openrouter", "claude-sonnet-4-6", "OR · Sonnet 4.6"],
    ["google-vertex", "claude-opus-4-6", "Vertex · Opus 4.6"],
    ["aws-bedrock", "claude-sonnet-4-5", "AWS · Sonnet 4.5"],
    ["bedrock", "claude-haiku", "Bedrock · Haiku"],
    ["github-copilot", "claude-opus-4", "Copilot · Opus 4"],
    ["openai", "gpt-5.4", "OAI · GPT-5.4"],
    ["openai", "gpt-5.4-mini", "OAI · 5.4 Mini"],
    ["openai", "gpt-4o", "OAI · GPT-4o"],
    ["openai", "gpt-4o-mini", "OAI · 4o Mini"],
    ["openai", "gpt-4.1", "OAI · GPT-4.1"],
    ["openai", "o3", "OAI · o3"],
    ["openai", "o3-mini", "OAI · o3-mini"],
    ["openai", "o4-mini", "OAI · o4-mini"],
    ["azure", "gpt-4o", "Azure · GPT-4o"],
    ["azure-openai", "gpt-4.1", "Azure · GPT-4.1"],
    ["cursor", "gpt-4o", "Cursor · GPT-4o"],
    ["codex", "gpt-5.2-codex", "Codex · GPT-5.2"],
    ["codex", "gpt-5.4", "Codex · GPT-5.4"],
    ["codex", "gpt-6.3-astra", "Codex · 6.3 Astra"],
    ["google", "gemini-2.5-pro", "Gemini 2.5 Pro"],
    ["gemini", "gemini-2.5-flash", "Gemini 2.5 Flash"],
    ["gemini-cli", "gemini-3-pro", "Gemini 3 Pro"],
    ["google", "gemini-1.5-ultra", "Gemini 1.5 Ultra"],
    ["ai-studio", "gemini-4-hydrogen", "AIS · G4 Hydro"],
    ["google-ai", "gemini-2.5-pro", "G-AI · G2.5 Pro"],
    ["vertex", "gemini-2.5-pro", "Vertex · G2.5 Pro"],
    ["openrouter", "gemini-2.5-pro", "OR · G2.5 Pro"],
    ["opencode", "gemini-2.5-pro", "OC · G2.5 Pro"],
    ["deepseek", "deepseek-r1", "DeepSeek R1"],
    ["deepseek", "deepseek-v3", "DeepSeek V3"],
    ["deepseek", "deepseek-reasoner", "DeepSeek Reasoner"],
    ["openrouter", "deepseek-r1", "OR · DeepSeek R1"],
    ["xai", "grok-4", "xAI · Grok 4"],
    ["xai", "grok-3-mini", "xAI · Grok 3 Mini"],
    ["mistral", "mistral-large-latest", "Mistral Large"],
    ["mistral", "codestral-latest", "Codestral"],
    ["mistral", "devstral-small", "Devstral Small"],
    ["moonshot", "kimi-k2", "Moonshot Kimi K2"],
    ["zhipu", "glm-4.7", "Zhipu · GLM 4.7"],
    ["minimax", "minimax-m1", "MiniMax M1"],
    ["dashscope", "qwen-max", "Alibaba Qwen Max"],
    ["alibaba", "qwen3", "Alibaba · Qwen3"],
    ["together", "qwen3", "Together · Qwen3"],
    ["fireworks", "llama-4", "Fireworks Llama 4"],
    ["cerebras", "glm-4", "Cerebras · GLM 4"],
    ["perplexity", "sonar", "Perplexity Sonar"],
    ["cohere", "command-a", "Cohere Command A"],
    ["groq", "llama-3.3-70b-versatile", "Groq · Llama 3.3"],
    ["ollama", "llama-3.3-70b-instruct", "Llama 3.3 70B"],
    ["ollama", "qwen3-32b-q4_k_m", "Ollama Qwen3 32B"],
    ["ollama", "gemma-3-27b-it", "Ollama · Gemma 3"],
    ["lm-studio", "qwen2.5-coder-32b-instruct", "LMS · Qwen2.5"],
    ["llama.cpp", "phi-4", "llama.cpp · Phi 4"],
    ["vllm", "qwen3-32b-fp8", "vLLM · Qwen3 32B"],
    ["mlx", "gemma-3-27b-it", "MLX · Gemma 3 27B"],
    ["foo2api", "model-max", "Foo · Model Max"],
    ["provider-plan", "test-pro", "Provider Test Pro"],
    ["custom-proxy", "model-mini", "Custom Model Mini"],
  ];
  for (const [provider, model, expected] of cases) {
    const input = { ...base, providers: [], provider, model };
    const pill = resolvePillPresentation(input);
    assert.equal(pill.label, expected, provider + "/" + model + " got " + pill.label);
    assert.ok(Array.from(pill.label).length <= 17);
    assert.equal(pill.title, activeModelDisplay(input).combined);
  }
});

test("active pill shows both provider and friendly model alias", () => {
  const expected = {
    visible: true,
    label: "AG · G4 Neon",
    title: "Antigravity · Gemini 4 Neon",
    iconKind: "default",
  };
  assert.deepEqual(resolvePillPresentation(base), expected);
  assert.deepEqual(resolvePillPresentation({ ...base, model: uuid }), expected);
});

test("opencode sub-providers show the upstream provider name with compact model labels", () => {
  const aiStudio = resolvePillPresentation({ ...base, provider: "opencode", model: "ai-studio-proxy/gemini-4-neon" });
  assert.equal(aiStudio.label, "AIS · G4 Neon");
  assert.equal(aiStudio.title, "AI Studio · Gemini 4 Neon");
  assert.equal(aiStudio.iconKind, "default");

  const googleAi = resolvePillPresentation({ ...base, provider: "opencode", model: "google-ai-plan/gemini-4-neon" });
  assert.equal(googleAi.label, "G-AI · G4 Neon");
  assert.equal(googleAi.title, "Google AI · Gemini 4 Neon (Ultra Plan)");

  const engine = resolvePillPresentation({ ...base, provider: "opencode", model: "engine/qwen4-35b-a3b-instruct-q4_k_m" });
  assert.equal(engine.label, "Engine Qwen4 35B");
  assert.match(engine.title, /^Engine · Qwen4 35B/);

  // Works cleanly before the catalog loads as well.
  const uncatalogued = resolvePillPresentation({
    ...base,
    providers: [],
    provider: "opencode",
    model: "engine/qwen4-35b-a3b-instruct",
  });
  assert.equal(uncatalogued.label, "Engine Qwen4 35B");

  const openRouter = resolvePillPresentation({
    ...base,
    providers: [],
    provider: "openrouter",
    model: "anthropic/claude-sonnet-4",
  });
  assert.equal(openRouter.label, "OR · Sonnet 4");
  assert.equal(openRouter.title, "OpenRouter · Anthropic · Claude Sonnet 4");
});

test("pool, codex, and single-word variant labels format cleanly", () => {
  const pool = resolvePillPresentation({ ...base, provider: "pool", model: "gpt-6.3-astra-persistent" });
  assert.equal(pool.label, "Pool · 6.3 Astra");
  assert.equal(pool.title, "Pool · GPT-6.3 Astra (Persistent · Pool)");

  const codex = resolvePillPresentation({ ...base, provider: "codex", model: "gpt-6.3-astra" });
  assert.equal(codex.label, "Codex · 6.3 Astra");

  const orchestrator = resolvePillPresentation({ ...base, provider: "ag", model: "gemini-pro-orchestrator-neon" });
  assert.equal(orchestrator.label, "AG · Orchestrator");
});

test("normal pill can be disabled", () => {
  assert.equal(resolvePillPresentation({ ...base, alwaysShow: false }).visible, false);
});

test("routing beats cooldown even if normal display is off", () => {
  const result = resolvePillPresentation({ ...base, source: "other::old", isCurrentModelCooling: true, alwaysShow: false });
  assert.equal(result.visible, true);
  assert.equal(result.iconKind, "routed");
  assert.equal(result.label, "AG · G4 Neon");
  assert.equal(result.title, "Switched · Antigravity · Gemini 4 Neon");
});

test("cooldown stays visible with provider and model while normal display is off", () => {
  const result = resolvePillPresentation({ ...base, alwaysShow: false, isCurrentModelCooling: true });
  assert.equal(result.visible, true);
  assert.equal(result.iconKind, "cooling");
  assert.equal(result.label, "AG · G4 Neon");
  assert.equal(result.title, "Paused · Antigravity · Gemini 4 Neon");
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
  assert.equal(active(uuid, uuid).title, "HotSwap");
  assert.equal(activeModelDisplay({ providers: [], provider: uuid, model: uuid }).combined, "");
  assert.equal(activeModelDisplay({ providers: catalog, provider: "ag", model: uuid }).combined, "Antigravity · Gemini 4 Neon");
  assert.equal(active("", "Fast").iconKind, "default");
  assert.equal(active("", "Fast").label, "Fast");
  assert.equal(active("", "Fast").title, "Fast");
});

test("mergeAgentRoute falls back cleanly when useAgent returns null or missing fields", () => {
  // Bot screen where useAgent returns null for all fields.
  assert.deepEqual(
    mergeAgentRoute(
      { provider: null, model: null, source: null },
      { provider: "antigravity", model: "gemini-4-neon", status: "running", routedFrom: "opencode::ai-studio-proxy/gemini-4-neon" },
    ),
    {
      provider: "antigravity",
      model: "gemini-4-neon",
      status: "running",
      source: "opencode::ai-studio-proxy/gemini-4-neon",
    },
  );

  // Runtime-only model when useAgent has provider but model is null.
  assert.deepEqual(
    mergeAgentRoute(
      { provider: "opencode", model: null, source: null },
      { provider: "opencode", model: "ai-studio-proxy/gemini-4-neon", routedFrom: null },
    ),
    { provider: "opencode", model: "ai-studio-proxy/gemini-4-neon", source: null, status: null },
  );

  // Live reactive values win over stale fallback and never mix models across providers.
  assert.deepEqual(
    mergeAgentRoute(
      { provider: "codex", model: null, source: null },
      { provider: "antigravity", model: "gemini-4-neon", routedFrom: null },
    ),
    { provider: "codex", model: null, source: null, status: null },
  );

  // Still works when fallback RPC is loading or failed.
  assert.deepEqual(
    mergeAgentRoute({ provider: "ag", model: "neon", source: null }, undefined),
    { provider: "ag", model: "neon", source: null, status: null },
  );
  assert.equal(activeModelDisplay({ providers: catalog, provider: "ag", model: null }).label, "Antigravity");
});

test("running overrides idle icons and preserves route state and full identity in the tooltip", () => {
  for (const [source, isCurrentModelCooling, idleIcon, prefix] of [
    [null, false, "default", "Running"],
    [null, true, "cooling", "Running · Paused"],
    ["other::old", false, "routed", "Running · Switched"],
    ["other::old", true, "routed", "Running · Switched"],
  ] as const) {
    const input = { ...base, source, isCurrentModelCooling, alwaysShow: false };
    assert.equal(resolvePillPresentation(input).iconKind, idleIcon);
    assert.deepEqual(resolvePillPresentation({ ...input, isRunning: true }), {
      visible: true, iconKind: "running", label: "AG · G4 Neon",
      title: prefix + " · Antigravity · Gemini 4 Neon",
    });
  }
  const unknown = { ...base, provider: null, model: null, isRunning: true, runningLabel: "실행 중" };
  assert.equal(resolvePillPresentation(unknown).label, "실행 중");
  assert.equal(resolvePillPresentation(unknown).title, "실행 중");
});

test("live status wins over stale daemon status and missing status falls back", () => {
  const fallback = { provider: null, model: null, routedFrom: null, status: "initializing" };
  assert.equal(mergeAgentRoute({ ...base, status: "idle" }, fallback).status, "idle");
  assert.equal(mergeAgentRoute({ ...base, status: null }, fallback).status, "initializing");
  assert.equal(mergeAgentRoute({ ...base, status: "" }, fallback).status, "initializing");
});

test("revision invalidation is shared per host and query client and honors resets", () => {
  const client = {};
  assert.equal(shouldInvalidateRevision(client, "one", 7, 6), true);
  assert.equal(shouldInvalidateRevision(client, "one", 7, 6), false);
  assert.equal(shouldInvalidateRevision(client, "two", 7, 6), true);
  assert.equal(shouldInvalidateRevision({}, "one", 7, 6), true);
  assert.equal(shouldInvalidateRevision(client, "one", 0, 7), true);
  assert.equal(shouldInvalidateRevision(client, "one", 0, 7), false);
  assert.equal(shouldInvalidateRevision(client, "one", 1, 1), false);
  assert.equal(shouldInvalidateRevision(client, "one", 1, 0), false);
  assert.equal(shouldInvalidateRevision(client, "one", 7, 1), true);
});

test("daemon model wins conflicts except for the matching sub-provider prefix", () => {
  const live = { provider: "OpenCode", model: "engine/old", source: null };
  const runtime = { provider: "opencode", model: "new", routedFrom: null };
  assert.equal(mergeAgentRoute(live, runtime).model, "new");
  assert.equal(mergeAgentRoute({ ...live, model: "engine/NEW" }, runtime).model, "engine/NEW");
  assert.equal(mergeAgentRoute({ ...live, model: "engine/not-new" }, runtime).model, "new");
  assert.equal(mergeAgentRoute(live, { ...runtime, provider: "other" }).model, "engine/old");
});


test("account tags stay distinct in provider labels, popovers, and compact pills", () => {
  assert.equal(formatProviderLabel("Pool (GPT-6.3 Astra)"), "Pool");
  assert.equal(formatProviderLabel("Antigravity (Sub)"), "Antigravity (Sub)");
  assert.equal(formatProviderLabel("Better Paseo Antigravity (work)"), "Antigravity (work)");
  assert.equal(formatProviderLabel("Codex (Sub)"), "Codex (Sub)");
  assert.equal(formatProviderLabel("Claude (Work)"), "Claude (Work)");
  assert.equal(formatProviderLabel("Antigravity (학정)"), "Antigravity (학정)");
  assert.equal(compactPillLabel("Antigravity (Sub)", "Gemini 4 Neon"), "AG(Sub)·G4 Neon");
  assert.equal(compactPillLabel("Antigravity (2)", "Gemini 4 Neon"), "AG(2)·G4 Neon");
  assert.equal(compactPillLabel("Codex (2)", "GPT-6.3 Astra"), "Codex(2)·Astra");
  assert.equal(compactPillLabel("Codex", "GPT-6.3 Astra"), "Codex · 6.3 Astra");
  for (const label of ["AG(Sub)·G4 Neon", "Codex(2)·Astra"]) {
    assert.ok(Array.from(label).length <= 17);
  }

  const accounts = [
    CatalogProviderSchema.parse({ id: "codex", label: "Codex", status: "available",
      models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }] }),
    CatalogProviderSchema.parse({ id: "codex-2", label: "Codex", status: "available", baseProvider: "codex",
      models: [{ id: "gpt-6.3-astra", label: "GPT-6.3 Astra" }] }),
    CatalogProviderSchema.parse({ id: "better-paseo-antigravity-sub", label: "Antigravity (Sub)",
      status: "available", baseProvider: "antigravity",
      models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }] }),
  ];
  assert.equal(activeModelDisplay({ providers: accounts, provider: "codex", model: "gpt-6.3-astra" }).combined,
    "Codex · GPT-6.3 Astra");
  assert.equal(activeModelDisplay({ providers: accounts, provider: "codex-2", model: "gpt-6.3-astra" }).combined,
    "Codex (2) · GPT-6.3 Astra");
  const sub = resolvePillPresentation({ ...base, providers: accounts,
    provider: "better-paseo-antigravity-sub", model: "gemini-4-neon" });
  assert.equal(sub.label, "AG(Sub)·G4 Neon");
  assert.equal(sub.title, "Antigravity (Sub) · Gemini 4 Neon");
});
test("native Claude labels keep their name and complete version when space permits", () => {
  assert.equal(compactPillLabel("Claude Code", "Claude Sonnet 4.5 Thinking"), "Claude Sonnet 4.5");
  assert.equal(compactPillLabel("Anthropic", "Claude Opus 4.6 Thinking"), "Claude Opus 4.6");
  assert.equal(compactPillLabel("Claude", "Claude Sonnet 4.12 Thinking"), "Sonnet 4.12");
});
