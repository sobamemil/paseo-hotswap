import { Pressable, Text, View } from "react-native";
import { useTranslation, type PluginHostProps, type PluginOpenScreenInput, type PluginTimelineItemProps } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { resolveFriendlyKey, splitCandidateKey, type CatalogProvider, type TimelineNoticeData } from "../shared/types";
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

type NoticeProps = PluginTimelineItemProps<TimelineNoticeData> & { openScreen(input: PluginOpenScreenInput): void };

export function TimelineNotice({ theme, layout, host, item, openScreen }: NoticeProps) {
  const { t } = useTranslation(messages);
  const providers = useCatalog(host.id).data?.providers ?? [];
  const { colors } = theme;
  const { kind, fromKey, toKey, tierName, reason, replacementAgentId } = item.data;
  const exhausted = kind === "exhausted" || kind === "midflight_exhausted";
  return (
    <View style={{
      backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.border,
      borderRadius: 12, padding: layout.compact ? 10 : 14, gap: 8,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Icon name={exhausted ? "ShieldAlert" : "Shuffle"} size={16}
          color={exhausted ? colors.statusWarning : colors.accent} />
        <Text style={{ flexShrink: 1, fontWeight: "600", color: colors.foreground }}>
          {t(`timeline.${kind}`)}{tierName ? " · " + tierName : ""}
        </Text>
      </View>
      <RouteLine from={fromKey} to={toKey} providers={providers} colors={colors} compact={layout.compact} />
      {!!reason && <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{friendlyReason(reason, t)}</Text>}
      {Boolean(replacementAgentId) && (
        <Pressable accessibilityRole="button" onPress={() => openScreen({
          screenId: "status", params: replacementAgentId ? { agentId: replacementAgentId } : undefined,
        })} style={({ pressed }) => ({
          alignSelf: "flex-start", backgroundColor: colors.accent, opacity: pressed ? 0.7 : 1,
          paddingHorizontal: 12, minHeight: 40, flexDirection: "row", alignItems: "center", gap: 8, borderRadius: 9,
        })}>
          <Icon name="ArrowUpRight" size={15} color={colors.accentForeground} />
          <Text style={{ color: colors.accentForeground, fontWeight: "600" }}>{t("timeline.open")}</Text>
        </Pressable>
      )}
    </View>
  );
}
