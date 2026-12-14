import { useState } from "react";
import { Text, View } from "react-native";
import { useRpc, useSettings, useTranslation, type PluginSurfaceProps, type PluginOpenScreenInput } from "@getpaseo/plugin/client";
import {
  Loading, Modal, ProviderIcon, ScrollView, SettingsAction, SettingsCard, SettingsInput, SettingsRow,
  SettingsSection, SettingsSelect, SettingsSwitch, useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { isLoopbackHttpUrl } from "../shared/constants";
import { suggestTiersRpc } from "../shared/rpc";
import { messages } from "./i18n";
import { routerSettings, RouterSettingsSchema, type RouterSettings } from "../shared/settings";
import {
  candidateKey, resolveFriendlyDisplay, type CatalogProvider, type ModelTier, type RouteCandidate,
} from "../shared/types";
import { routerKey, useRouterState } from "./RouterPill";
import {
  ActionButton, canonicalModelKey, emptyChoice, HealthLabel, ModelFields, normalizeChoice, useCatalog,
} from "./StatusScreen";

type Translate = ReturnType<typeof useTranslation<typeof messages.resources.en>>["t"];
const core = ["enabled", "preflightEnabled", "midflightFailoverEnabled"] as const;
const reliability = [
  "overloadTriggersFailover", "usePaseoUsageApi", "useLocalHealthProbes",
  "failoverSubagents", "failoverBackgroundAgents",
] as const;
const thresholds = [
  ["minRemainingPct", [0, 2, 5, 10]],
  ["maxFailoverHops", [1, 2, 3, 5]],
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

function CandidateEditor({ tier, providers, current, close, apply }: {
  tier: ModelTier; providers: CatalogProvider[]; current?: RouteCandidate;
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
          <SettingsInput label={t("model.healthUrl")} initialValue={url} hint={t("model.optional")}
            placeholder="http://127.0.0.1:11434/api/tags" onChangeText={setUrl}
            error={invalidUrl ? t("model.badUrl") : null} />
          <SettingsAction label={t(current ? "model.editHint" : "model.addHint")}
            actionLabel={t(current ? "model.apply" : "common.add")}
            error={duplicate ? t("model.duplicate") : null}
            disabled={duplicate || invalidUrl || !normalized.provider || !normalized.model}
            onPress={() => {
              apply({ id: current?.id ?? newId("candidate"), enabled: current?.enabled ?? true,
                ...normalized, label: label.trim() || undefined, healthCheckUrl });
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
type Dialog = { kind: "tier" | "reset" } | { kind: "candidate" | "delete"; tier: string; candidate?: string };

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
    mutationFn: async (snapshot: Draft) => {
      const { tiers, detectedModels } = await suggestTiers({ refresh: true });
      return { snapshot, detectedModels, additions: appendSuggestions(snapshot.values.tiers, tiers) };
    },
    onSuccess: ({ snapshot, detectedModels, additions }) => {
      if (!additions.length) {
        toast.show(t("tier.none"), { variant: "info" });
        return;
      }
      setDraft({ revision: snapshot.revision,
        values: { ...snapshot.values, tiers: [...snapshot.values.tiers, ...additions] } });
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
    <View style={{ gap: 10, borderColor: colors.accent, borderWidth: 1, borderRadius: 12,
      padding, backgroundColor: colors.surface1 }}>
      <Text style={{ fontWeight: "600", color: colors.foreground }}>{t("settings.dirty")}</Text>
      {!!(error || settings.saveError) && <Text style={{ color: colors.statusDanger }}>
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
  const autoDetect = () => detect.mutate({ revision: draft?.revision ?? settings.revision, values });
  const toggle = (key: typeof core[number] | typeof reliability[number]) => (
    <SettingsSwitch key={key} label={t(`settings.${key}`)} value={values[key]} disabled={busy}
      onValueChange={value => update({ [key]: value })} />
  );
  return (
    <ScrollView keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ gap: 22, padding, maxWidth: 960, width: "100%", alignSelf: "center" }}>
      {actions}
      <View style={{ gap: 10 }}>
        <Text style={{ color: colors.foreground, fontWeight: "700", fontSize: 21 }}>{t("settings.title")}</Text>
        <Text style={muted}>{t("settings.intro")}</Text>
        <View style={{ flexDirection: stack, gap: 8, flexWrap: "wrap" }}>
          <ActionButton colors={colors} title={t("screen.status")} icon="Activity"
            onPress={() => openScreen({ screenId: "status" })} />
          <ActionButton colors={colors} title={t("settings.reset")} icon="RotateCcw" disabled={busy}
            onPress={() => setDialog({ kind: "reset" })} />
        </View>
      </View>
      {!values.tiers.length && (
        <View style={{ gap: 12, borderRadius: 14, padding,
          backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border }}>
          <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 18 }}>{t("tier.start")}</Text>
          <Text style={muted}>{t("tier.intro")}</Text>
          <View style={{ flexDirection: stack, gap: 8, flexWrap: "wrap" }}>
            <ActionButton colors={colors} icon="Sparkles" title={t("tier.auto")} tone="primary"
              disabled={busy || conflict} onPress={autoDetect} />
            <ActionButton colors={colors} icon="Plus" title={t("tier.blank")} disabled={busy} onPress={addTier} />
          </View>
        </View>
      )}
      <View pointerEvents={busy ? "none" : "auto"} style={{ gap: 22 }}>
        <SettingsSection title={t("settings.core")}>
          <SettingsCard>{core.map(toggle)}</SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("settings.reliability")}>
          <SettingsCard>{reliability.map(toggle)}</SettingsCard>
          <SettingsCard>
            {thresholds.map(([key, choices]) => (
              <SettingsSelect key={key} label={t(`settings.${key}`)} value={String(values[key])} disabled={busy}
                options={Array.from(new Set<number>([...choices, values[key]])).sort((a, b) => a - b)
                  .map(value => ({
                    label: key === "minRemainingPct" ? value + "%" : key === "maxFailoverHops" ? String(value) :
                      t(key === "defaultMonthlyCooldownHours" ? "common.hours" : "common.minutes", { value }),
                    value: String(value),
                  }))}
                onValueChange={value => update({ [key]: Number(value) })} />
            ))}
          </SettingsCard>
        </SettingsSection>
        <SettingsSection title={t("tier.title")}>
          <Text style={muted}>{t("tier.order")}</Text>
          <View style={{ flexDirection: stack, gap: 8, flexWrap: "wrap" }}>
            <ActionButton colors={colors} title={t("tier.append")} icon="Sparkles" disabled={busy || conflict} onPress={autoDetect} />
            <ActionButton colors={colors} title={t("tier.new")} icon="Plus" disabled={busy} onPress={addTier} />
          </View>
          {catalog.isError && <Text style={muted}>{t("screen.catalogError")}</Text>}
          {state.isError && <Text style={muted}>{t("screen.stateError")}</Text>}
          {values.tiers.map(tier => {
            const others = values.tiers.filter(other => other.id !== tier.id);
            const health = state.data?.tierHealth[tier.id] ?? [];
            const candidates = tier.candidates;
            const changeCandidates = (next: RouteCandidate[]) => changeTier(tier.id, { candidates: next });
            return (
              <SettingsCard key={tier.id + ":" + formVersion}>
                <SettingsRow label={tier.name || t("tier.new")} hint={t("tier.count", { count: candidates.length })} />
                <SettingsInput label={t("tier.name")} initialValue={tier.name} disabled={busy}
                  onChangeText={name => changeTier(tier.id, { name })} />
                <SettingsInput label={t("tier.description")} initialValue={tier.description} disabled={busy}
                  onChangeText={description => changeTier(tier.id, { description })} />
                <SettingsSwitch label={t("tier.localOnly")} value={tier.localOnly} disabled={busy}
                  hint={t("tier.localHint")} onValueChange={localOnly => changeTier(tier.id, { localOnly })} />
                <SettingsSelect label={t("tier.policy")} value={tier.onAllExhausted}
                  options={[
                    { value: "keep_original", label: t("tier.keep") },
                    { value: "fallback_tier", label: t("tier.fallback") },
                  ].filter(option => others.length > 0 || option.value === "keep_original" || option.value === tier.onAllExhausted)}
                  disabled={busy || tier.localOnly}
                  onValueChange={value => changeTier(tier.id, value === "fallback_tier"
                    ? { onAllExhausted: value, fallbackTierId: others[0]?.id ?? null }
                    : { onAllExhausted: "keep_original", fallbackTierId: null })} />
                {tier.onAllExhausted === "fallback_tier" && (
                  <SettingsSelect label={t("tier.target")} value={tier.fallbackTierId ?? ""}
                    options={others.map(other => ({ label: other.name, value: other.id }))}
                    disabled={busy || tier.localOnly}
                    onValueChange={fallbackTierId => changeTier(tier.id, { fallbackTierId })} />
                )}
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
                  ].filter(Boolean);
                  return (
                    <View key={candidate.id} style={{ padding, gap: 10, borderTopWidth: 1, borderTopColor: colors.border }}>
                      <View style={{ flexDirection: stack, justifyContent: "space-between", gap: 8 }}>
                        <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 1, gap: 8 }}>
                          <Text style={muted}>#{index + 1}</Text>
                          <ProviderIcon color={colors.foreground} provider={provider} size={16} />
                          <View style={{ gap: 4, flexShrink: 1 }}>
                            <Text style={{ color: colors.foreground, fontWeight: "600" }}>
                              {candidate.label || display.modelLabel}
                            </Text>
                            <Text selectable style={muted}>{display.combined}</Text>
                          </View>
                        </View>
                        <HealthLabel colors={colors} health={status} disabled={!candidate.enabled} />
                      </View>
                      {!!badges.length && <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
                        {badges.map((badge, i) => <Text key={i} style={{ ...muted, backgroundColor: colors.surface2,
                          fontSize: 12, paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 }}>{badge}</Text>)}
                      </View>}
                      <SettingsSwitch label={t("model.enabled")} value={candidate.enabled} disabled={busy}
                        onValueChange={enabled => changeCandidates(candidates.map((c, i) => i === index ? { ...c, enabled } : c))} />
                      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                        <ActionButton title={t("common.edit")} icon="Pencil" colors={colors} disabled={busy}
                          onPress={() => setDialog({ kind: "candidate", tier: tier.id, candidate: candidate.id })} />
                        <ActionButton title={t("model.up")} icon="ArrowUp" colors={colors} disabled={busy || index === 0}
                          onPress={() => changeCandidates(move(candidates, index, index - 1))} />
                        <ActionButton title={t("model.down")} icon="ArrowDown" colors={colors} disabled={busy || index === candidates.length - 1}
                          onPress={() => changeCandidates(move(candidates, index, index + 1))} />
                        <ActionButton title={t("model.remove")} icon="X" colors={colors} tone="danger" disabled={busy}
                          onPress={() => changeCandidates(candidates.filter((_, i) => i !== index))} />
                      </View>
                    </View>
                  );
                })}
                <View style={{ flexDirection: stack, flexWrap: "wrap", padding, gap: 10 }}>
                  <ActionButton colors={colors} title={t("model.add")} icon="Plus" disabled={busy}
                    onPress={() => setDialog({ kind: "candidate", tier: tier.id })} />
                  <ActionButton colors={colors} title={t("tier.delete")} icon="Trash2" tone="danger" disabled={busy}
                    onPress={() => setDialog({ kind: "delete", tier: tier.id })} />
                </View>
              </SettingsCard>
            );
          })}
        </SettingsSection>
      </View>
      {actions}
      {resetModal}
      {dialog?.kind === "tier" && <NewTier close={close} add={tier => update({ tiers: [...values.tiers, tier] })} />}
      {activeTier && dialog?.kind === "candidate" && (
        <CandidateEditor close={close} tier={activeTier} providers={providers} current={current}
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
