import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useSettings, useTranslation, type PluginHostProps, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  Icon, Loading, Modal, ProviderIcon, ScrollView, SettingsAction, SettingsCard, SettingsInput,
  SettingsRow, SettingsSelect, useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  clearAllCooldownsRpc, clearCooldownRpc, getCatalogRpc, getStateRpc, refreshUsageRpc,
  setManualCooldownRpc, testRouteRpc,
} from "../shared/rpc";
import { routerSettings } from "../shared/settings";
import {
  candidateKey, canonicalModelKey, distinctProviderLabel, resolveFriendlyDisplay,
  type CandidateHealth, type CatalogProvider, type RoutingEventKind, type UsageWindowSnapshot,
} from "../shared/types";
import { routerKey, useCatalog, useRouterState } from "./RouterPill";
import { RouteLine } from "./TimelineNotice";
import { formatCountdown, friendlyReason, messages, relayResultTone } from "./i18n";

export { canonicalModelKey } from "../shared/types";
export { useCatalog } from "./RouterPill";

type Colors = PluginHostProps["theme"]["colors"];
type Translate = ReturnType<typeof useTranslation<typeof messages.resources.en>>["t"];

export function ActionButton({ colors, icon, title, onPress, disabled, tone = "normal" }: {
  colors: Colors; icon: string; title: string; onPress(): void;
  disabled?: boolean; tone?: "normal" | "danger" | "primary";
}) {
  const color = tone === "primary" ? colors.accentForeground :
    tone === "danger" ? colors.statusDanger : colors.foreground;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} disabled={disabled}
      accessibilityState={{ disabled: !!disabled }} onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 38, borderRadius: 9, borderWidth: 1, borderColor: tone === "primary" ? colors.accent : colors.border,
        backgroundColor: tone === "primary" ? colors.accent : colors.surface1,
        opacity: disabled ? 0.4 : pressed ? 0.7 : 1, paddingHorizontal: 12, paddingVertical: 8,
        flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 6,
      })}>
      <Icon name={icon} color={color} size={15} />
      <Text style={{ color, fontWeight: "600", fontSize: 13, flexShrink: 1 }}>{title}</Text>
    </Pressable>
  );
}

export function ToolbarButton({ colors, icon, title, onPress, disabled }: {
  colors: Colors; icon: string; title: string; onPress(): void; disabled?: boolean;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} disabled={disabled}
      accessibilityState={{ disabled: !!disabled }} onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 34, borderRadius: 8, borderWidth: 1, borderColor: colors.border,
        backgroundColor: colors.surface1, opacity: disabled ? 0.4 : pressed ? 0.7 : 1,
        paddingHorizontal: 10, paddingVertical: 6, flexDirection: "row", alignItems: "center", gap: 6,
      })}>
      <Icon name={icon} color={colors.foreground} size={14} />
      <Text style={{ color: colors.foreground, fontWeight: "500", fontSize: 13 }}>{title}</Text>
    </Pressable>
  );
}

export function formatWindowLabel(
  win: Pick<UsageWindowSnapshot, "kind" | "shortLabel">,
  t: Translate,
): string {
  if (win.kind === "other") return win.shortLabel;
  return t(`health.quotaWindow.${win.kind}`);
}

export function formatResetShort(resetsAt: string | null): string {
  if (!resetsAt) return "";
  const date = new Date(resetsAt);
  if (Number.isNaN(date.getTime())) return "";
  return `${date.getMonth() + 1}/${date.getDate()}`;
}

export function formatWindowText(
  win: UsageWindowSnapshot,
  t: Translate,
): string {
  const label = formatWindowLabel(win, t);
  const pct = Math.max(0, Math.min(100, Math.round(win.remainingPct)));
  if (win.exhausted && win.resetsAt) {
    const date = formatResetShort(win.resetsAt);
    if (date) return t("health.windowReset", { label, pct, date });
  }
  return `${label} ${pct}%`;
}

export function HealthLabel({ colors, health, disabled, compact = false }: {
  colors: Colors; health?: CandidateHealth; disabled?: boolean; compact?: boolean;
}) {
  const { t } = useTranslation(messages);
  const status = disabled ? "disabled" : health?.status;
  const statusLabel = status ? t(`health.${status}`) : t("health.unchecked");
  const detailText = !disabled && !compact && health?.detail ? friendlyReason(health.detail, t) : "";
  const color = !status || status === "disabled" ? colors.foregroundMuted :
    status === "healthy" ? colors.statusSuccess : status === "cooldown" ? colors.statusWarning : colors.statusDanger;
  return (
    <View style={{ gap: 2, flexShrink: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
        <Text style={{ color, fontSize: 12, fontWeight: "600" }}>
          ● {statusLabel}
        </Text>
        {!disabled && health?.usageWindows?.length ? (
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4 }}>
            {health.usageWindows.map(win => (
              <Text key={win.id} style={{
                backgroundColor: colors.surface2,
                color: win.exhausted || win.remainingPct <= 0 ? colors.statusDanger : colors.foreground,
                paddingVertical: 2, paddingHorizontal: 7, borderRadius: 6, fontSize: 12, fontWeight: "600",
              }}>
                {formatWindowText(win, t)}
              </Text>
            ))}
          </View>
        ) : !disabled && health?.remainingPct != null ? (
          <Text style={{
            backgroundColor: colors.surface2, color: colors.foreground, paddingVertical: 2,
            paddingHorizontal: 7, borderRadius: 6, fontSize: 12, fontWeight: "600",
          }}>
            {t("health.quota", { value: Math.round(health.remainingPct) })}
          </Text>
        ) : !disabled && status === "healthy" && (
          <Text style={{
            backgroundColor: colors.surface2, color: colors.foregroundMuted, paddingVertical: 2,
            paddingHorizontal: 7, borderRadius: 6, fontSize: 12, fontWeight: "500",
          }}>
            {t("health.usageUnlinked")}
          </Text>
        )}
      </View>
      {!!detailText && detailText.trim().toLowerCase() !== statusLabel.trim().toLowerCase() && (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{detailText}</Text>
      )}
    </View>
  );
}

export type ModelChoice = {
  provider: string; model: string; modeId?: string; thinkingOptionId?: string;
};
export const emptyChoice: ModelChoice = { provider: "", model: "" };

function ChoiceField({ label, items, value, onChange, optional, allowCustom = true }: {
  label: string; items: { id: string; label: string; aliases?: string[] }[]; value: string;
  onChange(id: string): void; optional?: boolean; allowCustom?: boolean;
}) {
  const { t } = useTranslation(messages);
  const matched = value
    ? items.find(item => item.id === value || item.aliases?.includes(value))
    : undefined;
  const [custom, setCustom] = useState(() => allowCustom && Boolean(value && items.length && !matched));

  if (!allowCustom) {
    if (!items.length && !value) return null;
    const options = [
      { value: "empty", label: optional ? t("model.default") : t("model.choose") },
      ...items.map(item => ({
        value: "id:" + item.id,
        label: item.label || item.id,
      })),
      ...(value && !matched ? [{ value: "id:" + value, label: value }] : []),
    ];
    return (
      <SettingsSelect label={label} value={matched ? "id:" + matched.id : value ? "id:" + value : "empty"}
        options={options}
        onValueChange={option => {
          if (option === "empty" || option.startsWith("id:")) {
            onChange(option === "empty" ? "" : option.slice(3));
          }
        }} />
    );
  }

  const manual = custom || !items.length || (!!value && !matched);
  return (
    <>
      {!!items.length && (
        <SettingsSelect label={label} value={manual ? "custom" : matched ? "id:" + matched.id : "empty"}
          options={[
            { value: "empty", label: optional ? t("model.default") : t("model.choose") },
            ...items.map(item => ({
              value: "id:" + item.id,
              label: item.label || item.id,
            })),
            { value: "custom", label: t("model.custom") },
          ]}
          onValueChange={option => {
            if (option === "custom") {
              setCustom(true);
              return;
            }
            if (option === "empty" || option.startsWith("id:")) {
              setCustom(false);
              onChange(option === "empty" ? "" : option.slice(3));
            }
          }} />
      )}
      {manual && <SettingsInput label={label} initialValue={value}
        placeholder={optional ? t("model.optional") : t("model.custom")}
        onChangeText={text => { setCustom(true); onChange(text); }} />}
    </>
  );
}

export function ModelFields({ providers, choice, onChange, advanced = false }: {
  providers: CatalogProvider[]; choice: ModelChoice; onChange(next: ModelChoice): void; advanced?: boolean;
}) {
  const { t } = useTranslation(messages);
  const provider = providers.find(p => p.id === choice.provider);
  const model = provider?.models.find(m => m.id === choice.model || m.aliases.includes(choice.model));
  const hasProvider = Boolean(choice.provider.trim());
  const hasModel = Boolean(choice.model.trim());
  return (
    <>
      <ChoiceField label={t("model.provider")}
        items={providers.map(provider => ({ ...provider, label: distinctProviderLabel(providers, provider) }))}
        value={choice.provider}
        onChange={value => onChange({ provider: value, model: "" })} />
      {hasProvider && (
        <ChoiceField key={"model:" + choice.provider} label={t("model.model")} items={provider?.models ?? []} value={choice.model}
          onChange={value => onChange({ ...choice, model: value, thinkingOptionId: undefined })} />
      )}
      {advanced && hasProvider && ((provider?.modes.length ?? 0) > 0 || Boolean(choice.modeId)) && (
        <ChoiceField key={"mode:" + choice.provider} label={t("model.mode")} allowCustom={false}
          items={provider?.modes ?? []} value={choice.modeId ?? ""} optional
          onChange={value => onChange({ ...choice, modeId: value || undefined })} />
      )}
      {advanced && hasProvider && hasModel && ((model?.thinkingOptions.length ?? 0) > 0 || Boolean(choice.thinkingOptionId)) && (
        <ChoiceField key={"thinking:" + candidateKey(choice.provider, choice.model)} label={t("model.thinking")} allowCustom={false}
          items={model?.thinkingOptions ?? []} value={choice.thinkingOptionId ?? ""} optional
          onChange={value => onChange({ ...choice, thinkingOptionId: value || undefined })} />
      )}
    </>
  );
}

export function normalizeChoice(choice: ModelChoice): ModelChoice {
  return {
    provider: choice.provider.trim(), model: choice.model.trim(),
    modeId: choice.modeId?.trim() || undefined,
    thinkingOptionId: choice.thinkingOptionId?.trim() || undefined,
  };
}

type PauseRequest = { provider: string; model: string; durationMinutes: number };

function CooldownModal({ providers, onClose, apply, busy }: {
  providers: CatalogProvider[]; onClose(): void; apply(request: PauseRequest): void; busy: boolean;
}) {
  const { t } = useTranslation(messages);
  const [choice, setChoice] = useState(emptyChoice);
  const [duration, setDuration] = useState("15");
  return (
    <Modal open title={t("cooldown.pause")} onOpenChange={open => { if (!open && !busy) onClose(); }}>
      <Modal.Content>
        <SettingsCard>
          <ModelFields providers={providers} choice={choice} onChange={setChoice} />
          <SettingsSelect label={t("cooldown.duration")} value={duration} onValueChange={setDuration}
            options={[15, 60, 1440].map(value => ({
              value: String(value),
              label: value >= 60 ? t("common.hours", { value: value / 60 }) : t("common.minutes", { value }),
            }))} />
          <SettingsAction label={t("cooldown.now")} hint={t("cooldown.skipHint")} actionLabel={t("cooldown.apply")}
            onPress={() => apply({ provider: choice.provider.trim(), model: choice.model.trim(), durationMinutes: Number(duration) })}
            disabled={!choice.provider.trim() || !choice.model.trim() || busy} />
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}

function SimulatorPanel({ providers, colors, compact }: { providers: CatalogProvider[]; colors: Colors; compact: boolean }) {
  const { t } = useTranslation(messages);
  const [choice, setChoice] = useState(emptyChoice);
  const testRoute = useRpc(testRouteRpc);
  const toast = useToast();
  const test = useMutation({
    mutationFn: (input: ModelChoice) => testRoute(input),
    onError: () => toast.error(t("sim.error")),
  });
  const result = test.data;
  const selected = providers.find(p => p.id === result?.selectedProvider);
  const selectedModel = selected?.models.find(m => m.id === result?.selectedModel);
  const mode = selected?.modes.find(m => m.id === result?.selectedModeId)?.label || result?.selectedModeId;
  const thinking = selectedModel?.thinkingOptions.find(o => o.id === result?.selectedThinkingOptionId)?.label
    || result?.selectedThinkingOptionId;
  return (
    <View style={{
      backgroundColor: colors.surface1, borderRadius: 14, borderWidth: 1,
      borderColor: colors.border, overflow: "hidden",
    }}>
      <View style={{ paddingHorizontal: 16, paddingTop: 14, paddingBottom: 8, gap: 3 }}>
        <Text style={{ fontSize: 15, fontWeight: "700", color: colors.foreground }}>{t("sim.title")}</Text>
        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t("sim.hint")}</Text>
      </View>
      <ModelFields advanced choice={choice} providers={providers} onChange={next => { test.reset(); setChoice(next); }} />
      <View style={{ paddingHorizontal: 16, paddingVertical: 12, borderTopWidth: 1, borderTopColor: colors.border }}>
        <View style={{ alignSelf: compact ? "stretch" : "flex-start" }}>
          <ActionButton colors={colors} tone="primary" icon="Play"
            title={test.isPending ? t("sim.pending") : t("sim.run")}
            disabled={!choice.provider.trim() || !choice.model.trim() || test.isPending}
            onPress={() => test.mutate(normalizeChoice(choice))} />
        </View>
      </View>
      {result && (
        <View style={{
          padding: 16, borderTopWidth: 1, borderTopColor: colors.border,
          backgroundColor: colors.surface0, gap: 10,
        }}>
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
            <Text style={{
              color: colors.foreground, backgroundColor: colors.surface2, borderRadius: 8,
              paddingHorizontal: 9, paddingVertical: 4, fontSize: 12, fontWeight: "600",
            }}>
              {t(`sim.${result.action}`)}
            </Text>
            {!!result.tierName && <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{result.tierName}</Text>}
          </View>
          <RouteLine providers={providers} colors={colors} compact={compact} from={result.requestedKey}
            to={result.selectedProvider && result.selectedModel ? candidateKey(result.selectedProvider, result.selectedModel) : null} />
          {!!mode && <Text style={{ color: colors.foreground, fontSize: 13 }}>{t("model.mode")}: {mode}</Text>}
          {!!thinking && <Text style={{ color: colors.foreground, fontSize: 13 }}>{t("model.thinking")}: {thinking}</Text>}
          {!!result.reason && <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{friendlyReason(result.reason, t)}</Text>}
          {result.checked.length > 0 && (
            <Text style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", marginTop: 2 }}>{t("sim.checked")}</Text>
          )}
          {result.checked.map((check, index) => (
            <View key={check.key + ":" + index} style={{
              flexDirection: compact ? "column" : "row", alignItems: compact ? "flex-start" : "center",
              justifyContent: "space-between", gap: 6, borderTopColor: colors.border, borderTopWidth: 1, paddingTop: 8,
            }}>
              <RouteLine from={check.key} to={null} providers={providers} colors={colors} compact={compact} />
              <HealthLabel colors={colors} health={check} />
            </View>
          ))}
        </View>
      )}
    </View>
  );
}

function eventIcon(kind: RoutingEventKind, reason: string): { name: string; tone: "muted" | "warning" | "success" | "accent" } {
  if (kind === "preflight_refused" || kind === "preflight_exhausted" || kind === "midflight_exhausted") return { name: "ShieldAlert", tone: "warning" };
  if (kind === "cooldown_recorded") return { name: "Clock", tone: "warning" };
  if (kind === "cooldown_cleared" || kind === "quota_recovered" || kind === "priority_failback") return { name: "CheckCircle2", tone: "success" };
  if (kind === "handoff_relayed") {
    const tone = relayResultTone(reason);
    return { name: tone === "warning" ? "ShieldAlert" : "CheckCircle2", tone };
  }
  if (kind === "midflight_skipped") return { name: "SkipForward", tone: "muted" };
  return { name: "Shuffle", tone: "accent" };
}

function nonRedundantDetail(raw: string | undefined, redundant: string[], t: Translate): string {
  if (!raw) return "";
  const translated = friendlyReason(raw, t).trim();
  if (!translated) return "";
  const lower = translated.toLowerCase();
  if (redundant.some(item => item.trim().toLowerCase() === lower)) return "";
  return translated;
}

type DashboardProps = PluginScreenProps & { openSettings?: (id: string) => void };

export function RouterStatusScreen({ host, layout, theme, navigation, openSettings, params }: DashboardProps) {
  const { t, locale } = useTranslation(messages);
  const { colors } = theme;
  const { state, cooldowns, now, subscription } = useRouterState(host.id, true);
  const settings = useSettings(routerSettings);
  const catalog = useCatalog(host.id);
  const getState = useRpc(getStateRpc);
  const getCatalog = useRpc(getCatalogRpc);
  const clearOne = useRpc(clearCooldownRpc);
  const clearAll = useRpc(clearAllCooldownsRpc);
  const refreshUsageCall = useRpc(refreshUsageRpc);
  const setManual = useRpc(setManualCooldownRpc);
  const [showManual, setShowManual] = useState(false);
  const [tab, setTab] = useState<"tiers" | "activity" | "simulator">("tiers");
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const toast = useToast();
  const cache = useQueryClient();
  const stateKey = [...routerKey(host.id), "state"];
  const reload = () => { void cache.invalidateQueries({ queryKey: stateKey }); };

  const refresh = useMutation({
    mutationFn: async () => {
      const catalogKey = [...routerKey(host.id), "catalog"];
      await cache.cancelQueries({ queryKey: routerKey(host.id) });
      await Promise.all([
        cache.fetchQuery({ queryKey: stateKey, queryFn: () => getState({ refreshHealth: true }), staleTime: 0 }),
        cache.fetchQuery({ queryKey: catalogKey, queryFn: () => getCatalog({ refresh: true }), staleTime: 0 }),
        settings.reload(),
      ]);
    },
    onError: () => toast.error(t("screen.refreshError")),
  });

  const clear = useMutation({
    mutationFn: async (key: string | null) => key === null
      ? (await clearAll({})).clearedCount
      : Number((await clearOne({ key })).cleared),
    onSuccess: count => { toast.show(t("cooldown.cleared", { count }), { variant: "success" }); reload(); },
    onError: () => toast.error(t("cooldown.clearError")),
  });

  const recheck = useMutation({
    mutationFn: (scope: { tierId?: string; key?: string }) => refreshUsageCall(scope),
    onSuccess: summary => {
      toast.show(t("usage.summary", {
        checked: summary.checked, recovered: summary.recovered,
        paused: summary.stillCoolingDown, unverified: summary.unverified,
      }), { variant: summary.recovered > 0 ? "success" : "default" });
      reload();
    },
    onError: () => toast.error(t("usage.error")),
  });
  const recheckingTierId = recheck.isPending ? (recheck.variables?.tierId ?? "") : null;
  const pause = useMutation({
    mutationFn: (request: PauseRequest) => setManual({ ...request, reason: "manual", detail: t("reason.manual") }),
    onSuccess: () => {
      setShowManual(false);
      toast.show(t("cooldown.success"), { variant: "success" });
      reload();
    },
    onError: () => toast.error(t("cooldown.error")),
  });

  const data = state.data;
  const providers = catalog.data?.providers ?? [];
  const tiers = settings.status === "ready" ? settings.values.tiers : [];
  const history = [...(data?.history ?? [])].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 20);
  const padding = layout.compact ? 12 : 20;
  const busy = clear.isPending || pause.isPending || refresh.isPending || recheck.isPending;
  const continuation = params.agentId;

  if (state.isPending && !continuation) return <Loading />;

  // Compute real candidate metrics & orphan cooldowns in one pass.
  let totalCandidates = 0;
  let readyCandidates = 0;
  const tierCanonicalKeys = new Set<string>();

  const resolvedTiers = tiers.map(tier => {
    const health = data?.tierHealth[tier.id] ?? [];
    const entries = tier.candidates.map((candidate, index) => {
      const key = candidateKey(candidate.provider, candidate.model);
      const display = resolveFriendlyDisplay(providers, candidate.provider, candidate.model);
      const status = health[index]?.key === key ? health[index] : health.find(h => h.key === key);
      const canonical = canonicalModelKey(providers, candidate.provider, candidate.model);
      tierCanonicalKeys.add(canonical);
      const cooling = cooldowns.find(entry => entry.key === key) ?? cooldowns.find(entry =>
        canonicalModelKey(providers, entry.provider, entry.model) === canonical);
      const isReady = candidate.enabled && !cooling && (!status || status.status === "healthy");
      if (candidate.enabled) {
        totalCandidates += 1;
        if (isReady) readyCandidates += 1;
      }
      return { candidate, index, display, status, cooling, isReady };
    });
    const activePickIndex = entries.findIndex(entry => entry.isReady);
    const fallbackTarget = !tier.localOnly && tier.onAllExhausted === "fallback_tier" && tier.fallbackTierId
      ? tiers.find(other => other.id === tier.fallbackTierId)
      : undefined;
    return { tier, entries, activePickIndex, fallbackTarget };
  });

  const orphanCooldowns = cooldowns.filter(
    entry => !tierCanonicalKeys.has(canonicalModelKey(providers, entry.provider, entry.model)),
  );
  const cooldownCount = cooldowns.length;
  const readyColor = readyCandidates > 0 ? colors.statusSuccess :
    totalCandidates > 0 ? colors.statusDanger : colors.foregroundMuted;

  const redundantHealthLabels = [
    t("detail.available"),
    t("detail.disabled"),
    t("detail.usageAvailable"),
    t("detail.usageUnknown"),
    t("detail.unknown"),
    t("detail.healthUnknown"),
    t("health.healthy"),
    t("health.disabled"),
    t("health.usage_exhausted"),
    t("health.probe_offline"),
    t("health.provider_unavailable"),
    t("health.ready"),
    t("health.disabledShort"),
    t("health.exhaustedShort"),
    t("health.offlineShort"),
  ];

  const tabs = [
    { id: "tiers" as const, icon: "Layers", label: t("tabs.tiers") },
    {
      id: "activity" as const, icon: "History",
      label: history.length > 0 ? `${t("tabs.activity")} (${history.length})` : t("tabs.activity"),
    },
    { id: "simulator" as const, icon: "Play", label: t("tabs.simulator") },
  ];

  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding, gap: 16, maxWidth: 960, width: "100%", alignSelf: "center" }}>
      {!!continuation && navigation?.openAgent && (
        <View style={{
          padding: 14, borderRadius: 12, borderWidth: 1, borderColor: colors.accent,
          backgroundColor: colors.surface1, flexDirection: layout.compact ? "column" : "row",
          alignItems: layout.compact ? "stretch" : "center", justifyContent: "space-between", gap: 10,
        }}>
          <Text style={{ color: colors.foreground, fontWeight: "600", fontSize: 15 }}>{t("screen.continuation")}</Text>
          <ActionButton colors={colors} tone="primary" icon="ArrowUpRight" title={t("screen.openContinuation")}
            onPress={() => navigation.openAgent({ agentId: continuation, serverId: host.id })} />
        </View>
      )}

      {/* Clean Header (no outer box) */}
      <View style={{ gap: 6 }}>
        <View style={{
          flexDirection: layout.compact ? "column" : "row",
          justifyContent: "space-between",
          alignItems: layout.compact ? "stretch" : "flex-start",
          gap: 12,
        }}>
          <View style={{ flex: 1, gap: 4 }}>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <Text style={{ fontSize: 22, fontWeight: "700", color: colors.foreground }}>{t("settings.title")}</Text>
              <View style={{
                borderRadius: 999, paddingHorizontal: 9, paddingVertical: 3,
                backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border,
              }}>
                <Text style={{
                  fontSize: 12, fontWeight: "600",
                  color: data?.enabled ? colors.statusSuccess : colors.foregroundMuted,
                }}>
                  ● {data ? t(data.enabled ? "screen.active" : "screen.paused") : t("screen.stateError")}
                </Text>
              </View>
            </View>
            <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>{t("screen.subtitle")}</Text>
          </View>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <ToolbarButton colors={colors} icon="RefreshCw" title={t("screen.refresh")} disabled={busy}
              onPress={() => refresh.mutate()} />
            <ToolbarButton colors={colors} icon="RefreshCw"
              title={t(recheckingTierId === "" ? "usage.refreshing" : "usage.refreshAll")} disabled={busy}
              onPress={() => recheck.mutate({})} />
            {openSettings && (
              <ToolbarButton colors={colors} icon="Sliders" title={t("screen.settings")}
                onPress={() => openSettings("router")} />
            )}
            <ToolbarButton colors={colors} icon="Clock" title={t("cooldown.pauseShort")} disabled={busy}
              onPress={() => setShowManual(true)} />
          </View>
        </View>
        {state.isError && data && (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t("screen.stale")}</Text>
        )}
        {subscription.status !== "live" && (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t("screen.offline")}</Text>
        )}
      </View>

      {/* Slim 3-Column Summary Strip */}
      {(() => {
        const cellPad = layout.compact
          ? { paddingHorizontal: 12, paddingVertical: 12 }
          : { paddingHorizontal: 16, paddingVertical: 12 };
        const valueSize = layout.compact ? 17 : 20;
        const clearAllButton = cooldownCount > 0 && cooldowns.every(entry => entry.reason === "manual") ? (
          <Pressable accessibilityRole="button" accessibilityLabel={t("cooldown.all")}
            disabled={busy} onPress={() => clear.mutate(null)}
            style={({ pressed }) => ({
              minHeight: layout.compact ? 34 : 30, paddingHorizontal: layout.compact ? 12 : 10,
              borderRadius: 8, borderWidth: 1,
              borderColor: colors.border, backgroundColor: colors.surface2,
              justifyContent: "center", alignItems: "center",
              opacity: busy ? 0.4 : pressed ? 0.7 : 1,
            })}>
            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>{t("cooldown.all")}</Text>
          </Pressable>
        ) : null;
        return (
          <View style={{
            backgroundColor: colors.surface1, borderRadius: 12, borderWidth: 1,
            borderColor: colors.border, overflow: "hidden",
          }}>
            <View style={{ flexDirection: "row" }}>
              <View style={{ flex: 1, ...cellPad, gap: 2 }}>
                <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foregroundMuted }}>{t("summary.tiers")}</Text>
                <Text style={{ fontSize: valueSize, fontWeight: "700", color: colors.foreground }}>{tiers.length}</Text>
              </View>
              <View style={{ flex: 1, ...cellPad, gap: 2, borderLeftWidth: 1, borderColor: colors.border }}>
                <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foregroundMuted }}>{t("summary.ready")}</Text>
                <Text style={{ fontSize: valueSize, fontWeight: "700", color: readyColor }}>
                  {readyCandidates} / {totalCandidates}
                </Text>
              </View>
              <View style={{ flex: 1, ...cellPad, gap: 2, borderLeftWidth: 1, borderColor: colors.border }}>
                <Text numberOfLines={1} style={{ fontSize: 12, color: colors.foregroundMuted }}>{t("summary.coolingDown")}</Text>
                <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <Text style={{
                    fontSize: valueSize, fontWeight: "700",
                    color: cooldownCount > 0 ? colors.statusWarning : colors.foregroundMuted,
                  }}>
                    {cooldownCount}
                  </Text>
                  {!layout.compact && clearAllButton}
                </View>
              </View>
            </View>
            {layout.compact && clearAllButton && (
              <View style={{
                borderTopWidth: 1, borderTopColor: colors.border,
                paddingHorizontal: 10, paddingVertical: 8,
                flexDirection: "row", justifyContent: "flex-end",
              }}>
                {clearAllButton}
              </View>
            )}
          </View>
        );
      })()}

      {/* Orphan / Non-Tier Cooldown Banner (only when un-tiered cooldowns exist) */}
      {orphanCooldowns.length > 0 && (
        <View style={{
          backgroundColor: colors.surface1, borderRadius: 12, borderWidth: 1,
          borderColor: colors.border, overflow: "hidden",
        }}>
          <View style={{
            paddingHorizontal: 14, paddingVertical: 10,
            borderBottomWidth: 1, borderBottomColor: colors.border,
          }}>
            <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>{t("cooldown.otherTitle")}</Text>
          </View>
          {orphanCooldowns.map((entry, index) => {
            const display = resolveFriendlyDisplay(providers, entry.provider, entry.model);
            const reasonText = t(`reason.${entry.reason}`);
            return (
              <View key={entry.key} style={{
                paddingHorizontal: 14, paddingVertical: 10,
                borderTopWidth: index ? 1 : 0, borderTopColor: colors.border,
                flexDirection: layout.compact ? "column" : "row",
                alignItems: layout.compact ? "stretch" : "center",
                justifyContent: "space-between", gap: 10,
              }}>
                <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flex: 1 }}>
                  <ProviderIcon color={colors.foreground} provider={entry.provider} size={16} />
                  <View style={{ flex: 1, gap: 2 }}>
                    <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>{display.combined}</Text>
                    <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{reasonText}</Text>
                  </View>
                </View>
                <View style={{
                  flexDirection: "row", alignItems: "center",
                  justifyContent: layout.compact ? "space-between" : "flex-end", gap: 10,
                }}>
                  <View style={{
                    backgroundColor: colors.surface2, borderRadius: 7,
                    paddingHorizontal: 8, paddingVertical: 4,
                  }}>
                    <Text style={{ fontSize: 12, fontWeight: "600", color: colors.statusWarning }}>
                      {t(entry.reason === "manual" ? "cooldown.inlinePaused" : "cooldown.retryIn", {
                        time: formatCountdown(entry.expiresAt, now, locale),
                      })}
                    </Text>
                  </View>
                  {entry.reason === "manual" && (
                  <Pressable accessibilityRole="button" accessibilityLabel={t("cooldown.clear")}
                    disabled={busy} onPress={() => clear.mutate(entry.key)}
                    style={({ pressed }) => ({
                      minHeight: layout.compact ? 34 : 30, paddingHorizontal: layout.compact ? 12 : 10,
                      borderRadius: 8, borderWidth: 1,
                      borderColor: colors.border, backgroundColor: colors.surface2,
                      justifyContent: "center", alignItems: "center",
                      opacity: busy ? 0.4 : pressed ? 0.7 : 1,
                    })}>
                    <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>{t("cooldown.clear")}</Text>
                  </Pressable>
                  )}
                </View>
              </View>
            );
          })}
        </View>
      )}

      {/* Clean Segmented Tab Control */}
      <View style={{
        flexDirection: "row", backgroundColor: colors.surface1, borderRadius: 10,
        borderWidth: 1, borderColor: colors.border, padding: 3, gap: 3,
      }}>
        {tabs.map(item => {
          const active = tab === item.id;
          return (
            <Pressable key={item.id} accessibilityRole="tab" accessibilityState={{ selected: active }}
              onPress={() => setTab(item.id)}
              style={({ pressed }) => ({
                flex: 1, minHeight: layout.compact ? 38 : 34, borderRadius: 7,
                backgroundColor: active ? colors.surface2 : "transparent",
                flexDirection: "row", alignItems: "center", justifyContent: "center", gap: 6,
                paddingHorizontal: 8, opacity: pressed && !active ? 0.75 : 1,
              })}>
              <Icon name={item.icon} size={14} color={active ? colors.foreground : colors.foregroundMuted} />
              <Text numberOfLines={1} style={{
                fontSize: 13, fontWeight: active ? "600" : "500",
                color: active ? colors.foreground : colors.foregroundMuted,
              }}>
                {item.label}
              </Text>
            </Pressable>
          );
        })}
      </View>

      {tab === "tiers" && (() => {
        const allCollapsed = resolvedTiers.length > 1 && resolvedTiers.every(({ tier }) => Boolean(collapsed[tier.id]));
        const toggleAllCollapsed = () => {
          const next = !allCollapsed;
          setCollapsed(Object.fromEntries(resolvedTiers.map(({ tier }) => [tier.id, next])));
        };
        return (
        <View style={{ gap: 14 }}>
          {settings.status !== "ready" && (
            <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>
              {t(settings.status === "loading" ? "screen.loading" : "settings.failed")}
            </Text>
          )}
          {settings.status === "ready" && !tiers.length && (
            <View style={{
              backgroundColor: colors.surface1, borderRadius: 14, borderWidth: 1,
              borderColor: colors.border, padding: 24, alignItems: "center", gap: 10,
            }}>
              <Icon name="Sparkles" size={24} color={colors.foregroundMuted} />
              <Text style={{ fontSize: 16, fontWeight: "600", color: colors.foreground, textAlign: "center" }}>
                {t("screen.empty")}
              </Text>
              <Text style={{ fontSize: 13, color: colors.foregroundMuted, textAlign: "center" }}>
                {t("screen.emptyHint")}
              </Text>
              {openSettings && (
                <View style={{ marginTop: 4 }}>
                  <ActionButton colors={colors} icon="Plus" title={t("screen.setup")} tone="primary"
                    onPress={() => openSettings("router")} />
                </View>
              )}
            </View>
          )}
          {resolvedTiers.length > 1 && (
            <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
              <Pressable accessibilityRole="button"
                accessibilityLabel={t(allCollapsed ? "tier.expandAll" : "tier.collapseAll")}
                onPress={toggleAllCollapsed}
                style={({ pressed }) => ({
                  minHeight: layout.compact ? 34 : 30, paddingHorizontal: 10, borderRadius: 8, borderWidth: 1,
                  borderColor: colors.border, backgroundColor: colors.surface1,
                  flexDirection: "row", alignItems: "center", gap: 5,
                  opacity: pressed ? 0.7 : 1,
                })}>
                <Icon name={allCollapsed ? "ChevronDown" : "ChevronUp"} size={13} color={colors.foregroundMuted} />
                <Text style={{ fontSize: 12, fontWeight: "500", color: colors.foregroundMuted }}>
                  {t(allCollapsed ? "tier.expandAll" : "tier.collapseAll")}
                </Text>
              </Pressable>
            </View>
          )}
          {resolvedTiers.map(({ tier, entries, activePickIndex, fallbackTarget }) => {
            const isCollapsed = Boolean(collapsed[tier.id]);
            const activeEntry = activePickIndex >= 0 ? entries[activePickIndex] : null;
            const activeLabel = activeEntry ? (activeEntry.candidate.label || activeEntry.display.modelLabel) : "";
            const routeDotColor = activePickIndex === 0 ? colors.statusSuccess :
              activePickIndex > 0 ? colors.statusWarning : colors.statusDanger;
            const routeText = activePickIndex === 0 ? t("tier.nextRoute", { model: activeLabel }) :
              activePickIndex > 0 ? t("tier.rerouting", { model: activeLabel }) : t("tier.noAvailable");

            return (
              <View key={tier.id} style={{
                backgroundColor: colors.surface1, borderRadius: 14, borderWidth: 1,
                borderColor: colors.border, overflow: "hidden",
              }}>
                {/* Clickable Card Header */}
                <Pressable accessibilityRole="button" accessibilityState={{ expanded: !isCollapsed }}
                  onPress={() => setCollapsed(prev => ({ ...prev, [tier.id]: !prev[tier.id] }))}
                  style={({ pressed }) => ({
                    paddingHorizontal: 16, paddingVertical: 12,
                    flexDirection: layout.compact ? "column" : "row",
                    justifyContent: "space-between",
                    alignItems: layout.compact ? "flex-start" : "center",
                    gap: 8,
                    opacity: pressed ? 0.78 : 1,
                  })}>
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                    <Icon name={isCollapsed ? "ChevronRight" : "ChevronDown"} size={16} color={colors.foregroundMuted} />
                    <Text style={{ fontSize: 15, fontWeight: "700", color: colors.foreground }}>{tier.name}</Text>
                    <View style={{
                      backgroundColor: colors.surface2, borderRadius: 6,
                      paddingHorizontal: 7, paddingVertical: 2,
                    }}>
                      <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foregroundMuted }}>
                        {t("tier.countCompact", { count: entries.length })}
                      </Text>
                    </View>
                    {tier.localOnly ? (
                      <View style={{
                        backgroundColor: colors.surface2, borderRadius: 6,
                        paddingHorizontal: 7, paddingVertical: 2,
                        flexDirection: "row", alignItems: "center", gap: 4,
                      }}>
                        <Icon name="Lock" size={12} color={colors.foregroundMuted} />
                        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t("tier.localOnly")}</Text>
                      </View>
                    ) : fallbackTarget ? (
                      <View style={{
                        backgroundColor: colors.surface2, borderRadius: 6,
                        paddingHorizontal: 7, paddingVertical: 2,
                        flexDirection: "row", alignItems: "center", gap: 4,
                      }}>
                        <Icon name="CornerDownRight" size={12} color={colors.foregroundMuted} />
                        <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{fallbackTarget.name}</Text>
                      </View>
                    ) : null}
                  </View>
                  <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
                  <View style={{
                    borderRadius: 999, paddingHorizontal: 10, paddingVertical: 4,
                    backgroundColor: colors.surface2, flexDirection: "row", alignItems: "center", gap: 6,
                  }}>
                    <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: routeDotColor }} />
                    <Text style={{
                      fontSize: 12, fontWeight: "600",
                      color: activePickIndex >= 0 ? colors.foreground : colors.statusDanger,
                    }}>
                      {routeText}
                    </Text>
                  </View>
                  <Pressable accessibilityRole="button" accessibilityLabel={t("usage.refreshTier")}
                    disabled={busy} onPress={() => recheck.mutate({ tierId: tier.id })}
                    style={({ pressed }) => ({
                      minHeight: layout.compact ? 34 : 28, paddingHorizontal: 10, borderRadius: 8, borderWidth: 1,
                      borderColor: colors.border, backgroundColor: colors.surface2,
                      flexDirection: "row", alignItems: "center", gap: 5,
                      opacity: busy ? 0.4 : pressed ? 0.7 : 1,
                    })}>
                    <Icon name="RefreshCw" size={12} color={colors.foreground} />
                    <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
                      {t(recheckingTierId === tier.id ? "usage.refreshing" : "usage.refreshTier")}
                    </Text>
                  </Pressable>
                  </View>
                </Pressable>

                {!isCollapsed && !entries.length && (
                  <View style={{
                    paddingHorizontal: 16, paddingVertical: 12,
                    borderTopWidth: 1, borderTopColor: colors.border,
                  }}>
                    <Text style={{ fontSize: 13, color: colors.foregroundMuted }}>{t("tier.noModels")}</Text>
                  </View>
                )}

                {/* Candidate Rows */}
                {!isCollapsed && entries.map(({ candidate, index, display, status, cooling, isReady }) => {
                  const isPick = index === activePickIndex;
                  const isDimmed = !isReady;
                  const detailText = cooling
                    ? nonRedundantDetail(cooling.detail || cooling.reason, [
                      t("cooldown.pause"), t("health.cooldown"),
                    ], t)
                    : candidate.enabled
                      ? nonRedundantDetail(status?.detail, redundantHealthLabels, t)
                      : "";

                  const pct = status?.remainingPct != null
                    ? Math.max(0, Math.min(100, Math.round(status.remainingPct)))
                    : null;
                  const providerInfo = providers.find(p => p.id.toLowerCase() === candidate.provider.toLowerCase());
                  const modelInfo = providerInfo?.models.find(
                    m => m.id.toLowerCase() === candidate.model.toLowerCase()
                      || m.aliases.some(a => a.toLowerCase() === candidate.model.toLowerCase()),
                  );
                  const thinkingLabel = candidate.thinkingOptionId
                    ? (modelInfo?.thinkingOptions.find(
                      o => o.id.toLowerCase() === candidate.thinkingOptionId?.toLowerCase(),
                    )?.label || candidate.thinkingOptionId)
                    : "";

                  return (
                    <View key={candidate.id} style={{
                      borderTopWidth: 1, borderTopColor: colors.border,
                      paddingHorizontal: 16, paddingVertical: 12,
                      flexDirection: layout.compact ? "column" : "row",
                      alignItems: layout.compact ? "stretch" : "center",
                      justifyContent: "space-between", gap: 10,
                    }}>
                      {/* Left Side */}
                      <View style={{
                        flex: 1, flexDirection: "row", alignItems: "center",
                        gap: 10, opacity: isDimmed ? 0.74 : 1,
                      }}>
                        <View style={{
                          width: 26, height: 26, borderRadius: 13,
                          alignItems: "center", justifyContent: "center",
                          backgroundColor: colors.surface2,
                          borderWidth: isPick ? 1.5 : 1,
                          borderColor: isPick ? colors.statusSuccess : colors.border,
                        }}>
                          <Text style={{
                            fontSize: 12, fontWeight: "700",
                            color: isPick ? colors.statusSuccess : colors.foregroundMuted,
                          }}>
                            {index + 1}
                          </Text>
                        </View>
                        <ProviderIcon color={colors.foreground} provider={candidate.provider} size={18} />
                        <View style={{ flex: 1, gap: 3 }}>
                          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
                            <Text style={{
                              fontSize: 14, fontWeight: isPick ? "600" : "500",
                              color: colors.foreground,
                            }}>
                              {candidate.label || display.modelLabel}
                            </Text>
                            {isPick && (
                              <View style={{
                                borderRadius: 5, paddingHorizontal: 6, paddingVertical: 1,
                                backgroundColor: colors.surface2,
                              }}>
                                <Text style={{ fontSize: 12, fontWeight: "600", color: colors.statusSuccess }}>
                                  {t("tier.activePick")}
                                </Text>
                              </View>
                            )}
                          </View>
                          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                            {[display.providerLabel, thinkingLabel, detailText].filter(Boolean).join(" · ")}
                          </Text>
                        </View>
                      </View>

                      {/* Right Side: Crisp Status & Quota + Contextual Resume */}
                      <View style={{
                        flexDirection: "row", alignItems: "center",
                        justifyContent: layout.compact ? "space-between" : "flex-end", gap: 10,
                      }}>
                        {cooling ? (
                          <View style={{
                            backgroundColor: colors.surface2, borderRadius: 7,
                            paddingHorizontal: 9, paddingVertical: 5,
                          }}>
                            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.statusWarning }}>
                              {t(cooling.reason === "manual" ? "cooldown.inlinePaused" : "cooldown.retryIn", {
                                time: formatCountdown(cooling.expiresAt, now, locale),
                              })}
                            </Text>
                          </View>
                        ) : !candidate.enabled ? (
                          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t("health.disabledShort")}</Text>
                        ) : status?.status === "probe_offline" || status?.status === "provider_unavailable" ? (
                          <Text style={{ fontSize: 12, fontWeight: "600", color: colors.statusDanger }}>
                            {t("health.offlineShort")}
                          </Text>
                        ) : status?.usageWindows?.length ? (
                          <View style={{
                            flexDirection: "row", alignItems: "center", flexWrap: "wrap",
                            justifyContent: layout.compact ? "flex-start" : "flex-end", gap: 6,
                          }}>
                            {status.usageWindows.map((win, winIdx) => {
                              const isExhausted = win.exhausted || win.remainingPct <= 0;
                              return (
                                <View key={win.id} style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                                  {winIdx > 0 && (
                                    <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>·</Text>
                                  )}
                                  <Text style={{
                                    fontSize: 12,
                                    fontWeight: "600",
                                    color: isExhausted ? colors.statusDanger : colors.foreground,
                                  }}>
                                    {formatWindowText(win, t)}
                                  </Text>
                                </View>
                              );
                            })}
                          </View>
                        ) : status?.status === "usage_exhausted" ? (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
                            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.statusDanger }}>
                              {t("health.exhaustedShort")}
                            </Text>
                            <View style={{
                              backgroundColor: colors.surface2, borderRadius: 6,
                              paddingHorizontal: 6, paddingVertical: 2,
                            }}>
                              <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foregroundMuted }}>0%</Text>
                            </View>
                          </View>
                        ) : pct != null ? (
                          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
                            <View style={{
                              width: 44, height: 5, borderRadius: 3,
                              backgroundColor: colors.surface2, overflow: "hidden",
                            }}>
                              <View style={{
                                width: `${pct}%`, height: 5, borderRadius: 3,
                                backgroundColor: pct >= 20 ? colors.statusSuccess :
                                  pct >= 5 ? colors.statusWarning : colors.statusDanger,
                              }} />
                            </View>
                            <Text style={{
                              fontSize: 12, fontWeight: "600", color: colors.foreground,
                              minWidth: 32, textAlign: "right",
                            }}>
                              {pct}%
                            </Text>
                          </View>
                        ) : isPick ? (
                          <Text style={{ fontSize: 12, fontWeight: "600", color: colors.statusSuccess }}>
                            ● {t("health.ready")}
                          </Text>
                        ) : (
                          <Text style={{ fontSize: 12, fontWeight: "500", color: colors.foregroundMuted }}>
                            {t("health.backup")}
                          </Text>
                        )}

                        {cooling?.reason === "manual" && (
                          <Pressable accessibilityRole="button" accessibilityLabel={t("cooldown.clear")}
                            disabled={busy || !data} onPress={() => clear.mutate(cooling.key)}
                            style={({ pressed }) => ({
                              minHeight: layout.compact ? 34 : 30, paddingHorizontal: layout.compact ? 12 : 10,
                              borderRadius: 8, borderWidth: 1,
                              borderColor: colors.border, backgroundColor: colors.surface2,
                              justifyContent: "center", alignItems: "center",
                              opacity: busy || !data ? 0.4 : pressed ? 0.7 : 1,
                            })}>
                            <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>
                              {t("cooldown.clear")}
                            </Text>
                          </Pressable>
                        )}
                      </View>
                    </View>
                  );
                })}
              </View>
            );
          })}
          {catalog.isError && <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{t("screen.catalogError")}</Text>}
        </View>
        );
      })()}

      {tab === "activity" && (
        <View style={{
          backgroundColor: colors.surface1, borderRadius: 14, borderWidth: 1,
          borderColor: colors.border, overflow: "hidden",
        }}>
          {!history.length && (
            <View style={{ padding: 24, alignItems: "center", gap: 8 }}>
              <Icon name="History" size={22} color={colors.foregroundMuted} />
              <Text style={{ fontSize: 13, color: colors.foregroundMuted, textAlign: "center" }}>
                {data ? t("screen.noActivity") : t("screen.stateError")}
              </Text>
            </View>
          )}
          {history.map((event, index) => {
            const target = event.replacementAgentId || event.agentId;
            const icon = eventIcon(event.kind, event.reason);
            const iconColor = icon.tone === "warning" ? colors.statusWarning :
              icon.tone === "success" ? colors.statusSuccess :
                icon.tone === "accent" ? colors.accent : colors.foregroundMuted;
            return (
              <View key={event.id} style={{
                paddingHorizontal: 16, paddingVertical: 12, gap: 8,
                borderTopWidth: index ? 1 : 0, borderTopColor: colors.border,
              }}>
                <View style={{
                  flexDirection: layout.compact ? "column" : "row",
                  justifyContent: "space-between",
                  alignItems: layout.compact ? "flex-start" : "center",
                  gap: 4,
                }}>
                  <View style={{ flexDirection: "row", alignItems: "center", gap: 7 }}>
                    <Icon name={icon.name} size={14} color={iconColor} />
                    <Text style={{ fontSize: 14, fontWeight: "600", color: colors.foreground }}>
                      {t(`event.${event.kind}`)}
                    </Text>
                  </View>
                  <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>
                    {new Date(event.at).toLocaleString(locale, {
                      month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
                    })}
                  </Text>
                </View>
                <RouteLine from={event.fromKey} to={event.toKey} providers={providers} colors={colors} compact={layout.compact} />
                {!!event.reason && (
                  <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{friendlyReason(event.reason, t, event.kind)}</Text>
                )}
                {!!target && navigation?.openAgent && (
                  <Pressable accessibilityRole="button" accessibilityLabel={t("screen.chat")}
                    onPress={() => navigation.openAgent({ agentId: target, serverId: host.id })}
                    style={({ pressed }) => ({
                      alignSelf: "flex-start", minHeight: layout.compact ? 34 : 30, paddingHorizontal: 10, borderRadius: 8,
                      borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface2,
                      flexDirection: "row", alignItems: "center", gap: 5, opacity: pressed ? 0.7 : 1,
                    })}>
                    <Icon name="ArrowUpRight" size={13} color={colors.foreground} />
                    <Text style={{ fontSize: 12, fontWeight: "600", color: colors.foreground }}>{t("screen.chat")}</Text>
                  </Pressable>
                )}
              </View>
            );
          })}
        </View>
      )}

      {tab === "simulator" && (
        <SimulatorPanel providers={providers} colors={colors} compact={layout.compact} />
      )}

      {showManual && (
        <CooldownModal providers={providers} onClose={() => setShowManual(false)}
          apply={request => pause.mutate(request)} busy={pause.isPending} />
      )}
    </ScrollView>
  );
}
