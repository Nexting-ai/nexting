import type { PlainDesktopMessageKey } from "./desktop-i18n";
import type { AppearancePreference, EffectiveAppearance } from "./app-appearance";

export type ThemePolaritySupport = "both" | "light-only" | "dark-only";
export type ThemeMaterial = "flat" | "glass" | "textured" | "elevated";
export type ThemeVibrancy = "under-window" | "sidebar" | "hud" | "popover" | "window" | null;

/**
 * Structural and decorative capability flags owned by a theme preset instead of
 * platform checks (`nativePlatform() === "darwin"`). Omitted flags default to `false`.
 */
export type ThemeFeatures = {
  readonly dotSpotlight: boolean;
  readonly matrixLoader: boolean;
  readonly composerReticle: boolean;
  readonly dispatchReticle: boolean;
  readonly segmentedContextMeter: boolean;
  readonly oscilloscopeWaveform: boolean;
  readonly geekPaletteChrome: boolean;
};

export type ThemeSurfaceChrome = {
  /** Native Electron BrowserWindow backgroundColor (#RRGGBB) to avoid first-frame flash. */
  readonly windowBackground: string;
  /** Embedded cloud WebContentsView backgroundColor (#RRGGBB). */
  readonly cloudBackground: string;
  /** Optional macOS native BrowserWindow vibrancy material for glass themes. */
  readonly vibrancy: ThemeVibrancy;
  /** Safe allowlisted CSS variables pushed into embedded cloud surfaces. */
  readonly cloudCssVars?: Readonly<Record<string, string>>;
};

export type ThemeInlineCopy = string | Readonly<{ en: string; zh?: string }>;

export type ThemeDefinition = {
  readonly id: string;
  readonly nameKey?: PlainDesktopMessageKey;
  readonly descriptionKey?: string;
  readonly label?: ThemeInlineCopy;
  readonly description?: ThemeInlineCopy;
  readonly polaritySupport: ThemePolaritySupport;
  readonly material: ThemeMaterial;
  readonly features: ThemeFeatures;
  readonly chrome: Readonly<{
    light: ThemeSurfaceChrome;
    dark: ThemeSurfaceChrome;
  }>;
};

export type ThemeDefinitionInput = {
  readonly id: string;
  readonly nameKey?: PlainDesktopMessageKey;
  readonly descriptionKey?: string;
  readonly label?: ThemeInlineCopy;
  readonly description?: ThemeInlineCopy;
  readonly polaritySupport?: ThemePolaritySupport;
  readonly material?: ThemeMaterial;
  readonly features?: Partial<ThemeFeatures>;
  readonly chrome?: {
    readonly light?: Partial<ThemeSurfaceChrome>;
    readonly dark?: Partial<ThemeSurfaceChrome>;
  };
};

export const DEFAULT_THEME_PRESET_MAC = "geek";
export const DEFAULT_THEME_PRESET_OTHER = "minimal";

export const DEFAULT_THEME_FEATURES: ThemeFeatures = {
  dotSpotlight: false,
  matrixLoader: false,
  composerReticle: false,
  dispatchReticle: false,
  segmentedContextMeter: false,
  oscilloscopeWaveform: false,
  geekPaletteChrome: false,
};

const DEFAULT_LIGHT_CHROME: ThemeSurfaceChrome = {
  windowBackground: "#f7f7f8",
  cloudBackground: "#ffffff",
  vibrancy: null,
};

const DEFAULT_DARK_CHROME: ThemeSurfaceChrome = {
  windowBackground: "#1b1d21",
  cloudBackground: "#202226",
  vibrancy: null,
};

const PRESET_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

function sameChrome(a: ThemeSurfaceChrome, b: ThemeSurfaceChrome): boolean {
  if (
    a.windowBackground !== b.windowBackground ||
    a.cloudBackground !== b.cloudBackground ||
    a.vibrancy !== b.vibrancy
  )
    return false;
  if (!a.cloudCssVars || !b.cloudCssVars) return a.cloudCssVars === b.cloudCssVars;
  const entries = Object.entries(a.cloudCssVars);
  const other = b.cloudCssVars;
  return (
    entries.length === Object.keys(other).length &&
    entries.every(([key, value]) => other[key] === value)
  );
}

/**
 * Concise factory for registering a new theme preset with sane defaults.
 * Only `id` (plus `label` or `nameKey`) is required; omitted features default to `false`
 * and omitted chrome fields inherit the flat baseline.
 * For a single-polarity preset, declare chrome under its supported polarity.
 * Scope its CSS tokens to the preset selector. The renderer sets `data-theme`
 * to the locked polarity, so those tokens must apply in either OS appearance.
 */
export function defineTheme(input: ThemeDefinitionInput): ThemeDefinition {
  if (!isValidThemePresetId(input.id)) throw new Error("theme_preset_id_invalid");
  const polaritySupport = input.polaritySupport ?? "both";
  const locked = lockedThemePolarity({ polaritySupport });
  let light = { ...DEFAULT_LIGHT_CHROME, ...input.chrome?.light };
  let dark = { ...DEFAULT_DARK_CHROME, ...input.chrome?.dark };
  if (locked) {
    const declared = input.chrome?.[locked];
    const opposite = input.chrome?.[locked === "light" ? "dark" : "light"];
    const baseline = locked === "light" ? DEFAULT_LIGHT_CHROME : DEFAULT_DARK_CHROME;
    const primary = locked === "light" ? light : dark;
    if (
      opposite !== undefined &&
      (declared === undefined || !sameChrome(primary, { ...baseline, ...opposite }))
    ) {
      throw new Error("theme_polarity_chrome_mismatch");
    }
    light = dark = primary;
  }
  return {
    id: input.id,
    ...(input.nameKey ? { nameKey: input.nameKey } : {}),
    ...(input.descriptionKey ? { descriptionKey: input.descriptionKey } : {}),
    ...(input.label !== undefined ? { label: input.label } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    polaritySupport,
    material: input.material ?? "flat",
    features: { ...DEFAULT_THEME_FEATURES, ...input.features },
    chrome: { light, dark },
  };
}

const MINIMAL_THEME = defineTheme({
  id: "minimal",
  nameKey: "settings.themePreset.minimal",
  descriptionKey: "settings.themePreset.minimalDescription",
});

// Match mac-neutral-dark.css in the native first frame and embedded cloud view.
function macNeutralTheme(base: ThemeDefinition): ThemeDefinition {
  const { light, dark } = base.chrome;
  return {
    ...base,
    chrome: {
      light: base === MINIMAL_THEME ? { ...light, windowBackground: "#ffffff" } : light,
      dark: {
        ...dark,
        windowBackground: "#1c1c1c",
        cloudBackground: "#1c1c1c",
        cloudCssVars: {
          ...dark.cloudCssVars,
          "--nexting-cloud-bg": "#1c1c1c",
          "--nexting-cloud-surface": "#242424",
          "--nexting-cloud-surface-light": "#1c1c1c",
          "--nexting-cloud-border": "#303030",
          "--nexting-cloud-border-light": "#303030",
          "--cloud-composer-surface": "#242424",
          "--cloud-menu-surface": "#242424",
          "--cloud-user-surface": "#2c2c2c",
          "--cloud-input-focus-border": "#595959",
          "--nexting-user-bubble-border": "1px solid #303030",
        },
      },
    },
  };
}

/**
 * Built-in desktop theme presets.
 * Adding a new theme:
 * 1. Create `src/app/<id>.css` scoped to `:root[data-theme-preset="<id>"]` and `@import` it in `src/app/themes.css`.
 * 2. For single-polarity presets, define one palette and keep it independent of
 *    `prefers-color-scheme`. Dual-polarity presets can supply separate palettes.
 * 3. Append a `defineTheme({ id, label, ... })` entry below (i18n keys can wait until launch).
 */
export const DESKTOP_THEMES: readonly ThemeDefinition[] = [
  defineTheme({
    id: "geek",
    nameKey: "settings.themePreset.geek",
    material: "textured",
    features: {
      dotSpotlight: false,
      matrixLoader: true,
      composerReticle: false,
      dispatchReticle: false,
      segmentedContextMeter: true,
      oscilloscopeWaveform: true,
      geekPaletteChrome: false,
    },
    chrome: {
      light: {
        windowBackground: "#f1f4f8",
        cloudBackground: "#fbfcfd",
        cloudCssVars: {
          "--nexting-cloud-bg": "#fbfcfd",
          "--nexting-cloud-surface": "#f1f4f8",
          "--nexting-cloud-surface-light": "#fbfcfd",
          "--nexting-cloud-border": "#dce2ea",
          "--nexting-cloud-border-light": "#e6ebf1",
          "--cloud-composer-surface": "#f6f8fb",
          "--cloud-user-surface": "#eef2f7",
          "--cloud-input-focus-border": "#8c9bb0",
          "--ctl-radius": "6px",
          "--rail-radius": "6px",
          "--nexting-composer-radius": "12px",
          "--nexting-send-button-radius": "8px",
          "--nexting-user-bubble-radius": "10px",
          "--nexting-user-bubble-border": "1px solid #dce2ea",
        },
      },
      dark: {
        windowBackground: "#13161c",
        cloudBackground: "#191d24",
        cloudCssVars: {
          "--nexting-cloud-bg": "#191d24",
          "--nexting-cloud-surface": "#13161c",
          "--nexting-cloud-surface-light": "#191d24",
          "--nexting-cloud-border": "#2c333f",
          "--nexting-cloud-border-light": "#252b36",
          "--cloud-composer-surface": "#20252e",
          "--cloud-menu-surface": "#232934",
          "--cloud-user-surface": "#242a35",
          "--cloud-input-focus-border": "#556275",
          "--ctl-radius": "6px",
          "--rail-radius": "6px",
          "--nexting-composer-radius": "12px",
          "--nexting-send-button-radius": "8px",
          "--nexting-user-bubble-radius": "10px",
          "--nexting-user-bubble-border": "1px solid #2c333f",
        },
      },
    },
  }),
  MINIMAL_THEME,
  defineTheme({
    id: "p3r",
    nameKey: "settings.themePreset.p3r",
    polaritySupport: "dark-only",
    material: "glass",
    chrome: {
      dark: {
        windowBackground: "#040a18",
        cloudBackground: "#07142e",
        vibrancy: null,
        cloudCssVars: {
          "--nexting-cloud-bg": "#07142e",
          "--nexting-cloud-surface": "#0a1c42",
          "--nexting-cloud-surface-light": "#07142e",
          "--nexting-cloud-text": "#f5f7fa",
          "--nexting-cloud-text-dim": "#c8d0dc",
          "--nexting-cloud-text-tertiary": "#97a3b4",
          "--nexting-cloud-text-quaternary": "#a6b2c2",
          "--nexting-cloud-border": "rgba(22, 207, 251, 0.32)",
          "--nexting-cloud-border-light": "rgba(22, 207, 251, 0.18)",
          "--cloud-composer-surface": "#0a1c42",
          "--cloud-menu-surface": "#081738",
          "--cloud-send-disabled-surface": "#122a5c",
          "--cloud-user-surface": "#0d3588",
          "--cloud-focus": "#16cffb",
          "--cloud-focus-ring": "#ffffff",
          "--cloud-input-focus-border": "#16cffb",
          "--cloud-on-send": "#040a18",
          "--ctl-hover-fill": "rgba(22, 207, 251, 0.18)",
          "--ctl-press-fill": "rgba(22, 207, 251, 0.3)",
          "--ctl-ring": "#16cffb",
          "--rail-radius": "2px",
          "--ctl-radius": "2px",
          "--nexting-composer-radius": "2px",
          "--nexting-send-button-radius": "2px",
          "--nexting-user-bubble-radius": "2px",
          "--nexting-user-bubble-border": "1.5px solid #16cffb",
        },
      },
    },
  }),
  defineTheme({
    id: "cyanotype",
    nameKey: "settings.themePreset.cyanotype",
    polaritySupport: "light-only",
    material: "textured",
    chrome: {
      light: {
        windowBackground: "#ebf2f6",
        cloudBackground: "#f4f8fa",
        vibrancy: null,
        cloudCssVars: {
          "--nexting-cloud-bg": "#f4f8fa",
          "--nexting-cloud-surface": "#ebf2f6",
          "--nexting-cloud-surface-light": "#f4f8fa",
          "--nexting-cloud-text": "#162838",
          "--nexting-cloud-text-dim": "#3d576b",
          "--nexting-cloud-text-tertiary": "#466175",
          "--nexting-cloud-text-quaternary": "#466175",
          "--nexting-cloud-border": "#cadbe4",
          "--nexting-cloud-border-light": "#dce8ef",
          "--cloud-composer-surface": "#ffffff",
          "--cloud-menu-surface": "#f9fcfd",
          "--cloud-send-disabled-surface": "#e1ecf2",
          "--cloud-user-surface": "#e8f3f7",
          "--cloud-focus": "#2c689e",
          "--cloud-focus-ring": "#2c689e",
          "--cloud-input-focus-border": "rgba(44, 104, 158, 0.72)",
          "--cloud-on-send": "#ffffff",
          "--ctl-hover-fill": "rgba(56, 118, 154, 0.09)",
          "--ctl-press-fill": "rgba(56, 118, 154, 0.16)",
          "--ctl-ring": "transparent",
          "--rail-radius": "3px",
          "--ctl-radius": "4px",
          "--nexting-composer-radius": "4px",
          "--nexting-send-button-radius": "3px",
          "--nexting-user-bubble-radius": "3px",
          "--nexting-user-bubble-border": "1px solid rgba(72, 134, 158, 0.28)",
        },
      },
    },
  }),
] as const;
let themeById = new Map(DESKTOP_THEMES.map((theme) => [theme.id, theme]));

export function defaultThemePresetForPlatform(platform?: string): string {
  return platform === "darwin" ? DEFAULT_THEME_PRESET_MAC : DEFAULT_THEME_PRESET_OTHER;
}

export function isRegisteredThemePreset(value: unknown): value is string {
  return typeof value === "string" && themeById.has(value);
}

export function isValidThemePresetId(value: unknown): value is string {
  return typeof value === "string" && PRESET_SLUG_RE.test(value);
}

const macNeutralThemes = new Map(
  DESKTOP_THEMES.filter(theme => theme.id === "geek" || theme.id === "minimal")
    .map(theme => [theme.id, macNeutralTheme(theme)] as const),
);

export function getThemeDefinition(id: unknown, platform?: string): ThemeDefinition {
  const preset = typeof id === "string" ? themeById.get(id) : undefined;
  const theme = preset ?? themeById.get(defaultThemePresetForPlatform(platform)) ?? DESKTOP_THEMES[0];
  return platform === "darwin" ? macNeutralThemes.get(theme.id) ?? theme : theme;
}

export function lockedThemePolarity(
  preset: Pick<ThemeDefinition, "polaritySupport">,
): EffectiveAppearance | null {
  if (preset.polaritySupport === "light-only") return "light";
  if (preset.polaritySupport === "dark-only") return "dark";
  return null;
}

export function resolveThemePolarity(
  preset: Pick<ThemeDefinition, "polaritySupport">,
  preference: AppearancePreference,
  systemDark: boolean,
): EffectiveAppearance {
  const locked = lockedThemePolarity(preset);
  if (locked) return locked;
  return preference === "system" ? (systemDark ? "dark" : "light") : preference;
}

/**
 * Value written to `html[data-theme]`. Dual-polarity themes preserve `"system"` so
 * existing `@media (prefers-color-scheme: dark)` rules keep working; single-polarity
 * themes lock `data-theme` to their sole supported polarity.
 */
export function resolveThemeAttribute(
  preset: Pick<ThemeDefinition, "polaritySupport">,
  preference: AppearancePreference,
): AppearancePreference {
  return lockedThemePolarity(preset) ?? preference;
}
