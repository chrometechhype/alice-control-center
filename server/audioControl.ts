import type { AudioState } from '../shared/types.ts';
import type { AliceSpeechResult } from './aliceVoice.ts';
import { connectionManager } from './connection.ts';
import { AccError } from './errors.ts';
import { parseAmixerMaster } from './parse.ts';
import { percentToLevel, percentToRaw, rawToPercent } from './volumeScale.ts';
import { clamp } from './util.ts';

type ReadyAdapter = Awaited<ReturnType<typeof connectionManager.awaitReady>>;

/** ALSA `Master` is the same control Alice's own `set_volume.sh` writes, so both stay in sync. */
export async function readMaster(): Promise<AudioState> {
  const result = await connectionManager.stationRead((adapter) =>
    adapter.exec('amixer sget Master', { timeoutMs: 10_000, maxBytes: 40_000 }),
  );
  if (result.code !== 0) {
    throw new AccError(
      'AMIXER_FAILED',
      result.stderr.trim() || 'Не удалось прочитать громкость ALSA',
      502,
    );
  }
  const parsed = parseAmixerMaster(result.stdout);
  const scale = connectionManager.getInfo()?.volumeScale ?? null;
  const onAliceScale = scale && parsed.raw != null ? rawToPercent(scale, parsed.raw) : null;
  const volumePct = onAliceScale ?? parsed.volumePct;
  return {
    volumePct,
    levelStep: scale && volumePct != null ? percentToLevel(volumePct, scale) : null,
    level: parsed.raw,
    max: parsed.max,
    muted: parsed.muted,
    canMute: parsed.hasSwitch,
  };
}

async function writeMaster(adapter: ReadyAdapter, value: string): Promise<void> {
  const result = await adapter.exec(`amixer sset Master ${value}`, {
    timeoutMs: 10_000,
    maxBytes: 40_000,
  });
  if (result.code !== 0) {
    throw new AccError('AMIXER_FAILED', result.stderr.trim() || 'Не удалось изменить громкость', 502);
  }
}

/** Writes an ALSA register value verbatim — the only lossless way to put back a level read earlier. */
export async function setMasterRaw(adapter: ReadyAdapter, raw: number): Promise<void> {
  await writeMaster(adapter, String(Math.max(0, Math.round(raw))));
}

/** Writes a percentage the way quasar expects: through its own scale, not the ALSA percent. */
export async function setMasterPercent(
  adapter: ReadyAdapter,
  percent: number,
  current: AudioState,
): Promise<void> {
  const scale = connectionManager.getInfo()?.volumeScale ?? null;
  const raw = scale ? percentToRaw(scale, clamp(percent, 0, 100), current.max) : null;
  await writeMaster(
    adapter,
    raw != null ? String(raw) : `${clamp(percent, 0, 100)}%`,
  );
}

/**
 * A phrase can be quieter than the room without the slider moving afterwards: the level is set,
 * spoken, and put back even if the speech fails. Night announcements asked for exactly this.
 */
export async function speakAtVolume(
  adapter: ReadyAdapter,
  percent: number | undefined,
  speak: () => Promise<AliceSpeechResult>,
): Promise<AliceSpeechResult> {
  if (percent == null) return speak();
  const before = await readMaster();
  if (before.volumePct == null) return speak();
  try {
    await setMasterPercent(adapter, percent, before);
    return await speak();
  } finally {
    try {
      // Percentage round-trips through quasar's table are lossy (233 -> 90% -> 235); put the
      // exact register value back so the slider never drifts after an announcement.
      if (before.level != null) await setMasterRaw(adapter, before.level);
      else await setMasterPercent(adapter, before.volumePct, before);
    } catch {
      // Restoring failed — the next read from the panel will show the real level anyway.
    }
  }
}
