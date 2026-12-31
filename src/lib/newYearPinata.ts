/**
 * Пиньята с поздравлением от панели: появляется после обновления 2.2.3, её нужно потыкать
 * несколько раз, после чего она рассыпается конфетти и показывает поздравление от панели
 * Alice Control Center (не голосом Алисы). Состояние живёт в localStorage браузера, ключ
 * привязан к году Нового года: в декабре это следующий год, в остальные месяцы — текущий.
 */
export const PANEL_GREETING_KICKER = 'Поздравление от панели';
export const PANEL_GREETING_TITLE = 'С Новым годом!';
export const PANEL_GREETING_TEXT =
  'Панель Alice Control Center поздравляет вас с Новым годом! Пусть он принесёт в дом тепло и уют, в сердце — спокойствие и радость, а в делах — удачу и новые победы! Пусть этот год будет добрым, светлым и счастливым для вас и ваших близких!';
export const PANEL_GREETING_SIGNATURE = 'Панель Alice Control Center';

/** Сколько тычков нужно, чтобы пиньята разбилась. */
export const PINATA_HITS_TO_BREAK = 7;
export const PINATA_STORAGE_PREFIX = 'acc-pinata-panel-';

export interface PinataState {
  hits: number;
  done: boolean;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/** Год Нового года, к которому относится поздравление. */
export function pinataGreetingYear(now: Date = new Date()): number {
  return now.getMonth() === 11 ? now.getFullYear() + 1 : now.getFullYear();
}

export function pinataStorageKey(now: Date = new Date()): string {
  return `${PINATA_STORAGE_PREFIX}${pinataGreetingYear(now)}`;
}

export function readPinataState(storage: StorageLike | null | undefined, key: string): PinataState {
  try {
    const raw = storage?.getItem(key);
    if (!raw) return { hits: 0, done: false };
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return { hits: 0, done: false };
    const record = parsed as { hits?: unknown; done?: unknown };
    const rawHits =
      typeof record.hits === 'number' && Number.isFinite(record.hits) ? Math.floor(record.hits) : 0;
    const hits = Math.min(PINATA_HITS_TO_BREAK, Math.max(0, rawHits));
    return { hits, done: record.done === true };
  } catch {
    return { hits: 0, done: false };
  }
}

export function writePinataState(
  storage: StorageLike | null | undefined,
  key: string,
  state: PinataState,
): void {
  try {
    storage?.setItem(key, JSON.stringify(state));
  } catch {
    // Приватный режим или переполненное хранилище: пиньята работает до перезагрузки.
  }
}

export function pinataHit(state: PinataState): PinataState {
  if (state.done) return state;
  return { hits: Math.min(PINATA_HITS_TO_BREAK, state.hits + 1), done: false };
}

/** Пиньята разбита, но поздравление ещё не закрыто. */
export function pinataBroken(state: PinataState): boolean {
  return !state.done && state.hits >= PINATA_HITS_TO_BREAK;
}

export function pinataVisible(state: PinataState): boolean {
  return !state.done && state.hits < PINATA_HITS_TO_BREAK;
}

export function finishPinata(state: PinataState): PinataState {
  if (state.done) return state;
  return { hits: PINATA_HITS_TO_BREAK, done: true };
}
