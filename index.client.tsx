import { Text } from "react-native";
import { useSettings, useTranslation, type PluginClientContext, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { HOTSWAP_ICON } from "./shared/brand-icon";
import { createHandoffFollower } from "./client/agent-navigation";
import { RouterPill, useCatalog, useRouterState } from "./client/RouterPill";
import { RouterSettingsScreen } from "./client/SettingsScreen";
import { RouterStatusScreen } from "./client/StatusScreen";
import { TimelineNotice } from "./client/TimelineNotice";
import { messages } from "./client/i18n";
import { TIMELINE_NOTICE_KIND } from "./shared/constants";
import { changesSubscription } from "./shared/rpc";
import { routerSettings } from "./shared/settings";
import { candidateKey, canonicalModelKey, TimelineNoticeDataSchema } from "./shared/types";

function HotSwapSidebar({ host, theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const { state, cooldowns } = useRouterState(host.id);
  const settings = useSettings(routerSettings);
  const providers = useCatalog(host.id).data?.providers ?? [];
  const { t } = useTranslation(messages);
  const { colors } = theme;
  const data = state.data;
  const tiers = settings.status === "ready" ? settings.values.tiers : [];
  const hasExhaustedTier = Boolean(
    data?.enabled && tiers.some(tier => {
      if (!tier.candidates.some(candidate => candidate.enabled)) return false;
      const health = data.tierHealth[tier.id] ?? [];
      return !tier.candidates.some((candidate, index) => {
        if (!candidate.enabled) return false;
        const key = candidateKey(candidate.provider, candidate.model);
        const status = health[index]?.key === key ? health[index] : health.find(h => h.key === key);
        const canonical = canonicalModelKey(providers, candidate.provider, candidate.model);
        const cooling = cooldowns.some(entry =>
          entry.key === key || canonicalModelKey(providers, entry.provider, entry.model) === canonical,
        );
        return !cooling && (!status || status.status === "healthy");
      });
    }),
  );
  return (
    <SidebarRow label={t("sidebar.label")} icon={HOTSWAP_ICON} active={currentScreen?.screenId === "status"}
      onPress={() => openScreen({ screenId: "status" })}
      trailing={hasExhaustedTier ? (
        <Text accessibilityLabel={t("tier.noAvailable")}
          style={{
            backgroundColor: colors.surface2, color: colors.statusDanger, borderRadius: 10,
            fontSize: 12, fontWeight: "700", paddingHorizontal: 7, paddingVertical: 2,
          }}>
          !
        </Text>
      ) : null} />
  );
}

export default function contribute(client: PluginClientContext) {
  const workspaceLayout = typeof client.workspaceLayout === "function"
    ? (workspaceId: string) => client.workspaceLayout(workspaceId)
    : undefined;
  const follower = createHandoffFollower(workspaceLayout);
  const handoffSubscription = typeof client.subscribe === "function"
    ? client.subscribe(changesSubscription, {}, event => {
      if (event.handoff) follower.handleHandoff(event.handoff);
    })
    : null;
  void handoffSubscription?.ready.catch(() => undefined);
  const removers = [
    client.addSettingsScreen({
      id: "router", title: messages.message("settings.title"), icon: HOTSWAP_ICON,
      Component: props => <RouterSettingsScreen {...props} openScreen={input => client.openScreen(input)} />,
    }),
    client.addScreen({
      id: "status", title: messages.message("screen.title"),
      Component: props => (
        <RouterStatusScreen {...props}
          openSettings={typeof client.openSettings === "function" ? id => client.openSettings(id) : undefined} />
      ),
    }),
    client.addSidebarHeaderItem({
      id: "model-router", title: messages.message("sidebar.label"), Component: HotSwapSidebar,
    }),
    client.addCommandCenterItem({
      id: "open-model-router", context: "global", title: messages.message("command.openStatus"), icon: HOTSWAP_ICON,
      keywords: ["HotSwap", "라우터", "모델", "쿨다운", "failover"],
      onSelect: context => context.openScreen({ screenId: "status" }),
    }),
    client.addComposerPillItem({
      id: "router-status", title: messages.message("pill.title"),
      Component: props => <RouterPill {...props} trackVisibleAgent={follower.trackVisibleAgent} />,
    }),
    client.addTimelineRenderer({
      kind: TIMELINE_NOTICE_KIND, version: 1, schema: TimelineNoticeDataSchema,
      Component: props => (
        <TimelineNotice {...props} openScreen={input => client.openScreen(input)} workspaceLayout={workspaceLayout} />
      ),
    }),
  ];
  return async () => {
    await handoffSubscription?.release().catch(() => undefined);
    follower.dispose();
    await Promise.all(removers.map(async remove => remove()));
  };
}
