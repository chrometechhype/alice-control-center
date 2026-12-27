import type { SceneDefinition, SceneRunResult, SceneStep, SceneStepResult } from '../shared/types.ts';
import { ACTION_READY_WAIT_MS, connectionManager } from './connection.ts';
import { eventLog } from './events.ts';
import { parseAmixerMaster } from './parse.ts';
import { allLedsOff, applyColors, requireZones } from './ledControl.ts';
import { animationDurationMs, sleep, startAnimation, stopAnimation } from './ledAnimation.ts';
import { buildScene } from './sceneDsl.ts';
import { speakWithAlice } from './aliceVoice.ts';
import { clearNowPlaying, setNowPlaying } from './nowPlaying.ts';
import { percentToRaw, percentToLevel, rawToPercent } from './volumeScale.ts';
import { clamp } from './util.ts';

/**
 * «Сцены» — named one-tap moods. Each one is a small ordered program of volume, ring light and
 * speech steps; a step that fails (ring missing on this model, Alice busy) is reported in the
 * result instead of hiding the steps that did work.
 */
export const SCENES: SceneDefinition[] = [
  {
    id: 'morning',
    name: 'Доброе утро',
    description: 'Средняя громкость, тёплое кольцо и короткое приветствие Алисы.',
    icon: 'sunrise',
    accent: '#FFB347',
    steps: [
      { kind: 'volume', volumePct: 45 },
      { kind: 'led', effect: 'gradient', colors: ['#FFB347', '#FF6B6B'], fps: 2, seconds: 8 },
      { kind: 'say', text: 'Доброе утро!' },
    ],
  },
  {
    id: 'night',
    name: 'Спокойной ночи',
    description: 'Тихая громкость, медленное дыхание кольца и пожелание спокойной ночи.',
    icon: 'moon',
    accent: '#7C6CFF',
    steps: [
      { kind: 'volume', volumePct: 12 },
      { kind: 'led', effect: 'breathe', colors: ['#1B1F3B', '#5B4FD6'], fps: 1, seconds: 12 },
      { kind: 'say', text: 'Спокойной ночи.' },
    ],
  },
  {
    id: 'cinema',
    name: 'Кино',
    description: 'Громкость для фильма и приглушённая фиолетовая подсветка.',
    icon: 'clapperboard',
    accent: '#B768FF',
    steps: [
      { kind: 'volume', volumePct: 65 },
      { kind: 'led', effect: 'solid', colors: ['#2A1B4E'], fps: 1, seconds: 10 },
    ],
  },
  {
    id: 'party',
    name: 'Вечеринка',
    description: 'Максимальная громкость, искры на кольце и бодрая фраза.',
    icon: 'party-popper',
    accent: '#FF2E93',
    steps: [
      { kind: 'volume', volumePct: 85 },
      { kind: 'led', effect: 'sparkle', colors: ['#FF2E93', '#00E5FF', '#FFE45E'], fps: 8, seconds: 20 },
      { kind: 'say', text: 'Зажигаем!' },
    ],
  },
  {
    id: 'quiet',
    name: 'Тишина',
    description: 'Громкость почти на нуле и кольцо выключено.',
    icon: 'volume-x',
    accent: '#8B95A8',
    steps: [
      { kind: 'volume', volumePct: 5 },
      { kind: 'ledOff' },
    ],
  },
  {
    id: 'focus',
    name: 'Фокус',
    description: 'Умеренная громкость и спокойная бегущая волна по кольцу.',
    icon: 'target',
    accent: '#00C2FF',
    steps: [
      { kind: 'volume', volumePct: 35 },
      { kind: 'led', effect: 'chase', colors: ['#00C2FF', '#0A2540'], fps: 4, seconds: 10 },
    ],
  },
];

export function sceneById(id: string): SceneDefinition | null {
  return SCENES.find((scene) => scene.id === id) ?? null;
}

function ledFramesFor(step: SceneStep): number[][][] {
  const zones = requireZones().length;
  const fps = clamp(step.fps ?? 2, 1, 30);
  const recipe = JSON.stringify({
    effect: step.effect ?? 'solid',
    colors: step.colors ?? ['#FFFFFF'],
    fps,
    frames: 16,
    intensity: 0.9,
    reverse: false,
  });
  // The empty description tells buildScene the recipe is already decided, same as automation.
  const built = buildScene(recipe, zones, '');
  const frames = built?.frames ?? [];
  if (!frames.length) throw new Error(`Не удалось собрать анимацию ${step.effect ?? 'solid'}`);
  return frames;
}

async function readMaster() {
  const result = await connectionManager.stationRead((adapter) =>
    adapter.exec('amixer sget Master', { timeoutMs: 10_000, maxBytes: 40_000 }),
  );
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || 'Не удалось прочитать громкость ALSA');
  }
  const parsed = parseAmixerMaster(result.stdout);
  const scale = connectionManager.getInfo()?.volumeScale ?? null;
  const onAliceScale = scale && parsed.raw != null ? rawToPercent(scale, parsed.raw) : null;
  return {
    volumePct: onAliceScale ?? parsed.volumePct,
    levelStep: scale && (onAliceScale ?? parsed.volumePct) != null
      ? percentToLevel(onAliceScale ?? parsed.volumePct ?? 0, scale)
      : null,
    level: parsed.raw,
    max: parsed.max,
    muted: parsed.muted,
    canMute: parsed.hasSwitch,
  };
}

async function setVolumePercent(percent: number): Promise<void> {
  const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
  const current = await readMaster();
  const scale = connectionManager.getInfo()?.volumeScale ?? null;
  const target = clamp(Math.round(percent), 0, 100);
  const raw = scale ? percentToRaw(scale, target, current.max) : null;
  const result = await adapter.exec(
    `amixer sset Master ${raw != null ? raw : `${target}%`}`,
    { timeoutMs: 10_000, maxBytes: 40_000 },
  );
  if (result.code !== 0) {
    throw new Error(result.stderr.trim() || 'Не удалось изменить громкость');
  }
}

/**
 * The ring animation runs on the station on its own timer; the scene only needs to know when the
 * show ends. A `say` step must fire while the ring is still lit, so the LED step starts the show
 * and returns immediately, and the scene awaits this handle only after all steps are done.
 */
interface PendingLed {
  finished: Promise<void>;
  cancel: () => void;
}

interface SceneRunContext {
  led: PendingLed | null;
}

function cancelPendingLed(ctx: SceneRunContext): void {
  ctx.led?.cancel();
  ctx.led = null;
}

function startSceneLed(
  step: SceneStep,
  ctx: SceneRunContext,
): Promise<{ effect: string; colors: string[]; seconds: number; fps: number }> {
  const frames = ledFramesFor(step);
  const fps = clamp(step.fps ?? 2, 1, 30);
  const seconds = clamp(step.seconds ?? 8, 0.5, 120);
  const repeat = Math.max(1, Math.ceil((seconds * fps) / frames.length));
  cancelPendingLed(ctx);
  return startAnimation({ frames, fps, repeat, loop: false }).then(() => {
    const durationMs = animationDurationMs(frames.length, fps, repeat);
    let resolveFinished: () => void = () => undefined;
    const finished = new Promise<void>((resolve) => {
      resolveFinished = resolve;
    });
    const timer = setTimeout(() => {
      if (ctx.led === handle) ctx.led = null;
      resolveFinished();
    }, durationMs);
    const handle: PendingLed = {
      finished,
      cancel: () => {
        clearTimeout(timer);
        resolveFinished();
      },
    };
    ctx.led = handle;
    return { effect: step.effect ?? 'solid', colors: step.colors ?? [], seconds, fps };
  });
}

async function runStep(step: SceneStep, ctx: SceneRunContext): Promise<SceneStepResult> {
  switch (step.kind) {
    case 'volume': {
      try {
        const target = clamp(Math.round(step.volumePct ?? 30), 0, 100);
        await setVolumePercent(target);
        return { kind: 'volume', ok: true, message: `Громкость ${target}%` };
      } catch (error) {
        return {
          kind: 'volume',
          ok: false,
          message: error instanceof Error ? error.message : 'Ошибка громкости',
        };
      }
    }
    case 'led': {
      try {
        const show = await startSceneLed(step, ctx);
        return {
          kind: 'led',
          ok: true,
          message: `Кольцо: ${show.effect} ${show.colors.join(' ')} ${show.seconds.toFixed(0)} с`,
        };
      } catch (error) {
        cancelPendingLed(ctx);
        return {
          kind: 'led',
          ok: false,
          message: error instanceof Error ? error.message : 'Ошибка LED',
        };
      }
    }
    case 'ledOff': {
      try {
        cancelPendingLed(ctx);
        // Stop the scene's show first: its loop would otherwise overwrite the black frame.
        await stopAnimation({ restore: false });
        // Solid black through applyColors also works on models without native «off».
        const zones = requireZones().length;
        await applyColors(Array.from({ length: zones }, () => [0, 0, 0]));
        await allLedsOff().catch(() => undefined);
        return { kind: 'ledOff', ok: true, message: 'Кольцо выключено' };
      } catch (error) {
        return {
          kind: 'ledOff',
          ok: false,
          message: error instanceof Error ? error.message : 'Ошибка LED',
        };
      }
    }
    case 'say': {
      const text = (step.text ?? '').trim();
      if (!text) return { kind: 'say', ok: false, message: 'Пустая фраза' };
      try {
        const adapter = connectionManager.requireAdapter();
        setNowPlaying({ kind: 'voice', title: text.slice(0, 60), detail: 'сцена' });
        let speech;
        try {
          speech = await speakWithAlice(adapter, text, { mood: step.mood ?? 'neutral' });
        } finally {
          clearNowPlaying('voice');
        }
        return {
          kind: 'say',
          ok: true,
          message: speech.completed
            ? `Алиса сказала «${text.slice(0, 40)}»`
            : `Алиса начала говорить «${text.slice(0, 40)}»`,
        };
      } catch (error) {
        return {
          kind: 'say',
          ok: false,
          message: error instanceof Error ? error.message : 'Алиса не ответила',
        };
      }
    }
    case 'pause': {
      const seconds = clamp(step.seconds ?? 1, 0.1, 30);
      await sleep(seconds * 1000);
      return { kind: 'pause', ok: true, message: `Пауза ${seconds} с` };
    }
    default:
      return { kind: step.kind, ok: false, message: 'Шаг не поддерживается' };
  }
}

/** Runs the scene end to end. Steps never throw; every outcome is captured in the returned list. */
export async function applyScene(scene: SceneDefinition): Promise<SceneRunResult> {
  const ctx: SceneRunContext = { led: null };
  const steps: SceneStepResult[] = [];
  for (const step of scene.steps) {
    steps.push(await runStep(step, ctx));
  }
  // The scene ends when its ring show does, not when the last step command was sent: a spoken
  // phrase runs alongside the LED timer instead of delaying it.
  if (ctx.led) {
    const pending = ctx.led;
    await pending.finished;
  }
  const ok = steps.some((step) => step.ok);
  const result: SceneRunResult = {
    sceneId: scene.id,
    name: scene.name,
    ranAt: Date.now(),
    ok,
    steps,
  };
  eventLog.append({
    level: ok ? 'info' : 'warn',
    module: 'scenes',
    operation: 'apply',
    result: ok ? 'ok' : 'error',
    message: `Сцена «${scene.name}»: ${steps.map((s) => `${s.ok ? '✓' : '✗'} ${s.message}`).join('; ')}`,
  });
  return result;
}
