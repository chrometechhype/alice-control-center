import { ACTION_READY_WAIT_MS, connectionManager } from './connection.ts';
import { AccError } from './errors.ts';
import { eventLog } from './events.ts';
import { getNowPlaying } from './nowPlaying.ts';
import type { AlicePlayerStatus, NowPlayingStatus } from '../shared/types.ts';

/**
 * The station ships `q cli`, a small console over the same local aliced socket that Alice's voice
 * uses. `q <text>` is the text-input path (`Vins.TextInput`).
 * 
 * Player keys (p/n/l/o) in q cli do NOT work — they hit "Not connected to PlaybackControlCapability".
 * Instead we send voice-style text commands to Alice: "пауза", "продолжи", "следующий трек", "предыдущий трек".
 * Nothing here goes through the cloud and no OAuth token is involved — the station does the work itself.
 */
const CLI = '/system/vendor/quasar/q cli';
const MAX_TEXT = 300;
/** Personal-use guard: a scenario or a stuck key must not turn into a command flood. */
const MIN_GAP_MS = 2500;

export type AlicePlayerAction = 'play_pause' | 'pause' | 'next' | 'prev';

const PLAYER_COMMANDS: Record<AlicePlayerAction, { text: string; label: string }> = {
  play_pause: { text: 'продолжи', label: 'Продолжить' },
  pause: { text: 'пауза', label: 'Пауза' },
  next: { text: 'следующий трек', label: 'Следующий трек' },
  prev: { text: 'предыдущий трек', label: 'Предыдущий трек' },
};

let queue: Promise<unknown> = Promise.resolve();
let lastRunAt = 0;
let lastAction: string | null = null;
let lastActionAt: number | null = null;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Single-quote for the station's busybox shell; the text itself is never interpolated raw. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

function normalizeCommand(text: string): string {
  const cleaned = text
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) throw new AccError('EMPTY_ALICE_COMMAND', 'Введите команду для Алисы', 400);
  return cleaned.slice(0, MAX_TEXT);
}

function scriptFor(line: string, holdSeconds: number): string {
  // Use printf with explicit UTF-8 locale; escape backslashes and special chars for shell
  const escaped = line
    .replace(/\\/g, '\\\\')
    .replace(/'/g, "'\\''");
  return `( export LANG=ru_RU.UTF-8 LC_ALL=ru_RU.UTF-8; printf 'q %s\\n' '${escaped}'; sleep ${holdSeconds}; printf 'x\\n' ) | ${CLI}`;
}

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const next = queue.then(task, task);
  queue = next.catch(() => undefined);
  return next;
}

async function runCli(line: string, holdSeconds = 2): Promise<void> {
  await enqueue(async () => {
    const gap = Date.now() - lastRunAt;
    if (gap < MIN_GAP_MS) await delay(MIN_GAP_MS - gap);
    lastRunAt = Date.now();
    const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
    const result = await adapter.exec(scriptFor(line, holdSeconds), {
      timeoutMs: 30_000,
      maxBytes: 300_000,
    });
    const output = `${result.stdout}\n${result.stderr}`;
    if (result.code !== 0 && !output.includes('Commands:')) {
      throw new AccError(
        'ALICE_CLI_FAILED',
        result.stderr.trim().slice(0, 300) || 'Станция не приняла локальную команду',
        502,
      );
    }
    if (!output.includes('Commands:')) {
      throw new AccError(
        'ALICE_CLI_UNSUPPORTED',
        'Прошивка не предоставляет q cli — локальный ввод Алисы недоступен.',
        501,
      );
    }
  });
}

export async function sendAliceCommand(text: string): Promise<{ sent: true; text: string }> {
  const command = normalizeCommand(text);
  await runCli(`q ${command}`);
  lastAction = 'command';
  lastActionAt = Date.now();
  eventLog.append({
    level: 'info',
    module: 'alice',
    operation: 'command',
    result: 'ok',
    message: `Алисе отправлена команда «${command.slice(0, 80)}»`,
  });
  return { sent: true, text: command };
}

export async function sendPlayerAction(
  action: AlicePlayerAction,
): Promise<{ sent: true; action: AlicePlayerAction }> {
  const entry = PLAYER_COMMANDS[action];
  if (!entry) throw new AccError('BAD_PLAYER_ACTION', 'Неизвестная команда плеера', 400);
  await runCli(`q ${entry.text}`);
  lastAction = entry.label;
  lastActionAt = Date.now();
  eventLog.append({
    level: 'info',
    module: 'alice',
    operation: 'player',
    result: 'ok',
    message: `Плеер станции (через Алису): ${entry.text}`,
  });
  return { sent: true, action };
}

/** Parse maind.log (and .1) for the latest track_start event (local track info). */
export async function getCurrentTrackFromLogs(): Promise<{
  trackId: string;
  url: string;
  bitrate: number;
  codec: string;
  quality: string;
  startedAt: number;
} | null> {
  const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
  // Check both maind.log and maind.log.1 (rotated) - combined search
  const result = await adapter.exec(
    `grep -a 'event=track_start' /data/quasar/daemons_logs/maind.log /data/quasar/daemons_logs/maind.log.1 2>/dev/null | tail -1`,
    { timeoutMs: 10_000, maxBytes: 10_000 }
  );
  const line = result.stdout.trim();
  if (!line) return null;

  // Extract JSON payload from log line: ... event=track_start, payload={...}
  const match = line.match(/event=track_start,\s*payload=(\{.+\})$/);
  if (!match) return null;

  try {
    const payload = JSON.parse(match[1]);
    return {
      trackId: payload.id ?? '',
      url: payload.url ?? '',
      bitrate: payload.bitrate ?? 0,
      codec: payload.codec ?? '',
      quality: payload.quality ?? '',
      startedAt: Date.now(), // approximate; log timestamp parsing would need more work
    };
  } catch {
    return null;
  }
}

export function getAlicePlayerStatus(): AlicePlayerStatus {
  const nowPlaying = getNowPlaying() as NowPlayingStatus | null;
  return {
    connected: Boolean(connectionManager.getAdapter()?.isConnected()),
    nowPlaying,
    lastAction,
    lastActionAt,
    localOnly: true,
  };
}
