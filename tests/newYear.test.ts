import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  NEW_YEAR_GAME_FINISH,
  NEW_YEAR_GAME_FINISH_AUDIO_FILE,
  NEW_YEAR_GAME_INVITE,
  NEW_YEAR_GREETING,
  NEW_YEAR_RETRY_MS,
  NEW_YEAR_VOLUME_LEVEL,
  NEW_YEAR_VOLUME_PERCENT,
  createNewYearController,
  newYearWindowStart,
  newYearYearFor,
  nextNewYearAt,
  readAnnouncedYear,
  writeAnnouncedYear,
  type NewYearAnnouncementContext,
  type NewYearAnnouncementResult,
} from '../server/newYear.ts';

describe('new year window', () => {
  it('opens at local January 1 00:00:00 and stays open for the catch-up window', () => {
    expect(newYearYearFor(new Date(2027, 0, 1, 0, 0, 0, 0))).toBe(2027);
    expect(newYearYearFor(new Date(2027, 0, 1, 0, 14, 59, 999))).toBe(2027);
    expect(newYearYearFor(new Date(2027, 0, 1, 0, 15, 0, 0))).toBeNull();
    expect(newYearYearFor(new Date(2026, 11, 31, 23, 59, 59, 999))).toBeNull();
    expect(newYearYearFor(new Date(2027, 0, 1, 12, 0, 0))).toBeNull();
    expect(newYearYearFor(new Date(2026, 0, 1, 0, 0, 0))).toBe(2026);
  });

  it('points at the next New Year midnight', () => {
    expect(nextNewYearAt(new Date(2026, 11, 31, 23, 59, 59))).toBe(newYearWindowStart(2027));
    expect(nextNewYearAt(new Date(2027, 0, 1, 0, 5, 0))).toBe(newYearWindowStart(2028));
  });
});

describe('new year game phrases', () => {
  it('invites into the permanent game after the greeting and uses a different finish line', () => {
    expect(NEW_YEAR_GAME_INVITE).toContain('Снежный тир');
    expect(NEW_YEAR_GAME_INVITE).toContain('Alice Control Center');
    expect(NEW_YEAR_GAME_FINISH).toContain('Снежный тир');
    expect(NEW_YEAR_GAME_FINISH).not.toContain('С Новым годом');
    expect(NEW_YEAR_GAME_FINISH).not.toBe(NEW_YEAR_GREETING);
  });

  it('ships the recorded finish line for the browser fallback as an mp3', () => {
    const audio = fs.readFileSync(NEW_YEAR_GAME_FINISH_AUDIO_FILE);
    expect(audio.length).toBeGreaterThan(50_000);
    // ID3-тег или непосредственно синхросигнал MPEG-кадра 0xFFEx.
    const startsWithId3 = audio.subarray(0, 3).toString('latin1') === 'ID3';
    const startsWithFrame = audio[0] === 0xff && (audio[1]! & 0xe0) === 0xe0;
    expect(startsWithId3 || startsWithFrame).toBe(true);
  });
});

describe('new year marker', () => {
  it('reads back what it wrote and tolerates a missing or damaged file', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-new-year-'));
    const file = path.join(dir, 'new-year.json');
    expect(readAnnouncedYear(file)).toBeNull();
    writeAnnouncedYear(2027, 123, file);
    expect(readAnnouncedYear(file)).toBe(2027);
    fs.writeFileSync(file, '{broken', 'utf8');
    expect(readAnnouncedYear(file)).toBeNull();
  });
});

describe('new year controller', () => {
  it('does nothing before midnight', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-new-year-'));
    let calls = 0;
    const controller = createNewYearController({
      markerFile: path.join(dir, 'new-year.json'),
      now: () => new Date(2026, 11, 31, 23, 59, 59),
      announce: async () => {
        calls += 1;
      },
      log: () => undefined,
      onAnnounced: () => undefined,
    });
    expect(await controller.tick()).toBe(false);
    expect(calls).toBe(0);
  });

  it('announces at 00:00 with volume 10/10 and does not repeat', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-new-year-'));
    const file = path.join(dir, 'new-year.json');
    let current = new Date(2027, 0, 1, 0, 0, 0, 0);
    const calls: NewYearAnnouncementContext[] = [];
    const events: NewYearAnnouncementResult[] = [];
    const controller = createNewYearController({
      markerFile: file,
      now: () => current,
      announce: async (context) => {
        calls.push(context);
      },
      log: () => undefined,
      onAnnounced: (result) => events.push(result),
    });

    expect(await controller.tick()).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      year: 2027,
      greeting: NEW_YEAR_GREETING,
      volumeLevel: NEW_YEAR_VOLUME_LEVEL,
      volumePercent: NEW_YEAR_VOLUME_PERCENT,
    });
    expect(calls[0]?.greeting).toContain('Alice Control Center');
    expect(calls[0]?.volumeLevel).toBe(10);
    expect(calls[0]?.volumePercent).toBe(100);
    expect(events[0]).toMatchObject({ year: 2027, ok: true, volumeLevel: 10 });
    expect(readAnnouncedYear(file)).toBe(2027);

    current = new Date(2027, 0, 1, 0, 0, 1, 0);
    expect(await controller.tick()).toBe(false);
    expect(calls).toHaveLength(1);

    // Backend restart inside the same window: the year marker prevents a second greeting.
    const restarted = createNewYearController({
      markerFile: file,
      now: () => new Date(2027, 0, 1, 0, 3, 0, 0),
      announce: async () => {
        calls.push({} as NewYearAnnouncementContext);
      },
      log: () => undefined,
      onAnnounced: () => undefined,
    });
    expect(await restarted.tick()).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('retries while the station is unavailable, then stops once it succeeds', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-new-year-'));
    const file = path.join(dir, 'new-year.json');
    let current = new Date(2027, 0, 1, 0, 0, 0, 0);
    let calls = 0;
    const controller = createNewYearController({
      markerFile: file,
      now: () => current,
      retryMs: NEW_YEAR_RETRY_MS,
      announce: async () => {
        calls += 1;
        if (calls === 1) throw new Error('NOT_CONNECTED');
      },
      log: () => undefined,
      onAnnounced: () => undefined,
    });

    expect(await controller.tick()).toBe(false);
    expect(calls).toBe(1);
    expect(readAnnouncedYear(file)).toBeNull();

    current = new Date(2027, 0, 1, 0, 0, 5, 0);
    expect(await controller.tick()).toBe(false);
    expect(calls).toBe(1);

    current = new Date(2027, 0, 1, 0, 0, 25, 0);
    expect(await controller.tick()).toBe(true);
    expect(calls).toBe(2);
    expect(readAnnouncedYear(file)).toBe(2027);

    current = new Date(2027, 0, 1, 0, 1, 0, 0);
    expect(await controller.tick()).toBe(false);
    expect(calls).toBe(2);
  });

  it('reports the greeting and volume in status', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-new-year-'));
    const controller = createNewYearController({
      markerFile: path.join(dir, 'new-year.json'),
      now: () => new Date(2026, 11, 31, 12, 0, 0),
      announce: async () => undefined,
      log: () => undefined,
      onAnnounced: () => undefined,
    });
    expect(controller.status()).toMatchObject({
      greeting: NEW_YEAR_GREETING,
      volumeLevel: 10,
      volumeMaxLevel: 10,
      volumePercent: 100,
      announcedYear: null,
    });
  });
});
