import { useState } from "react";
import { Pressable, Text, View } from "react-native";
import { useRpc, useSettings, useTranslation, type PluginHostProps, type PluginScreenProps } from "@getpaseo/plugin/client";
import {
  Icon, Loading, Modal, ProviderIcon, ScrollView, SettingsAction, SettingsCard, SettingsInput,
  SettingsRow, SettingsSection, SettingsSelect, useToast,
} from "@getpaseo/plugin/client/ui";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import {
  clearAllCooldownsRpc, clearCooldownRpc, getCatalogRpc, getStateRpc,
  setManualCooldownRpc, testRouteRpc,
} from "../shared/rpc";
import { routerSettings } from "../shared/settings";
import {
  candidateKey, resolveFriendlyDisplay, type CandidateHealth, type CatalogProvider,
} from "../shared/types";
import { routerKey, useCatalog, useRouterState } from "./RouterPill";
import { RouteLine } from "./TimelineNotice";
import { formatCountdown, friendlyReason, messages } from "./i18n";

export { useCatalog } from "./RouterPill";

type Colors = PluginHostProps["theme"]["colors"];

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
        minHeight: 40, borderRadius: 10, borderWidth: 1, borderColor: tone === "primary" ? colors.accent : colors.border,
        backgroundColor: tone === "primary" ? colors.accent : colors.surface1,
        opacity: disabled ? 0.4 : pressed ? 0.7 : 1, paddingHorizontal: 12, paddingVertical: 8,
        flexDirection: "row", justifyContent: "center", alignItems: "center", gap: 6,
      })}>
      <Icon name={icon} color={color} size={15} />
      <Text style={{ color, fontWeight: "600", fontSize: 13, flexShrink: 1 }}>{title}</Text>
    </Pressable>
  );
}

export function HealthLabel({ colors, health, disabled }: {
  colors: Colors; health?: CandidateHealth; disabled?: boolean;
}) {
  const { t } = useTranslation(messages);
  const status = disabled ? "disabled" : health?.status;
  const statusLabel = status ? t(`health.${status}`) : t("health.unchecked");
  const detailText = !disabled && health?.detail ? friendlyReason(health.detail, t) : "";
  const color = !status || status === "disabled" ? colors.foregroundMuted :
    status === "healthy" ? colors.statusSuccess : status === "cooldown" ? colors.statusWarning : colors.statusDanger;
  return (
    <View style={{ gap: 4, flexShrink: 1 }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        <Text style={{ color, fontSize: 13, fontWeight: "600" }}>
          ● {statusLabel}
        </Text>
        {!disabled && health?.remainingPct != null && (
          <Text style={{ backgroundColor: colors.surface2, color: colors.foreground, paddingVertical: 3,
            paddingHorizontal: 8, borderRadius: 8, fontSize: 12 }}>
            {t("health.quota", { value: Math.round(health.remainingPct) })}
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

export function canonicalModelKey(providers: CatalogProvider[], provider: string, model: string): string {
  const id = provider.trim().toLowerCase();
  const name = model.trim().toLowerCase();
  const models = providers.find(entry => entry.id.trim().toLowerCase() === id)?.models;
  const resolved = models?.find(entry => entry.id.trim().toLowerCase() === name)
    ?? models?.find(entry => entry.aliases.some(alias => alias.trim().toLowerCase() === name));
  return candidateKey(id, resolved?.id.trim().toLowerCase() ?? name);
}

function ChoiceField({ label, items, value, onChange, optional }: {
  label: string; items: { id: string; label: string }[]; value: string;
  onChange(id: string): void; optional?: boolean;
}) {
  const { t } = useTranslation(messages);
  const [custom, setCustom] = useState(() => Boolean(value && items.length && !items.some(item => item.id === value)));
  const manual = custom || !items.length || (!!value && !items.some(item => item.id === value));
  return (
    <>
      {!!items.length && (
        <SettingsSelect label={label} value={manual ? "custom" : value ? "id:" + value : "empty"}
          options={[
            { value: "empty", label: optional ? t("model.default") : t("model.choose") },
            ...items.map(item => ({ value: "id:" + item.id,
              label: item.label || item.id })),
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
  const model = provider?.models.find(m => m.id === choice.model);
  return (
    <>
      <ChoiceField label={t("model.provider")} items={providers} value={choice.provider}
        onChange={value => onChange({ provider: value, model: "" })} />
      <ChoiceField key={"model:" + choice.provider} label={t("model.model")} items={provider?.models ?? []} value={choice.model}
        onChange={value => onChange({ ...choice, model: value, thinkingOptionId: undefined })} />
      {advanced && (
        <>
          <ChoiceField key={"mode:" + choice.provider} label={t("model.mode")}
            items={provider?.modes ?? []} value={choice.modeId ?? ""} optional
            onChange={value => onChange({ ...choice, modeId: value || undefined })} />
          <ChoiceField key={"thinking:" + candidateKey(choice.provider, choice.model)} label={t("model.thinking")}
            items={model?.thinkingOptions ?? []} value={choice.thinkingOptionId ?? ""} optional
            onChange={value => onChange({ ...choice, thinkingOptionId: value || undefined })} />
        </>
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
            options={[5, 15, 60, 1440].map(value => ({
              value: String(value),
              label: value >= 60 ? t("common.hours", { value: value / 60 }) : t("common.minutes", { value }),
            }))} />
          <SettingsAction label={t("cooldown.now")} actionLabel={t("cooldown.apply")}
            onPress={() => apply({ provider: choice.provider.trim(), model: choice.model.trim(), durationMinutes: Number(duration) })}
            disabled={!choice.provider.trim() || !choice.model.trim() || busy} />
        </SettingsCard>
      </Modal.Content>
    </Modal>
  );
}

function Simulator({ providers, colors, compact }: { providers: CatalogProvider[]; colors: Colors; compact: boolean }) {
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
    <SettingsSection title={t("sim.title")}>
      <SettingsCard>
        <ModelFields advanced choice={choice} providers={providers} onChange={next => { test.reset(); setChoice(next); }} />
        <SettingsAction label={t("sim.run")} hint={t("sim.hint")}
          actionLabel={test.isPending ? t("sim.pending") : t("sim.run")}
          disabled={!choice.provider.trim() || !choice.model.trim() || test.isPending}
          onPress={() => test.mutate(normalizeChoice(choice))} />
        {result && (
          <View style={{ padding: compact ? 12 : 18, backgroundColor: colors.surface1, gap: 10 }}>
            <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
              <Text style={{ color: colors.foreground, backgroundColor: colors.surface2, borderRadius: 8,
                paddingHorizontal: 9, paddingVertical: 4, fontWeight: "600" }}>
                {t(`sim.${result.action}`)}
              </Text>
              {!!result.tierName && <Text style={{ color: colors.foregroundMuted }}>{result.tierName}</Text>}
            </View>
            <RouteLine providers={providers} colors={colors} compact={compact} from={result.requestedKey}
              to={result.selectedProvider && result.selectedModel ? candidateKey(result.selectedProvider, result.selectedModel) : null} />
            {!!mode && <Text style={{ color: colors.foreground }}>{t("model.mode")}: {mode}</Text>}
            {!!thinking && <Text style={{ color: colors.foreground }}>{t("model.thinking")}: {thinking}</Text>}
            {!!result.reason && <Text style={{ color: colors.foregroundMuted }}>{friendlyReason(result.reason, t)}</Text>}
            {result.checked.length > 0 && <Text style={{ color: colors.foreground, fontWeight: "600" }}>{t("sim.checked")}</Text>}
            {result.checked.map((check, index) => (
              <View key={check.key + ":" + index} style={{ flexDirection: compact ? "column" : "row",
                justifyContent: "space-between", gap: 6, borderTopColor: colors.border, borderTopWidth: 1, paddingTop: 8 }}>
                <RouteLine from={check.key} to={null} providers={providers} colors={colors} compact={compact} />
                <HealthLabel colors={colors} health={check} />
              </View>
            ))}
          </View>
        )}
      </SettingsCard>
    </SettingsSection>
  );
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
  const [showManual, setShowManual] = useState(false);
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
  const data = state.data;
  const providers = catalog.data?.providers ?? [];
  const tiers = settings.status === "ready" ? settings.values.tiers : [];
  const history = [...(data?.history ?? [])].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)).slice(0, 20);
  const stack = layout.compact ? "column" : "row";
  const padding = layout.compact ? 12 : 20;
  const muted = { color: colors.foregroundMuted, fontSize: 13 };
  const title = { color: colors.foreground, fontWeight: "600" as const };
  const setManual = useRpc(setManualCooldownRpc);
  const pause = useMutation({
    mutationFn: (request: PauseRequest) => setManual({ ...request, reason: "manual", detail: t("reason.manual") }),
    onSuccess: () => {
      setShowManual(false);
      toast.show(t("cooldown.success"), { variant: "success" });
      reload();
    },
    onError: () => toast.error(t("cooldown.error")),
  });
  const busy = clear.isPending || pause.isPending || refresh.isPending;
  const continuation = params.agentId;
  const panel = {
    gap: 14, padding, borderWidth: 1, borderRadius: 14,
    borderColor: colors.border, backgroundColor: colors.surface1,
  };
  if (state.isPending && !continuation) return <Loading />;
  return (
    <ScrollView style={{ flex: 1, backgroundColor: colors.surface0 }} keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ padding, gap: 24, maxWidth: 1000, width: "100%", alignSelf: "center" }}>
      {!!continuation && navigation?.openAgent && (
        <View style={{ ...panel, borderColor: colors.accent, flexDirection: stack, justifyContent: "space-between" }}>
          <Text style={{ ...title, alignSelf: "center", fontSize: 17 }}>{t("screen.continuation")}</Text>
          <ActionButton colors={colors} tone="primary" icon="ArrowUpRight" title={t("screen.openContinuation")}
            onPress={() => navigation.openAgent({ agentId: continuation, serverId: host.id })} />
        </View>
      )}
      <View style={panel}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
          <Text style={{ ...title, fontSize: 22 }}>{t("screen.title")}</Text>
          <Text style={{ fontWeight: "600", color: data?.enabled ? colors.statusSuccess : colors.foregroundMuted }}>
            ● {data ? t(data.enabled ? "screen.active" : "screen.paused") : t("screen.stateError")}
          </Text>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12 }}>
          {settings.status === "ready" && <Text style={title}>{t("screen.tierCount", { count: tiers.length })}</Text>}
          {data && <Text style={title}>{t("cooldown.count", { count: cooldowns.length })}</Text>}
          {data && <Text style={muted}>{new Date(data.generatedAt).toLocaleTimeString(locale)}</Text>}
        </View>
        {state.isError && data && <Text style={muted}>{t("screen.stale")}</Text>}
        {subscription.status !== "live" && <Text style={muted}>{t("screen.offline")}</Text>}
        <View style={{ flexDirection: stack, flexWrap: "wrap", gap: 8 }}>
          <ActionButton colors={colors} icon="RefreshCw" title={t("screen.refresh")} disabled={busy}
            onPress={() => refresh.mutate()} />
          {openSettings && <ActionButton colors={colors} icon="Sliders" title={t("screen.settings")}
            onPress={() => openSettings("router")} />}
          <ActionButton colors={colors} icon="Clock" title={t("cooldown.pause")} disabled={busy}
            onPress={() => setShowManual(true)} />
        </View>
      </View>
      {settings.status === "ready" && !tiers.length && (
        <View style={panel}>
          <Text style={{ ...title, fontSize: 17 }}>{t("screen.empty")}</Text>
          <Text style={muted}>{t("screen.emptyHint")}</Text>
          {openSettings && <View style={{ alignSelf: layout.compact ? "stretch" : "flex-start" }}>
            <ActionButton colors={colors} icon="Plus" title={t("screen.setup")} tone="primary" onPress={() => openSettings("router")} />
          </View>}
        </View>
      )}
      <SettingsSection title={t("cooldown.title")} trailing={cooldowns.length >= 2 ? (
        <ActionButton colors={colors} icon="CheckCircle2" title={t("cooldown.all")} disabled={busy}
          onPress={() => clear.mutate(null)} />
      ) : null}>
        <SettingsCard>
          {!cooldowns.length && <SettingsRow label={data ? t("cooldown.none") : t("screen.stateError")} />}
          {cooldowns.map(entry => {
            const reasonText = t(`reason.${entry.reason}`);
            const detailText = entry.detail ? friendlyReason(entry.detail, t) : "";
            return (
              <View key={entry.key} style={{ padding, gap: 10, flexDirection: stack, justifyContent: "space-between" }}>
                <View style={{ gap: 8, flexShrink: 1 }}>
                  <View style={{ alignItems: "center", flexDirection: "row", gap: 8 }}>
                    <ProviderIcon color={colors.foreground} provider={entry.provider} size={18} />
                    <Text style={{ ...title, flexShrink: 1 }}>
                      {resolveFriendlyDisplay(providers, entry.provider, entry.model).combined}
                    </Text>
                  </View>
                  <View style={{ alignItems: "center", flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
                    <Text style={{ color: colors.statusWarning, fontSize: 12, backgroundColor: colors.surface2,
                      paddingHorizontal: 8, paddingVertical: 4, borderRadius: 8 }}>{reasonText}</Text>
                    <Text style={muted}>{t("cooldown.remaining", { time: formatCountdown(entry.expiresAt, now, locale) })}</Text>
                  </View>
                  {!!detailText && detailText.trim().toLowerCase() !== reasonText.trim().toLowerCase() && (
                    <Text style={muted}>{detailText}</Text>
                  )}
                </View>
                <View style={{ justifyContent: "center" }}>
                  <ActionButton colors={colors} icon="CheckCircle2" title={t("cooldown.clear")} disabled={busy}
                    onPress={() => clear.mutate(entry.key)} />
                </View>
              </View>
            );
          })}
        </SettingsCard>
      </SettingsSection>
      {settings.status !== "ready" && <Text style={muted}>
        {t(settings.status === "loading" ? "screen.loading" : "settings.failed")}
      </Text>}
      {tiers.length > 0 && <SettingsSection title={t("screen.health")}>
        {tiers.map(tier => {
          const health = data?.tierHealth[tier.id] ?? [];
          return (
            <SettingsCard key={tier.id}>
              <SettingsRow label={tier.name} hint={tier.candidates.length ?
                t("tier.count", { count: tier.candidates.length }) : t("tier.noModels")} />
              {tier.candidates.map((candidate, index) => {
                const { provider, model } = candidate;
                const key = candidateKey(provider, model);
                const display = resolveFriendlyDisplay(providers, provider, model);
                const status = health[index]?.key === key ? health[index] : health.find(h => h.key === key);
                const canonical = canonicalModelKey(providers, provider, model);
                const cooling = cooldowns.find(entry => entry.key === key) ?? cooldowns.find(entry =>
                  canonicalModelKey(providers, entry.provider, entry.model) === canonical);
                return (
                  <View key={candidate.id} style={{ padding, flexDirection: stack, gap: 12,
                    borderTopColor: colors.border, borderTopWidth: 1, justifyContent: "space-between" }}>
                    <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexShrink: 1 }}>
                      <Text style={muted}>#{index + 1}</Text>
                      <ProviderIcon color={colors.foreground} provider={provider} size={18} />
                      <View style={{ gap: 4, flexShrink: 1 }}>
                        <Text style={title}>{candidate.label || display.modelLabel}</Text>
                        <Text style={muted}>{display.providerLabel}</Text>
                      </View>
                    </View>
                    <HealthLabel colors={colors} health={status} disabled={!candidate.enabled} />
                    {(cooling || candidate.enabled) && (
                      <View style={{ justifyContent: "center" }}>
                        <ActionButton colors={colors} icon={cooling ? "CheckCircle2" : "Clock"}
                          title={t(cooling ? "cooldown.clear" : "cooldown.quick")} disabled={busy || !data}
                          onPress={() => cooling ? clear.mutate(cooling.key) : pause.mutate({ provider, model, durationMinutes: 15 })} />
                      </View>
                    )}
                  </View>
                );
              })}
            </SettingsCard>
          );
        })}
      </SettingsSection>}
      {catalog.isError && <Text style={muted}>{t("screen.catalogError")}</Text>}
      <Simulator providers={providers} colors={colors} compact={layout.compact} />
      <SettingsSection title={t("screen.activity")}>
        <SettingsCard>
          {!history.length && <SettingsRow label={data ? t("screen.noActivity") : t("screen.stateError")} />}
          {history.map((event, index) => {
            const target = event.replacementAgentId || event.agentId;
            return (
              <View key={event.id} style={{ padding, gap: 8, borderTopWidth: index ? 1 : 0, borderTopColor: colors.border }}>
                <View style={{ flexDirection: stack, gap: 6, justifyContent: "space-between" }}>
                  <Text style={title}>{t(`event.${event.kind}`)}</Text>
                  <Text style={muted}>{new Date(event.at).toLocaleString(locale)}</Text>
                </View>
                <RouteLine from={event.fromKey} to={event.toKey} providers={providers} colors={colors} compact={layout.compact} />
                {!!event.reason && <Text style={muted}>{friendlyReason(event.reason, t)}</Text>}
                {!!target && navigation?.openAgent && <View style={{ alignSelf: "flex-start" }}>
                  <ActionButton colors={colors} icon="ArrowUpRight" title={t("screen.chat")}
                    onPress={() => navigation.openAgent({ agentId: target, serverId: host.id })} />
                </View>}
              </View>
            );
          })}
        </SettingsCard>
      </SettingsSection>
      {showManual && <CooldownModal providers={providers} onClose={() => setShowManual(false)}
        apply={request => pause.mutate(request)} busy={pause.isPending} />}
    </ScrollView>
  );
}
