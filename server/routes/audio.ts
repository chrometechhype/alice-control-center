import { Router } from 'express';
import multer from 'multer';
import { z } from 'zod';
import type { AudioState } from '../../shared/types.ts';
import { isStationWav } from '../audioConvert.ts';
import { ACTION_READY_WAIT_MS, connectionManager } from '../connection.ts';
import { AccError } from '../errors.ts';
import { eventLog } from '../events.ts';
import { asyncRoute, sendOk } from '../http.ts';
import { parseAmixerMaster } from '../parse.ts';
import { speakWithAlice, type AliceSpeechResult } from '../aliceVoice.ts';
import { assertPlayableSoundPath } from '../security/paths.ts';
import { findPlayers, playBufferOnStation, playDeviceFile } from '../voice.ts';
import { percentToLevel, percentToRaw, rawToPercent } from '../volumeScale.ts';
import { clamp } from '../util.ts';
import { clearNowPlaying, getNowPlaying, setNowPlaying } from '../nowPlaying.ts';

/** A background clip outlives the HTTP response; keep its now-playing badge bounded at 10 minutes. */
function scheduleBackgroundClear(title: string): void {
  const timer = setTimeout(() => {
    const current = getNowPlaying();
    if (current?.kind === 'sound' && current.title === title) clearNowPlaying('sound');
  }, 10 * 60_000);
  timer.unref?.();
}

export const audioRouter = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 24 * 1024 * 1024, files: 1 },
  defParamCharset: 'utf8',
});

/** ALSA `Master` is the same control Alice's own `set_volume.sh` writes, so both stay in sync. */
async function readMaster(): Promise<AudioState> {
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

audioRouter.get(
  '/',
  asyncRoute(async (_req, res) => {
    sendOk(res, await readMaster());
  }),
);

/** Writes a percentage the way quasar expects: through its own scale, not the ALSA percent. */
async function setMasterPercent(
  adapter: Awaited<ReturnType<typeof connectionManager.awaitReady>>,
  percent: number,
  current: AudioState,
): Promise<void> {
  const scale = connectionManager.getInfo()?.volumeScale ?? null;
  const raw = scale ? percentToRaw(scale, clamp(percent, 0, 100), current.max) : null;
  const result = await adapter.exec(
    `amixer sset Master ${raw != null ? raw : `${clamp(percent, 0, 100)}%`}`,
    { timeoutMs: 10_000, maxBytes: 40_000 },
  );
  if (result.code !== 0) {
    throw new AccError('AMIXER_FAILED', result.stderr.trim() || 'Не удалось изменить громкость', 502);
  }
}

/**
 * A phrase can be quieter than the room without the slider moving afterwards: the level is set,
 * spoken, and put back even if the speech fails. Night announcements asked for exactly this.
 */
async function speakAtVolume(
  adapter: Awaited<ReturnType<typeof connectionManager.awaitReady>>,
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
      await setMasterPercent(adapter, before.volumePct, before);
    } catch {
      // Restoring failed — the next read from the panel will show the real level anyway.
    }
  }
}

audioRouter.post(
  '/volume',
  asyncRoute(async (req, res) => {
    const parsed = z.object({ percent: z.number().int().min(0).max(100) }).safeParse(req.body);
    if (!parsed.success) {
      throw new AccError('BAD_VOLUME', 'Громкость должна быть от 0 до 100%', 400);
    }
    const percent = clamp(parsed.data.percent, 0, 100);
    const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
    const current = await readMaster();
    // Writing the register in quasar's units is what makes Alice agree with the slider: the same
    // raw value read back through her table returns the percentage the person just set.
    await setMasterPercent(adapter, percent, current);
    eventLog.append({
      level: 'info',
      module: 'audio',
      operation: 'volume',
      result: 'ok',
      message: `Громкость установлена на ${percent}%`,
    });
    sendOk(res, await readMaster());
  }),
);

audioRouter.post(
  '/mute',
  asyncRoute(async (req, res) => {
    const parsed = z.object({ muted: z.boolean() }).safeParse(req.body);
    if (!parsed.success) throw new AccError('BAD_REQUEST', 'Нужен параметр muted', 400);
    if (!(await readMaster()).canMute) {
      throw new AccError(
        'MUTE_UNSUPPORTED',
        'У регулятора Master на этой станции нет переключателя mute — тишины добивайтесь громкостью 0%.',
        400,
      );
    }
    const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
    const result = await adapter.exec(`amixer sset Master ${parsed.data.muted ? 'mute' : 'unmute'}`, {
      timeoutMs: 10_000,
      maxBytes: 40_000,
    });
    if (result.code !== 0) {
      throw new AccError('AMIXER_FAILED', result.stderr.trim() || 'Не удалось переключить звук', 502);
    }
    eventLog.append({
      level: 'info',
      module: 'audio',
      operation: 'mute',
      result: 'ok',
      message: parsed.data.muted ? 'Звук выключен' : 'Звук включён',
    });
    sendOk(res, await readMaster());
  }),
);

/** What the station can actually play with — the UI asks before enabling the buttons. */
audioRouter.get(
  '/players',
  asyncRoute(async (_req, res) => {
    sendOk(res, { players: await connectionManager.stationRead((adapter) => findPlayers(adapter)) });
  }),
);

/**
 * Plays a sound that already lives on the station. Nothing is written anywhere, so the clip never
 * ends up in the station's own library.
 */
audioRouter.post(
  '/play',
  asyncRoute(async (req, res) => {
    const parsed = z.object({ path: z.string().min(1).max(500) }).strict().safeParse(req.body);
    if (!parsed.success) throw new AccError('BAD_REQUEST', 'Нужен путь к звуку на станции', 400);
    const remotePath = assertPlayableSoundPath(parsed.data.path);
    const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
    const title = remotePath.split('/').pop() ?? 'звук';
    setNowPlaying({ kind: 'sound', title });
    let played: Awaited<ReturnType<typeof playDeviceFile>> | null = null;
    try {
      played = await playDeviceFile(adapter, remotePath);
      eventLog.append({
        level: 'info',
        module: 'audio',
        operation: 'play',
        result: 'ok',
        message: `Играем ${title}`,
        details: { ...played, path: remotePath },
      });
      sendOk(res, { ...played, path: remotePath });
    } finally {
      // A background clip is still sounding after the route returns: leave the badge and expire it.
      if (played && !played.finished) scheduleBackgroundClear(title);
      else clearNowPlaying('sound');
    }
  }),
);

/**
 * Plays audio the panel could not decode itself. A phone has no ffmpeg, but the browser it runs the
 * panel in does have hardware decoders, so the client converts the clip and brings the finished PCM:
 * by the time the bytes reach this route there is nothing left to decode, and no external binary is
 * needed anywhere. The station's `aplay` is unforgiving, so a file that is not PCM16 is refused here
 * rather than passed on to fail on the device.
 */
audioRouter.post(
  '/play-decoded',
  upload.single('file'),
  asyncRoute(async (req, res) => {
    const file = req.file;
    if (!file || !file.buffer.length) throw new AccError('FILE_REQUIRED', 'Не передан аудиофайл', 400);
    if (!isStationWav(file.buffer)) {
      throw new AccError(
        'NOT_STATION_PCM',
        'Панель прислала не PCM16 WAV — станция такой звук не примет',
        415,
      );
    }
    const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
    const title = file.originalname || 'звук из браузера';
    setNowPlaying({ kind: 'sound', title });
    let played: Awaited<ReturnType<typeof playBufferOnStation>> | null = null;
    try {
      played = await playBufferOnStation(adapter, file.buffer, 'wav');
    } finally {
      if (played && !played.finished) scheduleBackgroundClear(title);
      else clearNowPlaying('sound');
    }
    eventLog.append({
      level: 'info',
      module: 'audio',
      operation: 'play-decoded',
      result: 'ok',
      message: `Играем подготовленный звук (${Math.round(file.size / 1024)} КБ PCM)`,
      details: { ...played },
    });
    sendOk(res, played);
  }),
);

/**
 * Speaks a line with Alice's own voice. The phrase goes to the station's local speech capability
 * (`AliceCapability` / START_VOCALIZE), which synthesises it in Yandex's cloud and plays it through
 * the same TTS player Alice uses herself — no file, no third-party voice, nothing left behind.
 */
audioRouter.post(
  '/say',
  asyncRoute(async (req, res) => {
    const parsed = z
      .object({
        text: z.string().trim().min(1).max(2000),
        mood: z.enum(['neutral', 'calm', 'brisk', 'alert', 'care']).default('neutral'),
        volume: z.number().int().min(0).max(100).optional(),
      })
      .strict()
      .safeParse(req.body);
    if (!parsed.success) {
      throw new AccError('BAD_REQUEST', 'Текст для озвучки должен быть от 1 до 2000 символов', 400);
    }
    const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
    const speech = await speakAtVolume(adapter, parsed.data.volume, () =>
      speakWithAlice(adapter, parsed.data.text, { mood: parsed.data.mood }),
    );
    eventLog.append({
      level: 'info',
      module: 'audio',
      operation: 'say',
      result: 'ok',
      message: `Алиса сказала: ${parsed.data.text.slice(0, 60)}`,
      details: {
        engine: speech.engine,
        transport: speech.transport,
        durationMs: speech.durationMs,
        mood: parsed.data.mood,
        phrases: speech.phrases,
      },
    });
    sendOk(res, speech);
  }),
);
