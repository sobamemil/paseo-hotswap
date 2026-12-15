import assert from "node:assert/strict";
import test from "node:test";
import { resolvePillPresentation } from "../client/pill-presentation";
import { CatalogProviderSchema } from "../shared/types";

const uuid = "f44d238e-b5e1-49d1-ab0a-b4c38d369c54";
const base = {
  provider: "ag", model: "neon", source: null, isCurrentModelCooling: false, alwaysShow: true,
  providers: [CatalogProviderSchema.parse({
    id: "ag", label: "Antigravity", status: "available",
    models: [{ id: uuid, aliases: ["neon"], label: "Gemini 4 Neon" }],
  })],
  routedLabel: "Switched", coolingLabel: "Paused", titleLabel: "HotSwap",
};

test("active pill uses a friendly model alias and full provider tooltip", () => {
  const expected = { visible: true, label: "Gemini 4 Neon", title: "Antigravity · Gemini 4 Neon", iconKind: "provider" };
  assert.deepEqual(resolvePillPresentation(base), expected);
  assert.deepEqual(resolvePillPresentation({ ...base, model: uuid }), expected);
});

test("normal pill can be disabled", () => {
  assert.equal(resolvePillPresentation({ ...base, alwaysShow: false }).visible, false);
});

test("routing beats cooldown even if normal display is off", () => {
  const result = resolvePillPresentation({ ...base, source: "other::old", isCurrentModelCooling: true, alwaysShow: false });
  assert.equal(result.visible, true);
  assert.equal(result.iconKind, "routed");
  assert.equal(result.label, "Switched · Gemini 4 Neon");
});

test("cooldown stays visible with the active model while normal display is off", () => {
  const result = resolvePillPresentation({ ...base, alwaysShow: false, isCurrentModelCooling: true });
  assert.equal(result.visible, true);
  assert.equal(result.iconKind, "cooling");
  assert.equal(result.label, "Gemini 4 Neon · Paused");
});

test("no usable identity hides the normal pill, not a routing notice", () => {
  const empty = { ...base, provider: null, model: "" };
  assert.equal(resolvePillPresentation(empty).visible, false);
  assert.equal(resolvePillPresentation({ ...empty, source: "other::old" }).label, "Switched");
  assert.equal(resolvePillPresentation({ ...empty, isCurrentModelCooling: true }).label, "Paused");
});

test("uncatalogued names omit UUIDs and duplicate provider prefixes", () => {
  const active = (provider: string, model: string) => resolvePillPresentation({ ...base, providers: [], provider, model });
  assert.equal(active("Local", "local::Local / Fast").label, "Fast");
  assert.equal(active("Local", "Local").title, "Local");
  assert.equal(active("Local", uuid).label, "Local");
  assert.equal(active(uuid, uuid).visible, false);
  assert.equal(active("", "Fast").iconKind, "default");
  assert.equal(active("", "Fast").title, "Fast");
});
