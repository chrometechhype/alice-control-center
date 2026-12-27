import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { Reminder, SleepTimer, TimerState } from '../shared/types.ts';
import { ensureDataDirs, timersFile } from './config.ts';
import { eventLog } from './events.ts';
import { sendAliceCommand, sendPlayerAction } from './stationCli.ts';
import { newId } from './util.ts';

/**
 * Timers and reminders live in the panel process, not on the station: the station has no cron we
 * can trust across firmware updates, and every action here goes through the same `q cli` channel
 * the Alice screen uses. State is persisted so a backend restart keeps a running sleep timer and
 * pending reminders.
 */
const TICK_MS = 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_SLEEP_MS = 24 * 60 * 60 * 1000;
const MAX_REMINDERS = 50;

interface PersistedTimers {
  sleep: SleepTimer | null;
  reminders: Reminder[];
}

export const timerEvents = new EventEmitter();

let sleep: SleepTimer | null = null;
let reminders: Reminder[] = [];
let ticker: NodeJS.Timeout | null = null;
let busySleep = false;
const firingReminders = new Set<string>();

function persist(): void {
  ensureDataDirs();
  const payload: PersistedTimers = { sleep, reminders };
  // Unique temp name: two writes in the same tick must not clobber each other's partial file.
  const tmp = `${timersFile}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmp, timersFile);
}

function load(): void {
  ensureDataDirs();
  if (!fs.existsSync(timersFile)) return;
  try {
    const raw = JSON.parse(fs.readFileSync(timersFile, 'utf8')) as Partial<PersistedTimers>;
    if (raw.sleep && typeof raw.sleep.endsAt === 'number' && raw.sleep.endsAt > Date.now()) {
      sleep = {
        endsAt: raw.sleep.endsAt,
        label: typeof raw.sleep.label === 'string' ? raw.sleep.label : 'Сон',
        createdAt: typeof raw.sleep.createdAt === 'number' ? raw.sleep.createdAt : Date.now(),
      };
    }
    if (Array.isArray(raw.reminders)) {
      reminders = raw.reminders
        .filter(
          (item): item is Reminder =>
            Boolean(item) &&
            typeof item.id === 'string' &&
            typeof item.text === 'string' &&
            typeof item.at === 'number' &&
            (item.repeat === 'once' || item.repeat === 'daily'),
        )
        .map((item) => ({
          id: item.id,
          text: item.text,
          at: item.at,
          repeat: item.repeat,
          createdAt: typeof item.createdAt === 'number' ? item.createdAt : Date.now(),
        }))
        .slice(0, MAX_REMINDERS);
    }
  } catch (error) {
    console.error('[acc] timers.json повреждён, стартуем с пустым списком:', error);
    sleep = null;
    reminders = [];
  }
}

export function timerState(): TimerState {
  return {
    sleep: sleep ? { ...sleep } : null,
    reminders: reminders.map((item) => ({ ...item })).sort((a, b) => a.at - b.at),
    now: Date.now(),
  };
}

function emitState(): void {
  timerEvents.emit('state', timerState());
}

export function setSleepTimer(minutes: number, label?: string): TimerState {
  const ms = Math.min(MAX_SLEEP_MS, Math.max(10_000, Math.round(minutes * 60_000)));
  sleep = {
    endsAt: Date.now() + ms,
    label: (label ?? '').trim().slice(0, 60) || 'Сон',
    createdAt: Date.now(),
  };
  persist();
  emitState();
  eventLog.append({
    level: 'info',
    module: 'timers',
    operation: 'sleep',
    result: 'ok',
    message: `Таймер сна на ${Math.round(ms / 60_000)} мин`,
  });
  return timerState();
}

export function clearSleepTimer(): TimerState {
  if (sleep) {
    sleep = null;
    persist();
    emitState();
    eventLog.append({
      level: 'info',
      module: 'timers',
      operation: 'sleep',
      result: 'ok',
      message: 'Таймер сна отменён',
    });
  }
  return timerState();
}

export function addReminder(text: string, at: number, repeat: Reminder['repeat']): TimerState {
  const reminder: Reminder = {
    id: newId(),
    text,
    at,
    repeat,
    createdAt: Date.now(),
  };
  reminders.push(reminder);
  if (reminders.length > MAX_REMINDERS) {
    reminders = reminders.sort((a, b) => a.at - b.at).slice(-MAX_REMINDERS);
  }
  persist();
  emitState();
  eventLog.append({
    level: 'info',
    module: 'timers',
    operation: 'reminder',
    result: 'ok',
    message: `Напоминание «${text.slice(0, 60)}» на ${new Date(at).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`,
  });
  return timerState();
}

export function removeReminder(id: string): TimerState {
  const before = reminders.length;
  reminders = reminders.filter((item) => item.id !== id);
  if (reminders.length !== before) {
    persist();
    emitState();
  }
  return timerState();
}

async function fireSleep(now: number): Promise<void> {
  if (busySleep || !sleep || sleep.endsAt > now) return;
  busySleep = true;
  const finished = { ...sleep };
  sleep = null;
  persist();
  try {
    await sendPlayerAction('pause');
    timerEvents.emit('sleep-done', { ...finished, firedAt: Date.now(), ok: true });
    eventLog.append({
      level: 'info',
      module: 'timers',
      operation: 'sleep',
      result: 'ok',
      message: 'Таймер сна сработал — воспроизведение поставлено на паузу',
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    timerEvents.emit('sleep-done', { ...finished, firedAt: Date.now(), ok: false, error: message });
    eventLog.append({
      level: 'warn',
      module: 'timers',
      operation: 'sleep',
      result: 'error',
      message: `Таймер сна сработал, но пауза не прошла: ${message}`,
    });
  } finally {
    busySleep = false;
    emitState();
  }
}

async function fireReminder(reminder: Reminder, now: number): Promise<void> {
  if (firingReminders.has(reminder.id)) return;
  firingReminders.add(reminder.id);
  try {
    await sendAliceCommand(reminder.text);
    timerEvents.emit('fired', { ...reminder, firedAt: Date.now(), ok: true });
    eventLog.append({
      level: 'info',
      module: 'timers',
      operation: 'reminder',
      result: 'ok',
      message: `Напоминание отправлено Алисе: «${reminder.text.slice(0, 80)}»`,
    });
    if (reminder.repeat === 'daily') {
      // Keep the wall-clock time of day; if the backend was off for days, jump past now.
      let next = reminder.at;
      while (next <= now) next += DAY_MS;
      reminder.at = next;
    } else {
      reminders = reminders.filter((item) => item.id !== reminder.id);
    }
    persist();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    timerEvents.emit('fired', { ...reminder, firedAt: Date.now(), ok: false, error: message });
    eventLog.append({
      level: 'warn',
      module: 'timers',
      operation: 'reminder',
      result: 'error',
      message: `Напоминание не отправлено: ${message}`,
    });
    if (reminder.repeat === 'daily') {
      let next = reminder.at;
      while (next <= now) next += DAY_MS;
      reminder.at = next;
      persist();
    } else {
      reminders = reminders.filter((item) => item.id !== reminder.id);
      persist();
    }
  } finally {
    firingReminders.delete(reminder.id);
    emitState();
  }
}

function tick(): void {
  const now = Date.now();
  if (sleep && sleep.endsAt <= now) void fireSleep(now);
  for (const reminder of [...reminders]) {
    if (reminder.at <= now) void fireReminder(reminder, now);
  }
}

export function initTimers(): void {
  if (ticker) return;
  load();
  ticker = setInterval(tick, TICK_MS);
  ticker.unref?.();
  // Catch up immediately: a reminder that fell due while the backend was starting should not wait.
  tick();
}

export function stopTimers(): void {
  if (ticker) {
    clearInterval(ticker);
    ticker = null;
  }
}
