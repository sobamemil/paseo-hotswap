import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import { ModelTierSchema, type ModelTier } from "./types";

/** Start clean with no hardcoded personal models. Users auto-detect or add their own tiers. */
export const DEFAULT_TIERS: ModelTier[] = [];

export const RouterSettingsSchema = z.object({
  enabled: z.boolean().default(true),
  preflightEnabled: z.boolean().default(true),
  midflightFailoverEnabled: z.boolean().default(true),
  archiveSupersededSession: z.boolean().default(true),
  autoFailbackEnabled: z.boolean().default(true),
  alwaysShowActiveModel: z.boolean().default(true),
  failoverSubagents: z.boolean().default(false),
  relaySubagentResultToParent: z.boolean().default(true),
  failoverBackgroundAgents: z.boolean().default(false),
  overloadTriggersFailover: z.boolean().default(true),
  usePaseoUsageApi: z.boolean().default(true),
  useLocalHealthProbes: z.boolean().default(true),
  minRemainingPct: z.number().int().min(0).max(50).default(2),
  maxFailoverHops: z.number().int().min(1).max(5).default(3),
  defaultRateLimitCooldownMin: z.number().int().min(1).max(1440).default(15),
  defaultMonthlyCooldownHours: z.number().int().min(1).max(720).default(24),
  defaultOverloadCooldownMin: z.number().int().min(1).max(120).default(5),
  tiers: z.array(ModelTierSchema).default(DEFAULT_TIERS),
});

export type RouterSettings = z.infer<typeof RouterSettingsSchema>;

/** Strip explicit undefined keys so parsed settings pass Paseo's Zod z.json() settings RPC validator. */
export function stripUndefinedForJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export const routerSettings = defineSettings({
  id: "router",
  scope: "host",
  version: 1,
  schema: RouterSettingsSchema,
});
