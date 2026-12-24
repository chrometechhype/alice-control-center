/**
 * Material You dynamic color for the panel.
 *
 * A seed color (the station accent) is expanded into tonal palettes in OKLCH — the
 * perceptual colour space Material 3's own HCT palettes approximate — and then mapped to
 * the standard Material 3 colour roles for the light and dark schemes. Everything the UI
 * paints (surfaces, containers, primary, secondary, tertiary, semantic accents) comes
 * from those palettes, so a green station gets a green-tinted neutral surface family and
 * a coral one gets a warm one, exactly like Android's wallpaper-based theming.
 */

/** Canonical blue station accent used for the Material 3 dark theme seed. */
export const MATERIAL_BLUE_SEED = '#3B82F6';

export interface MaterialScheme {
  seed: string;
  dark: boolean;
  /** Material 3 role names (kebab-case) mapped to opaque sRGB hex colours. */
  roles: Record<string, string>;
}

interface Oklch {
  l: number;
  c: number;
  h: number;
}

const TONES = [
  0, 1, 2, 3, 4, 5, 6, 7, 8, 10, 11, 12, 14, 15, 16, 17, 18, 20, 22, 24, 26, 28, 30, 35, 40, 45, 50, 55, 58, 60,
  65, 70, 75, 78, 80, 82, 84, 85, 88, 90, 92, 93, 94, 95, 96, 98, 99, 100,
];

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function toLinear(channel: number): number {
  return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
}

function fromLinear(channel: number): number {
  return channel <= 0.0031308 ? channel * 12.92 : 1.055 * channel ** (1 / 2.4) - 0.055;
}

export function parseHex(hex: string): [number, number, number] | null {
  let value = hex.trim().replace(/^#/, '');
  if (value.length === 3) {
    value = value
      .split('')
      .map((part) => part + part)
      .join('');
  }
  if (!/^[0-9a-f]{6}$/i.test(value)) return null;
  return [
    parseInt(value.slice(0, 2), 16) / 255,
    parseInt(value.slice(2, 4), 16) / 255,
    parseInt(value.slice(4, 6), 16) / 255,
  ];
}

function hexToRgb(hex: string): [number, number, number] {
  const parsed = parseHex(hex);
  return parsed ?? [0.4, 0.35, 0.3];
}

function rgbToHex(r: number, g: number, b: number): string {
  const part = (channel: number) =>
    Math.round(clamp(channel, 0, 1) * 255)
      .toString(16)
      .padStart(2, '0');
  return `#${part(r)}${part(g)}${part(b)}`;
}

function rgbToOklch(r: number, g: number, b: number): Oklch {
  const lr = toLinear(r);
  const lg = toLinear(g);
  const lb = toLinear(b);
  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;
  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);
  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const a = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const b2 = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;
  const c = Math.hypot(a, b2);
  const h = ((Math.atan2(b2, a) * 180) / Math.PI + 360) % 360;
  return { l: L, c, h };
}

/** Converts OKLCH to linear sRGB (may be out of gamut). */
function oklchToLinear(l: number, c: number, h: number): [number, number, number] {
  const rad = (h * Math.PI) / 180;
  const a = c * Math.cos(rad);
  const b = c * Math.sin(rad);
  const l_ = l + 0.3963377774 * a + 0.2158037573 * b;
  const m_ = l - 0.1055613458 * a - 0.0638541728 * b;
  const s_ = l - 0.0894841775 * a - 1.291485548 * b;
  const L = l_ ** 3;
  const M = m_ ** 3;
  const S = s_ ** 3;
  return [
    4.0767416621 * L - 3.3077115913 * M + 0.2309699292 * S,
    -1.2684380046 * L + 2.6097574011 * M - 0.3413193965 * S,
    -0.0041960863 * L - 0.7034186147 * M + 1.707614701 * S,
  ];
}

function inGamut(rgb: [number, number, number]): boolean {
  const epsilon = 1e-4;
  return rgb.every((channel) => channel >= -epsilon && channel <= 1 + epsilon);
}

/** Gamut-maps an OKLCH colour by reducing chroma at constant lightness and hue. */
function oklchToHex(l: number, c: number, h: number): string {
  const lightness = clamp(l, 0, 1);
  if (lightness <= 0) return '#000000';
  if (lightness >= 1) return '#ffffff';
  let chroma = Math.max(0, c);
  let rgb = oklchToLinear(lightness, chroma, h);
  if (!inGamut(rgb)) {
    let low = 0;
    let high = chroma;
    for (let i = 0; i < 24; i += 1) {
      const mid = (low + high) / 2;
      if (inGamut(oklchToLinear(lightness, mid, h))) {
        low = mid;
      } else {
        high = mid;
      }
    }
    chroma = low;
    rgb = oklchToLinear(lightness, chroma, h);
  }
  return rgbToHex(fromLinear(clamp(rgb[0], 0, 1)), fromLinear(clamp(rgb[1], 0, 1)), fromLinear(clamp(rgb[2], 0, 1)));
}

/**
 * CIE L* (the "tone" in Material's tonal palettes) to OKLab lightness.
 * L* is defined from relative luminance Y, and for neutrals OKLab L equals cbrt(Y).
 */
function toneToOklabLightness(tone: number): number {
  const t = clamp(tone, 0, 100);
  const y = t > 8 ? ((t + 16) / 116) ** 3 : t / 903.3;
  return Math.cbrt(clamp(y, 0, 1));
}

function tonalPalette(hue: number, chroma: number): Record<number, string> {
  const palette: Record<number, string> = {};
  for (const tone of TONES) {
    palette[tone] = oklchToHex(toneToOklabLightness(tone), chroma, hue);
  }
  return palette;
}

type Palette = Record<number, string>;

function tone(palette: Palette, value: number): string {
  return palette[value] ?? palette[Math.round(value / 10) * 10] ?? '#000000';
}

/** Builds the full Material 3 scheme from a CSS hex seed. */
export function buildMaterialScheme(seedHex: string, dark: boolean): MaterialScheme {
  const [r, g, b] = hexToRgb(seedHex);
  const source = rgbToOklch(r, g, b);
  const hue = source.h;
  const sourceChroma = source.c;
  // Material You keeps the hue of the wallpaper seed but tones down the chroma so large
  // surfaces stay calm. Very grey seeds stay grey instead of being forced to a colour.
  const primaryChroma = sourceChroma < 0.02 ? sourceChroma : clamp(sourceChroma * 0.78, 0.055, 0.145);

  const primary = tonalPalette(hue, primaryChroma);
  const secondary = tonalPalette(hue, clamp(primaryChroma * 0.38, 0.02, 0.055));
  const tertiary = tonalPalette((hue + 58) % 360, clamp(primaryChroma * 0.62, 0.036, 0.09));
  const neutral = tonalPalette(hue, clamp(sourceChroma * 0.045, 0.004, 0.018));
  const neutralVariant = tonalPalette(hue, clamp(sourceChroma * 0.09, 0.008, 0.032));
  const error = tonalPalette(27, 0.16);

  const p = (...tones: number[]) => tones.map((value) => tone(primary, value));
  const s = (...tones: number[]) => tones.map((value) => tone(secondary, value));
  const t = (...tones: number[]) => tones.map((value) => tone(tertiary, value));
  const n = (...tones: number[]) => tones.map((value) => tone(neutral, value));
  const nv = (...tones: number[]) => tones.map((value) => tone(neutralVariant, value));
  const e = (...tones: number[]) => tones.map((value) => tone(error, value));

  // Dark blue reference palette (Material 3 dark theme built from the blue station seed).
  // These exact values are the design tokens for the dashboard; the same architecture
  // recalculates every accent/container role when another station colour is selected.
  const isBlueSeed = hue >= 225 && hue <= 285 && sourceChroma >= 0.06;
  const blueDarkRoles: Record<string, string> = {
    primary: '#ADC6FF',
    'on-primary': '#102F60',
    'primary-container': '#2B4678',
    'on-primary-container': '#D8E2FF',
    'inverse-primary': '#3B5FA8',
    secondary: '#BCC7DE',
    'on-secondary': '#263043',
    'secondary-container': '#3E4759',
    'on-secondary-container': '#DAE2F9',
    tertiary: '#D8BEEA',
    'on-tertiary': '#3C294E',
    'tertiary-container': '#543C66',
    'on-tertiary-container': '#F4D9FF',
    error: '#FFB4AB',
    'on-error': '#690005',
    'error-container': '#93000A',
    'on-error-container': '#FFDAD6',
    background: '#111318',
    'on-background': '#E2E2E9',
    surface: '#111318',
    'on-surface': '#E2E2E9',
    'surface-variant': '#44474F',
    'on-surface-variant': '#C4C6D0',
    'surface-dim': '#111318',
    'surface-bright': '#37393E',
    'surface-container-lowest': '#0C0E13',
    'surface-container-low': '#191C20',
    'surface-container': '#1D2024',
    'surface-container-high': '#282A2F',
    'surface-container-highest': '#33353A',
    outline: '#8E9099',
    'outline-variant': '#44474F',
    scrim: '#000000',
    shadow: '#000000',
    'inverse-surface': '#E2E2E9',
    'inverse-on-surface': '#2F3036',
    'surface-tint': '#ADC6FF',
  };

  // For non-blue station seeds the neutral dark surfaces stay the same graphite
  // family while primary/containers are regenerated from the seed hue.
  const darkSurfaces: Record<string, string> = {
    background: '#111318',
    'on-background': '#E2E2E9',
    surface: '#111318',
    'on-surface': '#E2E2E9',
    'surface-variant': '#44474F',
    'on-surface-variant': '#C4C6D0',
    'surface-dim': '#111318',
    'surface-bright': '#37393E',
    'surface-container-lowest': '#0C0E13',
    'surface-container-low': '#191C20',
    'surface-container': '#1D2024',
    'surface-container-high': '#282A2F',
    'surface-container-highest': '#33353A',
    outline: '#8E9099',
    'outline-variant': '#44474F',
    scrim: '#000000',
    shadow: '#000000',
    'inverse-surface': '#E2E2E9',
    'inverse-on-surface': '#303036',
  };

  const darkPrimaryChroma = sourceChroma < 0.02 ? sourceChroma : clamp(sourceChroma * 0.55, 0.04, 0.095);
  const darkPrimary = tonalPalette(hue, darkPrimaryChroma);
  const darkSecondary = tonalPalette(hue, clamp(darkPrimaryChroma * 0.4, 0.018, 0.04));
  const darkTertiary = tonalPalette((hue + 58) % 360, clamp(darkPrimaryChroma * 0.62, 0.03, 0.06));
  const dp = (...tones: number[]) => tones.map((value) => tone(darkPrimary, value));
  const ds = (...tones: number[]) => tones.map((value) => tone(darkSecondary, value));
  const dt = (...tones: number[]) => tones.map((value) => tone(darkTertiary, value));

  const darkRoles: Record<string, string> = isBlueSeed
    ? blueDarkRoles
    : {
        ...darkSurfaces,
        primary: dp(82)[0],
        'on-primary': dp(20)[0],
        'primary-container': dp(32)[0],
        'on-primary-container': dp(92)[0],
        'inverse-primary': dp(40)[0],
        secondary: ds(80)[0],
        'on-secondary': ds(20)[0],
        'secondary-container': ds(30)[0],
        'on-secondary-container': ds(90)[0],
        tertiary: dt(80)[0],
        'on-tertiary': dt(20)[0],
        'tertiary-container': dt(30)[0],
        'on-tertiary-container': dt(90)[0],
        error: '#FFB4AB',
        'on-error': '#690005',
        'error-container': '#93000A',
        'on-error-container': '#FFDAD6',
        'surface-tint': dp(82)[0],
      };

  const roles: Record<string, string> = dark
    ? darkRoles
    : {
        primary: p(40)[0],
        'on-primary': p(100)[0],
        'primary-container': p(90)[0],
        'on-primary-container': p(10)[0],
        'inverse-primary': p(80)[0],
        secondary: s(40)[0],
        'on-secondary': s(100)[0],
        'secondary-container': s(90)[0],
        'on-secondary-container': s(10)[0],
        tertiary: t(40)[0],
        'on-tertiary': t(100)[0],
        'tertiary-container': t(90)[0],
        'on-tertiary-container': t(10)[0],
        error: e(40)[0],
        'on-error': e(100)[0],
        'error-container': e(90)[0],
        'on-error-container': e(10)[0],
        background: n(98)[0],
        'on-background': n(10)[0],
        surface: n(98)[0],
        'on-surface': n(10)[0],
        'surface-variant': nv(90)[0],
        'on-surface-variant': nv(30)[0],
        'surface-dim': n(87)[0],
        'surface-bright': n(98)[0],
        'surface-container-lowest': n(100)[0],
        'surface-container-low': n(96)[0],
        'surface-container': n(94)[0],
        'surface-container-high': n(92)[0],
        'surface-container-highest': n(90)[0],
        outline: nv(50)[0],
        'outline-variant': nv(80)[0],
        scrim: '#000000',
        shadow: '#000000',
        'inverse-surface': n(20)[0],
        'inverse-on-surface': n(95)[0],
        'surface-tint': p(40)[0],
      };

  // Extended semantic accents used by status pills and charts. They share the
  // scheme's tone curve so they read correctly next to Material roles in both modes.
  const accents: Array<[string, number, number]> = [
    ['green', 150, 0.11],
    ['red', 27, 0.15],
    ['yellow', 82, 0.115],
    ['blue', 255, 0.115],
    ['violet', 300, 0.115],
  ];
  for (const [name, accentHue, accentChroma] of accents) {
    const palette = tonalPalette(accentHue, accentChroma);
    roles[name] = tone(palette, dark ? 82 : 40);
    roles[`${name}-soft`] = tone(palette, dark ? 26 : 90);
  }

  return { seed: rgbToHex(r, g, b), dark, roles };
}

/** CSS custom properties for a scheme, including aliases used by the existing stylesheet. */
export function schemeToCssVars(scheme: MaterialScheme): Record<string, string> {
  const { roles, dark } = scheme;
  const vars: Record<string, string> = {};

  for (const [role, value] of Object.entries(roles)) {
    vars[`--md-sys-color-${role}`] = value;
  }

  const role = (name: string) => `var(--md-sys-color-${name})`;
  vars['--bg'] = role('surface');
  vars['--bg-soft'] = role('surface-container-low');
  vars['--surface'] = role('surface-container-low');
  vars['--surface-2'] = role('surface-container');
  vars['--surface-3'] = role('surface-container-high');
  vars['--surface-4'] = role('surface-container-highest');
  vars['--text'] = role('on-surface');
  vars['--text-soft'] = role('on-surface-variant');
  vars['--muted'] = role('on-surface-variant');
  vars['--line'] = role('outline-variant');
  vars['--line-strong'] = role('outline');

  vars['--primary'] = role('primary');
  vars['--primary-strong'] = role('primary');
  vars['--primary-soft'] = role('primary-container');
  vars['--primary-ink'] = role('on-primary');
  vars['--on-primary-soft'] = role('on-primary-container');

  for (const name of ['green', 'red', 'yellow', 'blue', 'violet']) {
    vars[`--${name}`] = role(name);
    vars[`--${name}-soft`] = role(`${name}-soft`);
  }

  vars['--shadow-sm'] = dark
    ? '0 1px 2px rgba(0, 0, 0, 0.3)'
    : '0 1px 2px rgba(0, 0, 0, 0.06), 0 1px 3px 1px rgba(0, 0, 0, 0.04)';
  vars['--shadow'] = dark
    ? '0 4px 12px rgba(0, 0, 0, 0.35)'
    : '0 1px 2px rgba(0, 0, 0, 0.08), 0 4px 12px 2px rgba(0, 0, 0, 0.06)';
  vars['--shadow-lg'] = dark
    ? '0 8px 24px rgba(0, 0, 0, 0.5)'
    : '0 2px 6px rgba(0, 0, 0, 0.08), 0 12px 32px 4px rgba(0, 0, 0, 0.09)';

  return vars;
}

export function applyMaterialScheme(root: HTMLElement, scheme: MaterialScheme): void {
  const vars = schemeToCssVars(scheme);
  for (const [name, value] of Object.entries(vars)) {
    root.style.setProperty(name, value);
  }
  root.dataset.materialScheme = scheme.dark ? 'dark' : 'light';
  root.style.colorScheme = scheme.dark ? 'dark' : 'light';
}
