import { describe, expect, it } from 'vitest';
import { sliceStationWav, wavDataBytes, wavDataOffset } from '../server/audioConvert.ts';
import {
  NEW_YEAR_PARTY_DURATION_MS,
  NEW_YEAR_PARTY_PREP_LEAD_MS,
  NEW_YEAR_PARTY_TRACK_TITLE,
  NEW_YEAR_PARTY_TRACK_URL,
  NEW_YEAR_STREAM_LEAD_MS,
  buildSnowdownStreamCommand,
  createNewYearPartyController,
  type NewYearPartyController,
} from '../server/newYearParty.ts';

function makeStationWav(seconds: number): Buffer {
  const dataBytes = seconds * 192_000;
  const buffer = Buffer.alloc(44 + dataBytes);
  buffer.write('RIFF', 0, 'ascii');
  buffer.writeUInt32LE(36 + dataBytes, 4);
  buffer.write('WAVE', 8, 'ascii');
  buffer.write('fmt ', 12, 'ascii');
  buffer.writeUInt32LE(16, 16);
  buffer.writeUInt16LE(1, 20);
  buffer.writeUInt16LE(2, 22);
  buffer.writeUInt32LE(48_000, 24);
  buffer.writeUInt32LE(192_000, 28);
  buffer.writeUInt16LE(4, 32);
  buffer.writeUInt16LE(16, 34);
  buffer.write('data', 36, 'ascii');
  buffer.writeUInt32LE(dataBytes, 40);
  for (let index = 0; index < dataBytes; index += 1) {
    buffer[44 + index] = index % 251;
  }
  return buffer;
}

interface Harness {
  controller: NewYearPartyController;
  at: (date: Date) => void;
  calls: string[];
  states: string[];
}

function makeHarness(start: Date): Harness {
  let current = start;
  const calls: string[] = [];
  const states: string[] = [];
  const controller = createNewYearPartyController({
    now: () => current,
    enabled: () => true,
    prepare: async (year) => {
      calls.push(`prepare:${year}`);
    },
    start: async (year) => {
      calls.push(`start:${year}`);
    },
    stop: async () => {
      calls.push('stop');
    },
    log: () => undefined,
    onState: (state) => states.push(`${state.phase}:${state.year}:${state.musicStartedAt ?? '-'}`),
  });
  return {
    controller,
    at: (date) => {
      current = date;
    },
    calls,
    states,
  };
}

describe('new year party controller', () => {
  it('prepares the track 3 minutes before midnight and starts it at 23:58:30', async () => {
    const h = makeHarness(new Date(2026, 11, 31, 23, 56, 59));
    expect(await h.controller.tick()).toBe(false);
    expect(h.calls).toEqual([]);
    expect(h.controller.status()).toMatchObject({
      enabled: true,
      phase: 'idle',
      year: 2027,
      startsAt: new Date(2026, 11, 31, 23, 58, 30).getTime(),
      endsAt: new Date(2027, 0, 1, 0, 0, 0).getTime(),
      trackTitle: NEW_YEAR_PARTY_TRACK_TITLE,
      trackUrl: NEW_YEAR_PARTY_TRACK_URL,
    });

    h.at(new Date(2026, 11, 31, 23, 57, 0));
    expect(await h.controller.tick()).toBe(true);
    expect(h.calls).toEqual(['prepare:2027']);
    expect(h.controller.status().phase).toBe('ready');

    // Repeated ticks in the prep window do not upload again.
    h.at(new Date(2026, 11, 31, 23, 57, 30));
    expect(await h.controller.tick()).toBe(false);
    expect(h.calls).toEqual(['prepare:2027']);

    h.at(new Date(2026, 11, 31, 23, 58, 30));
    expect(await h.controller.tick()).toBe(true);
    expect(h.calls).toEqual(['prepare:2027', 'start:2027']);
    const playing = h.controller.status();
    expect(playing.phase).toBe('playing');
    expect(playing.musicStartedAt).toBe(new Date(2026, 11, 31, 23, 58, 30).getTime());

    // Ticks during playback do not restart the track.
    h.at(new Date(2026, 11, 31, 23, 59, 10));
    expect(await h.controller.tick()).toBe(false);
    expect(h.calls).toEqual(['prepare:2027', 'start:2027']);

    h.at(new Date(2027, 0, 1, 0, 0, 0));
    expect(await h.controller.tick()).toBe(true);
    expect(h.calls).toEqual(['prepare:2027', 'start:2027', 'stop']);
    expect(h.controller.status().phase).toBe('done');
    expect(h.controller.status().musicStartedAt).toBeNull();
  });

  it('retries a failed start, prepares on demand at the last second, and stops once', async () => {
    let failStart = true;
    let current = new Date(2026, 11, 31, 23, 58, 30);
    const calls: string[] = [];
    const controller = createNewYearPartyController({
      now: () => current,
      enabled: () => true,
      prepare: async () => {
        calls.push('prepare');
      },
      start: async () => {
        calls.push('start');
        if (failStart) {
          failStart = false;
          throw new Error('NO_APLAY');
        }
      },
      stop: async () => {
        calls.push('stop');
      },
      log: () => undefined,
    });
    expect(await controller.tick()).toBe(true);
    expect(calls).toEqual(['prepare', 'start']);
    expect(controller.status().phase).toBe('preparing');

    // Inside the 5 s retry cooldown nothing is retried.
    current = new Date(2026, 11, 31, 23, 58, 32);
    expect(await controller.tick()).toBe(false);
    expect(calls).toEqual(['prepare', 'start']);

    current = new Date(2026, 11, 31, 23, 58, 36);
    expect(await controller.tick()).toBe(true);
    expect(calls).toEqual(['prepare', 'start', 'start']);
    expect(controller.status().phase).toBe('playing');

    // Overrunning past midnight still stops the track once and freezes the party.
    current = new Date(2027, 0, 1, 0, 0, 2);
    expect(await controller.tick()).toBe(true);
    expect(calls).toEqual(['prepare', 'start', 'start', 'stop']);
    expect(controller.status().phase).toBe('done');
    current = new Date(2027, 0, 1, 0, 0, 30);
    expect(await controller.tick()).toBe(false);
    expect(calls).toEqual(['prepare', 'start', 'start', 'stop']);
  });

  it('does nothing when disabled and resets leftovers far from midnight', async () => {
    let current = new Date(2026, 11, 31, 23, 59, 0);
    const calls: string[] = [];
    let enabled = false;
    const controller = createNewYearPartyController({
      now: () => current,
      enabled: () => enabled,
      prepare: async () => {
        calls.push('prepare');
      },
      start: async () => {
        calls.push('start');
      },
      stop: async () => {
        calls.push('stop');
      },
      log: () => undefined,
    });
    expect(await controller.tick()).toBe(false);
    expect(calls).toEqual([]);
    expect(controller.status()).toMatchObject({ enabled: false, phase: 'idle' });

    enabled = true;
    expect(await controller.tick()).toBe(true);
    expect(calls).toEqual(['prepare', 'start']);

    current = new Date(2026, 11, 30, 12, 0, 0);
    expect(await controller.tick()).toBe(true);
    expect(controller.status().phase).toBe('idle');
    expect(controller.status().year).toBe(2027);
  });

  it('stop() interrupts playback and clears the music marker', async () => {
    const h = makeHarness(new Date(2026, 11, 31, 23, 58, 30));
    await h.controller.tick();
    expect(h.controller.status().phase).toBe('playing');
    h.controller.stop();
    expect(h.controller.status().musicStartedAt).toBeNull();
    expect(h.calls).toContain('stop');
  });

  it('exposes the lead and duration constants to the server window', () => {
    expect(NEW_YEAR_PARTY_PREP_LEAD_MS).toBe(180_000);
    expect(NEW_YEAR_PARTY_DURATION_MS).toBe(90_000);
    expect(NEW_YEAR_STREAM_LEAD_MS).toBeGreaterThan(0);
  });

  it('builds a streaming command that plays from a FIFO under the shared party prefix', () => {
    const command = buildSnowdownStreamCommand(2027);
    expect(command).toContain("mkfifo '/tmp/acc-newyear-party-2027.stream.wav'");
    expect(command).toContain("echo READY");
    expect(command).toContain("cat > '/tmp/acc-newyear-party-2027.stream.wav'");
    expect(command).toContain('*.stream.wav');
  });
});

describe('station wav slice', () => {
  it('starts a second from the requested position and patches RIFF/data sizes', () => {
    const original = makeStationWav(1);
    const slice = sliceStationWav(original, 250);
    expect(slice).not.toBeNull();
    expect(slice!.offsetMs).toBe(250);
    expect(slice!.durationMs).toBe(750);
    expect(slice!.data.length).toBe(44 + 144_000);
    expect(slice!.data.readUInt32LE(4)).toBe(slice!.data.length - 8);
    expect(slice!.data.readUInt32LE(40)).toBe(144_000);
    expect(wavDataOffset(slice!.data)).toBe(44);
    expect(wavDataBytes(slice!.data)).toBe(144_000);
    expect(slice!.data.subarray(44).equals(original.subarray(44 + 48_000, 44 + 192_000))).toBe(true);
  });

  it('aligns the cut to a whole PCM frame and treats negative offsets as the start', () => {
    const original = makeStationWav(1);
    const offset = sliceStationWav(original, 123.45);
    expect(offset).not.toBeNull();
    expect(offset!.offsetMs).toBe(123.4375);
    expect(offset!.data.length).toBe(44 + (192_000 - 23_700));

    const fromStart = sliceStationWav(original, -50);
    expect(fromStart).not.toBeNull();
    expect(fromStart!.offsetMs).toBe(0);
    expect(fromStart!.data.equals(original)).toBe(true);
  });

  it('returns null when the track is over or the buffer is not a station WAV', () => {
    const original = makeStationWav(1);
    expect(sliceStationWav(original, 1000)).toBeNull();
    expect(sliceStationWav(original, 5000)).toBeNull();
    expect(sliceStationWav(Buffer.from('not a wav'), 0)).toBeNull();
  });
});
