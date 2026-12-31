export type SnowflakeKind = 'crystal' | 'speck' | 'bokeh';

export const SNOW_CRYSTAL_SYMBOLS = ['snow-crystal-a', 'snow-crystal-b'] as const;

export interface Snowflake {
  id: number;
  kind: SnowflakeKind;
  /** Horizontal start position, percent of the viewport. */
  left: number;
  /** Outer box size in pixels. */
  size: number;
  /** Full fall cycle, seconds. */
  duration: number;
  /** Negative start offset so the first frame already has flakes on screen. */
  delay: number;
  /** Net horizontal travel over one fall cycle, pixels. */
  drift: number;
  /** Sway amplitude in pixels. */
  sway: number;
  /** One sway pass, seconds. */
  swayDuration: number;
  /** Negative sway offset so flakes do not move in lockstep. */
  swayDelay: number;
  /** Static tilt in degrees. */
  tilt: number;
  /** Rocking amplitude in degrees; 0 for flakes that do not tumble. */
  rock: number;
  /** One rock pass, seconds. */
  tumbleDuration: number;
  /** Negative rock offset. */
  tumbleDelay: number;
  opacity: number;
  blur: number;
  /** Crystal drawing symbol id; empty for specks and bokeh. */
  symbol: string;
}

/** Deterministic PRNG: same winter every reload, no hydration mismatch and easy tests. */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

function round(value: number, digits = 2): number {
  return Number(value.toFixed(digits));
}

/** Six specks per ten flakes, two crystals, two out-of-focus bokeh discs. */
const KIND_CYCLE: SnowflakeKind[] = [
  'speck',
  'speck',
  'crystal',
  'speck',
  'bokeh',
  'speck',
  'crystal',
  'speck',
  'speck',
  'bokeh',
];

export function buildSnowflakes(count = 46, seed = 0x5a0f2026): Snowflake[] {
  const random = mulberry32(seed);
  const flakes: Snowflake[] = [];

  for (let id = 0; id < count; id += 1) {
    const kind = KIND_CYCLE[id % KIND_CYCLE.length] ?? 'speck';
    let size: number;
    let duration: number;
    let opacity: number;
    let blur: number;
    let sway: number;
    let swayDuration: number;
    let drift: number;
    let tilt = 0;
    let rock = 0;
    let tumbleDuration = 0;
    let symbol = '';

    if (kind === 'bokeh') {
      // Close to the lens: large, soft, fast and barely opaque.
      size = 14 + random() * 20;
      duration = 11 + random() * 10;
      opacity = 0.12 + random() * 0.16;
      blur = 3 + random() * 4.5;
      sway = 18 + random() * 32;
      swayDuration = 5 + random() * 4;
      drift = (random() * 2 - 1) * 140;
    } else if (kind === 'crystal') {
      // Mid-distance dendrites: slow, tumbling gently, catching the light.
      size = 8 + random() * 10;
      duration = 19 + random() * 13;
      opacity = 0.42 + random() * 0.36;
      const blurRoll = random();
      blur = blurRoll < 0.4 ? blurRoll * 1.1 : 0;
      sway = 12 + random() * 24;
      swayDuration = 4 + random() * 3.5;
      drift = (random() * 2 - 1) * 90;
      tilt = random() * 60;
      rock = (random() < 0.5 ? -1 : 1) * (10 + random() * 28);
      tumbleDuration = 2.8 + random() * 3.4;
      symbol =
        SNOW_CRYSTAL_SYMBOLS[Math.floor(random() * SNOW_CRYSTAL_SYMBOLS.length)] ??
        SNOW_CRYSTAL_SYMBOLS[0];
    } else {
      // Far specks: tiny, crisp, numerous.
      size = 2 + random() * 3.2;
      duration = 15 + random() * 15;
      opacity = 0.5 + random() * 0.4;
      const blurRoll = random();
      blur = blurRoll < 0.35 ? blurRoll * 1.4 : 0;
      sway = 5 + random() * 16;
      swayDuration = 3 + random() * 3;
      drift = (random() * 2 - 1) * 80;
    }

    const delay = -random() * duration;
    const swayDelay = -random() * swayDuration;
    const tumbleDelay = tumbleDuration > 0 ? -random() * tumbleDuration : 0;

    flakes.push({
      id,
      kind,
      left: round(random() * 100, 3),
      size: round(size),
      duration: round(duration),
      delay: round(delay),
      drift: round(drift),
      sway: round(sway),
      swayDuration: round(swayDuration),
      swayDelay: round(swayDelay),
      tilt: round(tilt),
      rock: round(rock),
      tumbleDuration: round(tumbleDuration),
      tumbleDelay: round(tumbleDelay),
      opacity: round(opacity),
      blur: round(blur),
      symbol,
    });
  }

  return flakes;
}

export function snowflakeStyle(flake: Snowflake): Record<string, string> {
  const style: Record<string, string> = {
    left: `${flake.left}%`,
    width: `${flake.size}px`,
    height: `${flake.size}px`,
    animationDuration: `${flake.duration}s`,
    animationDelay: `${flake.delay}s`,
    opacity: String(flake.opacity),
    '--snow-drift': `${flake.drift}px`,
    '--snow-sway': `${flake.sway}px`,
    '--snow-sway-duration': `${flake.swayDuration}s`,
    '--snow-sway-delay': `${flake.swayDelay}s`,
    '--snow-tilt': `${flake.tilt}deg`,
    '--snow-rock': `${flake.rock}deg`,
    '--snow-tumble-duration': `${flake.tumbleDuration}s`,
    '--snow-tumble-delay': `${flake.tumbleDelay}s`,
  };
  if (flake.blur > 0) style.filter = `blur(${flake.blur}px)`;
  return style;
}
