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
