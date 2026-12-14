import { useEffect, useState } from "react";
import { Text, View } from "react-native";
import {
  useAgent, useRpc, useSubscription, useTranslation,
  type PluginComposerPillItemProps, type PluginComposerPillPopoverProps,
} from "@getpaseo/plugin/client";
import { ComposerPill, ProviderIcon, SettingsAction } from "@getpaseo/plugin/client/ui";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { changesSubscription, getCatalogRpc, getStateRpc } from "../shared/rpc";
import { METADATA_NS, PLUGIN_ID } from "../shared/constants";
import { candidateKey, canonicalModelKey, resolveFriendlyDisplay, resolveFriendlyKey } from "../shared/types";
import { messages } from "./i18n";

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
  });
  const subscription = useSubscription(changesSubscription, {}, ({ revision }) => {
    if (revision !== state.data?.revision) {
      void client.invalidateQueries({ queryKey });
    }
  });
  const [now, setNow] = useState(Date.now);
  const hasCooldowns = Boolean(state.data?.cooldowns.length);
  useEffect(() => {
    if (!hasCooldowns) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), dashboard ? 1000 : 15_000);
    return () => clearInterval(timer);
  }, [hasCooldowns, dashboard]);
  const cooldowns = state.data?.cooldowns.filter(entry => Date.parse(entry.expiresAt) > now) ?? [];
  return { state, cooldowns, now, subscription };
}

export function useCatalog(hostId: string) {
  const getCatalog = useRpc(getCatalogRpc);
  return useQuery({
    queryKey: [...routerKey(hostId), "catalog"],
    queryFn: () => getCatalog({}), staleTime: 60_000, refetchInterval: 120_000,
  });
}

function useRoutingInfo(agentId: string, hostId: string) {
  const provider = useAgent(agentId, agent => agent.provider);
  const model = useAgent(agentId, agent => agent.model);
  const source = useAgent(agentId, agent => agent.metadata[METADATA_NS + "routedFrom"]);
  const { cooldowns } = useRouterState(hostId);
  const providers = useCatalog(hostId).data?.providers ?? [];
  const routed = Boolean(source);
  const currentKey = provider && model ? candidateKey(provider, model) : "";
  const currentCanonical = provider && model ? canonicalModelKey(providers, provider, model) : "";
  const isCurrentModelCooling = Boolean(
    provider && model && cooldowns.some(entry =>
      candidateKey(entry.provider, entry.model) === currentKey ||
      canonicalModelKey(providers, entry.provider, entry.model) === currentCanonical
    ),
  );
  return { provider, model, source, providers, routed, isCurrentModelCooling, count: cooldowns.length };
}

function RouterPopover({ agentId, host, theme, layout, close, openScreen }: PluginComposerPillPopoverProps) {
  const { provider, model, source, providers, routed, isCurrentModelCooling, count } = useRoutingInfo(agentId, host.id);
  const { t } = useTranslation(messages);
  const { colors } = theme;
  const from = typeof source === "string" ? resolveFriendlyKey(providers, source) : "";
  const current = provider && model ? resolveFriendlyDisplay(providers, provider, model).combined : provider ?? model;
  return (
    <View style={{ padding: layout.compact ? 12 : 16, gap: 8, maxWidth: 360 }}>
      <Text style={{ color: colors.foreground, fontWeight: "600" }}>
        {routed ? t("pill.routed") : isCurrentModelCooling ? t("pill.modelCooling") : t("pill.title")}
      </Text>
      {!!current && (
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          {!!provider && <ProviderIcon color={colors.foreground} provider={provider} size={15} />}
          <Text style={{ flexShrink: 1, color: colors.foreground }}>{from ? from + " → " : ""}{current}</Text>
        </View>
      )}
      <Text style={{ color: colors.foregroundMuted }}>{t("cooldown.count", { count })}</Text>
      <SettingsAction label={t("pill.model")} actionLabel={t("screen.status")}
        onPress={() => { close(); openScreen({ screenId: "status" }); }} />
    </View>
  );
}

export function RouterPill({ agentId, host, openPopover }: PluginComposerPillItemProps) {
  const { source, isCurrentModelCooling } = useRoutingInfo(agentId, host.id);
  const { t } = useTranslation(messages);
  if (!source && !isCurrentModelCooling) return null;
  return (
    <ComposerPill icon={source ? "Shuffle" : "Clock"}
      label={source ? t("pill.routed") : t("pill.modelCooling")}
      title={t("pill.title")} onPress={() => openPopover(RouterPopover)} />
  );
}
