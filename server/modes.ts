import type { ProviderCatalog, ProviderConfigState, ProviderMode } from "@getpaseo/plugin/server/provider";

export const DANGEROUSLY_SKIP_PERMISSIONS_MODE_ID = "dangerously-skip-permissions";

export const DANGEROUSLY_SKIP_PERMISSIONS_MODE: ProviderMode = {
  id: DANGEROUSLY_SKIP_PERMISSIONS_MODE_ID,
  label: "Dangerously skip permissions",
  description: "Auto-approve all tool permission requests without prompting",
  icon: "ShieldOff",
  colorTier: "dangerous",
  isUnattended: true,
};

export const MODE_VISUALS: Record<string, { icon: string; colorTier: string; isUnattended?: boolean }> = {
  default: { icon: "Shield", colorTier: "safe" },
  "accept-edits": { icon: "ShieldPlus", colorTier: "moderate" },
  auto: { icon: "ShieldCheck", colorTier: "moderate" },
  plan: { icon: "ShieldEllipsis", colorTier: "planning" },
  "dangerously-skip-permissions": { icon: "ShieldOff", colorTier: "dangerous", isUnattended: true },
};

export function enrichModeVisuals(mode: ProviderMode): ProviderMode {
  const visuals = MODE_VISUALS[mode.id];
  if (!visuals) return mode;
  return {
    ...mode,
    icon: mode.icon ?? visuals.icon,
    colorTier: mode.colorTier ?? visuals.colorTier,
    ...(visuals.isUnattended !== undefined ? { isUnattended: mode.isUnattended ?? visuals.isUnattended } : {}),
  };
}

export function enrichCatalogModes<T extends { modes?: readonly ProviderMode[] }>(
  catalog: T,
): Omit<T, "modes"> & { modes: ProviderMode[] } {
  return {
    ...catalog,
    modes: Array.isArray(catalog.modes) ? catalog.modes.map(enrichModeVisuals) : [],
  };
}

export function enrichConfigModes<T extends { modes?: readonly ProviderMode[]; mode?: string }>(
  config: T,
): Omit<T, "modes"> & { modes: ProviderMode[]; mode?: string } {
  return {
    ...config,
    modes: Array.isArray(config.modes) ? config.modes.map(enrichModeVisuals) : [],
  };
}
