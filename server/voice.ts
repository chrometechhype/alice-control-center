import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { StationAdapter } from './adapters/StationAdapter.ts';
import { AccError } from './errors.ts';
import { isStationWav, MAX_SOURCE_BYTES, stationWavSeconds, toStationWav } from './audioConvert.ts';
import { audioRouteState } from './audioRoute.ts';

/**
 * One-shot playback: the panel puts a file into /tmp, plays it and removes it in the same remote
 * command, so nothing ever lands in the station's sound library.
 */
const TEMP_DIR = '/tmp';
/**
 * A clip longer than this plays in the background instead of holding the SSH channel open, and the
 * panel can no longer read the player's exit code — it reports «запустили» rather than «сыграли».
 */
const FOREGROUND_LIMIT_SECONDS = 180;

const PLAYERS = ['ffplay', 'mpv', 'gstreamer', 'paplay', 'aplay'] as const;
/** Only these decode by themselves; aplay and paplay need PCM the station's card already accepts. */
const FLEXIBLE_PLAYERS = ['ffplay', 'mpv', 'gstreamer'] as const;

export function quote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

let cachedPlayers: string[] | null = null;
let cachedAdapter: StationAdapter | null = null;

export async function findPlayers(adapter: StationAdapter): Promise<string[]> {
  if (cachedPlayers && cachedAdapter === adapter) return cachedPlayers;
  const probe = PLAYERS.map((bin) => `command -v ${bin} 2>/dev/null`).join('\n');
  const result = await adapter.exec(probe, { timeoutMs: 8000, maxBytes: 4000 });
  const found = result.stdout
    .split('\n')
    .map((line) => line.trim().toLowerCase())
    .filter(Boolean);
  cachedAdapter = adapter;
  cachedPlayers = PLAYERS.filter((bin) => found.some((line) => line.endsWith(`/${bin}`) || line === bin));
  return cachedPlayers;
}

export function commandFor(player: string, file: string, limitSeconds: number, device?: string): string {
  const target = quote(file);
  switch (player) {
    case 'ffplay':
      return `ffplay -nodisp -autoexit -t ${limitSeconds} -loglevel quiet ${target}`;
    case 'mpv':
      return `mpv --no-video --really-quiet --length-limit=${limitSeconds} ${target}`;
    case 'paplay':
      return `paplay ${target}`;
    case 'aplay':
      // Without -d a broken clip would hold the channel until the SSH timeout fires.
      // -D selects the panel's own FIFO while headphones are routed, otherwise the station default.
      return device
        ? `aplay -q -D ${device} -d ${limitSeconds} ${target}`
        : `aplay -q -d ${limitSeconds} ${target}`;
    case 'gstreamer':
      return `gst-launch-1.0 -q filesrc location=${target} ! decodebin ! audioconvert ! autoaudiosink`;
    default:
      throw new AccError('NO_AUDIO_PLAYER', `Неизвестный плеер ${player}`, 500);
  }
}

export interface PlaybackResult {
  player: string;
  seconds: number;
  /** True when ffmpeg on the computer rewrote the clip into the station's PCM format. */
  converted: boolean;
  /** False for long clips that keep playing after the command returned. */
  finished: boolean;
}

/** Unknown-length clips (played by ffplay/mpv straight from the file) get a two-minute ceiling. */
function playLimit(seconds: number): number {
  return seconds > 0 ? Math.ceil(seconds) + 5 : 120;
}

async function run(
  adapter: StationAdapter,
  command: string,
  seconds: number,
): Promise<{ result: 'ok' | 'failed' | 'background'; message: string }> {
  const limit = Math.max(5, Math.ceil(Math.min(seconds || 120, FOREGROUND_LIMIT_SECONDS)) + 12);
  if (seconds > FOREGROUND_LIMIT_SECONDS) {
    await adapter.exec(`${command} > /dev/null 2>&1 &`, { timeoutMs: 15_000, maxBytes: 4000 });
    return { result: 'background', message: 'Клип длиннее трёх минут — играем в фоне' };
  }
  // The exit code is the only proof the card accepted the stream: aplay prints «Sample format non
  // available» and the panel used to call that a success.
  const probe = `{ ${command}; echo "ACC_RC=$?"; } 2>&1`;
  const exec = await adapter.exec(probe, {
    timeoutMs: (limit + 12) * 1000,
    maxBytes: 20_000,
  });
  const code = Number(/ACC_RC=(\d+)/.exec(exec.stdout)?.[1] ?? exec.code);
  const noise = exec.stdout.replace(/ACC_RC=\d+\s*/g, '').trim();
  if (code === 0) return { result: 'ok', message: '' };
  return { result: 'failed', message: noise || `Плеер завершился с кодом ${code}` };
}

/**
 * A clip can be a few minutes long, and on the routed path several overlapping aplay processes would
 * write into the same named pipe at once, interleaving bytes. Everything that plays through the
 * panel therefore goes through one queue. A long background clip keeps its turn for its expected
 * duration (capped at ten minutes) instead of letting the next clip jump into the middle of it.
 */
let clipTail: Promise<void> = Promise.resolve();

async function queued<T>(task: () => Promise<T>, holdAfter?: (value: T) => number): Promise<T> {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const previous = clipTail;
  clipTail = previous.then(() => gate, () => gate);
  await previous.catch(() => undefined);
  let holdMs = 0;
  try {
    const value = await task();
    holdMs = holdAfter?.(value) ?? 0;
    return value;
  } finally {
    if (holdMs > 0) {
      setTimeout(release, holdMs).unref();
    } else {
      release();
    }
  }
}

function missingClipDevice(message: string): boolean {
  return /Unknown PCM|audio open error|No such file or directory|cannot open slave|Invalid argument/i.test(
    message,
  );
}

async function playBufferNow(
  adapter: StationAdapter,
  source: Buffer,
  ext: string,
): Promise<PlaybackResult> {
  const players = await findPlayers(adapter);
  if (!players.length) {
    throw new AccError(
      'NO_AUDIO_PLAYER',
      'На станции не нашлось плеера (aplay, paplay, ffplay, mpv, gstreamer). Проверьте, что ALSA-утилиты на месте.',
      502,
    );
  }
  const flexible = players.find((bin) => (FLEXIBLE_PLAYERS as readonly string[]).includes(bin));
  const alreadyPcm = ext === 'wav' && isStationWav(source);
  let data = source;
  let player = flexible ?? players[0];
  let seconds = alreadyPcm ? stationWavSeconds(source) : 0;
  let converted = false;
  if (!flexible) {
    // A raw-PCM-only station must play through aplay, which both accepts our WAV and supports the
    // dedicated acc_clip PCM while headphones are routed. paplay cannot be steered away from the
    // voice FIFO, so it is only a fallback when aplay is absent.
    player = players.includes('aplay') ? 'aplay' : players[0];
    if (!alreadyPcm) {
      const prepared = await toStationWav(source);
      data = prepared.data;
      seconds = prepared.seconds;
      converted = true;
    }
  }
  // Two overlapping plays in the same millisecond must not share a temp file; the random suffix
  // keeps the second write from clobbering (and the second rm from deleting) the first.
  const file = `${TEMP_DIR}/acc-play-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}.${converted ? 'wav' : ext}`;
  const route = player === 'aplay' ? await audioRouteState(adapter, 5_000).catch(() => null) : null;
  // While the unified headphone route is active, default playback is Alice's voice FIFO. Clips need
  // their own PCM so a simultaneous reply does not corrupt bytes in the same pipe.
  const devices: Array<string | undefined> = route?.on ? ['acc_clip', undefined] : [undefined];
  let played: { result: 'ok' | 'failed' | 'background'; message: string } | null = null;
  let playError: unknown = null;
  try {
    for (let attempt = 0; attempt < devices.length; attempt += 1) {
      await adapter.writeFile(file, data, 0o600);
      // A subshell so the cleanup runs and `exit` leaves the outer shell alive to report the code.
      const command = `( ${commandFor(player, file, playLimit(seconds), devices[attempt])}; rc=$?; rm -f ${quote(file)}; exit $rc )`;
      played = await run(adapter, command, seconds);
      if (played.result !== 'failed') break;
      if (devices[attempt] && missingClipDevice(played.message)) {
        // A stale route cache or an older station layout without acc_clip: fall back to the default
        // PCM, which still goes through the mixer's voice FIFO while the route is up.
        continue;
      }
      break;
    }
  } catch (error) {
    playError = error;
    throw error;
  } finally {
    if (!played || played.result === 'failed' || playError) {
      await adapter.exec(`rm -f ${quote(file)}`, { timeoutMs: 5_000, maxBytes: 1_000 }).catch(() => undefined);
    }
  }
  const outcome = played ?? { result: 'failed' as const, message: 'Плеер не запустился' };
  if (outcome.result === 'failed') {
    throw new AccError(
      'PLAYBACK_FAILED',
      `Станция не смогла воспроизвести звук: ${outcome.message}`,
      502,
    );
  }
  return {
    player,
    seconds: Math.round(seconds * 10) / 10,
    converted,
    finished: outcome.result === 'ok',
  };
}

/**
 * Plays an arbitrary audio buffer on the station. Formats the card cannot take are decoded by
 * ffmpeg on the computer first, because the station's own `aplay` has no resampling plugin.
 */
export async function playBufferOnStation(
  adapter: StationAdapter,
  source: Buffer,
  ext: string,
): Promise<PlaybackResult> {
  return queued(
    () => playBufferNow(adapter, source, ext),
    (result) =>
      result.finished ? 0 : Math.round(Math.min(Math.max(result.seconds, 1), 600) * 1000) + 3_000,
  );
}

/** Plays a file that already lives on the station by reading it back and streaming it to the card. */
export async function playDeviceFile(adapter: StationAdapter, remotePath: string): Promise<PlaybackResult> {
  const ext = path.posix.extname(remotePath).replace('.', '').toLowerCase() || 'bin';
  const data = await adapter.readFile(remotePath, MAX_SOURCE_BYTES);
  return playBufferOnStation(adapter, data, ext);
}
