import type { PaseoApi } from "@getpaseo/client";
import { CatalogModelSchema, CatalogProviderSchema, type CatalogModel, type CatalogProvider } from "../shared/types";
import type { HealthProber } from "./health-probe";

function configuredModel(value: unknown): CatalogModel | null {
  if (typeof value === "string") value = { id: value, label: value };
  if (!value || typeof value !== "object" || !("id" in value)) return null;
  const parsed = CatalogModelSchema.safeParse({
    id: value.id,
    label: "label" in value ? value.label : value.id,
    tags: "tags" in value && Array.isArray(value.tags) ? value.tags.filter(tag => tag === "local") : undefined,
    aliases: "aliases" in value ? value.aliases : undefined,
    thinkingOptions: "thinkingOptions" in value ? value.thinkingOptions : undefined,
  });
  return parsed.success && parsed.data.id.trim() ? parsed.data : null;
}

/** Return only picker fields, never the raw provider or daemon configuration. */
export async function buildCatalog(
  paseo: PaseoApi,
  healthProber: HealthProber,
  options: { forceRefresh?: boolean; cwd?: string } = {},
): Promise<CatalogProvider[]> {
  const [live, providers] = await Promise.all([
    healthProber.getCatalogProviders(paseo, options),
    Promise.resolve().then(() => paseo.config.get()).then(({ config }) => config.providers).catch(() => undefined),
  ]);
  const result = new Map<string, CatalogProvider>();
  for (const provider of live) {
    const parsed = CatalogProviderSchema.safeParse(provider);
    if (parsed.success) result.set(parsed.data.id, parsed.data);
  }
  for (const [id, profile] of Object.entries(providers ?? {})) {
    const entries: unknown[] = [
      ...(Array.isArray(profile.models) ? profile.models : []),
      ...(profile.additionalModels ?? []),
    ];
    if (!entries.length) continue;
    const provider: CatalogProvider = result.get(id) ?? {
      id, label: id, status: profile.enabled === false ? "unavailable" : "unknown", models: [], modes: [],
    };
    const models = new Map(provider.models.map(m => [m.id, m]));
    for (const entry of entries) {
      const model = configuredModel(entry);
      if (!model) continue;
      const prior = models.get(model.id);
      if (prior) {
        model.label = prior.label;
        if (prior.tags?.includes("local")) model.tags = ["local"];
        model.aliases = [...new Set([...prior.aliases, ...model.aliases])];
        model.thinkingOptions = [...new Map([...model.thinkingOptions, ...prior.thinkingOptions].map(o => [o.id, o])).values()];
      }
      models.set(model.id, model);
    }
    provider.models = [...models.values()];
    if (provider.models.length) result.set(id, provider);
  }
  return [...result.values()];
}
