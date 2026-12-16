import assert from "node:assert/strict";
import test from "node:test";
import { isLoopbackHttpUrl, METADATA_NS, PLUGIN_ID, PLUGIN_NAME, TIMELINE_NOTICE_KIND } from "./constants";
import { DEFAULT_TIERS, RouterSettingsSchema } from "./settings";
import {
  CatalogProviderSchema, RouteCandidateSchema, candidateKey, resolveFriendlyDisplay,
  resolveFriendlyKey, splitCandidateKey,
} from "./types";

test("HotSwap starts with no personal model tiers", () => {
  assert.equal(PLUGIN_ID, "hotswap");
  assert.equal(PLUGIN_NAME, "HotSwap");
  assert.equal(METADATA_NS, "hotswap.");
  assert.equal(TIMELINE_NOTICE_KIND, "routing-notice");
  assert.match(TIMELINE_NOTICE_KIND, /^[a-z][a-z0-9-]*$/);
  assert.deepEqual(DEFAULT_TIERS, []);
  assert.deepEqual(RouterSettingsSchema.parse({}).tiers, []);
});

test("only loopback HTTP health checks without credentials are valid", () => {
  const candidate = { id: "c", provider: "provider", model: "model" };
  for (const url of ["http://127.0.0.1:9876/health", "http://localhost/ping", "http://[::1]/"]) {
    assert(isLoopbackHttpUrl(url));
    assert.equal(RouteCandidateSchema.parse({ ...candidate, healthCheckUrl: " " + url }).healthCheckUrl, url);
  }
  for (const url of ["https://example.com", "http://192.0.2.3", "https://localhost",
    "http://demo:fake@127.0.0.1", "http://localhost.invalid", "file:///tmp/check", "broken"]) {
    assert(!isLoopbackHttpUrl(url));
    assert(!RouteCandidateSchema.safeParse({ ...candidate, healthCheckUrl: url }).success);
  }
  assert.equal(RouteCandidateSchema.parse({ ...candidate, healthCheckUrl: " " }).healthCheckUrl, undefined);
});


test("catalog providers keep optional baseProvider and distinct account labels", () => {
  const plain = CatalogProviderSchema.parse({ id: "codex", label: "Codex", status: "available" });
  assert.equal("baseProvider" in plain, false);
  const providers = [
    plain,
    CatalogProviderSchema.parse({ id: "codex-2", label: "Codex", status: "available", baseProvider: "codex",
      models: [{ id: "gpt", label: "GPT" }] }),
    CatalogProviderSchema.parse({ id: "better-paseo-antigravity-work", label: "Better Paseo Antigravity (work)",
      status: "available", baseProvider: "antigravity", models: [{ id: "gemini", label: "Gemini" }] }),
  ];
  assert.equal(providers[1].baseProvider, "codex");
  assert.equal(resolveFriendlyDisplay(providers, "codex-2", "gpt").combined, "Codex (2) · GPT");
  assert.equal(resolveFriendlyDisplay(providers, "better-paseo-antigravity-work", "gemini").combined,
    "Antigravity (work) · Gemini");
  assert.equal(resolveFriendlyDisplay([plain], "codex", "gpt").providerLabel, "Codex");
});
test("friendly names resolve aliases without splitting provider-specific model IDs", () => {
  const providers = [CatalogProviderSchema.parse({ id: "cloud", label: "Cloud", status: "available",
    models: [{ id: "brand/large", label: "Large model", aliases: ["lg"] }] })];
  const key = candidateKey("cloud", "brand/large");
  assert.deepEqual(splitCandidateKey(key), { provider: "cloud", model: "brand/large" });
  assert.equal(splitCandidateKey("::bad"), null);
  assert.equal(resolveFriendlyKey(providers, key), "Cloud · Large model");
  assert.equal(resolveFriendlyDisplay(providers, "CLOUD", "LG").combined, "Cloud · Large model");
  assert.equal(resolveFriendlyKey([], "other::x"), "other · x");
});
