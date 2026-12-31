/**
 * «Снежный тир» — движок новогодней мини-игры без DOM.
 * Чистые функции: состояние + дельта времени на входе, новое состояние на выходе.
 * Тесты гоняют движок с детерминированным seed без браузера.
 */

export type SnowdownKind = 'snowflake' | 'gift' | 'star' | 'coal';

export interface SnowdownTarget {
  id: number;
  kind: SnowdownKind;
  /** Center in logical field coordinates (0..width, 0..height). */
  x: number;
  y: number;
  vx: number;
  vy: number;
  radius: number;
  points: number;
  bornAt: number;
  /** Lifetime in milliseconds. */
  ttl: number;
  /** Phase offset for a gentle horizontal wobble. */
  wobble: number;
  wobbleAmp: number;
}

export interface SnowdownState {
  width: number;
  height: number;
  durationMs: number;
  elapsedMs: number;
  score: number;
  combo: number;
  bestCombo: number;
  shots: number;
  hits: number;
  targets: SnowdownTarget[];
  nextId: number;
  spawnBudget: number;
  nextSpawnAt: number;
  /** PRNG state (mulberry32). */
  seed: number;
  lastKind: SnowdownKind | null;
}

export interface SnowdownSpec {
  kind: SnowdownKind;
  points: number;
  radius: number;
  speed: number;
  ttl: number;
  weight: number;
}

export const SNOWDOWN_DURATION_MS = 90_000;
export const SNOWDOWN_FIELD_WIDTH = 1280;
export const SNOWDOWN_FIELD_HEIGHT = 720;

export const SNOWDOWN_SPECS: Record<SnowdownKind, SnowdownSpec> = {
  snowflake: { kind: 'snowflake', points: 10, radius: 42, speed: 26, ttl: 6500, weight: 58 },
  gift: { kind: 'gift', points: 25, radius: 46, speed: 20, ttl: 6200, weight: 24 },
  star: { kind: 'star', points: 50, radius: 34, speed: 46, ttl: 4800, weight: 10 },
  coal: { kind: 'coal', points: -15, radius: 40, speed: 30, ttl: 6000, weight: 8 },
};

/** Ceiling on simultaneous targets so slow drift never turns the field into a wall of sprites. */
export const SNOWDOWN_MAX_TARGETS = 7;

export const SNOWDOWN_KIND_ORDER: SnowdownKind[] = ['snowflake', 'gift', 'star', 'coal'];

function nextRandom(state: SnowdownState): number {
  let value = (state.seed + 0x6d2b79f5) >>> 0;
  state.seed = value;
  value = Math.imul(value ^ (value >>> 15), value | 1);
  value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
  return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
}

function pickKind(state: SnowdownState): SnowdownKind {
  const roll = nextRandom(state) * 100;
  let acc = 0;
  for (const kind of SNOWDOWN_KIND_ORDER) {
    acc += SNOWDOWN_SPECS[kind].weight;
    if (roll < acc) {
      // Two coals in a row feel punishing, not funny — flip a repeat coal to a snowflake.
      if (kind === 'coal' && state.lastKind === 'coal') return 'snowflake';
      return kind;
    }
  }
  return 'snowflake';
}

/** Spawn interval shrinks from 1050 ms at the start to 600 ms by the end. */
export function snowdownSpawnInterval(elapsedMs: number, durationMs: number): number {
  const progress = Math.min(1, Math.max(0, elapsedMs / Math.max(1, durationMs)));
  return 1050 - 450 * progress;
}

export function createSnowdownState(options: {
  width?: number;
  height?: number;
  durationMs?: number;
  seed?: number;
} = {}): SnowdownState {
  return {
    width: options.width ?? SNOWDOWN_FIELD_WIDTH,
    height: options.height ?? SNOWDOWN_FIELD_HEIGHT,
    durationMs: options.durationMs ?? SNOWDOWN_DURATION_MS,
    elapsedMs: 0,
    score: 0,
    combo: 0,
    bestCombo: 0,
    shots: 0,
    hits: 0,
    targets: [],
    nextId: 1,
    spawnBudget: 0,
    nextSpawnAt: 0,
    seed: (options.seed ?? 0x5a0d0a12) >>> 0,
    lastKind: null,
  };
}

function spawnTarget(state: SnowdownState): SnowdownTarget {
  const kind = pickKind(state);
  const spec = SNOWDOWN_SPECS[kind];
  const progress = Math.min(1, state.elapsedMs / Math.max(1, state.durationMs));
  const speed = spec.speed * (0.85 + 0.35 * progress);
  const fromLeft = nextRandom(state) < 0.5;
  const x = state.width * (0.08 + 0.84 * nextRandom(state));
  const y = state.height * (0.14 + 0.66 * nextRandom(state));
  const angle = (fromLeft ? 1 : -1) * (0.35 + nextRandom(state) * 0.5) + Math.PI / 2;
  const vx = Math.cos(angle) * speed * 0.7;
  const vy = (nextRandom(state) < 0.5 ? -1 : 1) * speed * 0.35 + speed * 0.25;
  const target: SnowdownTarget = {
    id: state.nextId,
    kind,
    x,
    y,
    vx,
    vy: vy || -speed * 0.3,
    radius: spec.radius,
    points: spec.points,
    bornAt: state.elapsedMs,
    ttl: spec.ttl,
    wobble: nextRandom(state) * Math.PI * 2,
    wobbleAmp: 8 + nextRandom(state) * 14,
  };
  state.nextId += 1;
  state.lastKind = kind;
  return target;
}

export interface SnowdownShotResult {
  hit: boolean;
  kind: SnowdownKind | null;
  points: number;
  targetId: number | null;
  ended: boolean;
}

/** A shot at logical-field coordinates: hits the closest target whose circle contains the point. */
export function snowdownShoot(
  state: SnowdownState,
  x: number,
  y: number,
): SnowdownShotResult {
  const ended = state.elapsedMs >= state.durationMs;
  if (ended) {
    return { hit: false, kind: null, points: 0, targetId: null, ended: true };
  }
  state.shots += 1;
  let bestIndex = -1;
  let bestDist = Infinity;
  for (let i = 0; i < state.targets.length; i += 1) {
    const target = state.targets[i];
    if (!target) continue;
    const dx = target.x - x;
    const dy = target.y - y;
    const dist = Math.hypot(dx, dy);
    if (dist <= target.radius && dist < bestDist) {
      bestDist = dist;
      bestIndex = i;
    }
  }
  if (bestIndex < 0) {
    state.combo = 0;
    return { hit: false, kind: null, points: 0, targetId: null, ended: false };
  }
  const [target] = state.targets.splice(bestIndex, 1);
  if (!target) {
    state.combo = 0;
    return { hit: false, kind: null, points: 0, targetId: null, ended: false };
  }
  state.hits += 1;
  if (target.kind === 'coal') {
    state.combo = 0;
    state.score = Math.max(0, state.score + target.points);
    return { hit: true, kind: 'coal', points: target.points, targetId: target.id, ended: false };
  }
  state.combo += 1;
  if (state.combo > state.bestCombo) state.bestCombo = state.combo;
  const multiplier = 1 + Math.min(4, Math.floor((state.combo - 1) / 5)) * 0.5;
  const points = Math.round(target.points * multiplier);
  state.score += points;
  return { hit: true, kind: target.kind, points, targetId: target.id, ended: false };
}

export interface SnowdownFrame {
  spawned: SnowdownTarget[];
  expired: number;
  ended: boolean;
}

/** Advance the simulation by dt ms (clamped so a background tab cannot spawn a burst). */
export function snowdownStep(state: SnowdownState, dtMs: number): SnowdownFrame {
  const dt = Math.min(250, Math.max(0, dtMs));
  state.elapsedMs = Math.min(state.durationMs, state.elapsedMs + dt);
  const frame: SnowdownFrame = { spawned: [], expired: 0, ended: state.elapsedMs >= state.durationMs };

  // Spawn schedule: accumulate budget and pop targets while due.
  state.spawnBudget += dt;
  while (state.elapsedMs < state.durationMs && state.elapsedMs >= state.nextSpawnAt) {
    if (state.targets.length < SNOWDOWN_MAX_TARGETS) {
      const target = spawnTarget(state);
      state.targets.push(target);
      frame.spawned.push(target);
    }
    state.nextSpawnAt += snowdownSpawnInterval(state.elapsedMs, state.durationMs);
    state.spawnBudget = 0;
  }

  const hourly = dt / 16.6667;
  for (let i = state.targets.length - 1; i >= 0; i -= 1) {
    const target = state.targets[i];
    if (!target) continue;
    target.x += target.vx * hourly;
    target.y += target.vy * hourly;
    target.wobble += 0.045 * hourly;
    if (target.kind !== 'star' && target.kind !== 'coal') {
      target.x += Math.cos(target.wobble) * target.wobbleAmp * 0.02 * hourly;
    }
    const margin = target.radius * 0.5;
    if (target.x < margin) {
      target.x = margin;
      target.vx = Math.abs(target.vx);
    } else if (target.x > state.width - margin) {
      target.x = state.width - margin;
      target.vx = -Math.abs(target.vx);
    }
    if (target.y < margin) {
      target.y = margin;
      target.vy = Math.abs(target.vy);
    } else if (target.y > state.height - margin) {
      target.y = state.height - margin;
      target.vy = -Math.abs(target.vy);
    }
    if (state.elapsedMs - target.bornAt >= target.ttl) {
      state.targets.splice(i, 1);
      frame.expired += 1;
    }
  }
  return frame;
}

export function snowdownAccuracy(state: SnowdownState): number {
  if (state.shots <= 0) return 0;
  return Math.round((state.hits / state.shots) * 100);
}

export function snowdownTargetsVisible(state: SnowdownState): SnowdownTarget[] {
  return state.targets.filter((target) => target.ttl > 0);
}

/** localStorage key for the owner's best run. */
export const SNOWDOWN_BEST_KEY = 'acc-snowdown-best';
