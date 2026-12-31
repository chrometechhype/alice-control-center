import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { buildSnowflakes, SNOW_CRYSTAL_SYMBOLS, snowflakeStyle } from '../src/lib/snow.ts';

describe('winter snow layer', () => {
  it('builds the same flake field for the same seed', () => {
    expect(buildSnowflakes(12, 42)).toEqual(buildSnowflakes(12, 42));
    expect(buildSnowflakes(12, 42)).not.toEqual(buildSnowflakes(12, 43));
  });

  it('mixes far specks, crystal dendrites and near bokeh', () => {
    const flakes = buildSnowflakes(40, 2026);
    expect(flakes).toHaveLength(40);
    expect(flakes.some((flake) => flake.kind === 'speck')).toBe(true);
    expect(flakes.some((flake) => flake.kind === 'crystal')).toBe(true);
    expect(flakes.some((flake) => flake.kind === 'bokeh')).toBe(true);
  });

  it('keeps every flake inside sane visual ranges', () => {
    const flakes = buildSnowflakes(80);
    expect(flakes).toHaveLength(80);
    for (const flake of flakes) {
      expect(flake.left).toBeGreaterThanOrEqual(0);
      expect(flake.left).toBeLessThan(100);
      expect(flake.delay).toBeLessThanOrEqual(0);
      expect(flake.opacity).toBeGreaterThan(0);
      expect(flake.opacity).toBeLessThanOrEqual(1);
      expect(flake.sway).toBeGreaterThan(0);
      expect(flake.swayDuration).toBeGreaterThan(0);
      expect(flake.swayDelay).toBeLessThanOrEqual(0);

      if (flake.kind === 'speck') {
        expect(flake.size).toBeGreaterThanOrEqual(2);
        expect(flake.size).toBeLessThanOrEqual(5.2);
        expect(flake.duration).toBeGreaterThanOrEqual(15);
        expect(flake.duration).toBeLessThanOrEqual(30);
        expect(flake.blur).toBeLessThan(0.5);
        expect(flake.symbol).toBe('');
        expect(flake.rock).toBe(0);
        expect(flake.tumbleDuration).toBe(0);
      } else if (flake.kind === 'crystal') {
        expect(flake.size).toBeGreaterThanOrEqual(8);
        expect(flake.size).toBeLessThanOrEqual(18);
        expect(flake.duration).toBeGreaterThanOrEqual(19);
        expect(flake.duration).toBeLessThanOrEqual(32);
        expect(flake.blur).toBeLessThan(0.45);
        expect(SNOW_CRYSTAL_SYMBOLS).toContain(flake.symbol);
        expect(Math.abs(flake.rock)).toBeGreaterThanOrEqual(10);
        expect(Math.abs(flake.rock)).toBeLessThanOrEqual(38);
        expect(flake.tumbleDuration).toBeGreaterThanOrEqual(2.8);
        expect(flake.tumbleDuration).toBeLessThanOrEqual(6.2);
      } else {
        expect(flake.size).toBeGreaterThanOrEqual(14);
        expect(flake.size).toBeLessThanOrEqual(34);
        expect(flake.duration).toBeGreaterThanOrEqual(11);
        expect(flake.duration).toBeLessThanOrEqual(21);
        expect(flake.blur).toBeGreaterThanOrEqual(3);
        expect(flake.blur).toBeLessThanOrEqual(7.5);
        expect(flake.opacity).toBeLessThanOrEqual(0.28);
        expect(flake.symbol).toBe('');
        expect(flake.rock).toBe(0);
      }
    }
  });

  it('turns a flake into CSS custom properties', () => {
    const [flake] = buildSnowflakes(1, 7);
    const style = snowflakeStyle(flake!);
    expect(style.left).toBe(`${flake!.left}%`);
    expect(style.width).toBe(`${flake!.size}px`);
    expect(style.height).toBe(`${flake!.size}px`);
    expect(style.animationDuration).toBe(`${flake!.duration}s`);
    expect(style.animationDelay).toBe(`${flake!.delay}s`);
    expect(style['--snow-drift']).toBe(`${flake!.drift}px`);
    expect(style['--snow-sway']).toBe(`${flake!.sway}px`);
    expect(style['--snow-sway-duration']).toBe(`${flake!.swayDuration}s`);
    expect(style['--snow-tilt']).toBe(`${flake!.tilt}deg`);
    expect(style['--snow-rock']).toBe(`${flake!.rock}deg`);
    expect(style['--snow-tumble-duration']).toBe(`${flake!.tumbleDuration}s`);
    if (flake!.blur > 0) {
      expect(style.filter).toBe(`blur(${flake!.blur}px)`);
    } else {
      expect(style.filter).toBeUndefined();
    }
  });

  it('keeps snow off controls and status pills, with a drift along the bottom edge', () => {
    const css = readFileSync(new URL('../src/styles/winter.css', import.meta.url), 'utf8');
    expect(css).toContain('.snowflake--speck');
    expect(css).toContain("url('./snow-bank.svg')");
    expect(css).toContain("url('./snow-bank-dark.svg')");
    expect(css).toContain('body::after');
    expect(css).not.toContain('.btn::before');
    expect(css).not.toContain('.nav-link');
    expect(css).not.toContain('.pill::before');
    expect(css).not.toContain('.card::before');
    expect(css).not.toContain('.sidebar::before');
    expect(css).not.toContain('snow-cap');
  });
});
