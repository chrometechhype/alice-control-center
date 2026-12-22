import { Router } from 'express';
import { z } from 'zod';
import type { ExecResult } from '../adapters/StationAdapter.ts';
import { connectionManager } from '../connection.ts';
import { AccError } from '../errors.ts';
import { eventLog } from '../events.ts';
import { asyncRoute, sendOk } from '../http.ts';
import {
  bluetoothPairedFilterWorks,
  bluezDevicePath,
  btBatchCommand,
  btFailureText,
  explainBtFailure,
  parseBluetoothctlShow,
  parseBtBatch,
  type BtBatch,
} from '../parse.ts';
import {
  audioRouteState,
  clearSpeakerPreference,
  switchAudioToHeadphones,
  switchAudioToSpeaker,
  type AudioRouteResult,
} from '../audioRoute.ts';

export const bluetoothRouter = Router();

const MAC = /^[0-9A-F]{2}(:[0-9A-F]{2}){5}$/;
/** A2DP Sink service UUID advertised by headphones and speakers. */
export const A2DP_SINK_UUID = '0000110b-0000-1000-8000-00805f9b34fb';

interface BtDevice {
  address: string;
  name: string;
  connected: boolean;
  paired: boolean;
}

let scanUntil = 0;
const SCAN_LOG = '/tmp/acc-scan.log';
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function clean(text: string): string {
  return text.replace(/\x1b\[[0-9;]*m/g, '').replace(/\r/g, '\n').trim();
}

function combined(result: ExecResult): string {
  return clean(`${result.stdout}\n${result.stderr}`);
}

function parseDeviceLines(text: string): BtDevice[] {
  const devices: BtDevice[] = [];
  for (const line of text.split('\n')) {
    const match = /^Device\s+([0-9A-F:]{17})\s+(.*)$/i.exec(line.trim());
    if (!match) continue;
    const address = match[1].toUpperCase();
    devices.push({
      address,
      name: match[2].trim() || address,
      connected: false,
      paired: true,
    });
  }
  return devices;
}

async function runBluetoothctl(args: string, timeoutMs = 20_000) {
  // Waiting for the reconnect ladder beats answering «не подключено» while the socket is already
  // being rebuilt. A dropped socket never carried the command, so reading or issuing it again is safe.
  return connectionManager.stationRead((adapter) =>
    adapter.exec(`bluetoothctl ${args}`, { timeoutMs, maxBytes: 200_000 }),
  );
}

async function execOnStation(command: string, timeoutMs = 20_000) {
  const adapter = await connectionManager.awaitReady(9_000);
  return adapter.exec(command, { timeoutMs, maxBytes: 200_000 });
}

function bluezPath(address: string): string {
  const adapter = connectionManager.getCapabilities()?.bluetooth.details?.adapter;
  return bluezDevicePath(typeof adapter === 'string' ? adapter : null, address);
}

function replyTimeout(timeoutMs: number): number {
  return Math.max(5_000, timeoutMs - 2_000);
}

/**
 * Pairing and connecting go through D-Bus, not an interactive bluetoothctl. On this firmware the
 * interactive `agent NoInputNoOutput` answers «Failed to register agent object», and one-shot
 * `bluetoothctl pair` prints «Attempting…» and exits before the result. Device1.Pair/Connect block
 * until BlueZ has a real answer. `--reply-timeout` is set explicitly because dbus-send otherwise
 * gives up after the D-Bus default (~25 s), shorter than a Bluetooth page timeout.
 */
async function dbusDevice(method: string, address: string, timeoutMs: number, args = '') {
  const suffix = args ? ` ${args}` : '';
  return execOnStation(
    `dbus-send --system --print-reply --reply-timeout=${replyTimeout(timeoutMs)} --dest=org.bluez ${bluezPath(address)} org.bluez.Device1.${method}${suffix}`,
    timeoutMs,
  );
}

async function setTrusted(address: string) {
  return execOnStation(
    `dbus-send --system --print-reply --reply-timeout=13000 --dest=org.bluez ${bluezPath(address)} org.freedesktop.DBus.Properties.Set`
      + ' string:org.bluez.Device1 string:Trusted variant:boolean:true',
    15_000,
  );
}

function dbusFailure(result: ExecResult): boolean {
  if (result.timedOut || result.code !== 0) return true;
  const text = combined(result);
  return /^Error\s+[A-Za-z_][\w.]*:/m.test(text) || /Failed to open connection/i.test(text);
}

function stepText(label: string, result: ExecResult): string {
  const text = combined(result);
  if (result.timedOut) return `${label}: timed out\n${text}`.trim();
  return text ? `${label}: ${text}` : `${label}: exit ${result.code}`;
}

function hasOutput(output: string, pattern: RegExp): boolean {
  return pattern.test(output.toLowerCase());
}

const IN_PROGRESS = /org\.bluez\.error\.inprogress|operation already in progress|in progress|\bbusy\b/i;
const ALREADY_CONNECTED = /org\.bluez\.error\.alreadyconnected|already connected/i;
const ALREADY_PAIRED = /org\.bluez\.error\.alreadyexists|already exists|already paired/i;
const MISSING_DEVICE = /doesnotexist|unknownobject|unknown object|no such device|not found|invalid arguments.*device/i;
const NOT_READY = /notready|not ready|not powered/i;
const AUTH_ERROR = /authentication(rejected|canceled|cancelled|failed|timeout)|pin code/i;
const RETRYABLE =
  /not available|notavailable|host is down|page timeout|timed out|timeout|connectionattemptfailed|connection attempt failed|connection refused|connection reset|software caused connection abort|le-connection-abort-by-local|doesnotexist|unknownobject|unknown object|no such device|not found/i;

interface BtBatchResult {
  parts: BtBatch;
  code: number | null;
  stderr: string;
  powered: boolean | null;
  devices: Array<{ address: string; name: string; connected: boolean; paired: boolean }>;
}

/**
 * `show`, `devices`, `devices Paired` and `devices Connected` in one exec: every bluetoothctl call
 * is a fresh SSH channel, and the station is the weak link in this connection.
 *
 * A listed device is not necessarily bonded — `devices` also shows what a recent scan left in the
 * adapter cache — so `devices Paired` decides the badge. The panel used to claim «paired» for
 * everything, which is how a pairing the column had lost looked like a working one.
 */
async function readBtBatch(): Promise<BtBatchResult> {
  const batch = await runBluetoothctl(btBatchCommand(), 24_000);
  const parts = parseBtBatch(batch.stdout);
  const bonded = new Set(parseDeviceLines(parts.paired).map((device) => device.address));
  const connected = new Set(parseDeviceLines(parts.connected).map((device) => device.address));
  const filterWorks = bluetoothPairedFilterWorks(parts);
  return {
    parts,
    code: batch.code,
    stderr: batch.stderr,
    powered: parseBluetoothctlShow(parts.show).powered,
    devices: parseDeviceLines(parts.known).map((device) => ({
      ...device,
      connected: connected.has(device.address),
      paired: filterWorks ? bonded.has(device.address) : true,
    })),
  };
}

/** Devices BlueALSA has opened an A2DP playback transport for — the only ones sound can be routed to. */
async function a2dpSourceAddresses(): Promise<string[]> {
  const result = await execOnStation('bluealsa-aplay -L 2>/dev/null', 12_000);
  const found = new Set<string>();
  for (const match of result.stdout.matchAll(
    /DEV=([0-9A-Fa-f]{2}(?::[0-9A-Fa-f]{2}){5}),PROFILE=a2dp/g,
  )) {
    found.add(match[1].toUpperCase());
  }
  return [...found];
}

async function readDeviceInfo(address: string): Promise<string> {
  const result = await execOnStation(`bluetoothctl info ${address} 2>/dev/null`, 15_000);
  return clean(result.stdout);
}

function infoConnected(info: string): boolean {
  return /Connected:\s*yes/i.test(info);
}

function infoSupportsAudioSink(info: string): boolean {
  return /Audio Sink/i.test(info) || /Icon:\s*audio-/i.test(info);
}

/** Starts a short detached scan and waits for `bluetoothctl --timeout` to finish. */
async function scanAndWait(seconds = 6): Promise<void> {
  await execOnStation(
    `( bluetoothctl --timeout ${seconds} scan on > ${SCAN_LOG} 2>&1 </dev/null & )`,
    12_000,
  ).catch(() => undefined);
  scanUntil = Math.max(scanUntil, Date.now() + seconds * 1_000 + 1_200);
  await sleep(seconds * 1_000 + 800);
}

async function waitForConnected(address: string, timeoutMs = 10_000): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if (infoConnected(await readDeviceInfo(address).catch(() => ''))) return true;
    if (Date.now() >= until) return false;
    await sleep(700);
  }
}

async function waitForA2dp(address: string, timeoutMs = 12_000): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  for (;;) {
    if ((await a2dpSourceAddresses().catch(() => [] as string[])).includes(address)) return true;
    if (Date.now() >= until) return false;
    await sleep(800);
  }
}

interface ConnectAttempt {
  connected: boolean;
  paired: boolean;
  a2dp: boolean;
  output: string;
  /** Worth one detached scan and a second attempt (device was asleep / not resolved yet). */
  retryable: boolean;
}

/**
 * One full connection attempt: trust -> pair (when not bonded) -> A2DP ConnectProfile (falling back
 * to the full Device1.Connect) -> verify the link and the BlueALSA A2DP transport.
 *
 * D-Bus error lines are recorded but never trusted alone: a call can time out locally while the
 * link still comes up a second later, so the final state is read from BlueZ and BlueALSA.
 */
async function connectDevice(address: string, knownPaired: boolean): Promise<ConnectAttempt> {
  const steps: string[] = [];
  let paired = knownPaired;
  let retryable = false;

  const finish = async (connected: boolean, a2dp: boolean): Promise<ConnectAttempt> => {
    const after = await readBtBatch().catch(() => null);
    const device = after?.devices.find((entry) => entry.address === address) ?? null;
    const isConnected = connected && (device ? device.connected : true);
    const ready = isConnected ? (await a2dpSourceAddresses().catch(() => [] as string[])).includes(address) : false;
    return {
      connected: isConnected,
      paired: device?.paired ?? paired,
      a2dp: isConnected && ready,
      output: steps.join('\n').trim(),
      retryable: !isConnected && retryable,
    };
  };

  // 1. Trust first: it lets the gadget reconnect on its own later and BlueZ refuses some audio
  // devices a second connection while untrusted.
  const trust = await setTrusted(address).catch((error: unknown) => ({
    code: null,
    stdout: '',
    stderr: error instanceof Error ? error.message : String(error),
    durationMs: 0,
    timedOut: true,
    truncated: false,
  }) as ExecResult);
  steps.push(stepText('Trusted', trust));
  const trustText = combined(trust);
  if (dbusFailure(trust)) {
    if (NOT_READY.test(trustText) || AUTH_ERROR.test(trustText)) return finish(false, false);
    if (hasOutput(trustText, MISSING_DEVICE)) {
      retryable = true;
      return finish(false, false);
    }
    // Other trust failures are not fatal for connecting; Pair/Connect below have the real answer.
  }

  // 2. Pair only when the device is not bonded yet. Pairing a bonded one costs half a minute of a
  // refused exchange, while skipping pairing on an unbonded one leaves BlueZ nothing to connect to.
  if (!paired) {
    const pair = await dbusDevice('Pair', address, 40_000).catch((error: unknown) => ({
      code: null,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      durationMs: 0,
      timedOut: true,
      truncated: false,
    }) as ExecResult);
    steps.push(stepText('Pair', pair));
    const pairText = combined(pair);
    if (!dbusFailure(pair) || ALREADY_PAIRED.test(pairText)) {
      paired = true;
    } else if (IN_PROGRESS.test(pairText)) {
      const until = Date.now() + 5_000;
      while (Date.now() < until && !paired) {
        const refreshed = await readBtBatch().catch(() => null);
        paired = refreshed?.devices.find((entry) => entry.address === address)?.paired ?? false;
        if (!paired) await sleep(700);
      }
      if (!paired) {
        retryable = true;
        return finish(false, false);
      }
    } else {
      retryable = RETRYABLE.test(pairText) || pair.timedOut;
      return finish(false, false);
    }
  }

  if (!knownPaired) {
    // Pairing usually succeeds with Trusted already set; repeat it only when the first call was early.
    const trustAgain = await setTrusted(address).catch(() => null);
    if (trustAgain) steps.push(stepText('Trusted', trustAgain));
  }

  // 3. Ask specifically for the remote A2DP Sink profile. BlueZ's profile UUID argument is the
  // remote service UUID (A2DP Sink 110b), not the station's own source UUID.
  const profile = await dbusDevice('ConnectProfile', address, 40_000, `string:${A2DP_SINK_UUID}`).catch(
    (error: unknown) => ({
      code: null,
      stdout: '',
      stderr: error instanceof Error ? error.message : String(error),
      durationMs: 0,
      timedOut: true,
      truncated: false,
    }) as ExecResult,
  );
  steps.push(stepText('ConnectProfile', profile));
  const profileText = combined(profile);
  const profileError = dbusFailure(profile);
  if (profileError) {
    if (NOT_READY.test(profileText) || AUTH_ERROR.test(profileText)) {
      retryable = false;
      return finish(false, false);
    }
    if (IN_PROGRESS.test(profileText) || ALREADY_CONNECTED.test(profileText)) {
      // Another connect is in flight or already up; verification below waits for the real state.
    } else if (MISSING_DEVICE.test(profileText) && profile.durationMs < 3_000) {
      retryable = true;
      const connected = await waitForConnected(address, 2_000);
      return finish(connected, false);
    } else if (profile.durationMs < 3_000 && !/page timeout|host is down|timed out|not available/i.test(profileText)) {
      // Profile-scoped connect can be rejected for devices whose services are not resolved yet;
      // the full Connect lets BlueZ resolve SDP and bring up all auto-connect profiles.
      const full = await dbusDevice('Connect', address, 35_000).catch(() => null);
      if (full) steps.push(stepText('Connect', full));
      if (full && dbusFailure(full) && RETRYABLE.test(combined(full))) retryable = true;
    } else if (RETRYABLE.test(profileText) || profile.timedOut) {
      retryable = true;
    }
  }

  // 4. Read the actual outcome instead of trusting a possibly stale D-Bus error.
  let connected = await waitForConnected(address, 10_000);
  let info = connected ? await readDeviceInfo(address).catch(() => '') : '';
  let a2dp = false;
  if (connected && infoSupportsAudioSink(info)) {
    a2dp = await waitForA2dp(address, 10_000);
    if (!a2dp) {
      // The link may have connected through the generic path without A2DP; ask for the profile once
      // more now that the ACL link is up and BlueZ has resolved the remote services.
      const retryProfile = await dbusDevice('ConnectProfile', address, 25_000, `string:${A2DP_SINK_UUID}`).catch(
        () => null,
      );
      if (retryProfile) steps.push(stepText('ConnectProfile', retryProfile));
      a2dp = await waitForA2dp(address, 8_000);
    }
  } else if (connected) {
    // Generic/unknown audio device: no A2DP to verify.
    a2dp = false;
  }

  if (!connected) {
    info = await readDeviceInfo(address).catch(() => '');
    connected = infoConnected(info);
  }
  if (!connected) {
    const lastText = `${profileText}\n${steps.join('\n')}`;
    retryable = retryable || RETRYABLE.test(lastText) || profile.timedOut;
  }
  return finish(connected, a2dp);
}

/**
 * The station plays its own sound through the ALSA PCM `default`, which resolves to the speaker.
 * Putting the sound into freshly connected headphones is a second step after the link is up; it is
 * best-effort here so a failed switch never turns a working connection into an error.
 */
async function routeToHeadphones(address: string): Promise<AudioRouteResult> {
  try {
    const adapter = await connectionManager.awaitReady(9_000);
    const result = await switchAudioToHeadphones(adapter, address);
    if (result.on) {
      eventLog.append({
        level: 'info',
        module: 'bluetooth',
        operation: 'audio-route',
        result: 'ok',
        message: `Звук станции переключён в наушники ${address}: голос, музыка и клипы`,
      });
    } else if (result.error) {
      eventLog.append({
        level: 'warn',
        module: 'bluetooth',
        operation: 'audio-route',
        result: 'error',
        message: `Звук остался в колонке: ${result.error}`,
      });
    }
    return result;
  } catch (caught) {
    const error = caught instanceof Error ? caught.message : 'Станция не ответила';
    return { on: false, address, restarted: false, error };
  }
}

async function restoreSpeakerIfRouted(address: string | null): Promise<AudioRouteResult> {
  const adapter = await connectionManager.awaitReady(9_000);
  const state = await audioRouteState(adapter, 0);
  if (!state.on) return { on: false, address: null, restarted: false };
  if (address && state.address && state.address !== address) {
    return { on: true, address: state.address, restarted: false };
  }
  const result = await switchAudioToSpeaker(adapter);
  eventLog.append({
    level: 'info',
    module: 'bluetooth',
    operation: 'audio-route',
    result: result.error ? 'error' : 'ok',
    message: result.error ?? 'Звук станции возвращён в колонку',
  });
  return result;
}

bluetoothRouter.get(
  '/status',
  asyncRoute(async (_req, res) => {
    let capabilities = connectionManager.getCapabilities();
    if (!capabilities?.bluetooth.available) {
      // Capabilities are only known after a probe, so an offline column reads as «no adapter»
      // unless the connection is waited for first.
      await connectionManager.awaitReady(9_000);
      capabilities = connectionManager.getCapabilities();
      if (!capabilities?.bluetooth.available) {
        throw new AccError(
          'BLUETOOTH_UNAVAILABLE',
          capabilities?.bluetooth.reason || 'Bluetooth-адаптер не обнаружен на этой прошивке',
          409,
        );
      }
    }
    const batch = await readBtBatch();
    if (batch.code !== 0 && !batch.parts.show) {
      throw new AccError(
        'BLUETOOTHCTL_FAILED',
        explainBtFailure(`${batch.stderr} ${batch.parts.show}`, 'адаптер'),
        502,
      );
    }
    const controller = parseBluetoothctlShow(batch.parts.show);
    const route = await connectionManager
      .stationRead((adapter) => audioRouteState(adapter, 0))
      .catch(() => ({
        on: false,
        address: null,
        music: 'off' as const,
        overlay: 'off' as const,
        mixer: 'none' as const,
        chain: 'ok' as const,
      }));
    sendOk(res, {
      controller: {
        adapter: capabilities.bluetooth.details?.adapter ?? null,
        powered: controller.powered,
        name: controller.name,
        alias: controller.alias,
        address: controller.address ?? capabilities.bluetooth.details?.address ?? null,
        discoverable: controller.discoverable,
        pairable: controller.pairable,
      },
      devices: batch.devices,
      scanning: Date.now() < scanUntil,
      audioRoute: route,
      raw: batch.parts.show,
    });
  }),
);

/**
 * A scan is started detached on the station and its log is redirected: a `bluetoothctl scan on`
 * that holds the SSH channel for ten seconds was measured taking the transport down with it.
 */
bluetoothRouter.post(
  '/scan',
  asyncRoute(async (req, res) => {
    const parsed = z.object({ seconds: z.number().int().min(5).max(20).default(10) }).safeParse(req.body);
    if (!parsed.success) throw new AccError('BAD_REQUEST', 'Некорректная длительность сканирования', 400);
    if (Date.now() < scanUntil) {
      throw new AccError('SCAN_IN_PROGRESS', 'Сканирование уже выполняется', 409);
    }
    const seconds = parsed.data.seconds;
    // The subshell exits at once, so the exec returns in a second instead of holding the channel.
    const started = await execOnStation(
      `( bluetoothctl --timeout ${seconds} scan on > ${SCAN_LOG} 2>&1 </dev/null & )`,
      15_000,
    );
    if (started.code !== 0) {
      throw new AccError(
        'BT_SCAN_FAILED',
        explainBtFailure(`${started.stderr} ${started.stdout}`, 'сканирование'),
        502,
      );
    }
    scanUntil = Date.now() + seconds * 1_000 + 1_500;
    const devices = (await readBtBatch()).devices;
    eventLog.append({
      level: 'info',
      module: 'bluetooth',
      operation: 'scan',
      result: 'ok',
      message: `Сканирование Bluetooth запущено на ${seconds} с, в списке пока ${devices.length}`,
      details: { seconds, until: scanUntil },
    });
    sendOk(res, { started: true, seconds, until: scanUntil, devices });
  }),
);

bluetoothRouter.post(
  '/connect',
  asyncRoute(async (req, res) => {
    const parsed = z.object({ address: z.string().regex(MAC) }).safeParse(req.body);
    if (!parsed.success) throw new AccError('BAD_ADDRESS', 'Некорректный MAC-адрес', 400);
    const address = parsed.data.address.toUpperCase();

    let before = await readBtBatch().catch(() => null);
    let known = before?.devices.find((device) => device.address === address) ?? null;

    if (known?.connected) {
      const audioRoute = await routeToHeadphones(address);
      sendOk(res, { address, connected: true, alreadyConnected: true, audioRoute, output: '' });
      return;
    }
    if (!known) {
      // BlueZ drops device objects after a reboot/cache cleanup; one scan resolves the address again.
      await scanAndWait(6);
      before = await readBtBatch().catch(() => null);
      known = before?.devices.find((device) => device.address === address) ?? null;
      if (known?.connected) {
        const audioRoute = await routeToHeadphones(address);
        sendOk(res, { address, connected: true, alreadyConnected: true, audioRoute, output: '' });
        return;
      }
    }

    let knownPaired = known?.paired ?? false;
    let attempt = await connectDevice(address, knownPaired);
    if (!attempt.connected && attempt.retryable) {
      // Earbuds in a case or out of range often fail the first page and answer after a scan.
      await scanAndWait(6);
      const refreshed = await readBtBatch().catch(() => null);
      knownPaired = refreshed?.devices.find((device) => device.address === address)?.paired ?? attempt.paired;
      attempt = await connectDevice(address, knownPaired);
    }

    if (!attempt.connected) {
      const raw = attempt.output;
      eventLog.append({
        level: 'warn',
        module: 'bluetooth',
        operation: 'connect',
        result: 'error',
        message: `Bluetooth: подключение к ${address} не удалось`,
        details: { error: (btFailureText(raw) || raw || 'bluetoothctl не подключил устройство').slice(0, 500) },
      });
      throw new AccError('BT_CONNECT_FAILED', explainBtFailure(raw, address), 502);
    }
    if (!attempt.paired) {
      eventLog.append({
        level: 'warn',
        module: 'bluetooth',
        operation: 'pair',
        result: 'error',
        message: `Bluetooth: ${address} подключено без сопряжения`,
      });
    }
    eventLog.append({
      level: 'success',
      module: 'bluetooth',
      operation: 'connect',
      result: 'ok',
      message: `Bluetooth: подключено устройство ${address}`,
      details: { a2dp: attempt.a2dp },
    });
    const audioRoute = await routeToHeadphones(address);
    sendOk(res, {
      address,
      connected: true,
      paired: attempt.paired,
      a2dp: attempt.a2dp,
      audioRoute,
      output: attempt.output.slice(0, 8_000),
    });
  }),
);

bluetoothRouter.post(
  '/disconnect',
  asyncRoute(async (req, res) => {
    const parsed = z.object({ address: z.string().regex(MAC) }).safeParse(req.body);
    if (!parsed.success) throw new AccError('BAD_ADDRESS', 'Некорректный MAC-адрес', 400);
    const address = parsed.data.address.toUpperCase();
    const result = await runBluetoothctl(`disconnect ${address}`, 20_000);
    const output = combined(result);
    const lower = output.toLowerCase();
    const alreadyGone = /not available|not connected|does not exist|unknownobject|not connected/.test(lower);
    if (!alreadyGone && (result.code !== 0 || /failed|error org\./i.test(output))) {
      throw new AccError('BT_DISCONNECT_FAILED', explainBtFailure(output, address), 502);
    }
    clearSpeakerPreference(address);
    scanUntil = 0;
    eventLog.append({
      level: 'info',
      module: 'bluetooth',
      operation: 'disconnect',
      result: 'ok',
      message: `Bluetooth: отключено устройство ${address}`,
    });
    const audioRoute = await restoreSpeakerIfRouted(address).catch(() => null);
    sendOk(res, { address, connected: false, audioRoute });
  }),
);

bluetoothRouter.post(
  '/forget',
  asyncRoute(async (req, res) => {
    const parsed = z
      .object({ address: z.string().regex(MAC), confirm: z.literal(true) })
      .safeParse(req.body);
    if (!parsed.success) {
      throw new AccError('CONFIRMATION_REQUIRED', 'Удаление устройства требует подтверждения', 400);
    }
    const address = parsed.data.address.toUpperCase();
    await runBluetoothctl(`disconnect ${address}`, 20_000).catch(() => undefined);
    const result = await runBluetoothctl(`remove ${address}`, 15_000);
    const output = combined(result);
    const absent = /not available|does not exist|unknownobject|no such device|not found/i.test(output);
    if (!absent && (result.code !== 0 || /failed|error org\./i.test(output))) {
      throw new AccError('BT_REMOVE_FAILED', explainBtFailure(output, address), 502);
    }
    clearSpeakerPreference(address);
    scanUntil = 0;
    eventLog.append({
      level: 'warn',
      module: 'bluetooth',
      operation: 'forget',
      result: 'ok',
      message: `Bluetooth: устройство ${address} удалено из списка`,
    });
    const audioRoute = await restoreSpeakerIfRouted(address).catch(() => null);
    sendOk(res, { removed: address, audioRoute });
  }),
);

bluetoothRouter.post(
  '/power',
  asyncRoute(async (req, res) => {
    const parsed = z.object({ on: z.boolean(), confirm: z.literal(true) }).safeParse(req.body);
    if (!parsed.success) {
      throw new AccError('CONFIRMATION_REQUIRED', 'Переключение питания Bluetooth требует подтверждения', 400);
    }
    const on = parsed.data.on;
    const result = await runBluetoothctl(`power ${on ? 'on' : 'off'}`, 15_000);
    const output = combined(result);
    if (result.code !== 0 || /failed|error org\./i.test(output)) {
      throw new AccError(
        'BT_POWER_FAILED',
        btFailureText(output) || (on ? 'Не удалось включить Bluetooth-адаптер' : 'Не удалось выключить Bluetooth-адаптер'),
        502,
      );
    }
    if (!on) {
      clearSpeakerPreference(null);
      scanUntil = 0;
    }
    eventLog.append({
      level: 'warn',
      module: 'bluetooth',
      operation: 'power',
      result: 'ok',
      message: `Bluetooth-адаптер ${on ? 'включён' : 'выключен'} вручную`,
    });
    // Powering the radio off kills every link, so the sound must not stay pointed at a dead device.
    const audioRoute = on ? null : await restoreSpeakerIfRouted(null).catch(() => null);
    sendOk(res, { powered: on, audioRoute });
  }),
);

bluetoothRouter.post(
  '/audio-route',
  asyncRoute(async (req, res) => {
    const parsed = z
      .object({ on: z.boolean(), music: z.boolean().optional(), address: z.string().regex(MAC).optional() })
      .safeParse(req.body);
    if (!parsed.success) throw new AccError('BAD_REQUEST', 'Нужно указать, куда выводить звук', 400);
    const { on } = parsed.data;
    const requested = parsed.data.address?.toUpperCase();

    if (!on) {
      const adapter = await connectionManager.awaitReady(9_000);
      const state = await audioRouteState(adapter, 15_000).catch(() => null);
      const target = requested ?? state?.address ?? null;
      // Explicitly returning to the speaker must survive an already-connected headset: remember
      // this choice until the headset actually disconnects (the watchdog clears it then).
      const result = await switchAudioToSpeaker(adapter, { manual: true, address: target });
      eventLog.append({
        level: result.error ? 'warn' : 'info',
        module: 'bluetooth',
        operation: 'audio-route',
        result: result.error ? 'error' : 'ok',
        message: result.error ?? 'Звук станции возвращён в колонку',
      });
      sendOk(res, { ...result, music: 'off' });
      return;
    }

    const ready = await a2dpSourceAddresses();
    const batch = await readBtBatch();
    let device: { address: string; name: string } | null = null;
    if (requested) {
      const entry = batch.devices.find((item) => item.address === requested);
      if (entry && (entry.connected || ready.includes(requested))) {
        device = { address: entry.address, name: entry.name };
      } else if (ready.includes(requested)) {
        device = { address: requested, name: entry?.name ?? requested };
      }
    } else {
      const connectedAudio = batch.devices.find(
        (entry) => entry.connected && ready.includes(entry.address),
      );
      const anyReady = batch.devices.find((entry) => ready.includes(entry.address));
      const pick = connectedAudio ?? anyReady;
      if (pick) device = { address: pick.address, name: pick.name };
      else {
        // BlueALSA can list the transport a moment before `devices Connected` catches up, or the
        // icon click may target a device whose profile list is still settling. One info check per
        // connected device tells us whether there is an audio sink to route to at all.
        for (const entry of batch.devices.filter((item) => item.connected)) {
          const info = await readDeviceInfo(entry.address).catch(() => '');
          if (infoSupportsAudioSink(info)) {
            device = { address: entry.address, name: entry.name };
            break;
          }
        }
      }
    }
    if (!device) {
      throw new AccError(
        'NO_AUDIO_DEVICE',
        'Ни одни наушники не готовы принимать звук по A2DP. Подключите их заново — колонка ещё не подняла профиль.',
        409,
      );
    }
    const result = await routeToHeadphones(device.address);
    if (!result.on) {
      if (result.skipped) {
        throw new AccError(
          'NOT_AN_AUDIO_DEVICE',
          'У этого устройства нет аудиовыхода — выводить звук в него нельзя.',
          409,
        );
      }
      throw new AccError('AUDIO_ROUTE_FAILED', result.error ?? 'Не удалось переключить звук', 502);
    }
    sendOk(res, { ...result, name: device.name, music: 'on' });
  }),
);

bluetoothRouter.post(
  '/discoverable',
  asyncRoute(async (req, res) => {
    const parsed = z.object({ on: z.boolean(), confirm: z.literal(true) }).safeParse(req.body);
    if (!parsed.success) {
      throw new AccError('CONFIRMATION_REQUIRED', 'Режим поиска требует подтверждения', 400);
    }
    const on = parsed.data.on;
    if (on) {
      // A finite DiscoverableTimeout (BlueZ defaults to 180 s on some builds) would silently hide
      // the station while the UI still promises it stays visible until switched off.
      await runBluetoothctl('discoverable-timeout 0', 10_000).catch(() => undefined);
    }
    const discoverable = await runBluetoothctl(`discoverable ${on ? 'on' : 'off'}`, 12_000);
    const pairable = await runBluetoothctl(`pairable ${on ? 'on' : 'off'}`, 12_000);
    const output = combined(discoverable) + '\n' + combined(pairable);
    if (
      discoverable.code !== 0 ||
      pairable.code !== 0 ||
      /failed|error org\./i.test(output)
    ) {
      throw new AccError(
        'BT_DISCOVERABLE_FAILED',
        btFailureText(output) || 'Не удалось изменить режим поиска',
        502,
      );
    }
    eventLog.append({
      level: 'warn',
      module: 'bluetooth',
      operation: 'discoverable',
      result: 'ok',
      message: `Bluetooth: режим поиска ${on ? 'включён' : 'выключен'}`,
    });
    sendOk(res, { discoverable: on, pairable: on });
  }),
);
