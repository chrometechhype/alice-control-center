import { ACTION_READY_WAIT_MS, connectionManager } from './connection.ts';
import { AccError } from './errors.ts';
import { eventLog } from './events.ts';
import { getNowPlaying } from './nowPlaying.ts';
import type { AlicePlayerStatus, AliceTrackLogInfo, NowPlayingStatus } from '../shared/types.ts';

/**
 * The station ships `q cli`, a small console over the same local aliced socket that Alice's voice
 * uses. Its menu key `q` opens Text Input Query, the next line is the text itself (`Vins.TextInput`),
 * and `x` exits.
 *
 * The console reads keys line by line from an interactive stdin: feeding the whole script through a
 * pipe swallows both the menu key and the text without any request. A FIFO delivers each line on its
 * own, which is what actually produces a Vins.TextInput on station firmware.
 *
 * Player keys (p/n/l/o) in q cli are not connected to PlaybackControlCapability, so the player
 * buttons send voice-style text commands: "пауза", "продолжи", "следующий трек", "предыдущий трек".
 * Nothing here goes through the cloud and no OAuth token is involved — the station does the work itself.
 */
const CLI = '/system/vendor/quasar/q cli';
const MAX_TEXT = 300;
/** Personal-use guard: a scenario or a stuck key must not turn into a command flood. */
const MIN_GAP_MS = 2500;

export type AlicePlayerAction = 'play_pause' | 'play' | 'pause' | 'stop' | 'next' | 'prev';

const PLAYER_COMMANDS: Record<Exclude<AlicePlayerAction, 'play_pause'>, { text: string; label: string; paused: boolean }> = {
  play: { text: 'продолжи', label: 'Продолжить', paused: false },
  pause: { text: 'пауза', label: 'Пауза', paused: true },
  stop: { text: 'стоп', label: 'Стоп', paused: false },
  next: { text: 'следующий трек', label: 'Следующий трек', paused: false },
  prev: { text: 'предыдущий трек', label: 'Предыдущий трек', paused: false },
};

let queue: Promise<unknown> = Promise.resolve();
let lastRunAt = 0;
let lastAction: string | null = null;
let lastActionAt: number | null = null;
/** Best-effort local toggle for the combined play/pause button: the station does not report pause state. */
let playerPaused = false;

/** Resolve the text sent to Alice for a player action and the pause state after it. */
export function playerCommandFor(
  action: AlicePlayerAction,
  paused: boolean,
): { text: string; label: string; paused: boolean } {
  if (action === 'play_pause') {
    return playerCommandFor(paused ? 'play' : 'pause', paused);
  }
  const entry = PLAYER_COMMANDS[action];
  if (!entry) throw new AccError('BAD_PLAYER_ACTION', 'Неизвестная команда плеера', 400);
  return { text: entry.text, label: entry.label, paused: entry.paused };
}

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

/**
 * Build the remote shell script that feeds the console through a FIFO: menu key `q`, then the text
 * as a separate line, then `x` after `holdSeconds`. The text is quoted once, as-is; callers pass
 * only the phrase, without any CLI menu prefix.
 */
export function buildCliScript(text: string, holdSeconds: number): string {
  return [
    'FIFO="/tmp/acc-qcli.$$.fifo"',
    'OUT="/tmp/acc-qcli.$$.out"',
    'rm -f "$FIFO" "$OUT"',
    'mkfifo "$FIFO"',
    `${CLI} < "$FIFO" > "$OUT" 2>&1 &`,
    'PID=$!',
    'exec 3> "$FIFO"',
    'sleep 2',
    "printf 'q\\n' >&3",
    'sleep 2',
    `printf '%s\\n' ${shellQuote(text)} >&3`,
    `sleep ${holdSeconds}`,
    "printf 'x\\n' >&3",
    'sleep 1',
    'exec 3>&-',
    'sleep 1',
    'cat "$OUT"',
    'kill $PID 2>/dev/null',
    'rm -f "$FIFO" "$OUT"',
  ].join('\n');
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
    const result = await adapter.exec(buildCliScript(line, holdSeconds), {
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

/** Free-form Alice phrases change playback too — keep the local pause flag honest. */
function syncPausedFromPhrase(command: string): void {
  const lower = command.toLowerCase();
  if (/\b(пауза|паузу|поставь на паузу|останови|стоп|хватит)\b/.test(lower)) playerPaused = true;
  else if (/\b(продолжи|продолжить|играй|включи|возобнови)\b/.test(lower)) playerPaused = false;
}

export function isPlayerPaused(): boolean {
  return playerPaused;
}

export async function sendAliceCommand(text: string): Promise<{ sent: true; text: string }> {
  const command = normalizeCommand(text);
  await runCli(command);
  syncPausedFromPhrase(command);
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
  const entry = playerCommandFor(action, playerPaused);
  await runCli(entry.text);
  // Commit the toggle only after the station accepted the command.
  playerPaused = entry.paused;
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

/** Return the balanced JSON object starting at `open`, or null when the braces do not close. */
function extractJsonObject(text: string, open: number): string | null {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') inString = true;
    else if (char === '{') depth += 1;
    else if (char === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(open, index + 1);
    }
  }
  return null;
}

/** Timestamp at the start of a station log line (local wall-clock), if present. */
function parseLogTimestamp(line: string): number | null {
  const match = line.match(/(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?/);
  if (!match) return null;
  const value = new Date(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
  return Number.isNaN(value.getTime()) ? null : value.getTime();
}

/** Parse one `event=track_start` log line with a JSON `payload={...}`. */
export function parseTrackLogLine(line: string): AliceTrackLogInfo | null {
  const eventAt = line.indexOf('event=track_start');
  if (eventAt < 0) return null;
  const payloadAt = line.indexOf('payload=', eventAt);
  if (payloadAt < 0) return null;
  const open = line.indexOf('{', payloadAt);
  if (open < 0) return null;
  const json = extractJsonObject(line, open);
  if (!json) return null;
  try {
    const payload = JSON.parse(json) as Record<string, unknown>;
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
    const bitrate = Number(payload.bitrate ?? 0);
    return {
      trackId: payload.id === undefined || payload.id === null ? '' : String(payload.id),
      url: payload.url === undefined || payload.url === null ? '' : String(payload.url),
      bitrate: Number.isFinite(bitrate) ? bitrate : 0,
      codec: payload.codec === undefined || payload.codec === null ? '' : String(payload.codec),
      quality: payload.quality === undefined || payload.quality === null ? '' : String(payload.quality),
      startedAt: parseLogTimestamp(line) ?? Date.now(),
    };
  } catch {
    return null;
  }
}

/** Parse maind.log (and rotated .1) for the latest track_start event (local track info). */
export async function getCurrentTrackFromLogs(): Promise<AliceTrackLogInfo | null> {
  const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
  // Rotated file first, live file last: `tail -1` must return the newest line of the live log.
  const result = await adapter.exec(
    `grep -a 'event=track_start' /data/quasar/daemons_logs/maind.log.1 /data/quasar/daemons_logs/maind.log 2>/dev/null | tail -1`,
    { timeoutMs: 10_000, maxBytes: 32_000 },
  );
  const line = result.stdout.trim();
  if (!line) return null;
  return parseTrackLogLine(line);
}

export function getAlicePlayerStatus(): AlicePlayerStatus {
  const nowPlaying = getNowPlaying() as NowPlayingStatus | null;
  return {
    connected: Boolean(connectionManager.getAdapter()?.isConnected()),
    nowPlaying,
    lastAction,
    lastActionAt,
    paused: playerPaused,
    localOnly: true,
  };
}
