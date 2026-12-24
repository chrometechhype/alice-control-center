import { describe, expect, it } from 'vitest';
import { MATERIAL_BLUE_SEED, buildMaterialScheme, parseHex, schemeToCssVars } from '../src/lib/materialYou';

function luminance(hex: string): number {
  const rgb = parseHex(hex);
  if (!rgb) throw new Error(`bad hex ${hex}`);
  const [r, g, b] = rgb.map((channel) =>
    channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4,
  );
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
}

describe('materialYou', () => {
  it('builds readable light and dark schemes for every station accent', () => {
    const seeds = ['#35b978', '#7b7cff', '#4d8df6', '#ff6f9c', '#ff7a5c', '#8d97a3'];
    for (const seed of seeds) {
      for (const dark of [false, true]) {
        const { roles } = buildMaterialScheme(seed, dark);
        expect(roles.primary).toMatch(/^#[0-9a-f]{6}$/i);
        expect(contrast(roles.primary, roles['on-primary'])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(roles['primary-container'], roles['on-primary-container'])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(roles.surface, roles['on-surface'])).toBeGreaterThanOrEqual(7);
        expect(contrast(roles['surface-container'], roles['on-surface'])).toBeGreaterThanOrEqual(7);
        expect(contrast(roles.secondary, roles['on-secondary'])).toBeGreaterThanOrEqual(4.5);
        expect(contrast(roles.tertiary, roles['on-tertiary'])).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it('derives surfaces and primary from the seed hue, not a fixed palette', () => {
    const green = buildMaterialScheme('#35b978', false).roles;
    const purple = buildMaterialScheme('#7b7cff', false).roles;
    expect(green.primary).not.toBe(purple.primary);
    expect(green['surface-container']).not.toBe(purple['surface-container']);
    expect(green.surface).not.toBe('#fbf4ef');
  });

  it('exposes Material 3 roles and the legacy aliases as CSS variables', () => {
    const scheme = buildMaterialScheme('#4d8df6', false);
    const vars = schemeToCssVars(scheme);
    expect(vars['--md-sys-color-primary']).toBe(scheme.roles.primary);
    expect(vars['--md-sys-color-surface-container-high']).toBe(scheme.roles['surface-container-high']);
    expect(vars['--primary']).toBe('var(--md-sys-color-primary)');
    expect(vars['--primary-soft']).toBe('var(--md-sys-color-primary-container)');
    expect(vars['--surface']).toBe('var(--md-sys-color-surface-container-low)');
    expect(vars['--line']).toBe('var(--md-sys-color-outline-variant)');
  });

  it('uses the canonical blue Material 3 dark palette for the station seed', () => {
    const roles = buildMaterialScheme(MATERIAL_BLUE_SEED, true).roles;
    expect(roles).toMatchObject({
      primary: '#ADC6FF',
      'on-primary': '#102F60',
      'primary-container': '#2B4678',
      'on-secondary-container': '#DAE2F9',
      'secondary-container': '#3E4759',
      background: '#000000',
      surface: '#000000',
      'surface-container-low': '#08080A',
      'surface-container': '#0E0E10',
      'surface-container-high': '#161619',
      'surface-container-highest': '#212125',
      'on-surface': '#F2F2F5',
      'on-surface-variant': '#B8B8C2',
      'outline-variant': '#2C2C33',
    });
  });

  it('recalculates primary, containers and surface-tint when the seed changes', () => {
    const blue = buildMaterialScheme(MATERIAL_BLUE_SEED, true).roles;
    const green = buildMaterialScheme('#35b978', true).roles;
    expect(green.primary).not.toBe(blue.primary);
    expect(green['primary-container']).not.toBe(blue['primary-container']);
    expect(green['secondary-container']).not.toBe(blue['secondary-container']);
    expect(green['surface-tint']).toBe(green.primary);
    // Tonal surfaces stay in the same pure black/charcoal family for any seed.
    expect(green.surface).toBe('#000000');
    expect(green['surface-container']).toBe('#0E0E10');
  });
});
