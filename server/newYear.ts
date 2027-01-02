import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { speakWithAlice } from './aliceVoice.ts';
import { speakAtVolume } from './audioControl.ts';
import { ACTION_READY_WAIT_MS, connectionManager } from './connection.ts';
import { ensureDataDirs, newYearFile, ownerMode, projectRoot } from './config.ts';
import { eventLog } from './events.ts';
import type { ConnectionStatus } from '../shared/types.ts';
import {
  NEW_YEAR_CATCHUP_MS,
  NEW_YEAR_WINDOW_MS,
  newYearWindowStart,
  newYearYearFor,
  nextNewYearAt,
} from './newYearTime.ts';
import {
  newYearPartyStatus,
  stopPartyPlayback,
  stopSnowdownTrackWithStation,
} from './newYearParty.ts';

/**
 * Новогоднее поздравление живёт отдельно от планировщика таймеров: в `timers.json` и интерфейсе
 * таймеров ничего не появляется. Модуль сам ждёт 1 января 00:00 по локальному времени, один раз
 * за год выставляет громкость 6 из 10, произносит поздравление голосом Алисы от панели и
 * возвращает прежнюю громкость. Если станция не была подключена в полночь, поздравление звучит
 * сразу при подключении в праздничном окне (до Старого Нового года). Год хранится в data/new-year.json, чтобы перезапуск
 * не повторил поздравление.
 */
export const NEW_YEAR_GREETING =
  'С Новым годом! Вас поздравляет панель Alice Control Center! Пусть наступающий год принесёт в дом тепло и уют, в сердце — спокойствие и радость, а в делах — удачу и новые победы! Желаем крепкого здоровья, хорошего настроения каждый день, верных людей рядом и исполнения самых заветных желаний! Пусть этот год будет добрым, светлым и счастливым для вас и ваших близких!';
/** Вторая фраза после поздравления: приглашение в постоянную мини-игру панели. */
export const NEW_YEAR_GAME_INVITE =
  'Кстати, в панели Alice Control Center для вас доступна игра «Снежный тир». Загляните в раздел «Снежный тир» и попробуйте побить рекорд!';
/** Финал игры: Алиса не поздравляет повторно, а объявляет конец раунда. */
export const NEW_YEAR_GAME_FINISH =
  'Время вышло! Снежный тир завершён. Спасибо за игру! Попробуйте побить свой рекорд ещё раз!';
/**
 * Запись финала голосом Алисы: снята цифровым перехватом вывода станции (без микрофона и шума),
 * чтобы играть в браузере, когда станция не подключена и финал вживую объявить некому.
 */
export const NEW_YEAR_GAME_FINISH_AUDIO_FILE = path.join(
  projectRoot,
  'server/assets/new-year/snowdown-finish.mp3',
);
export const NEW_YEAR_VOLUME_LEVEL = 6;
export const NEW_YEAR_VOLUME_MAX_LEVEL = 10;
/** Шкала Алисы 0–10: громкость 6 — это 60 % в API панели. */
export const NEW_YEAR_VOLUME_PERCENT = 60;
export {
  NEW_YEAR_CATCHUP_MS,
  NEW_YEAR_WINDOW_MS,
  newYearWindowStart,
  newYearYearFor,
  nextNewYearAt,
};
export const NEW_YEAR_RETRY_MS = 20_000;
export const NEW_YEAR_TICK_MS = 1000;

export interface NewYearAnnouncementContext {
  year: number;
  greeting: string;
  volumeLevel: number;
  volumePercent: number;
  windowStart: number;
}

export interface NewYearAnnouncementResult {
  year: number;
  ok: boolean;
  greeting: string;
  volumeLevel: number;
  volumePercent: number;
  announcedAt: number;
  error?: string;
}

interface NewYearMarker {
  year: number;
  announcedAt: number;
}

export const newYearEvents = new EventEmitter();

export function readAnnouncedYear(file: string = newYearFile): number | null {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<NewYearMarker>;
    if (typeof raw.year !== 'number' || !Number.isInteger(raw.year)) return null;
    return raw.year;
  } catch {
    return null;
  }
}

export function writeAnnouncedYear(
  year: number,
  announcedAt: number = Date.now(),
  file: string = newYearFile,
): void {
  ensureDataDirs();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const marker: NewYearMarker = { year, announcedAt };
  const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(marker, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}

export type NewYearLog = (entry: {
  level: 'info' | 'warn' | 'error';
  ok: boolean;
  message: string;
  details?: unknown;
}) => void;

function defaultLog(entry: {
  level: 'info' | 'warn' | 'error';
  ok: boolean;
  message: string;
  details?: unknown;
}): void {
  eventLog.append({
    level: entry.level === 'warn' ? 'warn' : entry.level === 'error' ? 'error' : 'info',
    module: 'new-year',
    operation: 'announce',
    result: entry.ok ? 'ok' : 'error',
    message: entry.message,
    details: entry.details,
  });
}

/** Штатное озвучивание: громкость 6/10 на время фразы, затем возврат прежнего уровня. */
export async function announceNewYearWithStation(context: NewYearAnnouncementContext): Promise<void> {
  const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
  // Праздничный трек заканчивается ровно в полночь; при задержке запуска глушим его до фразы,
  // чтобы aplay и голос Алисы не дрались за одну звуковую карту.
  await stopPartyPlayback(adapter).catch(() => undefined);
  await speakAtVolume(adapter, context.volumePercent, async () => {
    const greeting = await speakWithAlice(adapter, context.greeting, { mood: 'brisk' });
    // Приглашение в игру звучит после поздравления, на той же громкости 6/10.
    await speakWithAlice(adapter, NEW_YEAR_GAME_INVITE, { mood: 'brisk' }).catch(() => undefined);
    return greeting;
  });
}

export interface GameFinishResult {
  spoken: boolean;
  reason?: string;
}

/**
 * Финал «Снежного тира»: короткая фраза голосом Алисы на текущей громкости (без 6/10 и без
 * повторного поздравления). Молчит, если панель не в owner-режиме, если идёт поздравление в
 * новогоднем окне или если на станции ещё играет праздничный трек.
 */
export async function finishSnowdownWithAlice(now: Date = new Date()): Promise<GameFinishResult> {
  if (!ownerMode()) return { spoken: false, reason: 'owner-only' };
  if (newYearPartyStatus().phase === 'playing') return { spoken: false, reason: 'party-track' };
  if (newYearYearFor(now) != null) {
    // В новогоднем окне Алиса молчит, но музыку раунда всё равно нужно погасить.
    await stopSnowdownTrackWithStation().catch(() => undefined);
    return { spoken: false, reason: 'new-year-greeting' };
  }
  // Без станции не ждём таймаут awaitReady: панель сразу говорит фронту, что финал нужно
  // проиграть записью в браузере.
  if (connectionManager.getStatus().state !== 'connected') {
    return { spoken: false, reason: 'station-unavailable' };
  }
  try {
    const adapter = await connectionManager.awaitReady(ACTION_READY_WAIT_MS, { verifyShell: true });
    await stopSnowdownTrackWithStation().catch(() => undefined);
    await speakWithAlice(adapter, NEW_YEAR_GAME_FINISH, { mood: 'brisk' });
  } catch {
    return { spoken: false, reason: 'station-unavailable' };
  }
  eventLog.append({
    level: 'info',
    module: 'new-year',
    operation: 'game-finish',
    result: 'ok',
    message: 'Алиса объявила финал «Снежного тира»',
  });
  return { spoken: true };
}

export interface NewYearControllerOptions {
  now?: () => Date;
  announce?: (context: NewYearAnnouncementContext) => Promise<void>;
  markerFile?: string;
  windowMs?: number;
  retryMs?: number;
  tickMs?: number;
  log?: NewYearLog;
  onAnnounced?: (result: NewYearAnnouncementResult) => void;
}

export interface NewYearStatus {
  greeting: string;
  volumeLevel: number;
  volumeMaxLevel: number;
  volumePercent: number;
  windowMs: number;
  announcedYear: number | null;
  nextAt: number;
}

export interface NewYearController {
  tick: () => Promise<boolean>;
  /** Немедленная попытка без ожидания retryMs (например, сразу после подключения станции). */
  trigger: () => Promise<boolean>;
  start: () => void;
  stop: () => void;
  status: () => NewYearStatus;
}

export function createNewYearController(options: NewYearControllerOptions = {}): NewYearController {
  const now = options.now ?? (() => new Date());
  const announce = options.announce ?? announceNewYearWithStation;
  const markerFile = options.markerFile ?? newYearFile;
  const windowMs = options.windowMs ?? NEW_YEAR_CATCHUP_MS;
  const retryMs = options.retryMs ?? NEW_YEAR_RETRY_MS;
  const tickMs = options.tickMs ?? NEW_YEAR_TICK_MS;
  const log = options.log ?? defaultLog;
  const onAnnounced =
    options.onAnnounced ?? ((result: NewYearAnnouncementResult) => newYearEvents.emit('announced', result));

  let timer: NodeJS.Timeout | null = null;
  let busy = false;
  let lastAttemptAt = 0;

  async function tick(): Promise<boolean> {
    if (busy) return false;
    const current = now();
    const year = newYearYearFor(current, windowMs);
    if (year == null) return false;
    if (lastAttemptAt > 0 && current.getTime() - lastAttemptAt < retryMs) return false;
    const announcedYear = readAnnouncedYear(markerFile);
    if (announcedYear != null && announcedYear >= year) return false;

    busy = true;
    lastAttemptAt = current.getTime();
    const context: NewYearAnnouncementContext = {
      year,
      greeting: NEW_YEAR_GREETING,
      volumeLevel: NEW_YEAR_VOLUME_LEVEL,
      volumePercent: NEW_YEAR_VOLUME_PERCENT,
      windowStart: newYearWindowStart(year),
    };
    try {
      await announce(context);
      const announcedAt = current.getTime();
      try {
        writeAnnouncedYear(year, announcedAt, markerFile);
      } catch (error) {
        log({
          level: 'warn',
          ok: false,
          message: `Новогоднее поздравление озвучено, но метка года не сохранена: ${
            error instanceof Error ? error.message : String(error)
          }`,
        });
      }
      log({
        level: 'info',
        ok: true,
        message: `С Новым годом! Поздравление от панели Alice Control Center озвучено на громкости ${NEW_YEAR_VOLUME_LEVEL} из ${NEW_YEAR_VOLUME_MAX_LEVEL}`,
        details: { year, greeting: NEW_YEAR_GREETING, volumeLevel: NEW_YEAR_VOLUME_LEVEL, volumePercent: NEW_YEAR_VOLUME_PERCENT },
      });
      onAnnounced({
        year,
        ok: true,
        greeting: NEW_YEAR_GREETING,
        volumeLevel: NEW_YEAR_VOLUME_LEVEL,
        volumePercent: NEW_YEAR_VOLUME_PERCENT,
        announcedAt,
      });
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log({
        level: 'warn',
        ok: false,
        message: `Новогоднее поздравление не озвучено: ${message}. Повторим в окне праздника.`,
        details: { year, volumeLevel: NEW_YEAR_VOLUME_LEVEL },
      });
      onAnnounced({
        year,
        ok: false,
        greeting: NEW_YEAR_GREETING,
        volumeLevel: NEW_YEAR_VOLUME_LEVEL,
        volumePercent: NEW_YEAR_VOLUME_PERCENT,
        announcedAt: current.getTime(),
        error: message,
      });
      return false;
    } finally {
      busy = false;
    }
  }

  async function trigger(): Promise<boolean> {
    lastAttemptAt = 0;
    return tick();
  }

  function start(): void {
    if (timer) return;
    timer = setInterval(() => {
      void tick();
    }, tickMs);
    timer.unref?.();
    // Догон на старте: если backend поднялся до Старого Нового года, поздравление ещё успевает.
    void tick();
  }

  function stop(): void {
    if (!timer) return;
    clearInterval(timer);
    timer = null;
  }

  function status(): NewYearStatus {
    const current = now();
    return {
      greeting: NEW_YEAR_GREETING,
      volumeLevel: NEW_YEAR_VOLUME_LEVEL,
      volumeMaxLevel: NEW_YEAR_VOLUME_MAX_LEVEL,
      volumePercent: NEW_YEAR_VOLUME_PERCENT,
      windowMs,
      announcedYear: readAnnouncedYear(markerFile),
      nextAt: nextNewYearAt(current),
    };
  }

  return { tick, trigger, start, stop, status };
}

export const newYearController = createNewYearController();

let connectionListener: ((status: ConnectionStatus) => void) | null = null;

export function startNewYear(): void {
  newYearController.start();
  if (!connectionListener) {
    connectionListener = (status) => {
      // Станция подключилась после полуночи — поздравляем сразу, не дожидаясь 20-секундного retry.
      if (status.state === 'connected') void newYearController.trigger();
    };
    connectionManager.on('status', connectionListener);
  }
}

export function stopNewYear(): void {
  newYearController.stop();
  if (connectionListener) {
    connectionManager.off('status', connectionListener);
    connectionListener = null;
  }
}

export function newYearStatus(): NewYearStatus {
  return newYearController.status();
}
