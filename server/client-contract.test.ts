import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { findSvgIconProblem } from "@getpaseo/plugin";
import ts from "typescript";
import { HOTSWAP_ICON } from "../shared/brand-icon";

// Check actual import bindings without mounting a native sheet in Node.
async function screen(name: string) {
  const path = join(process.cwd(), "client", name + ".tsx");
  return ts.createSourceFile(path, await readFile(path, "utf8"), ts.ScriptTarget.Latest, true);
}

for (const name of ["SettingsScreen", "StatusScreen"]) {
  test(name + " binds ScrollView to the Paseo gesture host", async () => {
    const ast = await screen(name);
    const sources: string[] = [];
    for (const statement of ast.statements) {
      if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
      const bindings = statement.importClause?.namedBindings;
      if (!bindings || !ts.isNamedImports(bindings)) continue;
      if (bindings.elements.some(e => (e.propertyName ?? e.name).text === "ScrollView")) {
        sources.push(statement.moduleSpecifier.text);
      }
    }
    assert.deepEqual(sources, ["@getpaseo/plugin/client/ui"]);
  });
}

test("local-only locks both fallback selectors even when an old fallback remains", async () => {
  const ast = await screen("SettingsScreen");
  function locked(expr: ts.Expression): boolean {
    if (ts.isParenthesizedExpression(expr)) return locked(expr.expression);
    if (ts.isPropertyAccessExpression(expr)) return expr.name.text === "localOnly";
    return ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.BarBarToken
      && (locked(expr.left) || locked(expr.right));
  }
  const selectors: string[] = [];
  function inspect(node: ts.Node) {
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === "SettingsSelect") {
      const attrs = node.attributes.properties.filter(ts.isJsxAttribute);
      const value = attrs.find(attr => attr.name.getText(ast) === "value")?.initializer;
      const field = value?.getText(ast).match(/\btier\.(onAllExhausted|fallbackTierId)\b/)?.[1];
      if (field) {
        const disabled = attrs.find(attr => attr.name.getText(ast) === "disabled")?.initializer;
        assert(disabled && ts.isJsxExpression(disabled) && disabled.expression && locked(disabled.expression));
        selectors.push(field);
      }
    }
    ts.forEachChild(node, inspect);
  }
  inspect(ast);
  assert.deepEqual(selectors.sort(), ["fallbackTierId", "onAllExhausted"]);
});

test("i18n en and ko include per-window labels and tooltip hints", async () => {
  const { messages } = await import("../client/i18n.js");
  for (const lang of ["en", "ko"] as const) {
    const t = messages.resources[lang] as typeof messages.resources.en;
    assert.ok(t.health.quotaWindow["5h"]);
    assert.ok(t.health.quotaWindow.daily);
    assert.ok(t.health.quotaWindow.weekly);
    assert.ok(t.health.quotaWindow.monthly);
    assert.ok(t.health.windowReset);
    assert.ok(t.tier.policyHint);
    assert.ok(t.model.healthUrlHint);
  }
});

test("relay-back UI labels have EN/KO parity and use plain punctuation", async () => {
  const { friendlyReason, messages, relayResultTone } = await import("../client/i18n.js");
  const paths = (value: unknown, prefix = ""): string[] =>
    typeof value === "string" ? [prefix] : Object.entries(value as Record<string, unknown>)
      .flatMap(([key, child]) => paths(child, prefix ? prefix + "." + key : key));
  assert.deepEqual(paths(messages.resources.ko).sort(), paths(messages.resources.en).sort());
  for (const locale of ["en", "ko"] as const) {
    const strings = messages.resources[locale] as typeof messages.resources.en;
    for (const [state, key, tone] of [
      ["completed", "relayCompleted", "success"],
      ["failed", "relayFailed", "warning"],
      ["exhausted", "relayExhausted", "warning"],
    ] as const) {
      const translated = friendlyReason(state, id => {
        assert.equal(id, "detail." + key);
        return strings.detail[key];
      }, "handoff_relayed");
      assert.notEqual(translated, state);
      assert.equal(relayResultTone(state), tone);
      assert.doesNotMatch(translated, /[—;~]/u);
    }
    for (const label of [
      strings.settings.relaySubagentResultToParent,
      strings.settings.relaySubagentResultToParentHint,
      strings.event.handoff_relayed,
    ]) {
      assert.ok(label.trim());
      assert.doesNotMatch(label, /[—;~]|<\/?(?:del|s)>/u);
    }
  }
});

test("settings expose automatic failback with both timeline and history translations", async () => {
  const settings = (await screen("SettingsScreen")).getText();
  assert.match(settings, /\["autoFailbackEnabled", "autoFailbackHint"\]/);
  const locales = await readFile(join(process.cwd(), "client", "i18n.ts"), "utf8");
  const [en, ko] = locales.split("    ko: {");
  for (const locale of [en, ko]) {
    assert.match(locale, /autoFailbackEnabled: ".+"/);
    assert.match(locale, /autoFailbackHint: ".+"/);
    for (const group of ["timeline", "event"]) {
      const section = locale.split("      " + group + ": {")[1].split("      },")[0];
      for (const key of ["quota_recovered", "priority_failback", "midflight_exhausted"]) {
        assert.match(section, new RegExp(key + ': ".+"'));
      }
    }
  }
});

test("active model display defaults on and exposes a localized setting", async () => {
  const { RouterSettingsSchema } = await import("../shared/settings.js");
  const { messages } = await import("../client/i18n.js");
  assert.equal(RouterSettingsSchema.parse({}).alwaysShowActiveModel, true);
  assert.equal(RouterSettingsSchema.parse({ alwaysShowActiveModel: false }).alwaysShowActiveModel, false);
  const settings = (await screen("SettingsScreen")).getText();
  assert.match(settings, /\["alwaysShowActiveModel", "alwaysShowActiveModelHint"\]/);
  for (const locale of ["en", "ko"] as const) {
    const { alwaysShowActiveModel, alwaysShowActiveModelHint } = (messages.resources[locale] as typeof messages.resources.en).settings;
    assert.ok(alwaysShowActiveModel.trim());
    assert.ok(alwaysShowActiveModelHint.trim());
  }
});

test("the theme-aware HotSwap mark passes Paseo SVG validation", () => {
  assert.equal(findSvgIconProblem(HOTSWAP_ICON.svg), null);
  assert.match(HOTSWAP_ICON.svg, /viewBox="0 0 24 24"/);
  assert.match(HOTSWAP_ICON.svg, /currentColor/);
});

test("RouterPill uses the brand mark, status icons and resilient agent route fallback", async () => {
  const ast = await screen("RouterPill");
  const source = ast.getText();
  assert.match(source, /\bgetAgentRouteRpc\b/);
  assert.match(source, /agent\?\.metadata\?\.\[/);
  assert.match(source, /alwaysShowActiveModel \?\? true/);
  const router = ast.statements.filter(ts.isFunctionDeclaration).find(fn => fn.name?.text === "RouterPill");
  assert.ok(router);
  const body = router.getText(ast);
  assert.doesNotMatch(body, /\bProviderIcon\b/);
  assert.match(body, /const icon = pill\.iconKind === "running"\s*\? RunningPillIcon\s*: pill\.iconKind === "routed"\s*\? "Shuffle"\s*: pill\.iconKind === "cooling"\s*\? "Clock"\s*: HOTSWAP_ICON/);
  assert.match(body, /<ComposerPill\s+icon=\{icon\}/);
});

test("running indicator uses a stable native component and live status on both surfaces", async () => {
  const ast = await screen("RouterPill");
  const functions = ast.statements.filter(ts.isFunctionDeclaration);
  const icon = functions.find(fn => fn.name?.text === "RunningPillIcon");
  const router = functions.find(fn => fn.name?.text === "RouterPill");
  const popover = functions.find(fn => fn.name?.text === "RouterPopover");
  assert.ok(icon && router?.body && popover);
  const drawing = icon.getText(ast);
  assert.doesNotMatch(drawing, /\bProviderIcon\b/);
  assert.match(drawing, /Animated\.loop\(Animated\.timing/);
  assert.match(drawing, /useNativeDriver: false/);
  assert.match(drawing, /return \(\) => animation\.stop\(\)/);
  assert.match(drawing, /useContext\(PillAccentContext\)/);
  assert.match(router.getText(ast), /PillAccentContext\.Provider value=\{theme\.colors\.accent\}/);
  function checkStatic(node: ts.Node) {
    if (ts.isFunctionLike(node)) {
      assert.doesNotMatch(node.getText(ast), /<[A-Z]|createElement\(/, "define icon components at module scope");
    }
    ts.forEachChild(node, checkStatic);
  }
  checkStatic(router.body);
  assert.match(ast.getText(), /agent\?\.status \?\? null/);
  assert.match(ast.getText(), /liveStatus === null \? 5_000 : dashboard \? 10_000 : 30_000/);
  assert.match(ast.getText(), /status === "running" \|\| status === "initializing"/);
  assert.match(popover.getText(ast), /isRunning && t\("pill\.running"\)/);
  assert.match(popover.getText(ast), /isRunning \? colors\.accent/);
});

test("running labels match the English and Korean UI", async () => {
  const { messages } = await import("../client/i18n.js");
  assert.equal(messages.resources.en.pill.running, "Running");
  assert.equal((messages.resources.ko as typeof messages.resources.en).pill.running, "실행 중");
});
