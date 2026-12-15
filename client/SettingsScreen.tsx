import { useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useSettings, useTranslation, type PluginSurfaceProps, type PluginOpenScreenInput } from "@getpaseo/plugin/client";
import {
  Icon, Loading, Modal, ProviderIcon, ScrollView, SettingsAction, SettingsCard, SettingsInput,
  SettingsSection, SettingsSelect, SettingsSwitch, useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isLoopbackHttpUrl } from "../shared/constants";
import { suggestTiersRpc, type SuggestionPreset } from "../shared/rpc";
import { messages } from "./i18n";
import { routerSettings, RouterSettingsSchema, type RouterSettings } from "../shared/settings";
import {
  candidateKey, resolveFriendlyDisplay, type CatalogProvider, type ModelTier, type RouteCandidate,
} from "../shared/types";
import { routerKey, useRouterState } from "./RouterPill";
import {
  ActionButton, canonicalModelKey, emptyChoice, HealthLabel, ModelFields, normalizeChoice, ToolbarButton, useCatalog,
} from "./StatusScreen";

type Translate = ReturnType<typeof useTranslation<typeof messages.resources.en>>["t"];
type Colors = PluginSurfaceProps["theme"]["colors"];

export function InfoTipButton({
  colors, label, open, onPress,
}: {
  colors: Colors; label: string; open: boolean; onPress(): void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded: open }}
      hitSlop={8}
      onPress={onPress}
      style={({ pressed }) => ({
        width: 24,
        height: 24,
        borderRadius: 12,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: open ? colors.surface2 : "transparent",
        opacity: pressed ? 0.65 : 1,
      })}
    >
      <Text style={{
        fontSize: 13,
        fontWeight: "600",
        color: open ? colors.foreground : colors.foregroundMuted,
      }}>
        ⓘ
      </Text>
    </Pressable>
  );
}

function OptionWithHelp({
  colors, label, help, children,
}: {
  colors: Colors; label: string; help: string; children: ReactNode;
}) {
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  return (
    <View>
      <View style={{ minWidth: 0 }}>{children}</View>
      <View style={{ paddingHorizontal: 14, paddingBottom: open ? 6 : 8, flexDirection: "row", alignItems: "center" }}>
        <InfoTipButton
          colors={colors}
          label={t("common.aboutOption", { label })}
          open={open}
          onPress={() => setOpen(v => !v)}
        />
      </View>
      {open && (
        <View style={{
          marginHorizontal: 14,
          marginBottom: 10,
          paddingHorizontal: 12,
          paddingVertical: 8,
          borderRadius: 8,
          backgroundColor: colors.surface2,
        }}>
          <Text style={{ fontSize: 12, lineHeight: 17, color: colors.foregroundMuted }}>
            {help}
          </Text>
        </View>
      )}
    </View>
  );
}
const switchingSwitches = [
  ["preflightEnabled", "preflightHint"],
  ["midflightFailoverEnabled", "midflightHint"],
  ["autoFailbackEnabled", "autoFailbackHint"],
  ["alwaysShowActiveModel", "alwaysShowActiveModelHint"],
] as const;
const reliabilitySwitches = [
  ["overloadTriggersFailover", "overloadTriggersFailoverHint"],
  ["usePaseoUsageApi", "usePaseoUsageApiHint"],
  ["useLocalHealthProbes", "useLocalHealthProbesHint"],
  ["failoverSubagents", "failoverSubagentsHint"],
  ["relaySubagentResultToParent", "relaySubagentResultToParentHint"],
  ["failoverBackgroundAgents", "failoverBackgroundAgentsHint"],
] as const;
const thresholds = [
  ["minRemainingPct", [0, 2, 5, 10]],
  ["defaultRateLimitCooldownMin", [5, 15, 30, 60]],
  ["defaultMonthlyCooldownHours", [6, 12, 24, 72]],
] as const;

function newId(kind: string) {
  return kind + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 10);
}

function NewTier({ close, add }: { close(): void; add(tier: ModelTier): void }) {
  const { t } = useTranslation(messages);
  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  return (
    <Modal title={t("tier.new")} open onOpenChange={open => { if (!open) close(); }}>
      <Modal.Content>
        <SettingsCard>
          <SettingsInput label={t("tier.name")} placeholder={t("tier.example")} onChangeText={setName} />
          <SettingsInput label={t("tier.description")} placeholder={t("model.optional")} onChangeText={setDescription} />
          <SettingsAction label={t("tier.new")} actionLabel={t("common.add")} disabled={!name.trim()}
            onPress={() => {
              add({
                id: newId("tier"), name: name.trim(), description: description.trim(),
                candidates: [], localOnly: false, onAllExhausted: "keep_original", fallbackTierId: null,
              });
              close();
            }} />
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}

function CandidateEditor({ colors, tier, providers, current, close, apply }: {
  colors: Colors; tier: ModelTier; providers: CatalogProvider[]; current?: RouteCandidate;
  close(): void; apply(candidate: RouteCandidate): void;
}) {
  const { t } = useTranslation(messages);
  const [choice, setChoice] = useState(current ?? emptyChoice);
  const [label, setLabel] = useState(current?.label ?? "");
  const [url, setUrl] = useState(current?.healthCheckUrl ?? "");
  const healthCheckUrl = url.trim() || undefined;
  const invalidUrl = Boolean(healthCheckUrl && !isLoopbackHttpUrl(healthCheckUrl));
  const normalized = normalizeChoice(choice);
  const display = resolveFriendlyDisplay(providers, normalized.provider, normalized.model);
  const selectedKey = canonicalModelKey(providers, normalized.provider, normalized.model);
  const duplicate = tier.candidates.some(c => c.id !== current?.id &&
    canonicalModelKey(providers, c.provider, c.model) === selectedKey);
  return (
    <Modal title={t(current ? "model.edit" : "model.add") + " · " + tier.name} open onOpenChange={open => { if (!open) close(); }}>
      <Modal.Content>
        <SettingsCard>
          <ModelFields providers={providers} choice={choice} onChange={setChoice} advanced />
          <SettingsInput label={t("model.name")} initialValue={label} placeholder={display.modelLabel || t("model.optional")}
            onChangeText={setLabel} />
          <OptionWithHelp colors={colors} label={t("model.healthUrl")} help={t("model.healthUrlHint")}>
            <SettingsInput label={t("model.healthUrl")} initialValue={url}
              placeholder="http://127.0.0.1:11434/api/tags" onChangeText={setUrl}
              error={invalidUrl ? t("model.badUrl") : null} />
          </OptionWithHelp>
          <SettingsAction label={t(current ? "model.editHint" : "model.addHint")}
            actionLabel={t(current ? "model.apply" : "common.add")}
            error={duplicate ? t("model.duplicate") : null}
            disabled={duplicate || invalidUrl || !normalized.provider || !normalized.model}
            onPress={() => {
              apply({
                id: current?.id ?? newId("candidate"), enabled: current?.enabled ?? true,
                ...normalized, label: label.trim() || undefined, healthCheckUrl,
              });
              close();
            }} />
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}

function move(items: RouteCandidate[], from: number, to: number) {
  const next = [...items];
  next.splice(to, 0, ...next.splice(from, 1));
  return next;
}

function validateTiers(tiers: ModelTier[], t: Translate) {
  const targets = new Map(tiers.map(t => [t.id, !t.localOnly && t.onAllExhausted === "fallback_tier" ? t.fallbackTierId : null]));
  for (const tier of tiers) {
    if (!tier.name.trim()) return t("tier.missing");
    if (!tier.localOnly && tier.onAllExhausted === "fallback_tier" && (!tier.fallbackTierId || !targets.has(tier.fallbackTierId))) {
      return t("tier.missingTarget", { name: tier.name });
    }
    const seen = new Set<string>();
    let id: string | null | undefined = tier.id;
    while (id) {
      if (seen.has(id)) return t("tier.cycle", { name: tier.name });
      seen.add(id);
      id = targets.get(id);
    }
  }
  return null;
}

// Repeating detection must not override a customized tier or duplicate an existing model.
function appendSuggestions(tiers: ModelTier[], suggestions: ModelTier[]) {
  const known = new Set(tiers.flatMap(tier => tier.candidates.map(c => candidateKey(c.provider, c.model))));
  const additions: ModelTier[] = [];
  const ids = new Map<string, string>();
  for (const tier of suggestions) {
    const candidates = tier.candidates.filter(candidate => {
      const key = candidateKey(candidate.provider, candidate.model);
      if (known.has(key)) return false;
      known.add(key);
      return true;
    });
    if (!candidates.length) continue;
    const id = tiers.some(t => t.id === tier.id) ? newId("tier") : tier.id;
    ids.set(tier.id, id);
    additions.push({ ...tier, id, candidates });
  }
  return additions.map(tier => {
    if (!tier.fallbackTierId) return tier;
    const linked = ids.get(tier.fallbackTierId) ?? tiers.find(t => t.id === tier.fallbackTierId)?.id;
    return linked ? { ...tier, fallbackTierId: linked } :
      { ...tier, onAllExhausted: "keep_original" as const, fallbackTierId: null };
  });
}

type SettingsProps = PluginSurfaceProps & { openScreen(input: PluginOpenScreenInput): void };
type Draft = { values: RouterSettings; revision: string };
type Dialog =
  | { kind: "tier" | "reset" }
  | { kind: "preset"; preset: SuggestionPreset }
  | { kind: "candidate" | "delete"; tier: string; candidate?: string };
type DetectRequest = { snapshot: Draft; preset: SuggestionPreset; mode: "replace" | "append" };

export function RouterSettingsScreen({ host, layout, theme, openScreen }: SettingsProps) {
  const { t } = useTranslation(messages);
  const suggestTiers = useRpc(suggestTiersRpc);
  const settings = useSettings(routerSettings);
  const cache = useQueryClient();
  const { state } = useRouterState(host.id);
  const catalog = useCatalog(host.id);
  const toast = useToast();
  const [draft, setDraft] = useState<Draft | null>(null);
  const [dialog, setDialog] = useState<Dialog | null>(null);
  const [formVersion, setFormVersion] = useState(0);
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [groupOptionsOpen, setGroupOptionsOpen] = useState<Record<string, boolean>>({});
  const { colors } = theme;
  const padding = layout.compact ? 12 : 20;
  const stack = layout.compact ? "column" : "row";
  const muted = { color: colors.foregroundMuted, fontSize: 13 };
  const close = () => setDialog(null);
  const discardDraft = () => {
    setDraft(null);
    setFormVersion(current => current + 1);
    close();
  };
  const save = useMutation({
    mutationFn: async (action: "save" | "reset") => {
      if (action === "reset") return settings.reset();
      if (settings.status !== "ready" || !draft || draft.revision !== settings.revision) return false;
      const nextValues = RouterSettingsSchema.parse(draft.values);
      return settings.save(nextValues, settings.revision);
    },
    onSuccess: (ok, action) => {
      if (!ok) {
        toast.error(t("settings.saveError"));
        return;
      }
      discardDraft();
      toast.show(t(action === "save" ? "settings.saved" : "settings.resetDone"), { variant: "success" });
      void cache.invalidateQueries({ queryKey: routerKey(host.id) });
    },
    onError: () => toast.error(t("settings.saveError")),
  });
  const detect = useMutation({
    mutationFn: async ({ snapshot, preset, mode }: DetectRequest) => {
      const { tiers, detectedModels } = await suggestTiers({ refresh: true, preset });
      return { snapshot, mode, tiers, detectedModels };
    },
    onSuccess: ({ snapshot, mode, tiers, detectedModels }) => {
      if (mode === "replace") {
        if (!tiers.length) {
          toast.show(t("tier.none"), { variant: "info" });
          return;
        }
        setDraft({
          revision: snapshot.revision,
          values: { ...snapshot.values, tiers },
        });
        setCollapsed({});
        setGroupOptionsOpen({});
        setFormVersion(current => current + 1);
        toast.show(t("tier.replaced", { models: detectedModels, tiers: tiers.length }), { variant: "success" });
        void cache.invalidateQueries({ queryKey: [...routerKey(host.id), "catalog"] });
        return;
      }
      const additions = appendSuggestions(snapshot.values.tiers, tiers);
      if (!additions.length) {
        toast.show(t("tier.none"), { variant: "info" });
        return;
      }
      setDraft({
        revision: snapshot.revision,
        values: { ...snapshot.values, tiers: [...snapshot.values.tiers, ...additions] },
      });
      toast.show(t("tier.found", { models: detectedModels, tiers: additions.length }), { variant: "success" });
      void cache.invalidateQueries({ queryKey: [...routerKey(host.id), "catalog"] });
    },
    onError: () => toast.error(t("tier.fail")),
  });
  const busy = save.isPending || settings.saving || detect.isPending;
  const resetModal = dialog?.kind === "reset" && (
    <Modal title={t("settings.reset")} open onOpenChange={open => { if (!open && !busy) close(); }}>
      <Modal.Content>
        <Text style={{ color: colors.foreground }}>{t("settings.resetConfirm")}</Text>
        <ActionButton colors={colors} title={t("settings.reset")} tone="danger" icon="RotateCcw"
          disabled={busy} onPress={() => save.mutate("reset")} />
        <ActionButton colors={colors} title={t("common.cancel")} icon="X" disabled={busy} onPress={close} />
      </Modal.Content>
    </Modal>
  );
  if (settings.status === "loading") return <Loading />;
  if (settings.status !== "ready") return (
    <View style={{ padding, gap: 10 }}>
      <Text style={{ color: colors.statusDanger }}>
        {t(settings.status === "invalid" ? "settings.invalid" : "settings.failed")}
      </Text>
      <ActionButton title={t("settings.reload")} colors={colors} icon="RefreshCw" disabled={busy}
        onPress={() => { void settings.reload(); }} />
      {settings.status === "invalid" && <ActionButton title={t("settings.reset")} icon="RotateCcw" colors={colors}
        disabled={busy} onPress={() => setDialog({ kind: "reset" })} />}
      {resetModal}
    </View>
  );

  const values = draft?.values ?? settings.values;
  const conflict = !!draft && settings.revision !== draft.revision;
  const update = (patch: Partial<RouterSettings>) => {
    setDraft(current => ({
      revision: current?.revision ?? settings.revision,
      values: { ...(current?.values ?? settings.values), ...patch },
    }));
  };
  const changeTier = (id: string, patch: Partial<ModelTier>) =>
    update({ tiers: values.tiers.map(tier => tier.id === id ? { ...tier, ...patch } : tier) });
  const removeTier = (id: string) => update({
    tiers: values.tiers.filter(tier => tier.id !== id).map(tier => tier.fallbackTierId !== id ? tier :
      { ...tier, onAllExhausted: "keep_original", fallbackTierId: null }),
  });
  const activeTier = dialog && "tier" in dialog ? values.tiers.find(tier => tier.id === dialog.tier) : undefined;
  const current = dialog?.kind === "candidate" ? activeTier?.candidates.find(c => c.id === dialog.candidate) : undefined;
  const error = conflict ? t("settings.conflict") : validateTiers(values.tiers, t);
  const providers = catalog.data?.providers ?? [];
  const actions = draft && (
    <View style={{
      gap: 10, borderColor: colors.accent, borderWidth: 1, borderRadius: 12,
      padding: 14, backgroundColor: colors.surface1,
    }}>
      <Text style={{ fontWeight: "600", color: colors.foreground }}>{t("settings.dirty")}</Text>
      {!!(error || settings.saveError) && <Text style={{ color: colors.statusDanger, fontSize: 13 }}>
        {error || t("settings.saveError")}
      </Text>}
      <View style={{ flexDirection: stack, gap: 8 }}>
        <ActionButton title={t(save.isPending ? "settings.saving" : "settings.save")} icon="Check" tone="primary"
          colors={colors} disabled={busy || !!error} onPress={() => save.mutate("save")} />
        <ActionButton title={t("settings.discard")} icon="Undo2" colors={colors} disabled={busy} onPress={discardDraft} />
      </View>
    </View>
  );
  const addTier = () => setDialog({ kind: "tier" });
  const onPresetPress = (preset: SuggestionPreset) => {
    const snapshot = { revision: draft?.revision ?? settings.revision, values };
    if (values.tiers.length === 0) {
      detect.mutate({ snapshot, preset, mode: "replace" });
      return;
    }
    setDialog({ kind: "preset", preset });
  };
  const allCollapsed = values.tiers.length > 1 && values.tiers.every(tier => Boolean(collapsed[tier.id]));
  const toggleAllCollapsed = () => {
    const next = !allCollapsed;
    setCollapsed(Object.fromEntries(values.tiers.map(tier => [tier.id, next])));
  };
  const toggle = (
    key: typeof switchingSwitches[number][0] | typeof reliabilitySwitches[number][0],
    hintKey: typeof switchingSwitches[number][1] | typeof reliabilitySwitches[number][1],
  ) => (
    <OptionWithHelp key={key} colors={colors} label={t(`settings.${key}`)} help={t(`settings.${hintKey}`)}>
      <SettingsSwitch label={t(`settings.${key}`)}
        value={values[key]} disabled={busy} onValueChange={value => update({ [key]: value })} />
    </OptionWithHelp>
  );
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ gap: 18, padding, maxWidth: 960, width: "100%", alignSelf: "center" }}>
      {actions}

      {/* Master Switch Card */}
      <SettingsCard>
        <OptionWithHelp colors={colors} label={t("settings.enabled")} help={t("settings.intro")}>
          <SettingsSwitch label={t("settings.enabled")}
            value={values.enabled} disabled={busy}
            onValueChange={enabled => update({ enabled })} />
        </OptionWithHelp>
        <View style={{
          paddingHorizontal: 14, paddingVertical: 10,
          borderTopWidth: 1, borderTopColor: colors.border,
          flexDirection: "row", flexWrap: "wrap", gap: 8,
        }}>
          <ToolbarButton colors={colors} title={t("pill.openDashboard")} icon="Activity"
            onPress={() => openScreen({ screenId: "status" })} />
          <ToolbarButton colors={colors} title={t("settings.reset")} icon="RotateCcw" disabled={busy}
            onPress={() => setDialog({ kind: "reset" })} />
        </View>
      </SettingsCard>

      {/* Empty Onboarding Card */}
      {!values.tiers.length && (
        <View style={{
          gap: 10, borderRadius: 14, padding: 16,
          backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border,
        }}>
          <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 17 }}>{t("tier.start")}</Text>
          <Text style={muted}>{t("tier.intro")}</Text>
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t("tier.presetSummary")}</Text>
          <View style={{ flexDirection: stack, gap: 8, flexWrap: "wrap", marginTop: 2 }}>
            <ActionButton colors={colors} icon="Sparkles" title={t("tier.presetTier")} tone="primary"
              disabled={busy || conflict} onPress={() => onPresetPress("tier")} />
            <ActionButton colors={colors} icon="Layers" title={t("tier.presetRole")}
              disabled={busy || conflict} onPress={() => onPresetPress("role")} />
            <ActionButton colors={colors} icon="Plus" title={t("tier.blank")} disabled={busy} onPress={addTier} />
          </View>
        </View>
      )}

      <View pointerEvents={busy ? "none" : "auto"} style={{ gap: 20 }}>
        {/* 1. Model Groups First */}
        <SettingsSection title={t("tier.title")}>
          <View style={{ gap: 8 }}>
            <Text style={muted}>{t("tier.order")}</Text>
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
              <ToolbarButton colors={colors} title={t("tier.autoTier")} icon="Sparkles"
                disabled={busy || conflict} onPress={() => onPresetPress("tier")} />
              <ToolbarButton colors={colors} title={t("tier.autoRole")} icon="Layers"
                disabled={busy || conflict} onPress={() => onPresetPress("role")} />
              <ToolbarButton colors={colors} title={t("tier.blank")} icon="Plus"
                disabled={busy} onPress={addTier} />
              {values.tiers.length > 1 && (
                <ToolbarButton colors={colors}
                  title={t(allCollapsed ? "tier.expandAll" : "tier.collapseAll")}
                  icon={allCollapsed ? "ChevronDown" : "ChevronUp"}
                  onPress={toggleAllCollapsed} />
              )}
            </View>
          </View>
          {catalog.isError && <Text style={muted}>{t("screen.catalogError")}</Text>}
          {state.isError && <Text style={muted}>{t("screen.stateError")}</Text>}

          {values.tiers.map(tier => {
            const others = values.tiers.filter(other => other.id !== tier.id);
            const health = state.data?.tierHealth[tier.id] ?? [];
            const candidates = tier.candidates;
            const isCollapsed = Boolean(collapsed[tier.id]);
            const showOptions = Boolean(groupOptionsOpen[tier.id]);
            const changeCandidates = (next: RouteCandidate[]) => changeTier(tier.id, { candidates: next });
            const btnHeight = layout.compact ? 34 : 30;
            return (
              <SettingsCard key={tier.id + ":" + formVersion}>
                <Pressable accessibilityRole="button" accessibilityState={{ expanded: !isCollapsed }}
                  onPress={() => setCollapsed(prev => ({ ...prev, [tier.id]: !prev[tier.id] }))}
                  style={({ pressed }) => ({
                    paddingHorizontal: 14, paddingVertical: 12,
                    flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10,
                    borderBottomWidth: isCollapsed ? 0 : 1, borderBottomColor: colors.border,
                    opacity: pressed ? 0.75 : 1,
                  })}>
                  <View style={{ flex: 1, flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <Icon name={isCollapsed ? "ChevronRight" : "ChevronDown"} size={16} color={colors.foregroundMuted} />
                    <Text style={{ fontSize: 15, fontWeight: "700", color: colors.foreground }}>
                      {tier.name || t("tier.new")}
                    </Text>
                    {tier.localOnly && (
                      <View style={{
                        backgroundColor: colors.surface2, borderRadius: 6,
                        paddingHorizontal: 7, paddingVertical: 2,
                        flexDirection: "row", alignItems: "center", gap: 4,
                      }}>
                        <Icon name="Lock" size={12} color={colors.foregroundMuted} />
                        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t("tier.localOnly")}</Text>
                      </View>
                    )}
                  </View>
                  <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                    {t("tier.count", { count: candidates.length })}
                  </Text>
                </Pressable>
                {!isCollapsed && (
                  <>
                    {!candidates.length && (
                      <View style={{ paddingHorizontal: 14, paddingVertical: 12 }}>
                        <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>{t("tier.noModels")}</Text>
                      </View>
                    )}

                    {/* Candidate Rows First */}
                    {candidates.map((candidate, index) => {
                      const { provider, model, modeId, thinkingOptionId } = candidate;
                      const key = candidateKey(provider, model);
                      const status = health[index]?.key === key ? health[index] : health.find(h => h.key === key);
                      const display = resolveFriendlyDisplay(providers, provider, model);
                      const providerInfo = providers.find(p => p.id === provider);
                      const modelInfo = providerInfo?.models.find(m => m.id === model || m.aliases.includes(model));
                      const badges = [
                        modeId && (providerInfo?.modes.find(mode => mode.id === modeId)?.label || t("model.mode")),
                        thinkingOptionId && (modelInfo?.thinkingOptions.find(option => option.id === thinkingOptionId)?.label || t("model.thinking")),
                        candidate.healthCheckUrl && t("model.probe"),
                      ].filter((badge): badge is string => Boolean(badge));

                      const titleLine = (
                        <View style={{
                          flex: 1, flexDirection: "row", alignItems: "center", gap: 7,
                          opacity: candidate.enabled ? 1 : 0.65,
                        }}>
                          <Text style={{ fontSize: 12, fontWeight: "700", color: colors.foregroundMuted }}>
                            #{index + 1}
                          </Text>
                          <ProviderIcon color={colors.foreground} provider={provider} size={16} />
                          <Text style={{ flex: 1, color: colors.foreground, fontWeight: "600", fontSize: 14 }}>
                            {candidate.label || display.modelLabel}
                          </Text>
                        </View>
                      );

                      const metaLine = (
                        <View style={{
                          flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6,
                          opacity: candidate.enabled ? 1 : 0.65,
                        }}>
                          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>
                            {display.providerLabel}
                          </Text>
                          {badges.map((badge, i) => (
                            <Text key={i} style={{
                              color: colors.foregroundMuted, backgroundColor: colors.surface2,
                              fontSize: 12, paddingHorizontal: 7, paddingVertical: 2, borderRadius: 6,
                            }}>
                              {badge}
                            </Text>
                          ))}
                        </View>
                      );

                      const actionButtons = (
                        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                          <Pressable accessibilityRole="button" accessibilityLabel={t("model.up")}
                            disabled={busy || index === 0}
                            onPress={() => changeCandidates(move(candidates, index, index - 1))}
                            style={({ pressed }) => ({
                              width: btnHeight, height: btnHeight, borderRadius: 8, borderWidth: 1,
                              borderColor: colors.border, backgroundColor: colors.surface2,
                              alignItems: "center", justifyContent: "center",
                              opacity: busy || index === 0 ? 0.35 : pressed ? 0.7 : 1,
                            })}>
                            <Icon name="ArrowUp" size={14} color={colors.foreground} />
                          </Pressable>
                          <Pressable accessibilityRole="button" accessibilityLabel={t("model.down")}
                            disabled={busy || index === candidates.length - 1}
                            onPress={() => changeCandidates(move(candidates, index, index + 1))}
                            style={({ pressed }) => ({
                              width: btnHeight, height: btnHeight, borderRadius: 8, borderWidth: 1,
                              borderColor: colors.border, backgroundColor: colors.surface2,
                              alignItems: "center", justifyContent: "center",
                              opacity: busy || index === candidates.length - 1 ? 0.35 : pressed ? 0.7 : 1,
                            })}>
                            <Icon name="ArrowDown" size={14} color={colors.foreground} />
                          </Pressable>
                          <Pressable accessibilityRole="button" accessibilityLabel={t("common.edit")}
                            disabled={busy}
                            onPress={() => setDialog({ kind: "candidate", tier: tier.id, candidate: candidate.id })}
                            style={({ pressed }) => ({
                              minHeight: btnHeight, paddingHorizontal: layout.compact ? 10 : 8, borderRadius: 8, borderWidth: 1,
                              borderColor: colors.border, backgroundColor: colors.surface2,
                              flexDirection: "row", alignItems: "center", gap: 4,
                              opacity: busy ? 0.4 : pressed ? 0.7 : 1,
                            })}>
                            <Icon name="Pencil" size={12} color={colors.foreground} />
                            <Text style={{ fontSize: 12, fontWeight: "500", color: colors.foreground }}>{t("common.edit")}</Text>
                          </Pressable>
                          <Pressable accessibilityRole="switch" accessibilityLabel={t("model.enabled")}
                            accessibilityState={{ checked: candidate.enabled, disabled: busy }}
                            disabled={busy}
                            onPress={() => changeCandidates(candidates.map((c, i) => i === index ? { ...c, enabled: !c.enabled } : c))}
                            style={({ pressed }) => ({
                              minHeight: btnHeight, paddingHorizontal: layout.compact ? 10 : 8, borderRadius: 8, borderWidth: 1,
                              borderColor: candidate.enabled ? colors.accent : colors.border,
                              backgroundColor: candidate.enabled ? colors.surface2 : "transparent",
                              flexDirection: "row", alignItems: "center", gap: 5,
                              opacity: busy ? 0.4 : pressed ? 0.7 : 1,
                            })}>
                            <View style={{
                              width: 6, height: 6, borderRadius: 3,
                              backgroundColor: candidate.enabled ? colors.statusSuccess : colors.foregroundMuted,
                            }} />
                            <Text style={{
                              fontSize: 12, fontWeight: "600",
                              color: candidate.enabled ? colors.foreground : colors.foregroundMuted,
                            }}>
                              {t(candidate.enabled ? "model.on" : "model.off")}
                            </Text>
                          </Pressable>
                          <Pressable accessibilityRole="button" accessibilityLabel={t("model.remove")}
                            disabled={busy}
                            onPress={() => changeCandidates(candidates.filter((_, i) => i !== index))}
                            style={({ pressed }) => ({
                              width: btnHeight, height: btnHeight, borderRadius: 8, borderWidth: 1,
                              borderColor: colors.border, backgroundColor: "transparent",
                              alignItems: "center", justifyContent: "center",
                              opacity: busy ? 0.4 : pressed ? 0.7 : 1,
                            })}>
                            <Icon name="X" size={14} color={colors.statusDanger} />
                          </Pressable>
                        </View>
                      );

                      return (
                        <View key={candidate.id} style={{
                          paddingHorizontal: 14, paddingVertical: layout.compact ? 12 : 10,
                          borderTopWidth: index ? 1 : 0, borderTopColor: colors.border,
                        }}>
                          {layout.compact ? (
                            <View style={{ gap: 8 }}>
                              <View style={{
                                flexDirection: "row", alignItems: "center",
                                justifyContent: "space-between", gap: 8,
                              }}>
                                {titleLine}
                                <HealthLabel colors={colors} health={status} disabled={!candidate.enabled} compact />
                              </View>
                              {metaLine}
                              {actionButtons}
                            </View>
                          ) : (
                            <View style={{
                              flexDirection: "row", alignItems: "center",
                              justifyContent: "space-between", gap: 10,
                            }}>
                              <View style={{ flex: 1, gap: 4 }}>
                                {titleLine}
                                {metaLine}
                              </View>
                              <View style={{
                                flexDirection: "row", alignItems: "center",
                                justifyContent: "flex-end", flexWrap: "wrap", gap: 8,
                              }}>
                                <HealthLabel colors={colors} health={status} disabled={!candidate.enabled} />
                                {actionButtons}
                              </View>
                            </View>
                          )}
                        </View>
                      );
                    })}

                    {/* Add Model Row */}
                    <View style={{
                      paddingHorizontal: 14, paddingVertical: 10,
                      borderTopWidth: 1, borderTopColor: colors.border,
                      flexDirection: "row", alignItems: "center",
                    }}>
                      <Pressable accessibilityRole="button" accessibilityLabel={t("model.add")} disabled={busy}
                        onPress={() => setDialog({ kind: "candidate", tier: tier.id })}
                        style={({ pressed }) => ({
                          minHeight: layout.compact ? 36 : 34, paddingHorizontal: 12, borderRadius: 8, borderWidth: 1,
                          borderColor: colors.border, backgroundColor: colors.surface2,
                          flexDirection: "row", alignItems: "center", gap: 6,
                          opacity: busy ? 0.4 : pressed ? 0.7 : 1,
                        })}>
                        <Icon name="Plus" size={14} color={colors.foreground} />
                        <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>{t("model.add")}</Text>
                      </Pressable>
                    </View>

                    {/* Collapsible Group Options */}
                    <Pressable accessibilityRole="button" accessibilityState={{ expanded: showOptions }}
                      onPress={() => setGroupOptionsOpen(prev => ({ ...prev, [tier.id]: !prev[tier.id] }))}
                      style={({ pressed }) => ({
                        paddingHorizontal: 14, paddingVertical: 11,
                        borderTopWidth: 1, borderTopColor: colors.border,
                        flexDirection: "row", alignItems: "center", justifyContent: "space-between",
                        gap: 8, opacity: pressed ? 0.75 : 1,
                      })}>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                        <Icon name="Sliders" size={14} color={colors.foregroundMuted} />
                        <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foregroundMuted }}>
                          {t("tier.options")}
                        </Text>
                      </View>
                      <View style={{ flexDirection: "row", alignItems: "center", gap: 4 }}>
                        <Text style={{ fontSize: 12, fontWeight: "500", color: colors.foregroundMuted }}>
                          {t(showOptions ? "settings.hide" : "settings.show")}
                        </Text>
                        <Icon name={showOptions ? "ChevronUp" : "ChevronDown"} size={15} color={colors.foregroundMuted} />
                      </View>
                    </Pressable>

                    {showOptions && (
                      <>
                        <SettingsInput label={t("tier.name")} initialValue={tier.name} disabled={busy}
                          onChangeText={name => changeTier(tier.id, { name })} />
                        <SettingsInput label={t("tier.description")} initialValue={tier.description} disabled={busy}
                          onChangeText={description => changeTier(tier.id, { description })} />
                        <OptionWithHelp colors={colors} label={t("tier.localOnly")} help={t("tier.localHint")}>
                          <SettingsSwitch label={t("tier.localOnly")} value={tier.localOnly} disabled={busy}
                            onValueChange={localOnly => changeTier(tier.id, { localOnly })} />
                        </OptionWithHelp>
                        <OptionWithHelp colors={colors} label={t("tier.policy")} help={t("tier.policyHint")}>
                          <SettingsSelect label={t("tier.policy")} value={tier.onAllExhausted}
                            options={[
                              { value: "keep_original", label: t("tier.keep") },
                              { value: "fallback_tier", label: t("tier.fallback") },
                            ].filter(option => others.length > 0 || option.value === "keep_original" || option.value === tier.onAllExhausted)}
                            disabled={busy || tier.localOnly}
                            onValueChange={value => changeTier(tier.id, value === "fallback_tier"
                              ? { onAllExhausted: value, fallbackTierId: others[0]?.id ?? null }
                              : { onAllExhausted: "keep_original", fallbackTierId: null })} />
                        </OptionWithHelp>
                        {tier.onAllExhausted === "fallback_tier" && (
                          <SettingsSelect label={t("tier.target")} value={tier.fallbackTierId ?? ""}
                            options={others.map(other => ({ label: other.name, value: other.id }))}
                            disabled={busy || tier.localOnly}
                            onValueChange={fallbackTierId => changeTier(tier.id, { fallbackTierId })} />
                        )}
                        <View style={{
                          paddingHorizontal: 14, paddingVertical: 10,
                          borderTopWidth: 1, borderTopColor: colors.border,
                          flexDirection: "row", justifyContent: "flex-end",
                        }}>
                          <Pressable accessibilityRole="button" accessibilityLabel={t("tier.delete")} disabled={busy}
                            onPress={() => setDialog({ kind: "delete", tier: tier.id })}
                            style={({ pressed }) => ({
                              minHeight: layout.compact ? 36 : 34, paddingHorizontal: 12, borderRadius: 8, borderWidth: 1,
                              borderColor: colors.border, backgroundColor: "transparent",
                              flexDirection: "row", alignItems: "center", gap: 6,
                              opacity: busy ? 0.4 : pressed ? 0.7 : 1,
                            })}>
                            <Icon name="Trash2" size={13} color={colors.statusDanger} />
                            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.statusDanger }}>{t("tier.delete")}</Text>
                          </Pressable>
                        </View>
                      </>
                    )}
                  </>
                )}
              </SettingsCard>
            );
          })}
        </SettingsSection>

        {/* 2. Switching Behavior */}
        <SettingsSection title={t("settings.core")}>
          <SettingsCard>
            {switchingSwitches.map(([key, hintKey]) => toggle(key, hintKey))}
            <OptionWithHelp colors={colors} label={t("settings.maxFailoverHops")} help={t("settings.maxFailoverHopsHint")}>
              <SettingsSelect label={t("settings.maxFailoverHops")}
                value={String(values.maxFailoverHops)} disabled={busy}
                options={Array.from(new Set<number>([1, 2, 3, 5, values.maxFailoverHops])).sort((a, b) => a - b)
                  .map(value => ({ label: String(value), value: String(value) }))}
                onValueChange={value => update({ maxFailoverHops: Number(value) })} />
            </OptionWithHelp>
          </SettingsCard>
        </SettingsSection>

        {/* 3. Collapsible Advanced Options */}
        <View style={{ gap: 10 }}>
          <Pressable accessibilityRole="button" accessibilityState={{ expanded: showAdvanced }}
            onPress={() => setShowAdvanced(current => !current)}
            style={({ pressed }) => ({
              backgroundColor: colors.surface1, borderRadius: 12, borderWidth: 1,
              borderColor: colors.border, paddingHorizontal: 16, paddingVertical: 12,
              flexDirection: "row", alignItems: "center", justifyContent: "space-between",
              gap: 12, opacity: pressed ? 0.75 : 1,
            })}>
            <View style={{ flex: 1, gap: 2 }}>
              <Text style={{ fontSize: 15, fontWeight: "600", color: colors.foreground }}>
                {t("settings.reliability")}
              </Text>
              <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t("settings.advancedHint")}</Text>
            </View>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 5 }}>
              <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foregroundMuted }}>
                {t(showAdvanced ? "settings.hide" : "settings.show")}
              </Text>
              <Icon name={showAdvanced ? "ChevronUp" : "ChevronDown"} size={16} color={colors.foregroundMuted} />
            </View>
          </Pressable>

          {showAdvanced && (
            <View style={{ gap: 12 }}>
              <SettingsCard>{reliabilitySwitches.map(([key, hintKey]) => toggle(key, hintKey))}</SettingsCard>
              <SettingsCard>
                {thresholds.map(([key, choices]) => (
                  <OptionWithHelp key={key} colors={colors} label={t(`settings.${key}`)} help={t(`settings.${key}Hint`)}>
                    <SettingsSelect label={t(`settings.${key}`)}
                      value={String(values[key])} disabled={busy}
                      options={Array.from(new Set<number>([...choices, values[key]])).sort((a, b) => a - b)
                        .map(value => ({
                          label: key === "minRemainingPct" ? value + "%" :
                            t(key === "defaultMonthlyCooldownHours" ? "common.hours" : "common.minutes", { value }),
                          value: String(value),
                        }))}
                      onValueChange={value => update({ [key]: Number(value) })} />
                  </OptionWithHelp>
                ))}
              </SettingsCard>
            </View>
          )}
        </View>
      </View>

      {actions}
      {resetModal}
      {dialog?.kind === "preset" && (
        <Modal open title={t(dialog.preset === "role" ? "tier.presetRole" : "tier.presetTier")}
          onOpenChange={open => { if (!open && !busy) close(); }}>
          <Modal.Content>
            <View style={{ gap: 10 }}>
              <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t("tier.presetChoiceHint")}</Text>
              <ActionButton colors={colors} tone="primary" icon="RefreshCw" title={t("tier.replaceGroups")}
                disabled={busy}
                onPress={() => {
                  const preset = dialog.preset;
                  close();
                  detect.mutate({
                    snapshot: { revision: draft?.revision ?? settings.revision, values },
                    preset, mode: "replace",
                  });
                }} />
              <ActionButton colors={colors} icon="Plus" title={t("tier.addMissingOnly")}
                disabled={busy}
                onPress={() => {
                  const preset = dialog.preset;
                  close();
                  detect.mutate({
                    snapshot: { revision: draft?.revision ?? settings.revision, values },
                    preset, mode: "append",
                  });
                }} />
              <ActionButton colors={colors} icon="X" title={t("common.cancel")} disabled={busy} onPress={close} />
            </View>
          </Modal.Content>
        </Modal>
      )}
      {dialog?.kind === "tier" && <NewTier close={close} add={tier => update({ tiers: [...values.tiers, tier] })} />}
      {activeTier && dialog?.kind === "candidate" && (
        <CandidateEditor colors={colors} close={close} tier={activeTier} providers={providers} current={current}
          apply={candidate => changeTier(activeTier.id, {
            candidates: current ? activeTier.candidates.map(c => c.id === current.id ? candidate : c) :
              [...activeTier.candidates, candidate],
          })} />
      )}
      {activeTier && dialog?.kind === "delete" && (
        <Modal open title={t("tier.delete")} onOpenChange={open => { if (!open) close(); }}>
          <Modal.Content>
            <Text style={{ color: colors.foreground }}>
              {t("tier.confirm", { name: activeTier.name, count: activeTier.candidates.length })}
            </Text>
            <ActionButton colors={colors} title={t("tier.delete")} icon="Trash2" tone="danger"
              onPress={() => { removeTier(activeTier.id); close(); }} />
            <ActionButton colors={colors} title={t("common.cancel")} icon="X" onPress={close} />
          </Modal.Content>
        </Modal>
      )}
    </ScrollView>
  );
}
