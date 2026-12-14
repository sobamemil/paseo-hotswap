import { Text } from "react-native";
import { useTranslation, type PluginClientContext, type PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { RouterPill, useRouterState } from "./client/RouterPill";
import { RouterSettingsScreen } from "./client/SettingsScreen";
import { RouterStatusScreen } from "./client/StatusScreen";
import { TimelineNotice } from "./client/TimelineNotice";
import { messages } from "./client/i18n";
import { TIMELINE_NOTICE_KIND } from "./shared/constants";
import { TimelineNoticeDataSchema } from "./shared/types";

function HotSwapSidebar({ host, theme, currentScreen, openScreen }: PluginSidebarItemProps) {
  const { cooldowns } = useRouterState(host.id);
  const { t } = useTranslation(messages);
  const { colors } = theme;
  return (
    <SidebarRow label={t("sidebar.label")} icon="Shuffle" active={currentScreen?.screenId === "status"}
      onPress={() => openScreen({ screenId: "status" })}
      trailing={cooldowns.length ? (
        <Text accessibilityLabel={t("cooldown.count", { count: cooldowns.length })}
          style={{ backgroundColor: colors.surface2, color: colors.statusWarning, borderRadius: 10,
            fontSize: 12, fontWeight: "700", paddingHorizontal: 7, paddingVertical: 2 }}>
          {cooldowns.length}
        </Text>
      ) : null} />
  );
}

export default function contribute(client: PluginClientContext) {
  const removers = [
    client.addSettingsScreen({
      id: "router", title: messages.message("settings.title"), icon: "Shuffle",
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
      id: "open-model-router", context: "global", title: messages.message("command.openStatus"), icon: "Shuffle",
      keywords: ["HotSwap", "라우터", "모델", "쿨다운", "failover"],
      onSelect: context => context.openScreen({ screenId: "status" }),
    }),
    client.addComposerPillItem({ id: "router-status", title: messages.message("pill.title"), Component: RouterPill }),
    client.addTimelineRenderer({
      kind: TIMELINE_NOTICE_KIND, version: 1, schema: TimelineNoticeDataSchema,
      Component: props => <TimelineNotice {...props} openScreen={input => client.openScreen(input)} />,
    }),
  ];
  return async () => {
    await Promise.all(removers.map(async remove => remove()));
  };
}
