import { Pressable, Text, View } from "react-native";
import {
  openExternalUrl, useAgent, useTranslation,
  type PluginHostProps, type PluginOpenScreenInput, type PluginTimelineItemProps, type PluginWorkspaceLayout,
} from "@getpaseo/plugin/client";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { resolveFriendlyKey, splitCandidateKey, type CatalogProvider, type TimelineNoticeData } from "../shared/types";
import { openAgentDirect } from "./agent-navigation";
import { useCatalog } from "./RouterPill";
import { friendlyReason, messages } from "./i18n";

export function RouteLine({ from, to, providers, colors, compact }: {
  from: string | null; to: string | null; providers: CatalogProvider[];
  colors: PluginHostProps["theme"]["colors"]; compact: boolean;
}) {
  const keys = from === to ? [from] : [from, to];
  const activeKeys = keys.filter((key): key is string => Boolean(key));
  if (!activeKeys.length) return null;
  return (
    <View style={{ flexDirection: compact ? "column" : "row", flexWrap: "wrap", gap: 8 }}>
      {activeKeys.map((key, index) => {
        const provider = splitCandidateKey(key)?.provider;
        return (
          <View key={key} style={{ flexDirection: "row", alignItems: "center", gap: 6, flexShrink: 1 }}>
            {index > 0 && <Icon name={compact ? "CornerDownRight" : "ArrowRight"} color={colors.foregroundMuted} size={14} />}
            {!!provider && <ProviderIcon color={colors.foreground} provider={provider} size={16} />}
            <Text selectable style={{ color: colors.foreground, flexShrink: 1 }}>{resolveFriendlyKey(providers, key)}</Text>
          </View>
        );
      })}
    </View>
  );
}

type NoticeProps = PluginTimelineItemProps<TimelineNoticeData> & {
  openScreen(input: PluginOpenScreenInput): void;
  workspaceLayout?: (workspaceId: string) => PluginWorkspaceLayout;
};

export function TimelineNotice({ agentId, theme, layout, host, item, openScreen, workspaceLayout }: NoticeProps) {
  const { t } = useTranslation(messages);
  const providers = useCatalog(host.id).data?.providers ?? [];
  const sourceWorkspaceId = useAgent(agentId, agent => agent?.workspaceId ?? null);
  const { colors } = theme;
  const { kind, fromKey, toKey, tierName, reason, replacementAgentId } = item.data;
  const exhausted = kind === "exhausted" || kind === "midflight_exhausted";
  const recovery = kind === "priority_failback" || kind === "quota_recovered";
  const route = (fromKey === toKey ? [fromKey] : [fromKey, toKey])
    .filter((key): key is string => Boolean(key))
    .map(key => resolveFriendlyKey(providers, key))
    .join(" → ");
  const detail = reason.trim();
  return (
    <View style={{ paddingVertical: 6, gap: 4 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <Icon name={exhausted ? "ShieldAlert" : "ArrowLeftRight"} size={13}
          color={exhausted ? colors.statusWarning : recovery ? colors.accent : colors.foregroundMuted} />
        <Text numberOfLines={layout.compact ? undefined : 1}
          style={{ flexShrink: 1, minWidth: 0, color: colors.foregroundMuted, fontSize: 12.5 }}>
          {!!tierName && <Text style={{ fontWeight: "600" }}>{`[${tierName}] `}</Text>}
          {t(`timeline.${kind}`)}
          {!!route && <>: <Text style={{ color: colors.foreground, fontWeight: "500" }}>{route}</Text></>}
        </Text>
        <View style={{ flex: 1, minWidth: 16, height: 1, backgroundColor: colors.border, opacity: 0.7 }} />
        {!!replacementAgentId && (
          <Pressable accessibilityRole="button" accessibilityLabel={t("timeline.open")} hitSlop={8}
            onPress={() => {
              void openAgentDirect({
                hostId: host.id,
                agentId: replacementAgentId,
                workspaceId: sourceWorkspaceId,
                openExternalUrl,
                workspaceLayout,
                openScreen,
              });
            }}
            style={({ pressed }) => ({
              flexDirection: "row", alignItems: "center", gap: 4, opacity: pressed ? 0.7 : 1,
              paddingHorizontal: 9, paddingVertical: 3, borderRadius: 999,
              backgroundColor: colors.surface2, borderWidth: 1, borderColor: colors.border,
            })}>
            <Icon name="ArrowUpRight" size={12} color={colors.foreground} />
            <Text style={{ color: colors.foreground, fontSize: 11.5, fontWeight: "600" }}>{t("timeline.open")}</Text>
          </Pressable>
        )}
      </View>
      {!!detail && (
        <Text numberOfLines={2} style={{ paddingLeft: 19, color: colors.foregroundMuted, fontSize: 11.5 }}>
          {friendlyReason(detail, t)}
        </Text>
      )}
    </View>
  );
}
