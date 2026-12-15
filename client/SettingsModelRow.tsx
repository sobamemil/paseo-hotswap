import { Pressable, Text, View } from "react-native";
import { useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon, ProviderIcon } from "@getpaseo/plugin/client/ui";
import { resolveFriendlyDisplay, type CandidateHealth, type CatalogProvider, type RouteCandidate } from "../shared/types";
import { CompactSwitch } from "./SettingsOptionRow";
import { HealthLabel } from "./StatusScreen";
import { messages } from "./i18n";

type Colors = PluginSurfaceProps["theme"]["colors"];

function GhostIconButton({ icon, colors, title, size, disabled, onPress }: {
  icon: "ArrowUp" | "ArrowDown" | "Pencil" | "X"; colors: Colors; title: string; size: number;
  disabled: boolean; onPress(): void;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title} accessibilityState={{ disabled }}
      disabled={disabled} onPress={onPress} hitSlop={6} style={({ pressed }) => ({
        width: size, height: size, borderRadius: 8, alignItems: "center", justifyContent: "center",
        backgroundColor: pressed ? colors.surface2 : "transparent",
        opacity: disabled ? 0.35 : pressed ? 0.75 : 1,
      })}>
      <Icon name={icon} size={14}
        color={icon === "X" && !disabled ? colors.statusDanger : colors.foregroundMuted} />
    </Pressable>
  );
}

export function SettingsModelRow({
  candidate, index, count, colors, providers, health, compact, disabled, onMove, onEdit, onToggle, onRemove,
}: {
  candidate: RouteCandidate; index: number; count: number; colors: Colors;
  providers: readonly CatalogProvider[]; health?: CandidateHealth; compact: boolean; disabled: boolean;
  onMove(delta: -1 | 1): void; onEdit(): void; onToggle(enabled: boolean): void; onRemove(): void;
}) {
  const { t } = useTranslation(messages);
  const { provider, model, modeId, thinkingOptionId } = candidate;
  const display = resolveFriendlyDisplay(providers, provider, model);
  const providerInfo = providers.find(item => item.id === provider);
  const modelInfo = providerInfo?.models.find(item => item.id === model || item.aliases.includes(model));
  const metadata = [
    display.providerLabel,
    modeId && (providerInfo?.modes.find(mode => mode.id === modeId)?.label || t("model.mode")),
    thinkingOptionId && (modelInfo?.thinkingOptions.find(option => option.id === thinkingOptionId)?.label || t("model.thinking")),
    candidate.healthCheckUrl && t("model.probe"),
  ].filter(Boolean).join(" · ");
  const size = compact ? 32 : 28;
  const controls = (
    <View style={{
      flexShrink: 0, flexDirection: "row", alignItems: "center",
      justifyContent: compact ? "flex-end" : "flex-start",
      gap: compact ? 6 : 4, paddingTop: compact ? 2 : 0,
    }}>
      <GhostIconButton colors={colors} size={size} icon="ArrowUp" title={t("model.up")}
        disabled={disabled || index === 0} onPress={() => onMove(-1)} />
      <GhostIconButton colors={colors} size={size} icon="ArrowDown" title={t("model.down")}
        disabled={disabled || index === count - 1} onPress={() => onMove(1)} />
      <GhostIconButton colors={colors} size={size} icon="Pencil" title={t("common.edit")}
        disabled={disabled} onPress={onEdit} />
      <CompactSwitch colors={colors} label={t("model.enabled")} checked={candidate.enabled}
        disabled={disabled} onChange={onToggle} />
      <GhostIconButton colors={colors} size={size} icon="X" title={t("model.remove")}
        disabled={disabled} onPress={onRemove} />
    </View>
  );
  return (
    <View style={{
      paddingHorizontal: compact ? 12 : 14, paddingVertical: compact ? 10 : 10, gap: compact ? 6 : 4,
      borderTopWidth: index > 0 ? 1 : 0, borderTopColor: colors.border,
    }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: compact ? 6 : 10 }}>
        <View style={{ flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: compact ? 6 : 8 }}>
          <View style={{
            flexShrink: 0, width: 22, height: 22, borderRadius: 11, alignItems: "center",
            justifyContent: "center", backgroundColor: colors.surface2,
          }}>
            <Text style={{ fontSize: 11, fontWeight: "700", color: colors.foregroundMuted }}>{index + 1}</Text>
          </View>
          <View style={{ flexShrink: 0, width: 16, alignItems: "center" }}>
            <ProviderIcon color={colors.foreground} provider={provider} size={16} />
          </View>
          <Text numberOfLines={2} style={{
            flex: 1, minWidth: 0, fontSize: 14, fontWeight: "600",
            color: candidate.enabled ? colors.foreground : colors.foregroundMuted,
          }}>
            {candidate.label || display.modelLabel || model}
          </Text>
        </View>
        {!compact && controls}
      </View>
      <View style={{
        paddingLeft: compact ? 0 : 30, flexDirection: "row", alignItems: "center",
        justifyContent: "space-between", flexWrap: "wrap", rowGap: 4, columnGap: 10,
      }}>
        <Text style={{ fontSize: 12, flexShrink: 1, color: colors.foregroundMuted }}>{metadata}</Text>
        <HealthLabel colors={colors} health={health} disabled={!candidate.enabled} compact={compact} />
      </View>
      {compact && controls}
    </View>
  );
}
