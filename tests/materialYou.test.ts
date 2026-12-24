import { describe, expect, it } from 'vitest';
import { buildMaterialScheme, parseHex, schemeToCssVars } from '../src/lib/materialYou';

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
        expect(roles.primary).toMatch(/^#[0-9a-f]{6}$/);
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
});
