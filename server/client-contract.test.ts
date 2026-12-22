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

test("openAgentDirect jumps via paseo:// link, falls back to workspace layout, then status screen", async () => {
  const { buildPaseoAgentLink, openAgentDirect } = await import("../client/agent-navigation.js");
  assert.equal(buildPaseoAgentLink("host/1", "agent 2"), "paseo://h/host%2F1/agent/agent%202");
  assert.equal(buildPaseoAgentLink(" ", "agent-2"), null);

  const openedUrls: string[] = [];
  const openedPanels: unknown[] = [];
  const openedScreens: unknown[] = [];
  const layout = () => ({
    open: (target: unknown, options: unknown) => {
      openedPanels.push({ target, options });
      return { tabId: "t2", paneId: "p1" };
    },
  }) as unknown as import("@getpaseo/plugin/client").PluginWorkspaceLayout;

  assert.equal(await openAgentDirect({
    hostId: "srv-1",
    agentId: "ag-2",
    workspaceId: "ws-1",
    openExternalUrl: async url => { openedUrls.push(url); },
    workspaceLayout: layout,
    openScreen: input => { openedScreens.push(input); },
  }), "link");
  assert.deepEqual(openedUrls, ["paseo://h/srv-1/agent/ag-2"]);
  assert.equal(openedPanels.length, 0);
  assert.equal(openedScreens.length, 0);

  assert.equal(await openAgentDirect({
    hostId: "srv-1",
    agentId: "ag-2",
    workspaceId: "ws-1",
    openExternalUrl: async () => { throw new Error("link failed"); },
    workspaceLayout: layout,
    openScreen: input => { openedScreens.push(input); },
  }), "layout");
  assert.deepEqual(openedPanels, [{
    target: { panelId: "paseo/agent", params: { agentId: "ag-2" } },
    options: { intent: "reveal" },
  }]);
  assert.equal(openedScreens.length, 0);

  assert.equal(await openAgentDirect({
    hostId: "srv-1",
    agentId: "ag-2",
    workspaceId: null,
    openExternalUrl: async () => { throw new Error("link failed"); },
    openScreen: input => { openedScreens.push(input); },
  }), "screen");
  assert.deepEqual(openedScreens, [{ screenId: "status", params: { agentId: "ag-2" } }]);
});

test("createHandoffFollower auto-switches focused/split chats, survives archive race, and skips failback", async () => {
  const { ARCHIVE_RACE_WINDOW_MS, createHandoffFollower } = await import("../client/agent-navigation.js");
  type LayoutState = import("@getpaseo/plugin/client").PluginWorkspaceLayoutState;
  type Layout = import("@getpaseo/plugin/client").PluginWorkspaceLayout;

  let clock = 10_000;
  const otherTab: LayoutState["tabs"][number] = {
    id: "tab-other", paneId: "p2", panelId: "paseo/agent", params: { agentId: "ag-other" }, locations: ["workspace"], title: "O", modified: false,
  };
  let state: LayoutState = {
    panes: [
      { id: "p1", kind: "main", tabIds: ["tab-a"], activeTabId: "tab-a" },
      { id: "p2", kind: "main", tabIds: ["tab-other"], activeTabId: "tab-other" },
    ],
    tabs: [
      { id: "tab-a", paneId: "p1", panelId: "paseo/agent", params: { agentId: "ag-1" }, locations: ["workspace"], title: "A", modified: false },
      otherTab,
    ],
    focusedPaneId: "p1",
    focusedTabId: "tab-a",
    explorer: { visible: false },
  };
  const listeners = new Set<() => void>();
  const opens: Array<{ target: unknown; options: unknown }> = [];
  const fakeLayout: Layout = {
    workspaceId: "ws-1",
    open(target, options) { opens.push({ target, options }); return { tabId: "tab-new", paneId: "p1" }; },
    focus() {},
    close() {},
    move: () => ({ tabId: "tab-new", paneId: "p1" }),
    closePane() {},
    explorer: { show() {}, hide() {}, toggle() {} },
    get: () => state,
    subscribe(listener) {
      const fn = () => listener({ type: "changed" });
      listeners.add(fn);
      return () => { listeners.delete(fn); };
    },
  };
  const notify = () => { for (const fn of listeners) fn(); };
  const follower = createHandoffFollower(() => fakeLayout, () => clock);

  // Ignores idle priority_failback so user is not yanked away while reading a completed reply,
  // but follows priority_failback when unfinished work was auto-resumed.
  assert.equal(follower.handleHandoff({
    kind: "priority_failback", sourceAgentId: "ag-1", replacementAgentId: "ag-fb", workspaceId: "ws-1",
  }), false);
  assert.equal(follower.handleHandoff({
    kind: "priority_failback", sourceAgentId: "ag-1", replacementAgentId: "ag-fb-idle", workspaceId: "ws-1", autoResumed: false,
  }), false);
  assert.equal(opens.length, 0);
  assert.equal(follower.handleHandoff({
    kind: "priority_failback", sourceAgentId: "ag-1", replacementAgentId: "ag-fb-run", workspaceId: "ws-1", autoResumed: true,
  }), true);
  assert.deepEqual(opens.pop(), {
    target: { panelId: "paseo/agent", params: { agentId: "ag-fb-run" } },
    options: { placement: { type: "pane", paneId: "p1" }, intent: "reveal" },
  });

  // Switches focused pane with reveal and deduplicates repeat signals.
  assert.equal(follower.handleHandoff({
    kind: "midflight_handoff", sourceAgentId: "ag-1", replacementAgentId: "ag-2", workspaceId: "ws-1",
  }), true);
  assert.equal(follower.handleHandoff({
    kind: "midflight_handoff", sourceAgentId: "ag-1", replacementAgentId: "ag-2", workspaceId: "ws-1",
  }), false);
  assert.deepEqual(opens[0], {
    target: { panelId: "paseo/agent", params: { agentId: "ag-2" } },
    options: { placement: { type: "pane", paneId: "p1" }, intent: "reveal" },
  });

  // Visible in secondary split pane updates in background without stealing focus.
  state = {
    ...state,
    focusedPaneId: "p2",
    focusedTabId: "tab-other",
    tabs: [
      { id: "tab-a", paneId: "p1", panelId: "paseo/agent", params: { agentId: "ag-2" }, locations: ["workspace"], title: "B", modified: false },
      otherTab,
    ],
  };
  assert.equal(follower.handleHandoff({
    kind: "midflight_handoff", sourceAgentId: "ag-2", replacementAgentId: "ag-3", workspaceId: "ws-1",
  }), true);
  assert.deepEqual(opens[1], {
    target: { panelId: "paseo/agent", params: { agentId: "ag-3" } },
    options: { placement: { type: "pane", paneId: "p1" }, intent: "background" },
  });

  // Archive race: source tab gets pruned just before the handoff event arrives.
  state = {
    ...state,
    focusedPaneId: "p1",
    focusedTabId: "tab-a",
    tabs: [
      { id: "tab-a", paneId: "p1", panelId: "paseo/agent", params: { agentId: "ag-3" }, locations: ["workspace"], title: "C", modified: false },
      otherTab,
    ],
  };
  const stopTracking = follower.trackVisibleAgent("ws-1", "ag-3");
  state = {
    ...state,
    panes: [
      { id: "p1", kind: "main", tabIds: [], activeTabId: null },
      state.panes[1],
    ],
    tabs: [otherTab],
    focusedPaneId: "p2",
    focusedTabId: "tab-other",
  };
  notify();
  stopTracking();
  clock += 500;
  assert.equal(follower.handleHandoff({
    kind: "midflight_handoff", sourceAgentId: "ag-3", replacementAgentId: "ag-4", workspaceId: "ws-1",
  }), true);
  assert.deepEqual(opens[2], {
    target: { panelId: "paseo/agent", params: { agentId: "ag-4" } },
    options: { placement: { type: "pane", paneId: "p1" }, intent: "reveal" },
  });

  // User switched away to another tab while source remained open: never hijack.
  state = {
    ...state,
    panes: [
      { id: "p1", kind: "main", tabIds: ["tab-4", "tab-5"], activeTabId: "tab-4" },
      state.panes[1],
    ],
    tabs: [
      { id: "tab-4", paneId: "p1", panelId: "paseo/agent", params: { agentId: "ag-4" }, locations: ["workspace"], title: "D", modified: false },
      { id: "tab-5", paneId: "p1", panelId: "paseo/agent", params: { agentId: "ag-5" }, locations: ["workspace"], title: "E", modified: false },
      otherTab,
    ],
    focusedPaneId: "p1",
    focusedTabId: "tab-4",
  };
  const stop4 = follower.trackVisibleAgent("ws-1", "ag-4");
  state = {
    ...state,
    panes: [
      { id: "p1", kind: "main", tabIds: ["tab-4", "tab-5"], activeTabId: "tab-5" },
      state.panes[1],
    ],
    focusedTabId: "tab-5",
  };
  notify();
  stop4();
  // Even if ag-4 is later pruned, it was not visible when user left it.
  state = { ...state, tabs: state.tabs.filter(tab => tab.id !== "tab-4") };
  clock += 100;
  assert.equal(follower.handleHandoff({
    kind: "midflight_handoff", sourceAgentId: "ag-4", replacementAgentId: "ag-6", workspaceId: "ws-1",
  }), false);

  // Expired race window never hijacks either.
  state = {
    ...state,
    panes: [{ id: "p1", kind: "main", tabIds: ["tab-5"], activeTabId: "tab-5" }],
    tabs: [{ id: "tab-5", paneId: "p1", panelId: "paseo/agent", params: { agentId: "ag-5" }, locations: ["workspace"], title: "E", modified: false }],
    focusedPaneId: "p1",
    focusedTabId: "tab-5",
  };
  const stop5 = follower.trackVisibleAgent("ws-1", "ag-5");
  state = { ...state, tabs: [], panes: [{ id: "p1", kind: "main", tabIds: [], activeTabId: null }], focusedTabId: null };
  notify();
  stop5();
  clock += ARCHIVE_RACE_WINDOW_MS + 1;
  assert.equal(follower.handleHandoff({
    kind: "midflight_handoff", sourceAgentId: "ag-5", replacementAgentId: "ag-7", workspaceId: "ws-1",
  }), false);
  follower.dispose();
});

test("archiveSupersededSession defaults on, wires direct timeline navigation and clean translations", async () => {
  const { RouterSettingsSchema } = await import("../shared/settings.js");
  const { messages } = await import("../client/i18n.js");
  assert.equal(RouterSettingsSchema.parse({}).archiveSupersededSession, true);
  assert.equal(RouterSettingsSchema.parse({ archiveSupersededSession: false }).archiveSupersededSession, false);
  const settings = (await screen("SettingsScreen")).getText();
  assert.match(settings, /\["archiveSupersededSession", "archiveSupersededSessionHint"\]/);
  const timeline = (await screen("TimelineNotice")).getText();
  assert.match(timeline, /\bopenAgentDirect\b/);
  assert.match(timeline, /\bopenExternalUrl\b/);
  const clientEntry = await readFile(join(process.cwd(), "index.client.tsx"), "utf8");
  assert.match(clientEntry, /\bcreateHandoffFollower\b/);
  assert.match(clientEntry, /\bchangesSubscription\b/);
  for (const locale of ["en", "ko"] as const) {
    const { archiveSupersededSession, archiveSupersededSessionHint } = (messages.resources[locale] as typeof messages.resources.en).settings;
    assert.ok(archiveSupersededSession.trim());
    assert.ok(archiveSupersededSessionHint.trim());
    assert.doesNotMatch(archiveSupersededSession, /[—;~]|<\/?(?:del|s)>/u);
    assert.doesNotMatch(archiveSupersededSessionHint, /[—;~]|<\/?(?:del|s)>/u);
  }
});


test("multi-account docs cover derived providers and keep prose formatting clean", async () => {
  const docs = await Promise.all(["README.md", "OVERVIEW.md", "OVERVIEW.ko.md"]
    .map(name => readFile(join(process.cwd(), name), "utf8")));
  for (const doc of docs) {
    const start = doc.search(/^## (?:Multi-account setup|멀티 계정 설정)$/m);
    assert.ok(start >= 0);
    const section = doc.slice(start, doc.indexOf("\n## ", start + 3));
    assert.match(section, /extends/);
    assert.match(section, /CODEX_HOME/);
    assert.match(section, /CLAUDE_CONFIG_DIR/);
    assert.match(section, /better-paseo-antigravity-/);
    assert.match(section, /`~\/\.paseo\/config\.json`/);
    assert.doesNotMatch(section, /~~|<del>|—|;/);
  }
  assert.match(docs[0], /Account 1 → Account 2/);
  assert.match(docs[2], /계정 1 → 계정 2/);
});
test("settings offer refusal with English and Korean labels", async () => {
  const ast = await screen("SettingsScreen");
  assert.match(ast.text, /value: "refuse", label: t\("tier.refuse"\)/);
  const { messages } = await import("../client/i18n.js");
  for (const lang of ["en", "ko"] as const) {
    const t = messages.resources[lang] as typeof messages.resources.en;
    assert.ok(t.tier.refuse);
  }
});

test("permission parity docs disclose topmost writable override cleanly", async () => {
  const docs = await Promise.all(["README.md", "OVERVIEW.md", "OVERVIEW.ko.md"]
    .map(name => readFile(join(process.cwd(), name), "utf8")));
  for (const doc of docs) {
    const match = doc.match(/^- \*\*(?:Permission parity|권한 일치 유지)\*\*:.*$/m);
    assert.ok(match);
    const line = match[0];
    assert.match(line, /bypassPermissions/);
    assert.match(line, /full-access/);
    assert.match(line, /OpenCode `build`/);
    assert.doesNotMatch(line, /~~|<\/?(?:del|s)>|—|;|~/u);
  }
});

test("settings auto-save removes manual save banner and surfaces real save errors", async () => {
  const source = (await screen("SettingsScreen")).getText();
  assert.doesNotMatch(source, /t\("settings\.dirty"\)/);
  assert.doesNotMatch(source, /t\("settings\.discard"\)/);
  assert.match(source, /settings\.saveError \|\| t\("settings\.saveError"\)/);
  assert.match(source, /settings\.saveErrorDetail/);
  assert.match(source, /formatZodIssues/);
  assert.match(source, /stripUndefinedForJson/);
  const { messages } = await import("../client/i18n.js");
  for (const lang of ["en", "ko"] as const) {
    const s = (messages.resources[lang] as typeof messages.resources.en).settings;
    assert.ok(s.retry.trim());
    assert.ok(s.saveErrorDetail.includes("{{detail}}"));
  }
});

test("stripUndefinedForJson makes edited candidates valid for Paseo z.json() settings RPC", async () => {
  const { z } = await import("zod");
  const { RouterSettingsSchema, stripUndefinedForJson } = await import("../shared/settings.js");
  const parsed = RouterSettingsSchema.parse({
    tiers: [{
      id: "tier-orchestrator",
      name: "Orchestrator",
      description: undefined,
      candidates: [{
        id: "orch-claude-opus",
        provider: "claude",
        model: "claude-opus-5-5",
        modeId: "bypassPermissions",
        thinkingOptionId: "medium",
        enabled: true,
        label: undefined,
        healthCheckUrl: undefined,
      }],
    }],
  });
  assert.equal(z.json().safeParse(parsed).success, false);
  const cleaned = stripUndefinedForJson(parsed);
  assert.equal(z.json().safeParse(cleaned).success, true);
  assert.equal(cleaned.tiers[0].candidates[0].thinkingOptionId, "medium");
  assert.equal("healthCheckUrl" in cleaned.tiers[0].candidates[0], false);
});

test("SettingsScreen duplicate check only blocks identical provider, model, and modeId within the same tier", async () => {
  const ast = await screen("SettingsScreen");
  const editor = ast.statements.filter(ts.isFunctionDeclaration).find(fn => fn.name?.text === "CandidateEditor");
  assert.ok(editor);
  const body = editor.getText(ast);
  assert.match(body, /tier\.candidates\.some\(/);
  assert.match(body, /canonicalModelKey\(providers,\s*c\.provider,\s*c\.model\)\s*===\s*selectedKey/);
  assert.match(body, /c\.modeId/);
  assert.match(body, /normalized\.modeId/);
});

test("StatusScreen renders an unlinked usage badge when remainingPct is null on a healthy model", async () => {
  const source = (await screen("StatusScreen")).getText();
  assert.match(source, /t\("health\.usageUnlinked"\)/);
  const { messages } = await import("../client/i18n.js");
  for (const lang of ["en", "ko"] as const) {
    const h = (messages.resources[lang] as typeof messages.resources.en).health;
    assert.ok(h.usageUnlinked.trim());
    assert.doesNotMatch(h.usageUnlinked, /[—;~]|<\/?(?:del|s)>/u);
  }
});
