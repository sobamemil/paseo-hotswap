import { z } from "zod";
import { isLoopbackHttpUrl } from "./constants";

const LoopbackUrlSchema = z.preprocess(
  value => (typeof value === "string" && !value.trim() ? undefined : value),
  z.string().trim().refine(isLoopbackHttpUrl, {
    message: "Local health check URL must use http://127.0.0.1, http://localhost, or http://[::1]",
  }).optional(),
);

export const RouteCandidateSchema = z.object({
  id: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  modeId: z.string().min(1).optional(),
  thinkingOptionId: z.string().min(1).optional(),
  enabled: z.boolean().default(true),
  label: z.string().optional(),
  /** Optional local loopback HTTP endpoint checked before routing (e.g. http://127.0.0.1:11434/api/tags). */
  healthCheckUrl: LoopbackUrlSchema,
});

export type RouteCandidate = z.infer<typeof RouteCandidateSchema>;

export const OnAllExhaustedSchema = z.enum(["keep_original", "fallback_tier", "refuse"]);
export type OnAllExhausted = z.infer<typeof OnAllExhaustedSchema>;

export const ModelTierSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  description: z.string().optional(),
  candidates: z.array(RouteCandidateSchema).default([]),
  onAllExhausted: OnAllExhaustedSchema.default("keep_original"),
  fallbackTierId: z.string().min(1).nullable().default(null),
  /** When true, never falls back to another tier (strict local-only privacy boundary). */
  localOnly: z.boolean().default(false),
});

export type ModelTier = z.infer<typeof ModelTierSchema>;

export const LimitReasonSchema = z.enum([
  "monthly_allowance",
  "weekly_limit",
  "quota_exhausted",
  "rate_limit",
  "spend_cap",
  "provider_overload",
  "provider_unreachable",
  "manual",
]);

export type LimitReason = z.infer<typeof LimitReasonSchema>;

export const CooldownEntrySchema = z.object({
  key: z.string().min(1),
  provider: z.string().min(1),
  model: z.string().min(1),
  reason: LimitReasonSchema,
  detail: z.string().default(""),
  createdAt: z.string(),
  expiresAt: z.string(),
  resetKnown: z.boolean().default(false),
});

export type CooldownEntry = z.infer<typeof CooldownEntrySchema>;

// Keep the on-disk history readable by v0.2.3. New event kinds use a separate array.
export const LegacyRoutingEventKindSchema = z.enum([
  "preflight_reroute",
  "preflight_exhausted",
  "cooldown_recorded",
  "midflight_handoff",
  "midflight_skipped",
  "handoff_relayed",
  "cooldown_cleared",
]);

export const RoutingEventKindSchema = z.enum([
  ...LegacyRoutingEventKindSchema.options,
  "preflight_refused",
  "midflight_exhausted",
  "quota_recovered",
  "priority_failback",
]);

export type RoutingEventKind = z.infer<typeof RoutingEventKindSchema>;

export const RoutingEventSchema = z.object({
  id: z.string().min(1),
  at: z.string(),
  kind: RoutingEventKindSchema,
  tierId: z.string().nullable().default(null),
  fromKey: z.string().nullable().default(null),
  toKey: z.string().nullable().default(null),
  agentId: z.string().nullable().default(null),
  replacementAgentId: z.string().nullable().default(null),
  reason: z.string().default(""),
});

export type RoutingEvent = z.infer<typeof RoutingEventSchema>;

export const CandidateHealthStatusSchema = z.enum([
  "healthy",
  "cooldown",
  "usage_exhausted",
  "provider_unavailable",
  "probe_offline",
  "disabled",
]);

export type CandidateHealthStatus = z.infer<typeof CandidateHealthStatusSchema>;

export const UsageWindowKindSchema = z.enum(["5h", "daily", "weekly", "monthly", "other"]);
export type UsageWindowKind = z.infer<typeof UsageWindowKindSchema>;

export const UsageWindowSnapshotSchema = z.object({
  id: z.string(),
  kind: UsageWindowKindSchema,
  shortLabel: z.string(),
  remainingPct: z.number(),
  resetsAt: z.string().nullable().default(null),
  exhausted: z.boolean(),
});

export type UsageWindowSnapshot = z.infer<typeof UsageWindowSnapshotSchema>;

export const CandidateHealthSchema = z.object({
  key: z.string(),
  provider: z.string(),
  model: z.string(),
  status: CandidateHealthStatusSchema,
  detail: z.string(),
  remainingPct: z.number().nullable().default(null),
  usageWindows: z.array(UsageWindowSnapshotSchema).optional(),
  cooldownExpiresAt: z.string().nullable().default(null),
});

export type CandidateHealth = z.infer<typeof CandidateHealthSchema>;

export const CatalogThinkingOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  isDefault: z.boolean().optional(),
});

export const CatalogModelSchema = z.object({
  id: z.string(),
  label: z.string(),
  tags: z.array(z.string()).optional(),
  aliases: z.array(z.string()).default([]),
  thinkingOptions: z.array(CatalogThinkingOptionSchema).default([]),
});

export const CatalogModeSchema = z.object({
  id: z.string(),
  label: z.string(),
  permissionTier: z.string().optional(),
  isUnattended: z.boolean().optional(),
});

export const CatalogProviderSchema = z.object({
  id: z.string(),
  label: z.string(),
  status: z.enum(["available", "unavailable", "unknown"]),
  models: z.array(CatalogModelSchema).default([]),
  modes: z.array(CatalogModeSchema).default([]),
});

export type CatalogProvider = z.infer<typeof CatalogProviderSchema>;
export type CatalogModel = z.infer<typeof CatalogModelSchema>;
export type CatalogMode = z.infer<typeof CatalogModeSchema>;

export const RouterStateSnapshotSchema = z.object({
  enabled: z.boolean(),
  revision: z.number(),
  cooldowns: z.array(CooldownEntrySchema),
  history: z.array(RoutingEventSchema),
  tierHealth: z.record(z.string(), z.array(CandidateHealthSchema)),
  generatedAt: z.string(),
});

export type RouterStateSnapshot = z.infer<typeof RouterStateSnapshotSchema>;

export const TestRouteResultSchema = z.object({
  action: z.enum(["keep", "reroute", "exhausted", "unmatched"]),
  tierId: z.string().nullable(),
  tierName: z.string().nullable(),
  requestedKey: z.string(),
  selectedProvider: z.string(),
  selectedModel: z.string(),
  selectedModeId: z.string().nullable(),
  selectedThinkingOptionId: z.string().nullable(),
  reason: z.string(),
  checked: z.array(CandidateHealthSchema),
});

export type TestRouteResult = z.infer<typeof TestRouteResultSchema>;

export const TimelineNoticeDataSchema = z.object({
  kind: z.enum(["preflight_reroute", "midflight_handoff", "midflight_exhausted", "priority_failback", "quota_recovered", "exhausted"]),
  fromKey: z.string(),
  toKey: z.string().nullable(),
  tierName: z.string().nullable(),
  reason: z.string(),
  replacementAgentId: z.string().nullable().default(null),
  at: z.string(),
});

export type TimelineNoticeData = z.infer<typeof TimelineNoticeDataSchema>;

/** Canonical key combining provider and model (`provider::model`, safe when model contains `/`). */
export function candidateKey(provider: string, model: string): string {
  return `${provider.trim()}::${model.trim()}`;
}

export function splitCandidateKey(key: string): { provider: string; model: string } | null {
  const index = key.indexOf("::");
  if (index <= 0 || index + 2 >= key.length) return null;
  return { provider: key.slice(0, index), model: key.slice(index + 2) };
}

export function formatCandidateDisplay(provider: string, model: string): string {
  return `${provider} / ${model}`;
}

export function resolveFriendlyDisplay(
  providers: readonly CatalogProvider[],
  providerId: string,
  modelId: string,
): { providerLabel: string; modelLabel: string; combined: string } {
  const provider = providers.find(p => p.id.toLowerCase() === providerId.toLowerCase());
  const model = provider?.models.find(
    m => m.id.toLowerCase() === modelId.toLowerCase() || m.aliases.some(a => a.toLowerCase() === modelId.toLowerCase()),
  );
  const providerLabel = provider?.label || providerId;
  const modelLabel = model?.label || modelId;
  return { providerLabel, modelLabel, combined: `${providerLabel} · ${modelLabel}` };
}

export function resolveFriendlyKey(providers: readonly CatalogProvider[], key: string): string {
  const parsed = splitCandidateKey(key);
  if (!parsed) return key.replace("::", " · ");
  return resolveFriendlyDisplay(providers, parsed.provider, parsed.model).combined;
}

export function canonicalModelKey(providers: readonly CatalogProvider[], provider: string, model: string): string {
  const id = provider.trim().toLowerCase();
  const name = model.trim().toLowerCase();
  const models = providers.find(entry => entry.id.trim().toLowerCase() === id)?.models;
  const resolved = models?.find(entry => entry.id.trim().toLowerCase() === name)
    ?? models?.find(entry => entry.aliases.some(alias => alias.trim().toLowerCase() === name));
  return candidateKey(id, resolved?.id.trim().toLowerCase() ?? name);
}
