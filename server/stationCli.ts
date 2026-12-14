import { ACTION_READY_WAIT_MS, connectionManager } from './connection.ts';
import { AccError } from './errors.ts';
import { eventLog } from './events.ts';
import { getNowPlaying } from './nowPlaying.ts';
import type { AlicePlayerStatus, NowPlayingStatus } from '../shared/types.ts';

/**
 * The station ships `q cli`, a small console over the same local aliced socket that Alice's voice
 * uses. `q <text>` is the text-input path (`Vins.TextInput`), `p/o/n/l` control the player. Nothing
 * here goes through the cloud and no OAuth token is involved — the station does the work itself.
 */
const CLI = '/system/vendor/quasar/q cli';
const MAX_TEXT = 300;
/** Personal-use guard: a scenario or a stuck key must not turn into a command flood. */
const MIN_GAP_MS = 2500;

export type AlicePlayerAction = 'play_pause' | 'pause' | 'next' | 'prev';

const PLAYER_KEYS: Record<AlicePlayerAction, { key: string; label: string }> = {
  play_pause: { key: 'p', label: 'Пауза/продолжить' },
  pause: { key: 'o', label: 'Пауза' },
  next: { key: 'n', label: 'Следующий трек' },
  prev: { key: 'l', label: 'Предыдущий трек' },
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
  return `( printf '%s\\n' ${shellQuote(line)}; sleep ${holdSeconds}; printf 'x\\n' ) | ${CLI}`;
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
  const entry = PLAYER_KEYS[action];
  if (!entry) throw new AccError('BAD_PLAYER_ACTION', 'Неизвестная команда плеера', 400);
  await runCli(entry.key, 1);
  lastAction = entry.label;
  lastActionAt = Date.now();
  eventLog.append({
    level: 'info',
    module: 'alice',
    operation: 'player',
    result: 'ok',
    message: `Плеер станции: ${entry.label.toLowerCase()}`,
  });
  return { sent: true, action };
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
