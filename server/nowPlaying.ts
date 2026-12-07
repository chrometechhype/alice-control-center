import { EventEmitter } from 'node:events';

export interface NowPlaying {
  /** `sound` — клик панели, `music` — музыка станции в наушниках, `voice` — говорит Алиса. */
  kind: 'sound' | 'music' | 'voice';
  title: string;
  detail?: string;
  since: number;
}

let current: NowPlaying | null = null;

export const nowPlaying = new EventEmitter();

export function setNowPlaying(value: Omit<NowPlaying, 'since'>): void {
  current = { ...value, since: Date.now() };
  nowPlaying.emit('change', current);
}

export function clearNowPlaying(kind?: NowPlaying['kind']): void {
  if (!current) return;
  if (kind && current.kind !== kind) return;
  current = null;
  nowPlaying.emit('change', null);
}

export function getNowPlaying(): NowPlaying | null {
  return current;
}

/** Заголовок не должен разнести строку статуса: обрезаем и чистим управляющие символы. */
export function sanitizeTitle(raw: string, max = 60): string {
  const cleaned = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > max ? `${cleaned.slice(0, max - 1)}…` : cleaned;
}
