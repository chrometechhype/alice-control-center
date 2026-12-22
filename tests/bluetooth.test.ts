import express, { type NextFunction, type Request, type Response } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ExecOptions, ExecResult, StationAdapter } from '../server/adapters/StationAdapter.ts';
import { invalidateAudioRouteCache, clearSpeakerPreference } from '../server/audioRoute.ts';
import { connectionManager } from '../server/connection.ts';
import { AccError } from '../server/errors.ts';
import { eventLog } from '../server/events.ts';
import { A2DP_SINK_UUID, bluetoothRouter } from '../server/routes/bluetooth.ts';

const ADDR = '11:22:33:44:55:66';
const OTHER = 'AA:BB:CC:DD:EE:FF';

function ok(stdout = '', code = 0, extra: Partial<ExecResult> = {}): ExecResult {
  return { code, stdout, stderr: '', durationMs: 10, timedOut: false, truncated: false, ...extra };
}

const batchOut = (state: { powered?: boolean; listed?: boolean; paired?: boolean; connected?: boolean }) => {
  const lines = (flag: boolean) => (flag ? `Device ${ADDR} Buds` : '');
  return [
    'Controller AA:BB:CC:DD:EE:FF',
    '\tName: Station',
    '\tAlias: Station',
    `\tPowered: ${state.powered === false ? 'no' : 'yes'}`,
    '\tDiscoverable: no',
    '\tPairable: no',
    '@@ACC_DEVICES@@',
    lines(state.listed !== false),
    '@@ACC_PAIRED@@',
    lines(state.paired === true),
    '@@ACC_CONNECTED@@',
    lines(state.connected === true),
    '',
  ].join('\n');
};

class FakeStation {
  paired = true;
  connected = false;
  a2dp = false;
  routeOn = false;
  commands: Array<{ command: string; timeoutMs?: number }> = [];
  writes: Array<{ path: string; size: number; mode?: number }> = [];
  handler?: (command: string) => ExecResult | null;

  adapter(): StationAdapter {
    return {
      transport: 'ssh',
      exec: async (command: string, options?: ExecOptions) => {
        this.commands.push({ command, timeoutMs: options?.timeoutMs });
        const custom = this.handler?.(command);
        if (custom) return custom;
        if (command.startsWith('bluetoothctl show;')) {
          return ok(batchOut({ listed: true, paired: this.paired, connected: this.connected }));
        }
        if (command.startsWith('bluetoothctl info ')) {
          return ok(
            [
              `Device ${ADDR} (public)`,
              '\tName: Buds',
              '\tAlias: Buds',
              `\tPaired: ${this.paired ? 'yes' : 'no'}`,
              '\tTrusted: yes',
              `\tConnected: ${this.connected ? 'yes' : 'no'}`,
              '\tUUID: Audio Sink (0000110b-0000-1000-8000-00805f9b34fb)',
              '',
            ].join('\n'),
          );
        }
        if (command.includes('org.freedesktop.DBus.Properties.Set')) {
          return ok('method return time=1 sender=:1.1 -> destination=:1.2 serial=1 reply_serial=1\n');
        }
        if (command.includes('org.bluez.Device1.Pair')) {
          this.paired = true;
          return ok('method return time=1 sender=:1.1 -> destination=:1.2 serial=2 reply_serial=1\n');
        }
        if (command.includes('org.bluez.Device1.ConnectProfile')) {
          if (command.includes(`string:${A2DP_SINK_UUID}`)) {
            this.connected = true;
            this.a2dp = true;
          }
          return ok('method return time=1 sender=:1.1 -> destination=:1.2 serial=3 reply_serial=1\n');
        }
        if (command.includes('org.bluez.Device1.Connect')) {
          this.connected = true;
          this.a2dp = true;
          return ok('method return time=1 sender=:1.1 -> destination=:1.2 serial=4 reply_serial=1\n');
        }
        if (command.includes('bluealsa-aplay -L')) {
          return ok(this.connected && this.a2dp ? `bluealsa:DEV=${ADDR},PROFILE=a2dp,CODEC=SBC\n` : '');
        }
        if (command.startsWith('bluetoothctl disconnect')) {
          this.connected = false;
          this.a2dp = false;
          return ok(`Attempting to disconnect from ${ADDR}\nSuccessful disconnected\n`);
        }
        if (command.startsWith('if [ -x /tmp/acc-mixer ]')) {
          return ok('missing\n');
        }
        if (command.includes('chmod 755 /tmp/acc-mixer')) return ok('');
        if (command.startsWith('sh /tmp/acc-audio-route.sh enable ')) {
          this.routeOn = true;
          return ok(
            [
              'ACC_OVERLAY_ON',
              'ACC_PLATFORMD 2001',
              'ACC_MIXER_STARTED 3001',
              'ACC_MEDIAD 4001',
              'ACC_BT_VOL 2',
              'ACC_ROUTE_ON',
              '',
            ].join('\n'),
          );
        }
        if (command.startsWith('sh /tmp/acc-audio-route.sh state')) {
          return ok(
            this.routeOn
              ? `ACC_STATE on ${ADDR}\nACC_CHAIN ok\nACC_MIXER ok\nACC_OVERLAY on\n`
              : 'ACC_STATE off\nACC_MIXER none\nACC_OVERLAY off\n',
          );
        }
        if (command.startsWith('sh /tmp/acc-audio-route.sh disable')) {
          this.routeOn = false;
          return ok('ACC_OVERLAY_OFF\nACC_ROUTE_OFF\nACC_PLATFORMD 2002\nACC_MEDIAD 4002\n');
        }
        if (command.includes('bluetoothctl --timeout')) return ok('');
        return ok('');
      },
      writeFile: async (remotePath: string, data: Buffer, mode?: number) => {
        this.writes.push({ path: remotePath, size: data.length, mode });
      },
    } as unknown as StationAdapter;
  }
}

function makeApp() {
  const app = express();
  app.use(express.json());
  app.use('/api/bluetooth', bluetoothRouter);
  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AccError) {
      res.status(error.status).json({ ok: false, error: { code: error.code, message: error.message } });
      return;
    }
    res.status(500).json({ ok: false, error: { code: 'INTERNAL', message: String(error) } });
  });
  return app;
}

let station: FakeStation;

beforeEach(() => {
  station = new FakeStation();
  invalidateAudioRouteCache();
  clearSpeakerPreference();
  vi.spyOn(eventLog, 'append').mockImplementation(() => {
    // events are not the subject of these tests
  });
  vi.spyOn(connectionManager, 'stationRead').mockImplementation(async (fn) =>
    fn(station.adapter() as never),
  );
  vi.spyOn(connectionManager, 'awaitReady').mockResolvedValue(station.adapter());
  vi.spyOn(connectionManager, 'getCapabilities').mockReturnValue({
    bluetooth: { available: true, reason: '', details: { adapter: 'hci0' } },
  } as never);
  vi.spyOn(connectionManager, 'getInfo').mockReturnValue({ arch: 'aarch64' } as never);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('Bluetooth connection', () => {
  it('targets the remote A2DP Sink UUID (110b) and routes voice, music and clips together', async () => {
    station.paired = true;
    const response = await request(makeApp()).post('/api/bluetooth/connect').send({ address: ADDR });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({
      address: ADDR,
      connected: true,
      paired: true,
      a2dp: true,
    });
    expect(response.body.data.audioRoute).toMatchObject({ on: true, address: ADDR, music: 'on' });

    const dbus = station.commands.map((entry) => entry.command).filter((cmd) => cmd.includes('dbus-send'));
    expect(dbus.some((cmd) => cmd.includes('ConnectProfile') && cmd.includes(A2DP_SINK_UUID))).toBe(true);
    expect(dbus.some((cmd) => cmd.includes('0000110a-0000-1000-8000-00805f9b34fb'))).toBe(false);
    expect(dbus.some((cmd) => cmd.includes('Device1.Pair'))).toBe(false);
    expect(dbus.some((cmd) => cmd.includes('Properties.Set') && cmd.includes('Trusted'))).toBe(true);

    // The mixer binary and route script were uploaded before the route was enabled.
    expect(station.writes.some((write) => write.path === '/tmp/acc-mixer' && write.mode === 0o755)).toBe(true);
    expect(station.writes.some((write) => write.path === '/tmp/acc-audio-route.sh')).toBe(true);
    expect(
      station.commands.some((entry) => entry.command.startsWith(`sh /tmp/acc-audio-route.sh enable ${ADDR}`)),
    ).toBe(true);
  });

  it('pairs an unbonded device before asking for A2DP', async () => {
    station.paired = false;
    const response = await request(makeApp()).post('/api/bluetooth/connect').send({ address: ADDR });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ connected: true, paired: true, a2dp: true });
    const order = station.commands
      .map((entry) => entry.command)
      .filter((cmd) => cmd.includes('org.bluez.Device1.'))
      .map((cmd) => (/Device1\.(Pair|ConnectProfile|Connect)\b/.exec(cmd)?.[1] ?? 'trust'));
    expect(order.indexOf('Pair')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('Pair')).toBeLessThan(order.indexOf('ConnectProfile'));
  });

  it('detects a D-Bus error on stdout even when dbus-send exits 0 and falls back to Connect', async () => {
    station.paired = true;
    station.handler = (command) => {
      if (command.includes('ConnectProfile')) {
        return ok('Error org.bluez.Error.Failed: Not implemented\n');
      }
      if (command.includes('org.bluez.Device1.Connect')) {
        station.connected = true;
        station.a2dp = true;
        return ok('method return time=1 sender=:1.1 -> destination=:1.2 serial=4 reply_serial=1\n');
      }
      return null;
    };
    const response = await request(makeApp()).post('/api/bluetooth/connect').send({ address: ADDR });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ connected: true, a2dp: true });
    expect(
      station.commands.some((entry) => /org\.bluez\.Device1\.Connect$/.test(entry.command)),
    ).toBe(true);
  });

  it('explains an unready adapter instead of claiming the headphones connected', async () => {
    station.paired = true;
    station.handler = (command) => {
      if (command.includes('ConnectProfile')) {
        return ok('Error org.bluez.Error.NotReady: Resource Not Ready\n');
      }
      return null;
    };
    const response = await request(makeApp()).post('/api/bluetooth/connect').send({ address: ADDR });
    expect(response.status).toBe(502);
    expect(response.body.error.code).toBe('BT_CONNECT_FAILED');
    expect(response.body.error.message).toMatch(/Bluetooth-адаптер колонки/);
    expect(response.body.error.message).not.toMatch(/org\.bluez/i);
  });

  it('routes an already-connected device without issuing another connect call', async () => {
    station.paired = true;
    station.connected = true;
    station.a2dp = true;
    const response = await request(makeApp()).post('/api/bluetooth/connect').send({ address: ADDR });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ connected: true, alreadyConnected: true });
    expect(response.body.data.audioRoute.on).toBe(true);
    expect(station.commands.some((entry) => entry.command.includes('ConnectProfile'))).toBe(false);
  });
});

describe('Bluetooth route controls', () => {
  it('returns the sound to the speaker when the routed headphones disconnect', async () => {
    station.connected = true;
    station.routeOn = true;
    const response = await request(makeApp()).post('/api/bluetooth/disconnect').send({ address: ADDR });
    expect(response.status).toBe(200);
    expect(station.commands.some((entry) => entry.command.startsWith('bluetoothctl disconnect '))).toBe(true);
    expect(station.commands.some((entry) => entry.command.startsWith('sh /tmp/acc-audio-route.sh disable'))).toBe(true);
    expect(response.body.data.audioRoute).toMatchObject({ on: false, restarted: true });
  });

  it('leaves the route alone when a different device disconnects', async () => {
    station.routeOn = true;
    station.connected = true;
    const response = await request(makeApp()).post('/api/bluetooth/disconnect').send({ address: OTHER });
    expect(response.status).toBe(200);
    expect(station.commands.some((entry) => entry.command.startsWith('sh /tmp/acc-audio-route.sh disable'))).toBe(false);
    expect(response.body.data.audioRoute).toMatchObject({ on: true, address: ADDR });
  });

  it('refuses to route when no connected or A2DP-ready device can be found', async () => {
    station.connected = false;
    station.a2dp = false;
    const response = await request(makeApp())
      .post('/api/bluetooth/audio-route')
      .send({ on: true, address: ADDR });
    expect(response.status).toBe(409);
    expect(response.body.error.code).toBe('NO_AUDIO_DEVICE');
  });

  it('surfaces the route script refusal when A2DP did not actually come up', async () => {
    station.connected = true;
    station.a2dp = true;
    station.handler = (command) => {
      if (command.startsWith('sh /tmp/acc-audio-route.sh enable ')) {
        return ok('ACC_NO_A2DP\n');
      }
      return null;
    };
    const response = await request(makeApp())
      .post('/api/bluetooth/audio-route')
      .send({ on: true, address: ADDR });
    expect(response.status).toBe(502);
    expect(response.body.error.code).toBe('AUDIO_ROUTE_FAILED');
    expect(response.body.error.message).toContain('A2DP');
  });

  it('turns the unified route on once A2DP is ready', async () => {
    station.connected = true;
    station.a2dp = true;
    const response = await request(makeApp())
      .post('/api/bluetooth/audio-route')
      .send({ on: true, address: ADDR });
    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ on: true, music: 'on', mixer: 'ok' });
  });
});
