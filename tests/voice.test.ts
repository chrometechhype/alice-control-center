import { describe, expect, it } from 'vitest';
import type { ExecResult, StationAdapter } from '../server/adapters/StationAdapter.ts';
import { commandFor, playBufferOnStation } from '../server/voice.ts';
import { wavHeader } from '../src/lib/audioForStation.ts';

function wav(seconds: number): Buffer {
  const bytes = Math.round(seconds * 48_000) * 2 * 2;
  return Buffer.concat([Buffer.from(wavHeader(bytes, 2, 48_000)), Buffer.alloc(bytes)]);
}

function result(stdout: string, code = 0): ExecResult {
  return { code, stdout, stderr: '', durationMs: 1, timedOut: false, truncated: false };
}

interface FakeOptions {
  onPlay?: (command: string, index: number) => ExecResult | Promise<ExecResult>;
}

function fakeAdapter(options: FakeOptions = {}): { adapter: StationAdapter; commands: string[] } {
  const commands: string[] = [];
  let plays = 0;
  const adapter = {
    transport: 'ssh',
    async exec(command: string) {
      commands.push(command);
      if (command.includes('command -v')) return result('/usr/bin/aplay\n');
      if (command.includes('aplay -q')) {
        const index = plays++;
        if (options.onPlay) return options.onPlay(command, index);
        return result('ACC_RC=0\n');
      }
      return result('');
    },
    async writeFile() {},
  } as unknown as StationAdapter;
  return { adapter, commands };
}

const aplayCommands = (commands: string[]) => commands.filter((command) => command.includes('aplay -q'));

describe('panel clip playback', () => {
  it('plays on the station default PCM device with a bounded duration', async () => {
    const { adapter, commands } = fakeAdapter();
    const played = await playBufferOnStation(adapter, wav(2), 'wav');
    expect(played).toMatchObject({ player: 'aplay', converted: false, finished: true });
    const plays = aplayCommands(commands);
    expect(plays).toHaveLength(1);
    expect(plays[0]).toContain('aplay -q -d 7 ');
    expect(plays[0]).toContain('aplay -q');
  });

  it('reports a real player failure with its output instead of calling it a success', async () => {
    const { adapter } = fakeAdapter({
      onPlay: () => result('ACC_RC=1\naplay: audio open error: Device or resource busy\n'),
    });
    await expect(playBufferOnStation(adapter, wav(2), 'wav')).rejects.toThrow(
      /Device or resource busy/,
    );
  });

  it('serializes overlapping clips so two aplay processes never stack on the single card', async () => {
    let active = 0;
    let maxActive = 0;
    const { adapter } = fakeAdapter({
      async onPlay() {
        active += 1;
        maxActive = Math.max(maxActive, active);
        await new Promise((resolve) => setTimeout(resolve, 40));
        active -= 1;
        return result('ACC_RC=0\n');
      },
    });
    const [first, second] = await Promise.all([
      playBufferOnStation(adapter, wav(0.5), 'wav'),
      playBufferOnStation(adapter, wav(0.5), 'wav'),
    ]);
    expect(first.finished).toBe(true);
    expect(second.finished).toBe(true);
    expect(maxActive).toBe(1);
  });
});

describe('player command builders', () => {
  it('passes the computed limit to every player that supports one', () => {
    expect(commandFor('ffplay', '/tmp/a.wav', 12)).toContain('-t 12');
    expect(commandFor('mpv', '/tmp/a.wav', 12)).toContain('--length=12');
    expect(commandFor('aplay', '/tmp/a.wav', 12)).toContain('aplay -q -d 12');
    expect(commandFor('gstreamer', '/tmp/a.wav', 12)).toContain('timeout 12 gst-launch-1.0');
  });

  it('quotes paths with spaces and single quotes', () => {
    expect(commandFor('aplay', "/tmp/it's here.wav", 5)).toContain("'/tmp/it'\\''s here.wav'");
  });
});
