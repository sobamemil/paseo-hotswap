import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import ts from "typescript";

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
    assert.ok(t.health.window["5h"]);
    assert.ok(t.health.window.daily);
    assert.ok(t.health.window.weekly);
    assert.ok(t.health.window.monthly);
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

test("RouterPill uses safe Lucide string icons on ComposerPill and resilient agent route fallback", async () => {
  const ast = await screen("RouterPill");
  const source = ast.getText();
  assert.match(source, /\bgetAgentRouteRpc\b/);
  assert.match(source, /agent\?\.metadata\?\.\[/);
  assert.match(source, /alwaysShowActiveModel \?\? true/);

  let foundRouterPill = false;
  let foundComposerPill = false;
  const allowedIcons = new Set(["Shuffle", "Clock", "Cpu"]);
  const collectStrings = (node: ts.Node, out: Set<string>) => {
    if (ts.isStringLiteral(node)) out.add(node.text);
    ts.forEachChild(node, child => collectStrings(child, out));
  };

  function inspect(node: ts.Node) {
    if (ts.isFunctionDeclaration(node) && node.name?.text === "RouterPill") {
      foundRouterPill = true;
      const bodyText = node.getText(ast);
      assert.doesNotMatch(bodyText, /\bProviderIcon\b/);
      assert.doesNotMatch(bodyText, /\bPluginIconProps\b/);
      const iconDecl = node.body?.statements.find(
        stmt => ts.isVariableStatement(stmt) && stmt.declarationList.declarations.some(d => d.name.getText(ast) === "icon"),
      );
      assert.ok(iconDecl, "RouterPill should define icon from pure Lucide names");
      const iconLiterals = new Set<string>();
      collectStrings(iconDecl, iconLiterals);
      assert.ok(iconLiterals.size >= 3);
      for (const value of iconLiterals) {
        if (value === "routed" || value === "cooling") continue;
        assert.ok(allowedIcons.has(value), `Unexpected ComposerPill icon literal: ${value}`);
      }
    }
    if (ts.isJsxSelfClosingElement(node) && node.tagName.getText(ast) === "ComposerPill") {
      foundComposerPill = true;
    }
    ts.forEachChild(node, inspect);
  }
  inspect(ast);
  assert.ok(foundRouterPill);
  assert.ok(foundComposerPill);
});
