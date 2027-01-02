/** Общие расчёты локальной полуночи 1 января для новогоднего поздравления и вечеринки. */
/** Живое окно праздника: трек вечеринки и живой финал «Снежного тира» молчат после 00:15. */
export const NEW_YEAR_WINDOW_MS = 15 * 60_000;
/** Догон поздравления Алисы: до наступления Старого Нового года (13 суток, до 00:00 14 января). */
export const NEW_YEAR_CATCHUP_DAYS = 13;
export const NEW_YEAR_CATCHUP_MS = NEW_YEAR_CATCHUP_DAYS * 24 * 60 * 60_000;

const YEAR_MS_START = 0;

/** Начало окна праздника для года: локальное 1 января 00:00:00. */
export function newYearWindowStart(year: number): number {
  return new Date(year, 0, 1, 0, 0, 0, YEAR_MS_START).getTime();
}

/**
 * Возвращает год праздника, если `date` попадает в окно `windowMs` от локального 1 января 00:00,
 * иначе null. По умолчанию это 15 минут для вечеринки и живого финала; контроллер поздравления
 * передаёт `NEW_YEAR_CATCHUP_MS`, чтобы догон работал до Старого Нового года (13 суток).
 */
export function newYearYearFor(
  date: Date,
  windowMs: number = NEW_YEAR_WINDOW_MS,
): number | null {
  const year = date.getFullYear();
  const delta = date.getTime() - newYearWindowStart(year);
  return delta >= 0 && delta < windowMs ? year : null;
}

/** Ближайшая следующая полночь 1 января (для диагностики, тестов и расписания вечеринки). */
export function nextNewYearAt(date: Date): number {
  return newYearWindowStart(date.getFullYear() + 1);
}
