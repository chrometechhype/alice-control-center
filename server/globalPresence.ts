import { createHash, randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { WebSocket } from 'ws';
import type { GlobalViewer } from '../shared/types.ts';
import { dataDir, ownerMode } from './config.ts';
import {
  MqttStreamParser,
  encodeConnect,
  encodeDisconnect,
  encodePingreq,
  encodePublish,
  encodeSubscribe,
  parseConnack,
  parsePublish,
  parseSuback,
  type MqttPacket,
} from './mqtt.ts';
import { sanitizeNick, viewerRoster } from './viewers.ts';

/**
 * Глобальный presence: каждый запущенный backend публикует в публичный MQTT-relay по WebSocket
 * свой постоянный случайный id и список открытых у него зрителей (ник + необратимый хэш ключа).
 * Владелец подписывается на все экземпляры и показывает объединённый список в админ-строке.
 * IP-адреса, имена устройств, clientId и данные станции в relay не уходят. Если relay недоступен,
 * админ-строка продолжает работать по локальному списку.
 */
export const PRESENCE_TOPIC_ROOT = 'alice-control-center/v2/presence';
export const GLOBAL_PRESENCE_HEARTBEAT_MS = 20_000;
export const GLOBAL_PRESENCE_TTL_MS = 75_000;
export const GLOBAL_PRESENCE_CLEANUP_MS = 10_000;
const RECONNECT_BASE_MS = 1_500;
const RECONNECT_MAX_MS = 60_000;
const CONNECT_TIMEOUT_MS = 10_000;
const CLOCK_SKEW_MS = 10 * 60_000;
const MAX_PAYLOAD_BYTES = 16 * 1024;
const MAX_VIEWERS_PER_INSTANCE = 64;
const MAX_REMOTE_INSTANCES = 200;
const MAX_GLOBAL_VIEWERS = 300;
const DEFAULT_RELAY_URLS = [
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];
const INSTANCE_ID_FILE = path.join(dataDir, 'global-presence.json');
const INSTANCE_ID_RE = /^[a-f0-9]{32}$/;
const VIEWER_ID_RE = /^[a-f0-9]{8,64}$/;
const SECRET_RE = /^[a-f0-9]{32,128}$/;

export interface GlobalPresenceOptions {
  relayUrls?: string[];
  heartbeatMs?: number;
  ttlMs?: number;
  cleanupMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  connectTimeoutMs?: number;
}

type ResolvedOptions = Required<GlobalPresenceOptions>;

interface RemoteInstance {
  viewers: GlobalViewer[];
  expiresAt: number;
}

interface PresencePayload {
  v: 1;
  instanceId: string;
  at: number;
  viewers: Array<{ id: string; nick: string | null }>;
}

/** Событие `change` приходит, когда изменился удалённый список (вход, выход или истечение TTL). */
export const globalPresenceEvents = new EventEmitter();

let options: ResolvedOptions | null = null;
let running = false;
let instanceId = '';
let viewerSalt = '';
let relayWs: WebSocket | null = null;
let relayParser = new MqttStreamParser();
let relayConnected = false;
let awaitingPong = false;
let reconnectAttempts = 0;
let relayUrlIndex = 0;
let reconnectTimer: NodeJS.Timeout | null = null;
let connectTimer: NodeJS.Timeout | null = null;
let heartbeatTimer: NodeJS.Timeout | null = null;
let cleanupTimer: NodeJS.Timeout | null = null;
let publishTimer: NodeJS.Timeout | null = null;
const remoteInstances = new Map<string, RemoteInstance>();

function relayUrlsFromEnv(): string[] {
  const raw = process.env.ACC_PRESENCE_RELAY_URLS?.trim();
  if (!raw) return DEFAULT_RELAY_URLS;
  const parsed = raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => /^wss?:\/\//i.test(entry));
  return parsed.length ? parsed : DEFAULT_RELAY_URLS;
}

function resolveOptions(overrides: GlobalPresenceOptions): ResolvedOptions {
  return {
    relayUrls: overrides.relayUrls?.length ? overrides.relayUrls : relayUrlsFromEnv(),
    heartbeatMs: overrides.heartbeatMs ?? GLOBAL_PRESENCE_HEARTBEAT_MS,
    ttlMs: overrides.ttlMs ?? GLOBAL_PRESENCE_TTL_MS,
    cleanupMs: overrides.cleanupMs ?? GLOBAL_PRESENCE_CLEANUP_MS,
    reconnectBaseMs: overrides.reconnectBaseMs ?? RECONNECT_BASE_MS,
    reconnectMaxMs: overrides.reconnectMaxMs ?? RECONNECT_MAX_MS,
    connectTimeoutMs: overrides.connectTimeoutMs ?? CONNECT_TIMEOUT_MS,
  };
}

/**
 * Постоянный случайный id установки и локальная соль для хэшей зрителей. В relay уходит только
 * id; соль остаётся в data/global-presence.json и не даёт перебором восстановить адрес из хэша.
 */
function ensureIdentity(): void {
  if (instanceId && viewerSalt) return;
  let storedId = '';
  let storedSalt = '';
  try {
    const raw = JSON.parse(fs.readFileSync(INSTANCE_ID_FILE, 'utf8')) as {
      instanceId?: unknown;
      viewerSalt?: unknown;
    };
    if (typeof raw.instanceId === 'string' && INSTANCE_ID_RE.test(raw.instanceId)) {
      storedId = raw.instanceId;
    }
    if (typeof raw.viewerSalt === 'string' && SECRET_RE.test(raw.viewerSalt)) {
      storedSalt = raw.viewerSalt;
    }
  } catch {
    // Файла ещё нет или он повреждён — создаём новые значения ниже.
  }
  const generated = !storedId || !storedSalt;
  instanceId = storedId || randomBytes(16).toString('hex');
  viewerSalt = storedSalt || randomBytes(16).toString('hex');
  if (generated) {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(
        INSTANCE_ID_FILE,
        JSON.stringify({ instanceId, viewerSalt }),
        { mode: 0o600 },
      );
    } catch {
      // Если записать не удалось, id и соль живут до перезапуска: presence всё равно работает.
    }
  }
}

export function globalInstanceId(): string {
  ensureIdentity();
  return instanceId;
}

function viewerEntryId(ownerInstanceId: string, viewerKey: string): string {
  ensureIdentity();
  return createHash('sha256')
    .update(`${viewerSalt}:${ownerInstanceId}:${viewerKey}`)
    .digest('hex')
    .slice(0, 16);
}

function localGlobalViewers(): GlobalViewer[] {
  const id = globalInstanceId();
  return viewerRoster().map((viewer) => ({
    id: viewerEntryId(id, viewer.key),
    nick: viewer.nick,
    local: true,
    address: viewer.address,
  }));
}

function ownTopic(): string {
  return `${PRESENCE_TOPIC_ROOT}/${globalInstanceId()}`;
}

function presencePayload(): PresencePayload {
  const id = globalInstanceId();
  return {
    v: 1,
    instanceId: id,
    at: Date.now(),
    viewers: viewerRoster()
      .slice(0, MAX_VIEWERS_PER_INSTANCE)
      .map((viewer) => ({ id: viewerEntryId(id, viewer.key), nick: viewer.nick })),
  };
}

function emitChange(): void {
  try {
    globalPresenceEvents.emit('change');
  } catch (error) {
    console.error('[acc] global presence listener failed:', error);
  }
}

function pruneRemote(emit: boolean): boolean {
  const now = Date.now();
  let changed = false;
  for (const [id, entry] of remoteInstances) {
    if (entry.expiresAt <= now) {
      remoteInstances.delete(id);
      changed = true;
    }
  }
  if (changed && emit) emitChange();
  return changed;
}

/** Локальные зрители этого сервера плюс свежие удалённые экземпляры. */
export function globalViewers(): GlobalViewer[] {
  const now = Date.now();
  const result: GlobalViewer[] = [];
  const seen = new Set<string>();
  for (const viewer of localGlobalViewers()) {
    if (seen.has(viewer.id)) continue;
    seen.add(viewer.id);
    result.push(viewer);
  }
  const remote = [...remoteInstances.values()]
    .filter((entry) => entry.expiresAt > now)
    .flatMap((entry) => entry.viewers)
    .sort(
      (a, b) =>
        (a.nick ?? '').localeCompare(b.nick ?? '') ||
        a.id.localeCompare(b.id),
    );
  for (const viewer of remote) {
    if (result.length >= MAX_GLOBAL_VIEWERS) break;
    if (seen.has(viewer.id)) continue;
    seen.add(viewer.id);
    result.push(viewer);
  }
  return result;
}

export function globalPresenceConnected(): boolean {
  return relayConnected;
}

export function globalRemoteInstanceCount(): number {
  const now = Date.now();
  let count = 0;
  for (const entry of remoteInstances.values()) if (entry.expiresAt > now) count += 1;
  return count;
}

function applyRemoteInstance(id: string, viewers: GlobalViewer[]): void {
  const existing = remoteInstances.get(id);
  if (!viewers.length) {
    if (existing) {
      remoteInstances.delete(id);
      emitChange();
    }
    return;
  }
  if (!existing) {
    pruneRemote(false);
    if (remoteInstances.size >= MAX_REMOTE_INSTANCES) return;
  }
  const same =
    existing &&
    existing.viewers.length === viewers.length &&
    existing.viewers.every((viewer, index) => {
      const next = viewers[index];
      return next && viewer.id === next.id && viewer.nick === next.nick;
    });
  remoteInstances.set(id, {
    viewers,
    expiresAt: Date.now() + (options?.ttlMs ?? GLOBAL_PRESENCE_TTL_MS),
  });
  if (!same) emitChange();
}

function consumeRemote(topic: string, payload: Buffer): void {
  const prefix = `${PRESENCE_TOPIC_ROOT}/`;
  if (!topic.startsWith(prefix)) return;
  const id = topic.slice(prefix.length);
  if (!INSTANCE_ID_RE.test(id)) return;
  if (id === globalInstanceId()) return;
  if (payload.length === 0) {
    applyRemoteInstance(id, []);
    return;
  }
  if (payload.length > MAX_PAYLOAD_BYTES) return;

  let raw: unknown;
  try {
    raw = JSON.parse(payload.toString('utf8'));
  } catch {
    return;
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const data = raw as Record<string, unknown>;
  if (data.v !== 1 || data.instanceId !== id) return;
  if (typeof data.at !== 'number' || !Number.isFinite(data.at)) return;
  const now = Date.now();
  const ttl = options?.ttlMs ?? GLOBAL_PRESENCE_TTL_MS;
  if (now - data.at > ttl) return;
  if (data.at - now > CLOCK_SKEW_MS) return;
  if (!Array.isArray(data.viewers)) return;

  const viewers: GlobalViewer[] = [];
  const seen = new Set<string>();
  for (const entry of data.viewers.slice(0, MAX_VIEWERS_PER_INSTANCE)) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const item = entry as Record<string, unknown>;
    if (typeof item.id !== 'string' || !VIEWER_ID_RE.test(item.id) || seen.has(item.id)) continue;
    if (item.nick !== null && typeof item.nick !== 'string') continue;
    const nick = item.nick === null ? null : sanitizeNick(item.nick);
    seen.add(item.id);
    viewers.push({ id: item.id, nick, local: false });
  }
  applyRemoteInstance(id, viewers);
}

function sendRaw(ws: WebSocket, data: Buffer): boolean {
  if (ws.readyState !== WebSocket.OPEN) return false;
  try {
    ws.send(data, (error?: Error) => {
      if (error && relayWs === ws) dropRelaySocket(ws);
    });
    return true;
  } catch {
    if (relayWs === ws) dropRelaySocket(ws);
    return false;
  }
}

function publishPresence(): boolean {
  const ws = relayWs;
  if (!relayConnected || !ws) return false;
  if (ws.readyState !== WebSocket.OPEN) {
    dropRelaySocket(ws);
    return false;
  }
  return sendRaw(ws, encodePublish(ownTopic(), JSON.stringify(presencePayload()), true));
}

function clearConnectTimer(): void {
  if (connectTimer) {
    clearTimeout(connectTimer);
    connectTimer = null;
  }
}

function scheduleReconnect(): void {
  if (!running || !options || reconnectTimer) return;
  const base = options.reconnectBaseMs;
  const delay = Math.min(options.reconnectMaxMs, base * 2 ** Math.max(0, reconnectAttempts - 1));
  const jitter = Math.random() * delay * 0.25;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connectRelay();
  }, Math.max(0, Math.round(delay + jitter)));
  reconnectTimer.unref();
}

function handleRelayClose(ws: WebSocket): void {
  if (relayWs !== ws) return;
  clearConnectTimer();
  relayWs = null;
  relayConnected = false;
  awaitingPong = false;
  relayParser = new MqttStreamParser();
  if (!running || !options) return;
  reconnectAttempts += 1;
  if (options.relayUrls.length > 1) {
    relayUrlIndex = (relayUrlIndex + 1) % options.relayUrls.length;
  }
  scheduleReconnect();
}

function dropRelaySocket(ws: WebSocket): void {
  if (relayWs !== ws) return;
  handleRelayClose(ws);
  try {
    ws.terminate();
  } catch {
    // Сокет уже закрыт — обработчик close всё равно ничего не сделает.
  }
}

function handlePacket(ws: WebSocket, packet: MqttPacket): void {
  switch (packet.type) {
    case 2: {
      const ack = parseConnack(packet);
      if (!ack.accepted) {
        dropRelaySocket(ws);
        return;
      }
      clearConnectTimer();
      relayConnected = true;
      reconnectAttempts = 0;
      if (ownerMode()) sendRaw(ws, encodeSubscribe(1, `${PRESENCE_TOPIC_ROOT}/+`));
      publishPresence();
      break;
    }
    case 3: {
      const published = parsePublish(packet);
      if (ownerMode()) consumeRemote(published.topic, published.payload);
      break;
    }
    case 9: {
      const suback = parseSuback(packet);
      if (suback.granted.length === 0 || suback.granted[0] === 0x80) {
        console.warn('[acc] presence relay отклонил подписку');
      }
      break;
    }
    case 13: {
      awaitingPong = false;
      break;
    }
    default:
      break;
  }
}

function mqttClientId(): string {
  return `acc-${globalInstanceId().slice(0, 16)}-${randomBytes(3).toString('hex')}`;
}

function connectRelay(): void {
  if (!running || !options || relayWs) return;
  const url = options.relayUrls[relayUrlIndex % options.relayUrls.length];
  const current = options;
  let ws: WebSocket;
  try {
    ws = new WebSocket(url, ['mqtt'], {
      handshakeTimeout: current.connectTimeoutMs,
      perMessageDeflate: false,
    });
  } catch {
    reconnectAttempts += 1;
    if (current.relayUrls.length > 1) relayUrlIndex = (relayUrlIndex + 1) % current.relayUrls.length;
    scheduleReconnect();
    return;
  }
  relayWs = ws;
  relayConnected = false;
  awaitingPong = false;
  relayParser = new MqttStreamParser();
  const keepaliveSec = Math.max(15, Math.ceil(current.heartbeatMs / 1000) * 3);
  clearConnectTimer();
  connectTimer = setTimeout(() => {
    if (relayWs === ws) dropRelaySocket(ws);
  }, current.connectTimeoutMs);
  connectTimer.unref();

  ws.on('open', () => {
    if (relayWs !== ws) return;
    sendRaw(ws, encodeConnect(mqttClientId(), keepaliveSec));
  });
  ws.on('message', (data) => {
    if (relayWs !== ws) return;
    let chunk: Buffer;
    if (Buffer.isBuffer(data)) chunk = data;
    else if (Array.isArray(data)) chunk = Buffer.concat(data);
    else chunk = Buffer.from(data as ArrayBuffer);
    try {
      for (const packet of relayParser.push(chunk)) handlePacket(ws, packet);
    } catch {
      dropRelaySocket(ws);
    }
  });
  ws.on('error', () => {
    if (relayWs === ws) dropRelaySocket(ws);
  });
  ws.on('close', () => {
    if (relayWs === ws) handleRelayClose(ws);
  });
}

function onHeartbeat(): void {
  const ws = relayWs;
  if (!running || !relayConnected || !ws) return;
  if (ws.readyState !== WebSocket.OPEN) {
    dropRelaySocket(ws);
    return;
  }
  publishPresence();
  if (relayWs !== ws) return;
  if (awaitingPong) {
    dropRelaySocket(ws);
    return;
  }
  awaitingPong = true;
  sendRaw(ws, encodePingreq());
}

function clearRuntimeTimers(): void {
  clearConnectTimer();
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
  if (cleanupTimer) {
    clearInterval(cleanupTimer);
    cleanupTimer = null;
  }
  if (publishTimer) {
    clearTimeout(publishTimer);
    publishTimer = null;
  }
}

/** Локальный список изменился — публикуем новый снимок (с коротким склеиванием серии входов). */
export function notifyLocalViewersChanged(): void {
  if (!running) return;
  if (publishTimer) return;
  publishTimer = setTimeout(() => {
    publishTimer = null;
    publishPresence();
  }, 80);
  publishTimer.unref();
}

export function startGlobalPresence(overrides: GlobalPresenceOptions = {}): void {
  if (running) return;
  options = resolveOptions(overrides);
  running = true;
  remoteInstances.clear();
  reconnectAttempts = 0;
  relayUrlIndex = 0;
  if (publishTimer) {
    clearTimeout(publishTimer);
    publishTimer = null;
  }
  globalInstanceId();
  heartbeatTimer = setInterval(onHeartbeat, options.heartbeatMs);
  heartbeatTimer.unref();
  cleanupTimer = setInterval(() => pruneRemote(true), options.cleanupMs);
  cleanupTimer.unref();
  connectRelay();
}

export async function stopGlobalPresence(): Promise<void> {
  const ws = relayWs;
  const wasConnected = relayConnected && ws?.readyState === WebSocket.OPEN;
  running = false;
  clearRuntimeTimers();
  relayWs = null;
  relayConnected = false;
  awaitingPong = false;
  reconnectAttempts = 0;
  relayUrlIndex = 0;

  if (ws && wasConnected) {
    await new Promise<void>((resolve) => {
      let settled = false;
      let timer: NodeJS.Timeout | null = null;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, 500);
      const leave: PresencePayload = {
        v: 1,
        instanceId: globalInstanceId(),
        at: Date.now(),
        viewers: [],
      };
      const closeMqtt = (): void => {
        try {
          ws.send(encodeDisconnect());
        } catch {
          // Сокет уже закрыт — DISCONNECT не обязателен.
        }
        try {
          ws.close();
        } catch {
          // Закрытие ниже всё равно оборвёт сокет.
        }
        finish();
      };
      try {
        // Сначала пустой снимок (подписчики сразу убирают зрителей), затем zero-byte retained,
        // который по спецификации MQTT очищает саму retained-запись на брокере.
        ws.send(encodePublish(ownTopic(), JSON.stringify(leave), true), () => {
          try {
            ws.send(encodePublish(ownTopic(), Buffer.alloc(0), true), closeMqtt);
          } catch {
            closeMqtt();
          }
        });
      } catch {
        finish();
      }
    });
  }
  if (ws) {
    ws.removeAllListeners();
    ws.on('error', () => undefined);
    try {
      ws.terminate();
    } catch {
      // Сокет уже мёртв.
    }
  }
  remoteInstances.clear();
  options = null;
}
