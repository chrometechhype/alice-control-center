import { beforeEach, describe, expect, it } from 'vitest';
import type { ExecResult, StationAdapter } from '../server/adapters/StationAdapter.ts';
import { invalidateAudioRouteCache } from '../server/audioRoute.ts';
import { playBufferOnStation } from '../server/voice.ts';
import { wavHeader } from '../src/lib/audioForStation.ts';

function wav(seconds: number): Buffer {
  const bytes = Math.round(seconds * 48_000) * 2 * 2;
  return Buffer.concat([Buffer.from(wavHeader(bytes, 2, 48_000)), Buffer.alloc(bytes)]);
}

function result(stdout: string, code = 0): ExecResult {
  return { code, stdout, stderr: '', durationMs: 1, timedOut: false, truncated: false };
}

interface FakeOptions {
  routeOn?: boolean;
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
      if (command.includes('acc-audio-route.sh state')) {
        return result(
          options.routeOn
            ? 'ACC_STATE on AA:BB:CC:DD:EE:FF\nACC_CHAIN ok\nACC_MIXER ok\nACC_OVERLAY on\n'
            : 'ACC_STATE off\nACC_MIXER none\nACC_OVERLAY off\n',
        );
      }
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
  beforeEach(() => invalidateAudioRouteCache());

  it('plays on the station default when the headphone route is off', async () => {
    const { adapter, commands } = fakeAdapter();
    const played = await playBufferOnStation(adapter, wav(2), 'wav');
    expect(played).toMatchObject({ player: 'aplay', converted: false, finished: true });
    const plays = aplayCommands(commands);
    expect(plays).toHaveLength(1);
    expect(plays[0]).toContain('aplay -q -d 7 ');
    expect(plays[0]).not.toContain('acc_clip');
  });

  it('uses the dedicated acc_clip FIFO while headphones are routed', async () => {
    const { adapter, commands } = fakeAdapter({ routeOn: true });
    const played = await playBufferOnStation(adapter, wav(2), 'wav');
    expect(played.finished).toBe(true);
    const plays = aplayCommands(commands);
    expect(plays).toHaveLength(1);
    expect(plays[0]).toContain("aplay -q -D acc_clip -d 7 '");
    expect(plays[0]).toContain('rm -f');
  });

  it('falls back to the default PCM when acc_clip is missing on the station', async () => {
    const { adapter, commands } = fakeAdapter({
      routeOn: true,
      onPlay(_command, index) {
        return index === 0
          ? result('ACC_RC=1\nalsa: Unknown PCM acc_clip\n')
          : result('ACC_RC=0\n');
      },
    });
    const played = await playBufferOnStation(adapter, wav(2), 'wav');
    expect(played.finished).toBe(true);
    const plays = aplayCommands(commands);
    expect(plays).toHaveLength(2);
    expect(plays[0]).toContain('-D acc_clip');
    expect(plays[1]).not.toContain('acc_clip');
  });

  it('reports a real player failure with its output instead of calling it a success', async () => {
    const { adapter } = fakeAdapter({
      routeOn: true,
      onPlay: () => result('ACC_RC=1\naplay: audio open error: Device or resource busy\n'),
    });
    await expect(playBufferOnStation(adapter, wav(2), 'wav')).rejects.toThrow(
      /Device or resource busy/,
    );
  });

  it('serializes overlapping clips so two aplay processes never interleave bytes in one FIFO', async () => {
    let active = 0;
    let maxActive = 0;
    const { adapter } = fakeAdapter({
      routeOn: true,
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
