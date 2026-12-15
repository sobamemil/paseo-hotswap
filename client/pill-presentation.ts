import { resolveFriendlyDisplay, type CatalogProvider } from "../shared/types";

type ActiveModel = {
  provider?: string | null;
  model?: string | null;
  providers: readonly CatalogProvider[];
};

type PillInput = ActiveModel & {
  source: unknown;
  isCurrentModelCooling: boolean;
  alwaysShow: boolean;
  routedLabel: string;
  coolingLabel: string;
  titleLabel: string;
};

const uuid = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

function readable(value: string) {
  return uuid.test(value) ? "" : value.trim();
}

// Share the same readable identity between the composer and its popover.
export function activeModelDisplay({ providers, provider, model }: ActiveModel) {
  const id = provider?.trim() ?? "";
  const raw = model?.trim() ?? "";
  const { providerLabel, modelLabel } = resolveFriendlyDisplay(providers, id, raw);
  const name = readable(providerLabel) || readable(id);
  // A provider can return a qualified model ID even without a catalog entry.
  let value = modelLabel.trim() || raw;
  const prefixes = [id, name].filter(Boolean).map(prefix => prefix.toLowerCase());
  for (let match; (match = /^(.+?)\s*(?:::|\/|·)\s*/.exec(value));) {
    if (!prefixes.includes(match[1].toLowerCase())) break;
    value = value.slice(match[0].length);
  }
  const label = readable(value) || readable(raw) || name;
  const combined = name && label.toLowerCase() !== name.toLowerCase() ? name + " · " + label : label;
  return { label, combined };
}

export function resolvePillPresentation(input: PillInput) {
  const { source, isCurrentModelCooling, alwaysShow, routedLabel, coolingLabel, titleLabel } = input;
  const { label: model, combined } = activeModelDisplay(input);
  const title = combined || titleLabel;
  if (source) {
    return { visible: true, iconKind: "routed", label: model ? routedLabel + " · " + model : routedLabel, title } as const;
  }
  if (isCurrentModelCooling) {
    return { visible: true, iconKind: "cooling", label: model ? model + " · " + coolingLabel : coolingLabel, title } as const;
  }
  return {
    visible: alwaysShow && !!model, label: model, title,
    iconKind: input.provider?.trim() ? "provider" : "default",
  } as const;
}
