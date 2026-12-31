import { describe, expect, it } from 'vitest';
import {
  SNOWDOWN_DURATION_MS,
  SNOWDOWN_FIELD_HEIGHT,
  SNOWDOWN_FIELD_WIDTH,
  SNOWDOWN_MAX_TARGETS,
  SNOWDOWN_SPECS,
  createSnowdownState,
  snowdownAccuracy,
  snowdownShoot,
  snowdownSpawnInterval,
  snowdownStep,
  type SnowdownState,
  type SnowdownTarget,
} from '../src/lib/snowdown.ts';

function target(overrides: Partial<SnowdownTarget> = {}): SnowdownTarget {
  return {
    id: 1,
    kind: 'snowflake',
    x: 400,
    y: 300,
    vx: 0,
    vy: 0,
    radius: 34,
    points: 10,
    bornAt: 0,
    ttl: 5000,
    wobble: 0,
    wobbleAmp: 0,
    ...overrides,
  };
}

function stateWith(targets: SnowdownTarget[], overrides: Partial<SnowdownState> = {}): SnowdownState {
  return {
    ...createSnowdownState({ seed: 7 }),
    nextId: 100,
    targets,
    ...overrides,
  };
}

describe('snowdown spawn', () => {
  it('keeps snowflakes and gifts slow enough to catch and caps the field', () => {
    expect(SNOWDOWN_SPECS.snowflake.speed).toBeLessThanOrEqual(30);
    expect(SNOWDOWN_SPECS.gift.speed).toBeLessThanOrEqual(25);
    expect(SNOWDOWN_SPECS.gift.radius).toBeGreaterThanOrEqual(44);
    const state = createSnowdownState({ seed: 11 });
    for (let i = 0; i < 360; i += 1) {
      snowdownStep(state, 250);
      expect(state.targets.length).toBeLessThanOrEqual(SNOWDOWN_MAX_TARGETS);
    }
  });

  it('starts empty and spawns targets over time', () => {
    const state = createSnowdownState({ seed: 1 });
    expect(state.targets).toHaveLength(0);
    expect(snowdownStep(state, 16).spawned.length).toBeGreaterThan(0);
    expect(state.targets.length).toBeGreaterThan(0);
    expect(state.nextSpawnAt).toBeGreaterThan(0);
  });

  it('spawns faster as the party approaches midnight and clamps big dt', () => {
    expect(snowdownSpawnInterval(0, SNOWDOWN_DURATION_MS)).toBeGreaterThan(
      snowdownSpawnInterval(SNOWDOWN_DURATION_MS, SNOWDOWN_DURATION_MS),
    );
    const state = createSnowdownState({ seed: 3 });
    snowdownStep(state, 10_000);
    // A background tab returning after 10 s must not spawn a burst or skip the clock.
    expect(state.elapsedMs).toBe(250);
  });

  it('keeps targets inside the field and removes expired ones', () => {
    const state = createSnowdownState({ seed: 5 });
    for (let i = 0; i < 400; i += 1) snowdownStep(state, 250);
    expect(state.elapsedMs).toBe(SNOWDOWN_DURATION_MS);
    for (const t of state.targets) {
      expect(t.x).toBeGreaterThanOrEqual(0);
      expect(t.x).toBeLessThanOrEqual(SNOWDOWN_FIELD_WIDTH);
      expect(t.y).toBeGreaterThanOrEqual(0);
      expect(t.y).toBeLessThanOrEqual(SNOWDOWN_FIELD_HEIGHT);
    }
    const expired = stateWith([target({ ttl: 500 })]);
    snowdownStep(expired, 250);
    snowdownStep(expired, 250);
    expect(expired.targets.some((t) => t.id === 1)).toBe(false);
  });

  it('never lets the clock run past 90 seconds', () => {
    const state = createSnowdownState({ seed: 9 });
    snowdownStep(state, 250);
    for (let i = 0; i < 1000; i += 1) snowdownStep(state, 250);
    expect(state.elapsedMs).toBe(SNOWDOWN_DURATION_MS);
    expect(snowdownStep(state, 250).ended).toBe(true);
  });
});

describe('snowdown shooting', () => {
  it('scores snowflake, gift and star with a growing combo multiplier', () => {
    const state = stateWith([
      target({ id: 1, kind: 'snowflake', points: 10, x: 100, y: 100 }),
      target({ id: 2, kind: 'gift', points: 25, x: 300, y: 100 }),
      target({ id: 3, kind: 'star', points: 50, x: 500, y: 100 }),
    ]);
    const a = snowdownShoot(state, 100, 100);
    expect(a).toMatchObject({ hit: true, kind: 'snowflake', points: 10 });
    expect(state.combo).toBe(1);
    const b = snowdownShoot(state, 300, 100);
    expect(b).toMatchObject({ hit: true, kind: 'gift', points: 25 });
    const c = snowdownShoot(state, 500, 100);
    expect(c).toMatchObject({ hit: true, kind: 'star', points: 50 });
    expect(state.score).toBe(85);
    expect(state.shots).toBe(3);
    expect(state.hits).toBe(3);
    expect(state.bestCombo).toBe(3);
    expect(snowdownAccuracy(state)).toBe(100);
  });

  it('resets combo on a miss and penalises coal without going negative', () => {
    const state = stateWith([target({ id: 1, points: 25, x: 200, y: 200 })]);
    snowdownShoot(state, 200, 200);
    expect(state.combo).toBe(1);
    snowdownShoot(state, 900, 700);
    expect(state.combo).toBe(0);
    expect(state.score).toBe(25);
    const coal = stateWith([target({ id: 2, kind: 'coal', points: -15, x: 200, y: 200 })]);
    const hit = snowdownShoot(coal, 200, 200);
    expect(hit).toMatchObject({ hit: true, kind: 'coal', points: -15 });
    expect(coal.score).toBe(0);
    expect(coal.combo).toBe(0);
    expect(coal.hits).toBe(1);
    expect(snowdownAccuracy(coal)).toBe(100);
  });

  it('picks the closest target when circles overlap and ignores clicks outside', () => {
    const state = stateWith([
      target({ id: 1, x: 100, y: 100, radius: 40 }),
      target({ id: 2, kind: 'gift', points: 25, x: 115, y: 100, radius: 40 }),
    ]);
    const hit = snowdownShoot(state, 112, 100);
    expect(hit.targetId).toBe(2);
    expect(state.targets).toHaveLength(1);
    const miss = snowdownShoot(state, 900, 600);
    expect(miss.hit).toBe(false);
  });

  it('refuses shots after the duration ends', () => {
    const state = stateWith([target()], { elapsedMs: SNOWDOWN_DURATION_MS });
    const result = snowdownShoot(state, 400, 300);
    expect(result).toMatchObject({ hit: false, ended: true });
    expect(state.shots).toBe(0);
  });
});
