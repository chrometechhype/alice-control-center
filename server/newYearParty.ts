import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { NewYearPartyStatus } from '../shared/types.ts';
import type { StationAdapter } from './adapters/StationAdapter.ts';
import { sliceStationWav, toStationWav, type StationWavSlice } from './audioConvert.ts';
import { ACTION_READY_WAIT_MS, connectionManager } from './connection.ts';
import { ownerMode, projectRoot } from './config.ts';
import { eventLog } from './events.ts';
import { NEW_YEAR_WINDOW_MS, newYearWindowStart, nextNewYearAt } from './newYearTime.ts';
import { shQuote } from './util.ts';

/**
 * Новогодняя вечеринка 31 декабря: за 1:30 до полуночи на станции включается трек
 * SNOWDOWN THEME, в панели открывается мини-игра «Снежный тир», а ровно в 00:00 трек
 * останавливается и Алиса говорит поздравление. Всё расписание и звук живут в backend —
 * закрытый Chrome или фоновая вкладка на запуск и озвучку не влияют.
 */
export const NEW_YEAR_PARTY_TRACK_TITLE = 'SNOWDOWN THEME (NOW SHOOT!)';
export const NEW_YEAR_PARTY_TRACK_URL = 'https://www.youtube.com/watch?v=NytHsQ0rfno';
export const NEW_YEAR_PARTY_DURATION_MS = 90_000;
/** Подготовка начинается за 3 минуты до полуночи: конвертация и загрузка WAV на станцию. */
export const NEW_YEAR_PARTY_PREP_LEAD_MS = 180_000;
export const NEW_YEAR_PARTY_RETRY_MS = 5_000;
export const NEW_YEAR_PARTY_TICK_MS = 1000;
export const NEW_YEAR_PARTY_TRACK_FILE = path.join(
  projectRoot,
  'server/assets/new-year/snowdown-theme.m4a',
);

const REMOTE_FILE_GLOB = '/tmp/acc-newyear-party-'
const REMOTE_WAV = (year: number): string => `${REMOTE_FILE_GLOB}${year}.wav`;
const REMOTE_STREAM = (year: number): string => `${REMOTE_FILE_GLOB}${year}.stream.wav`;
const REMOTE_PID = (year: number): string => `${REMOTE_FILE_GLOB}${year}.pid`;
/** Запас на SSH-запуск и `sleep 0.2` до первого сэмпла, чтобы станция не отставала от раунда. */
export const NEW_YEAR_STREAM_LEAD_MS = 400;

export const newYearPartyEvents = new EventEmitter();

export type NewYearPartyPhase = 'idle' | 'preparing' | 'ready' | 'playing' | 'done';

export type NewYearPartyLog = (entry: {
  level: 'info' | 'warn' | 'error';
  ok: boolean;
  operation: 'party-prepare' | 'party-start' | 'party-stop';
  message: string;
  details?: unknown;
}) => void;

function defaultLog(entry: Parameters<NewYearPartyLog>[0]): void {
  eventLog.append({
    level: entry.level === 'warn' ? 'warn' : entry.level === 'error' ? 'error' : 'info',
    module: 'new-year',
    operation: entry.operation,
    result: entry.ok ? 'ok' : 'error',
    message: entry.message,
    details: entry.details,
  });
}

let cachedWav: Buffer | null = null;

async function loadStationWav(): Promise<Buffer> {
  if (cachedWav) return cachedWav;
  const source = fs.readFileSync(NEW_YEAR_PARTY_TRACK_FILE);
  const converted = await toStationWav(source);
  cachedWav = converted.data;
  return cachedWav;
}

let preparing: { year: number; promise: Promise<void> } | null = null;

async function doPreparePartyTrack(year: number): Promise<void> {
  const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
  const wav = await loadStationWav();
  const remote = REMOTE_WAV(year);
  // Игровой раунд и вечеринка делят один WAV: если он уже лежит на станции целиком, не льём заново.
  try {
    const existing = await adapter.stat(remote);
    if (existing.isFile && existing.size === wav.length) return;
  } catch {
    // Файла ещё нет — заливаем.
  }
  await adapter.writeFile(remote, wav, 0o600);
  const stat = await adapter.stat(remote);
  if (!stat.isFile || stat.size !== wav.length) {
    throw new Error(`Трек записан не целиком: ${stat.size} из ${wav.length} байт`);
  }
}

/** Конвертирует трек в формат станции и заранее кладёт его в /tmp, чтобы старт был мгновенным. */
export function preparePartyTrackWithStation(year: number): Promise<void> {
  if (preparing?.year === year) return preparing.promise;
  const promise = doPreparePartyTrack(year).finally(() => {
    if (preparing?.promise === promise) preparing = null;
  });
  preparing = { year, promise };
  return promise;
}

function killPartyShellCommand(): string {
  return (
    `for p in ${REMOTE_FILE_GLOB}*.pid; do ` +
    `[ -f "$p" ] || continue; pid=$(cat "$p" 2>/dev/null); ` +
    `if [ -n "$pid" ]; then kill "$pid" 2>/dev/null || true; fi; ` +
    `done; ` +
    // aplay не всегда умирает от SIGTERM — добиваем все процессы нашего трека, даже осиротевшие.
    `for p in $(ps w 2>/dev/null | grep '[a]play -q /tmp/acc-newyear-party-' | sed 's/^ *//; s/ .*//'); do ` +
    `kill -9 "$p" 2>/dev/null || true; done; ` +
    `rm -f ${REMOTE_FILE_GLOB}*.pid ${REMOTE_FILE_GLOB}*.stream.wav`
  );
}

function stopPartyShellCommand(): string {
  return `${killPartyShellCommand()}; rm -f ${REMOTE_FILE_GLOB}*.wav`;
}

export async function startPartyTrackWithStation(year: number): Promise<void> {
  const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
  const file = shQuote(REMOTE_WAV(year));
  const pid = shQuote(REMOTE_PID(year));
  const command =
    `command -v aplay >/dev/null 2>&1 || { echo NO_APLAY; exit 127; }; ` +
    // Kill a previous run but keep the pre-uploaded WAV: the stop cleanup removes WAVs too.
    `${killPartyShellCommand()}; ` +
    `[ -f ${file} ] || { echo NO_TRACK; exit 44; }; ` +
    `( aplay -q ${file} </dev/null >/dev/null 2>&1 & echo $! > ${pid} ); ` +
    `sleep 0.2; pid=$(cat ${pid} 2>/dev/null); ` +
    `if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then echo NOT_RUNNING; exit 1; fi; echo ok`;
  const result = await adapter.exec(command, { timeoutMs: 10_000, maxBytes: 4000 });
  if (result.code !== 0) {
    throw new Error(
      result.stdout.trim() || result.stderr.trim() || `aplay завершился с кодом ${result.code}`,
    );
  }
}

/** Гасит трек и убирает временные файлы со станции. Идемпотентно, ошибки глотает вызывающий. */
export async function stopPartyPlayback(adapter: StationAdapter): Promise<void> {
  await adapter.exec(stopPartyShellCommand(), { timeoutMs: 5_000, maxBytes: 2000 });
}

/**
 * Команда станции для потокового трека: `aplay` читает WAV из FIFO, а backend льёт туда
 * вырезанный с текущей позиции WAV через stdin SSH-канала. 17 МБ больше не ждут заливки в /tmp
 * перед первым сэмплом. Имя FIFO начинается с `/tmp/acc-newyear-party-`, поэтому общий kill
 * находит и гасит этот `aplay` вместе с вечеринкой.
 */
export function buildSnowdownStreamCommand(year: number): string {
  const file = shQuote(REMOTE_STREAM(year));
  const pid = shQuote(REMOTE_PID(year));
  return (
    `command -v aplay >/dev/null 2>&1 || { echo NO_APLAY; exit 127; }; ` +
    `command -v mkfifo >/dev/null 2>&1 || { echo NO_MKFIFO; exit 126; }; ` +
    `${killPartyShellCommand()}; ` +
    `rm -f ${file}; mkfifo ${file} || { echo NO_FIFO; exit 45; }; ` +
    // Без подоболочки: иначе `wait` не видит aplay и команда завершается, не дождавшись конца трека.
    `aplay -q ${file} </dev/null >/dev/null 2>&1 & echo $! > ${pid}; ` +
    `sleep 0.2; pid=$(cat ${pid} 2>/dev/null); ` +
    `if [ -z "$pid" ] || ! kill -0 "$pid" 2>/dev/null; then rm -f ${file}; echo NOT_RUNNING; exit 1; fi; ` +
    `echo READY; ` +
    `cat > ${file}; ` +
    `wait "$pid"; ` +
    `rm -f ${file} ${pid}`
  );
}

export interface SnowdownTrackStartResult {
  playing: boolean;
  offsetMs?: number;
  reason?: string;
}

function streamSnowdownTrack(
  adapter: StationAdapter,
  year: number,
  slice: StationWavSlice,
): Promise<SnowdownTrackStartResult> {
  const streamExec = adapter.streamExec?.bind(adapter);
  if (!streamExec) {
    return Promise.reject(new Error('Транспорт станции не поддерживает потоковый звук'));
  }
  const command = buildSnowdownStreamCommand(year);
  return new Promise<SnowdownTrackStartResult>((resolve, reject) => {
    let output = '';
    let settled = false;
    let startTimer: NodeJS.Timeout | null = null;

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      if (startTimer) clearTimeout(startTimer);
      reject(error instanceof Error ? error : new Error(String(error)));
    };

    const ready = (): void => {
      if (settled) return;
      settled = true;
      if (startTimer) clearTimeout(startTimer);
      resolve({ playing: true, offsetMs: Math.round(slice.offsetMs) });
    };

    const running = streamExec(command, {
      input: slice.data,
      endInput: true,
      timeoutMs: Math.max(30_000, Math.ceil(slice.durationMs) + 30_000),
      onStdout: (chunk) => {
        if (output.length < 4000) output += chunk.toString('utf8');
        if (output.includes('READY')) ready();
      },
    });
    running.then(
      (result) => {
        if (settled) return;
        const detail =
          output.trim() ||
          result.stderr.trim() ||
          `aplay завершился с кодом ${result.code ?? 'тайм-аута'}`;
        fail(new Error(detail));
      },
      (error) => fail(error),
    );
    startTimer = setTimeout(() => {
      if (settled) return;
      fail(new Error('Станция не подтвердила запуск трека'));
      void adapter.exec(killPartyShellCommand(), { timeoutMs: 5_000, maxBytes: 2000 }).catch(() => undefined);
    }, 15_000);
    startTimer.unref?.();
  });
}

/**
 * Музыка «Снежного тира» потоком с текущей позиции раунда. `elapsedMs` — позиция в момент
 * запроса; пока ждём станцию и готовим WAV, позиция продолжает идти, поэтому к срезу
 * прибавляется прошедшее время и небольшой запас на запуск `aplay`.
 */
export async function startSnowdownTrackWithStation(
  year: number,
  elapsedMs = 0,
): Promise<SnowdownTrackStartResult> {
  const requestedAt = Date.now();
  const baseElapsed = Number.isFinite(elapsedMs) && elapsedMs > 0 ? elapsedMs : 0;
  const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
  const wav = await loadStationWav();
  const targetOffsetMs =
    baseElapsed + Math.max(0, Date.now() - requestedAt) + NEW_YEAR_STREAM_LEAD_MS;
  const slice = sliceStationWav(wav, targetOffsetMs);
  if (!slice) return { playing: false, reason: 'track-ended' };
  return streamSnowdownTrack(adapter, year, slice);
}

export async function stopSnowdownTrackWithStation(): Promise<void> {
  const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
  await adapter.exec(killPartyShellCommand(), { timeoutMs: 5_000, maxBytes: 2000 });
}

/** После полуночи статус ещё держит завершённую вечеринку, пока Алиса говорит поздравление. */
export const NEW_YEAR_PARTY_HOLD_MS = NEW_YEAR_WINDOW_MS;

function partyYearFor(current: Date): { year: number; startsAt: number; endsAt: number } {
  const currentMs = current.getTime();
  // After midnight the next New Year is a year away, but the panel still needs the window that
  // just ended to show the final screen and to stop the track; hold that schedule for the
  // greeting window (same 15 minutes as the greeting catch-up).
  const passedYear = current.getFullYear();
  const passedStart = newYearWindowStart(passedYear);
  if (currentMs >= passedStart && currentMs < passedStart + NEW_YEAR_PARTY_HOLD_MS) {
    return {
      year: passedYear,
      startsAt: passedStart - NEW_YEAR_PARTY_DURATION_MS,
      endsAt: passedStart,
    };
  }
  const endsAt = nextNewYearAt(current);
  return {
    year: new Date(endsAt).getFullYear(),
    startsAt: endsAt - NEW_YEAR_PARTY_DURATION_MS,
    endsAt,
  };
}

export interface NewYearPartyControllerOptions {
  now?: () => Date;
  enabled?: () => boolean;
  prepare?: (year: number) => Promise<void>;
  start?: (year: number) => Promise<void>;
  stop?: () => Promise<void>;
  prepLeadMs?: number;
  retryMs?: number;
  tickMs?: number;
  log?: NewYearPartyLog;
  onState?: (status: NewYearPartyStatus) => void;
}

export interface NewYearPartyController {
  tick: () => Promise<boolean>;
  start: () => void;
  stop: () => void;
  status: () => NewYearPartyStatus;
}

export function createNewYearPartyController(
  options: NewYearPartyControllerOptions = {},
): NewYearPartyController {
  const now = options.now ?? (() => new Date());
  const enabled = options.enabled ?? (() => ownerMode());
  const prepare = options.prepare ?? preparePartyTrackWithStation;
  const startPlayback = options.start ?? startPartyTrackWithStation;
  const stopPlayback =
    options.stop ??
    (async () => {
      const adapter = await connectionManager.awaitReady(5_000, { verifyShell: true });
      await stopPartyPlayback(adapter);
    });
  const prepLeadMs = options.prepLeadMs ?? NEW_YEAR_PARTY_PREP_LEAD_MS;
  const retryMs = options.retryMs ?? NEW_YEAR_PARTY_RETRY_MS;
  const tickMs = options.tickMs ?? NEW_YEAR_PARTY_TICK_MS;
  const log = options.log ?? defaultLog;
  const onState = options.onState ?? (() => undefined);

  let timer: NodeJS.Timeout | null = null;
  let busy = false;
  let phase: NewYearPartyPhase = 'idle';
  let preparedYear: number | null = null;
  let playingYear: number | null = null;
  let playingUntil = 0;
  let musicStartedAt: number | null = null;
  let lastPrepAttemptAt = 0;
  let lastStartAttemptAt = 0;
  let lastFailureSignature = '';
  let lastFailureAt = 0;
  let lastPublished = '';

  function status(): NewYearPartyStatus {
    const current = now();
    const schedule = partyYearFor(current);
    return {
      enabled: enabled(),
      phase: enabled() ? phase : 'idle',
      year: schedule.year,
      startsAt: schedule.startsAt,
      endsAt: schedule.endsAt,
      durationMs: NEW_YEAR_PARTY_DURATION_MS,
      now: current.getTime(),
      musicStartedAt,
      trackTitle: NEW_YEAR_PARTY_TRACK_TITLE,
      trackUrl: NEW_YEAR_PARTY_TRACK_URL,
    };
  }

  function publish(force = false): void {
    const snapshot = status();
    const key = `${snapshot.enabled}|${snapshot.phase}|${snapshot.year}|${snapshot.musicStartedAt}`;
    if (!force && key === lastPublished) return;
    lastPublished = key;
    onState(snapshot);
  }

  function reportFailure(operation: 'party-prepare' | 'party-start', error: unknown): void {
    const message = error instanceof Error ? error.message : String(error);
    const currentMs = now().getTime();
    const signature = `${operation}:${message}`;
    if (signature === lastFailureSignature && currentMs - lastFailureAt < 15_000) return;
    lastFailureSignature = signature;
    lastFailureAt = currentMs;
    log({
      level: 'warn',
      ok: false,
      operation,
      message:
        operation === 'party-start'
          ? `Не удалось запустить новогодний трек: ${message}`
          : `Не удалось подготовить новогодний трек: ${message}`,
      details: { retryInMs: retryMs },
    });
  }

  async function finishPlayback(currentMs: number): Promise<void> {
    const year = playingYear;
    playingYear = null;
    playingUntil = 0;
    musicStartedAt = null;
    if (year == null) return;
    phase = 'done';
    try {
      await stopPlayback();
    } catch {
      // Станция уже недоступна — игрок на ней всё равно не звучит.
    }
    log({
      level: 'info',
      ok: true,
      operation: 'party-stop',
      message: 'Новогодний трек остановлен, готовим поздравление Алисы',
      details: { year, at: currentMs },
    });
    publish(true);
  }

  async function tick(): Promise<boolean> {
    if (busy) return false;
    busy = true;
    let changed = false;
    try {
      const current = now();
      const nowMs = current.getTime();

      // Midnight just passed while the track was playing: stop it before the greeting starts.
      if (playingYear != null && nowMs >= playingUntil) {
        await finishPlayback(nowMs);
        changed = true;
      }

      if (!enabled()) {
        if (phase !== 'idle') {
          phase = 'idle';
          changed = true;
        }
        publish(changed);
        return changed;
      }

      const schedule = partyYearFor(current);
      const msLeft = schedule.endsAt - nowMs;

      if (msLeft > prepLeadMs) {
        // Far from New Year: reset leftovers from the previous celebration.
        const hadState =
          phase !== 'idle' || preparedYear != null || playingYear != null || musicStartedAt != null;
        phase = 'idle';
        preparedYear = null;
        musicStartedAt = null;
        lastPrepAttemptAt = 0;
        lastStartAttemptAt = 0;
        if (hadState) changed = true;
        publish(changed);
        return changed;
      }

      if (msLeft > NEW_YEAR_PARTY_DURATION_MS) {
        // Prep window (3:00–1:30 before midnight): convert and upload the track once.
        if (preparedYear !== schedule.year) {
          if (phase !== 'preparing') {
            phase = 'preparing';
            changed = true;
          }
          if (nowMs - lastPrepAttemptAt >= retryMs) {
            lastPrepAttemptAt = nowMs;
            try {
              await prepare(schedule.year);
              preparedYear = schedule.year;
              phase = 'ready';
              changed = true;
              lastFailureSignature = '';
              log({
                level: 'info',
                ok: true,
                operation: 'party-prepare',
                message: 'Новогодний трек готов к запуску в 23:58:30',
                details: { year: schedule.year, trackTitle: NEW_YEAR_PARTY_TRACK_TITLE },
              });
            } catch (error) {
              reportFailure('party-prepare', error);
            }
          }
        } else if (phase !== 'ready') {
          phase = 'ready';
          changed = true;
        }
        publish(changed);
        return changed;
      }

      if (msLeft > 0) {
        // Party window (1:30 before midnight until 00:00:00).
        if (playingYear === schedule.year) {
          if (phase !== 'playing') {
            phase = 'playing';
            changed = true;
          }
          publish(changed);
          return changed;
        }
        const remainingAfterStart = schedule.endsAt - nowMs;
        if (remainingAfterStart > 500 && nowMs - lastStartAttemptAt >= retryMs) {
          lastStartAttemptAt = nowMs;
          try {
            if (preparedYear !== schedule.year) {
              phase = 'preparing';
              changed = true;
              await prepare(schedule.year);
              preparedYear = schedule.year;
            }
            // A long upload may have eaten the whole window — then there is nothing left to play.
            if (now().getTime() < schedule.endsAt - 500) {
              await startPlayback(schedule.year);
              playingYear = schedule.year;
              playingUntil = schedule.endsAt;
              musicStartedAt = nowMs;
              phase = 'playing';
              changed = true;
              lastFailureSignature = '';
              log({
                level: 'info',
                ok: true,
                operation: 'party-start',
                message: `Новогодний трек «${NEW_YEAR_PARTY_TRACK_TITLE}» запущен на станции`,
                details: {
                  year: schedule.year,
                  startsAt: schedule.startsAt,
                  endsAt: schedule.endsAt,
                  trackUrl: NEW_YEAR_PARTY_TRACK_URL,
                },
              });
            }
          } catch (error) {
            reportFailure('party-start', error);
          }
        }
        publish(changed);
        return changed;
      }

      // After midnight: wait for the greeting to finish, then a preparation for the next year.
      if (phase === 'done' && msLeft > 0) {
        publish(changed);
        return changed;
      }
      publish(changed);
      return changed;
    } finally {
      busy = false;
    }
  }

  function start(): void {
    if (timer) return;
    timer = setInterval(() => {
      void tick();
    }, tickMs);
    timer.unref?.();
    void tick();
  }

  function stop(): void {
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (playingYear != null) {
      playingYear = null;
      musicStartedAt = null;
      playingUntil = 0;
      phase = 'idle';
      void stopPlayback().catch(() => undefined);
    }
  }

  return { tick, start, stop, status };
}

export const newYearPartyController = createNewYearPartyController({
  onState: (state) => newYearPartyEvents.emit('state', state),
});

let snowdownWarmed = false;
let warmRetryTimer: NodeJS.Timeout | null = null;

/**
 * Греет локальный WAV для «Снежного тира» сразу после старта backend: конвертация не ждёт
 * станцию и ничего на неё не льёт, звук потом уходит потоком с текущей позиции раунда.
 */
export function warmSnowdownTrack(): void {
  if (snowdownWarmed) return;
  void loadStationWav().then(
    () => {
      snowdownWarmed = true;
    },
    () => {
      if (warmRetryTimer) return;
      warmRetryTimer = setTimeout(() => {
        warmRetryTimer = null;
        warmSnowdownTrack();
      }, 5_000);
      warmRetryTimer.unref?.();
    },
  );
}

export function startNewYearParty(): void {
  newYearPartyController.start();
  warmSnowdownTrack();
}

export function stopNewYearParty(): void {
  newYearPartyController.stop();
  if (warmRetryTimer) {
    clearTimeout(warmRetryTimer);
    warmRetryTimer = null;
  }
}

export function newYearPartyStatus(): NewYearPartyStatus {
  return newYearPartyController.status();
}
