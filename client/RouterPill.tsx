import { useEffect, useState } from "react";
import { Pressable, Text, View } from "react-native";
import {
  useAgent, useRpc, useSettings, useSubscription, useTranslation,
  type PluginComposerPillItemProps, type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, Icon, ProviderIcon, useToast } from "@getpaseo/plugin/client/ui";
import { HOTSWAP_ICON } from "../shared/brand-icon";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { changesSubscription, clearCooldownRpc, getAgentRouteRpc, getCatalogRpc, getStateRpc } from "../shared/rpc";
import { METADATA_NS, PLUGIN_ID } from "../shared/constants";
import { candidateKey, canonicalModelKey, splitCandidateKey } from "../shared/types";
import { routerSettings } from "../shared/settings";
import { activeModelDisplay, mergeAgentRoute, resolvePillPresentation } from "./pill-presentation";
import { formatCountdown, messages } from "./i18n";

// Isolate cache entries for different hosts sharing one client.
export function routerKey(hostId: string) {
  return [PLUGIN_ID, hostId] as const;
}

export function useRouterState(hostId: string, dashboard = false) {
  const getState = useRpc(getStateRpc);
  const client = useQueryClient();
  const queryKey = [...routerKey(hostId), "state"];
  const state = useQuery({
    queryKey, queryFn: () => getState({}),
    staleTime: 10_000,
    refetchInterval: dashboard ? 15_000 : 60_000,
    throwOnError: false,
  });
  const subscription = useSubscription(changesSubscription, {}, ({ revision }) => {
    if (revision !== state.data?.revision) {
      void client.invalidateQueries({ queryKey });
      void client.invalidateQueries({ queryKey: [...routerKey(hostId), "agent-route"] });
    }
  });
  const [now, setNow] = useState(Date.now);
  const rawCooldowns = Array.isArray(state.data?.cooldowns) ? state.data.cooldowns : [];
  const hasCooldowns = rawCooldowns.length > 0;
  useEffect(() => {
    if (!hasCooldowns) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), dashboard ? 1000 : 15_000);
    return () => clearInterval(timer);
  }, [hasCooldowns, dashboard]);
  const cooldowns = rawCooldowns.filter(entry => Date.parse(entry.expiresAt) > now);
  return { state, cooldowns, now, subscription };
}

export function useCatalog(hostId: string) {
  const getCatalog = useRpc(getCatalogRpc);
  return useQuery({
    queryKey: [...routerKey(hostId), "catalog"],
    queryFn: () => getCatalog({}),
    staleTime: 60_000,
    refetchInterval: 120_000,
    throwOnError: false,
  });
}

function useAgentRoute(agentId: string, hostId: string, dashboard = false) {
  const getAgentRoute = useRpc(getAgentRouteRpc);
  return useQuery({
    queryKey: [...routerKey(hostId), "agent-route", agentId],
    queryFn: () => getAgentRoute({ agentId }),
    enabled: Boolean(agentId),
    staleTime: 15_000,
    refetchInterval: dashboard ? 10_000 : 30_000,
    retry: 1,
    throwOnError: false,
  });
}

function useRoutingInfo(agentId: string, hostId: string, dashboard = false) {
  const liveProvider = useAgent(agentId, agent => agent?.provider ?? null);
  const liveModel = useAgent(agentId, agent => agent?.model ?? null);
  const liveSource = useAgent(agentId, agent => agent?.metadata?.[METADATA_NS + "routedFrom"] ?? null);
  const agentRoute = useAgentRoute(agentId, hostId, dashboard);
  const { provider, model, source } = mergeAgentRoute(
    { provider: liveProvider, model: liveModel, source: liveSource },
    agentRoute.data,
  );
  const { cooldowns, now } = useRouterState(hostId, dashboard);
  const catalog = useCatalog(hostId);
  const providers = Array.isArray(catalog.data?.providers) ? catalog.data.providers : [];
  const routed = Boolean(source);
  const currentKey = provider && model ? candidateKey(provider, model) : "";
  const currentCanonical = provider && model ? canonicalModelKey(providers, provider, model) : "";
  const currentCooldown = provider && model
    ? cooldowns.find(entry =>
      candidateKey(entry.provider, entry.model) === currentKey ||
      canonicalModelKey(providers, entry.provider, entry.model) === currentCanonical
    )
    : undefined;
  return {
    provider,
    model,
    source,
    providers,
    routed,
    currentCooldown,
    isCurrentModelCooling: Boolean(currentCooldown),
    count: cooldowns.length,
    now,
  };
}

function RouterPopover({ agentId, host, theme, layout, close, openScreen }: PluginComposerPillPopoverProps) {
  const { provider, model, source, providers, routed, currentCooldown, count, now } = useRoutingInfo(agentId, host.id, true);
  const { t, locale } = useTranslation(messages);
  const { colors } = theme;
  const cache = useQueryClient();
  const toast = useToast();
  const clearOne = useRpc(clearCooldownRpc);
  const resume = useMutation({
    mutationFn: (key: string) => clearOne({ key }),
    onSuccess: ({ cleared }) => {
      toast.show(t("cooldown.cleared", { count: Number(cleared) }), { variant: "success" });
      void cache.invalidateQueries({ queryKey: [...routerKey(host.id), "state"] });
      close();
    },
    onError: () => toast.error(t("cooldown.clearError")),
  });

  const previous = typeof source === "string" ? splitCandidateKey(source) ?? { model: source } : null;
  const from = previous ? activeModelDisplay({ ...previous, providers }).combined : "";
  const current = activeModelDisplay({ provider, model, providers }).combined;
  const countdown = currentCooldown ? formatCountdown(currentCooldown.expiresAt, now, locale) : "";
  const badgeText = routed
    ? t("pill.switchedAuto")
    : currentCooldown
      ? t(currentCooldown.reason === "manual" ? "cooldown.inlinePaused" : "cooldown.retryIn", { time: countdown })
      : "";
  const badgeColor = routed ? colors.statusSuccess : colors.statusWarning;
  const metaText = currentCooldown
    ? [
      t(`reason.${currentCooldown.reason}`),
      count > 1 ? t("pill.otherWaiting", { other: count - 1 }) : "",
    ].filter(Boolean).join(" · ")
    : count > 0
      ? t("cooldown.count", { count })
      : "";

  return (
    <View style={{ padding: layout.compact ? 14 : 16, gap: 12, width: layout.compact ? "100%" : 340 }}>
      <View style={{
        backgroundColor: colors.surface1, borderRadius: 12, borderWidth: 1,
        borderColor: colors.border, padding: 12, gap: 8,
      }}>
        {!!badgeText && (
          <View style={{
            alignSelf: "flex-start", borderRadius: 999, paddingHorizontal: 9, paddingVertical: 4,
            backgroundColor: colors.surface2, flexDirection: "row", alignItems: "center", gap: 6,
          }}>
            <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: badgeColor }} />
            <Text style={{ fontSize: 12, fontWeight: "600", color: badgeColor }}>{badgeText}</Text>
          </View>
        )}
        {!!current && (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
            {!!provider && typeof ProviderIcon === "function" && (
              <ProviderIcon color={colors.foreground} provider={provider} size={17} />
            )}
            <Text style={{ flexShrink: 1, fontWeight: "600", fontSize: 14, color: colors.foreground }}>
              {routed && from ? `${from} → ${current}` : current}
            </Text>
          </View>
        )}
        {!!metaText && (
          <Text style={{ fontSize: 12, color: colors.foregroundMuted }}>{metaText}</Text>
        )}
      </View>

      <View style={{ flexDirection: "row", gap: 8 }}>
        {currentCooldown && (
          <Pressable accessibilityRole="button" accessibilityLabel={t("cooldown.clear")}
            disabled={resume.isPending} onPress={() => resume.mutate(currentCooldown.key)}
            style={({ pressed }) => ({
              flex: 1, minHeight: 38, borderRadius: 10, borderWidth: 1,
              borderColor: colors.border, backgroundColor: colors.surface1,
              flexDirection: "row", alignItems: "center", justifyContent: "center",
              gap: 6, paddingHorizontal: 12, opacity: resume.isPending ? 0.45 : pressed ? 0.72 : 1,
            })}>
            <Icon name="RotateCcw" size={14} color={colors.foreground} />
            <Text style={{ fontSize: 13, fontWeight: "600", color: colors.foreground }}>
              {t("cooldown.clear")}
            </Text>
          </Pressable>
        )}
        <Pressable accessibilityRole="button" accessibilityLabel={t("pill.openDashboard")}
          onPress={() => { close(); openScreen({ screenId: "status" }); }}
          style={({ pressed }) => ({
            flex: 1, minHeight: 38, borderRadius: 10, backgroundColor: colors.accent,
            flexDirection: "row", alignItems: "center", justifyContent: "center",
            gap: 6, paddingHorizontal: 12, opacity: pressed ? 0.78 : 1,
          })}>
          <Icon name="Activity" size={14} color={colors.accentForeground} />
          <Text style={{ fontSize: 13, fontWeight: "600", color: colors.accentForeground }}>
            {t("pill.openDashboard")}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

export function RouterPill({ agentId, host, openPopover }: PluginComposerPillItemProps) {
  const { provider, model, source, isCurrentModelCooling, providers } = useRoutingInfo(agentId, host.id);
  const settings = useSettings(routerSettings);
  const alwaysShow = settings.status === "ready" ? (settings.values.alwaysShowActiveModel ?? true) : true;
  const { t } = useTranslation(messages);
  const pill = resolvePillPresentation({
    provider, model, source, isCurrentModelCooling, providers, alwaysShow,
    routedLabel: t("pill.routed"), coolingLabel: t("pill.modelCooling"), titleLabel: t("pill.title"),
  });
  if (!pill.visible) return null;
  const icon = pill.iconKind === "routed" ? "Shuffle" : pill.iconKind === "cooling" ? "Clock" : HOTSWAP_ICON;
  return (
    <ComposerPill icon={icon} label={pill.label} title={pill.title} onPress={() => openPopover(RouterPopover)} />
  );
}
