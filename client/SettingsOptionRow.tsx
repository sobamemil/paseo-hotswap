import { useState, type ComponentProps } from "react";
import { Pressable, Text, View } from "react-native";
import { useTranslation, type PluginSurfaceProps } from "@getpaseo/plugin/client";
import { Icon } from "@getpaseo/plugin/client/ui";
import { messages } from "./i18n";

type Colors = PluginSurfaceProps["theme"]["colors"];

export function InfoTipButton({ colors, label, open, onPress }: {
  colors: Colors; label: string; open: boolean; onPress(): void;
}) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={label} accessibilityState={{ expanded: open }}
      hitSlop={8} onPress={onPress} style={({ pressed }) => ({
        flexShrink: 0, width: 24, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center",
        backgroundColor: open ? colors.surface2 : "transparent", opacity: pressed ? 0.65 : 1,
      })}>
      <Text style={{ fontSize: 13, fontWeight: "600", color: open ? colors.foreground : colors.foregroundMuted }}>
        ⓘ
      </Text>
    </Pressable>
  );
}

export function CompactSwitch({ colors, label, checked, disabled, onChange }: {
  colors: Colors; label: string; checked: boolean; disabled: boolean; onChange(checked: boolean): void;
}) {
  return (
    <Pressable accessibilityRole="switch" accessibilityLabel={label}
      accessibilityState={{ checked, disabled }} disabled={disabled} hitSlop={6}
      onPress={() => onChange(!checked)} style={({ pressed }) => ({
        flexShrink: 0, width: 34, height: 20, borderRadius: 10, borderWidth: 1, paddingHorizontal: 2,
        borderColor: checked ? colors.accent : colors.border,
        backgroundColor: checked ? colors.accent : colors.surface2,
        alignItems: checked ? "flex-end" : "flex-start", justifyContent: "center",
        opacity: disabled ? 0.45 : pressed ? 0.72 : 1,
      })}>
      <View style={{
        width: 14, height: 14, borderRadius: 7,
        backgroundColor: checked ? colors.accentForeground : colors.foregroundMuted,
      }} />
    </Pressable>
  );
}

export function OptionSwitchRow({ colors, label, help, value, disabled, onValueChange }: {
  colors: Colors; label: string; help: string; value: boolean; disabled: boolean; onValueChange(value: boolean): void;
}) {
  const { t } = useTranslation(messages);
  const [open, setOpen] = useState(false);
  return (
    <View style={{ paddingHorizontal: 14, paddingVertical: 10, gap: 6 }}>
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: 10 }}>
        <View style={{ flexDirection: "row", alignItems: "center", flexShrink: 1, minWidth: 0, gap: 4 }}>
          <Text style={{ flexShrink: 1, fontSize: 14, fontWeight: "600", color: colors.foreground }}>{label}</Text>
          <InfoTipButton colors={colors} label={t("common.aboutOption", { label })} open={open}
            onPress={() => setOpen(current => !current)} />
        </View>
        <CompactSwitch colors={colors} label={label} checked={value} disabled={disabled} onChange={onValueChange} />
      </View>
      {open && (
        <View style={{
          paddingHorizontal: 10, paddingVertical: 7, borderRadius: 8, backgroundColor: colors.surface2,
        }}>
          <Text style={{ fontSize: 12, lineHeight: 17, color: colors.foregroundMuted }}>
            {help}
          </Text>
        </View>
      )}
    </View>
  );
}

export function SettingsPillButton({ colors, title, icon, tone = "ghost", disabled, expanded, onPress }: {
  colors: Colors; title: string; icon: NonNullable<ComponentProps<typeof Icon>["name"]>;
  tone?: "primary" | "secondary" | "ghost" | "accent"; disabled?: boolean; expanded?: boolean; onPress(): void;
}) {
  const color = tone === "primary" ? colors.accentForeground
    : tone === "accent" ? colors.accent : tone === "secondary" ? colors.foreground : colors.foregroundMuted;
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={title}
      accessibilityState={{ disabled, expanded }} disabled={disabled} onPress={onPress}
      style={({ pressed }) => ({
        minHeight: 34, paddingHorizontal: 9, borderRadius: 17,
        backgroundColor: tone === "primary" ? colors.accent : tone === "secondary" ? colors.surface2 : "transparent",
        flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "100%",
        opacity: disabled ? 0.45 : pressed ? 0.72 : 1,
      })}>
      <Icon name={icon} color={color} size={14} />
      <Text style={{ color, fontSize: 12, fontWeight: "600", flexShrink: 1 }}>{title}</Text>
    </Pressable>
  );
}
