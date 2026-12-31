import { describe, expect, it } from 'vitest';
import {
  PANEL_GREETING_KICKER,
  PANEL_GREETING_SIGNATURE,
  PANEL_GREETING_TEXT,
  PANEL_GREETING_TITLE,
  PINATA_HITS_TO_BREAK,
  finishPinata,
  pinataBroken,
  pinataGreetingYear,
  pinataHit,
  pinataStorageKey,
  pinataVisible,
  readPinataState,
  writePinataState,
  type PinataState,
} from '../src/lib/newYearPinata.ts';

function memoryStorage(): { getItem(key: string): string | null; setItem(key: string, value: string): void; data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => {
      data.set(key, value);
    },
  };
}

describe('panel piñata greeting', () => {
  it('is signed by the panel and never mentions Alice the voice', () => {
    expect(PANEL_GREETING_KICKER.toLowerCase()).toContain('от панели');
    expect(PANEL_GREETING_TITLE).toBe('С Новым годом!');
    expect(PANEL_GREETING_TEXT).toContain('Панель Alice Control Center');
    expect(PANEL_GREETING_SIGNATURE).toBe('Панель Alice Control Center');
    expect(PANEL_GREETING_TEXT).not.toMatch(/Алис[аыуе]/);
  });

  it('binds the storage key to the new year: December looks forward, other months stay', () => {
    expect(pinataGreetingYear(new Date(2026, 11, 31, 23, 59))).toBe(2027);
    expect(pinataGreetingYear(new Date(2027, 0, 1, 0, 0))).toBe(2027);
    expect(pinataGreetingYear(new Date(2027, 6, 15))).toBe(2027);
    expect(pinataGreetingYear(new Date(2027, 11, 1))).toBe(2028);
    expect(pinataStorageKey(new Date(2026, 11, 31))).toBe('acc-pinata-panel-2027');
  });

  it('breaks only after the required number of taps', () => {
    let state: PinataState = { hits: 0, done: false };
    for (let hit = 1; hit < PINATA_HITS_TO_BREAK; hit += 1) {
      state = pinataHit(state);
      expect(state.hits).toBe(hit);
      expect(pinataVisible(state)).toBe(true);
      expect(pinataBroken(state)).toBe(false);
    }
    state = pinataHit(state);
    expect(state.hits).toBe(PINATA_HITS_TO_BREAK);
    expect(pinataVisible(state)).toBe(false);
    expect(pinataBroken(state)).toBe(true);

    const extra = pinataHit(state);
    expect(extra.hits).toBe(PINATA_HITS_TO_BREAK);
    expect(pinataBroken(extra)).toBe(true);
  });

  it('disappears after the greeting is closed and ignores further hits', () => {
    const finished = finishPinata({ hits: PINATA_HITS_TO_BREAK, done: false });
    expect(finished).toEqual({ hits: PINATA_HITS_TO_BREAK, done: true });
    expect(pinataVisible(finished)).toBe(false);
    expect(pinataBroken(finished)).toBe(false);
    expect(pinataHit(finished)).toEqual(finished);
  });

  it('persists hits and completion in storage and survives broken data', () => {
    const storage = memoryStorage();
    expect(readPinataState(storage, 'year')).toEqual({ hits: 0, done: false });
    writePinataState(storage, 'year', { hits: 3, done: false });
    expect(readPinataState(storage, 'year')).toEqual({ hits: 3, done: false });

    storage.setItem('bad-json', '{');
    expect(readPinataState(storage, 'bad-json')).toEqual({ hits: 0, done: false });
    storage.setItem('clamped', JSON.stringify({ hits: 99, done: false }));
    expect(readPinataState(storage, 'clamped')).toEqual({ hits: PINATA_HITS_TO_BREAK, done: false });
    storage.setItem('negative', JSON.stringify({ hits: -5, done: 'yes' }));
    expect(readPinataState(storage, 'negative')).toEqual({ hits: 0, done: false });
    expect(readPinataState(null, 'year')).toEqual({ hits: 0, done: false });
  });
});
