import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";
import {
  CatalogProviderSchema,
  LimitReasonSchema,
  ModelTierSchema,
  RouterStateSnapshotSchema,
  TestRouteResultSchema,
} from "./types";

export const getStateRpc = defineRpc({
  name: "router.get_state",
  input: z.object({ refreshHealth: z.boolean().optional() }),
  output: RouterStateSnapshotSchema,
});

export const getCatalogRpc = defineRpc({
  name: "router.get_catalog",
  input: z.object({ refresh: z.boolean().optional() }),
  output: z.object({
    providers: z.array(CatalogProviderSchema),
    fetchedAt: z.string(),
  }),
});

export const getAgentRouteRpc = defineRpc({
  name: "router.get_agent_route",
  input: z.object({ agentId: z.string().min(1) }),
  output: z.object({
    provider: z.string().nullable(),
    model: z.string().nullable(),
    routedFrom: z.string().nullable(),
    status: z.string().nullable().default(null),
  }),
});

export const SuggestionPresetSchema = z.enum(["tier", "role"]);
export type SuggestionPreset = z.infer<typeof SuggestionPresetSchema>;

export const suggestTiersRpc = defineRpc({
  name: "router.suggest_tiers",
  input: z.object({
    refresh: z.boolean().optional(),
    preset: SuggestionPresetSchema.optional(),
  }),
  output: z.object({
    tiers: z.array(ModelTierSchema),
    detectedModels: z.number().int().min(0),
  }),
});

export const clearCooldownRpc = defineRpc({
  name: "router.clear_cooldown",
  input: z.object({ key: z.string().min(1) }),
  output: z.object({ cleared: z.boolean() }),
});

export const UsageRefreshOutcomeSchema = z.enum([
  "available", "exhausted", "recovered", "still_cooldown", "unverified", "skipped",
]);

export const refreshUsageRpc = defineRpc({
  name: "router.refresh_usage",
  input: z.object({ tierId: z.string().min(1).optional(), key: z.string().min(1).optional() }),
  output: z.object({
    checked: z.number().int().min(0),
    recovered: z.number().int().min(0),
    stillCoolingDown: z.number().int().min(0),
    unverified: z.number().int().min(0),
    results: z.array(z.object({
      tierId: z.string(),
      key: z.string(),
      outcome: UsageRefreshOutcomeSchema,
      remainingPct: z.number().nullable(),
    })),
  }),
});

export const clearAllCooldownsRpc = defineRpc({
  name: "router.clear_all_cooldowns",
  input: z.object({}),
  output: z.object({ clearedCount: z.number().int().min(0) }),
});

export const setManualCooldownRpc = defineRpc({
  name: "router.set_manual_cooldown",
  input: z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    durationMinutes: z.number().int().min(1).max(43200),
    reason: LimitReasonSchema.default("manual"),
    detail: z.string().max(240).default("Manual cooldown from UI"),
  }),
  output: z.object({ key: z.string(), expiresAt: z.string() }),
});

export const testRouteRpc = defineRpc({
  name: "router.test_route",
  input: z.object({
    provider: z.string().min(1),
    model: z.string().min(1),
    modeId: z.string().optional(),
    thinkingOptionId: z.string().optional(),
    tierId: z.string().min(1).optional(),
  }),
  output: TestRouteResultSchema,
});

export const HandoffSignalSchema = z.object({
  kind: z.enum(["midflight_handoff", "priority_failback"]),
  sourceAgentId: z.string().min(1),
  replacementAgentId: z.string().min(1),
  workspaceId: z.string().nullable(),
  autoResumed: z.boolean().optional(),
});
export type HandoffSignal = z.infer<typeof HandoffSignalSchema>;

export const changesSubscription = defineSubscription({
  name: "router.changes",
  input: z.object({}),
  event: z.object({
    revision: z.number().int(),
    handoff: HandoffSignalSchema.optional(),
  }),
});
