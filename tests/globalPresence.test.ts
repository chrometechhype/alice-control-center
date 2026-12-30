import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket, WebSocketServer } from 'ws';
import type { GlobalViewer } from '../shared/types.ts';
import { MqttStreamParser, encodePublish, parsePublish, parseSubscribe } from '../server/mqtt.ts';

const ROOT = 'alice-control-center/v2/presence';

function topicMatches(filter: string, topic: string): boolean {
  if (filter === topic) return true;
  if (filter.endsWith('/+')) {
    const prefix = filter.slice(0, -1);
    return topic.startsWith(prefix) && !topic.slice(prefix.length).includes('/');
  }
  return filter === '#';
}

class FakeBroker {
  readonly published: Array<{ topic: string; payload: string; retain: boolean }> = [];
  readonly retained = new Map<string, Buffer>();
  readonly clients = new Map<WebSocket, Set<string>>();

  private constructor(
    readonly wss: WebSocketServer,
    readonly port: number,
  ) {}

  static async start(): Promise<FakeBroker> {
    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve, reject) => {
      wss.once('listening', resolve);
      wss.once('error', reject);
    });
    const address = wss.address();
    if (typeof address === 'string' || !address) throw new Error('broker has no port');
    const broker = new FakeBroker(wss, address.port);
    wss.on('connection', (ws) => broker.attach(ws));
    return broker;
  }

  get url(): string {
    return `ws://127.0.0.1:${this.port}`;
  }

  subscriptionCount(): number {
    let count = 0;
    for (const subscriptions of this.clients.values()) count += subscriptions.size;
    return count;
  }

  private attach(ws: WebSocket): void {
    const parser = new MqttStreamParser();
    const subscriptions = new Set<string>();
    this.clients.set(ws, subscriptions);
    ws.on('message', (data) => {
      let chunk: Buffer;
      if (Buffer.isBuffer(data)) chunk = data;
      else if (Array.isArray(data)) chunk = Buffer.concat(data);
      else chunk = Buffer.from(data as ArrayBuffer);
      let packets;
      try {
        packets = parser.push(chunk);
      } catch {
        ws.terminate();
        return;
      }
      for (const packet of packets) {
        if (packet.type === 1) {
          ws.send(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        } else if (packet.type === 8) {
          const subscribe = parseSubscribe(packet);
          for (const entry of subscribe.topics) subscriptions.add(entry.filter);
          ws.send(
            Buffer.from([0x90, 0x03, subscribe.packetId >> 8, subscribe.packetId & 0xff, 0x00]),
          );
          for (const [topic, payload] of this.retained) {
            if ([...subscriptions].some((filter) => topicMatches(filter, topic))) {
              ws.send(encodePublish(topic, payload, true));
            }
          }
        } else if (packet.type === 3) {
          const published = parsePublish(packet);
          const text = published.payload.toString('utf8');
          this.published.push({
            topic: published.topic,
            payload: text,
            retain: published.retain,
          });
          if (published.retain) {
            if (published.payload.length) this.retained.set(published.topic, Buffer.from(published.payload));
            else this.retained.delete(published.topic);
          }
          this.deliver(published.topic, published.payload, false);
        } else if (packet.type === 12) {
          ws.send(Buffer.from([0xd0, 0x00]));
        } else if (packet.type === 14) {
          ws.close();
        }
      }
    });
    ws.on('close', () => this.clients.delete(ws));
    ws.on('error', () => this.clients.delete(ws));
  }

  private deliver(topic: string, payload: Buffer, retain: boolean): void {
    for (const [client, subscriptions] of this.clients) {
      if (client.readyState !== WebSocket.OPEN) continue;
      if ([...subscriptions].some((filter) => topicMatches(filter, topic))) {
        client.send(encodePublish(topic, payload, retain));
      }
    }
  }

  /** Эмулирует публикацию другого экземпляра: кладёт retained и рассылает подписчикам. */
  inject(topic: string, payload: Buffer | string, retain = true): void {
    const buffer = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
    if (retain) {
      if (buffer.length) this.retained.set(topic, buffer);
      else this.retained.delete(topic);
    }
    this.deliver(topic, buffer, false);
  }

  dropAll(): void {
    for (const client of [...this.clients.keys()]) client.terminate();
  }

  async close(): Promise<void> {
    for (const client of [...this.clients.keys()]) client.terminate();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
  }
}

class FakeSocket extends EventEmitter {}

type Loaded = {
  viewers: typeof import('../server/viewers.ts');
  presence: typeof import('../server/globalPresence.ts');
};

let dir = '';
let broker: FakeBroker;
let loaded: Loaded | null = null;

async function waitFor<T>(
  check: () => T | false | null | undefined | 0 | '',
  timeoutMs = 3000,
  label = 'condition',
): Promise<T> {
  const started = Date.now();
  for (;;) {
    const value = check();
    if (value) return value;
    if (Date.now() - started > timeoutMs) throw new Error(`timeout waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

async function loadModules(): Promise<Loaded> {
  vi.resetModules();
  const viewers = await import('../server/viewers.ts');
  const presence = await import('../server/globalPresence.ts');
  loaded = { viewers, presence };
  return loaded;
}

function openViewer(
  context: Loaded,
  address: string,
  nick?: string,
  client?: string,
): FakeSocket {
  const socket = new FakeSocket();
  context.viewers.trackViewer(
    socket as unknown as WebSocket,
    address,
    nick,
    client,
    () => context.presence.notifyLocalViewersChanged(),
  );
  return socket;
}

function fastOptions(context: Loaded, relayUrls = [broker.url]) {
  return {
    relayUrls,
    heartbeatMs: 150,
    ttlMs: 600,
    cleanupMs: 40,
    reconnectBaseMs: 30,
    reconnectMaxMs: 100,
    connectTimeoutMs: 500,
  } satisfies Parameters<Loaded['presence']['startGlobalPresence']>[0];
}

function ownPublications(context: Loaded) {
  const topic = `${ROOT}/${context.presence.globalInstanceId()}`;
  return broker.published.filter((entry) => entry.topic === topic);
}

function remotePayload(instanceId: string, viewers: Array<{ id: string; nick: string | null }>, at = Date.now()) {
  return JSON.stringify({ v: 1, instanceId, at, viewers });
}

async function unusedPort(): Promise<number> {
  const server = net.createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const port = typeof address === 'string' || !address ? 0 : address.port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-global-presence-'));
  process.env.ACC_DATA_DIR = dir;
  process.env.ACC_OWNER = '1';
  delete process.env.ACC_PRESENCE_RELAY_URLS;
  broker = await FakeBroker.start();
});

afterEach(async () => {
  if (loaded) await loaded.presence.stopGlobalPresence();
  loaded = null;
  await broker.close();
  vi.resetModules();
  delete process.env.ACC_DATA_DIR;
  delete process.env.ACC_OWNER;
  delete process.env.ACC_PRESENCE_RELAY_URLS;
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('global presence', () => {
  it('publishes nick and an opaque id, updates on joins/leaves, clears on shutdown and keeps the id', async () => {
    const context = await loadModules();
    const owner = openViewer(context, '127.0.0.1', 'Сашуник', 'profile-owner-0001');
    context.presence.startGlobalPresence(fastOptions(context));

    const first = await waitFor(
      () => ownPublications(context).find((entry) => JSON.parse(entry.payload).viewers?.length === 1),
      3000,
      'first publish',
    );
    const payload = JSON.parse(first.payload) as {
      v: number;
      instanceId: string;
      at: number;
      viewers: Array<{ id: string; nick: string }>;
    };
    expect(first.retain).toBe(true);
    expect(payload.v).toBe(1);
    expect(payload.instanceId).toBe(context.presence.globalInstanceId());
    expect(payload.viewers).toEqual([
      { id: expect.stringMatching(/^[a-f0-9]{16}$/), nick: 'Сашуник' },
    ]);
    expect(first.payload).not.toContain('127.0.0.1');
    expect(first.payload).not.toContain('profile-owner-0001');
    expect(first.payload).not.toContain('address');
    const ownerId = payload.viewers[0].id;

    const friend = openViewer(context, '127.0.0.1', 'Друг', 'profile-friend-0002');
    const two = await waitFor(
      () => ownPublications(context).find((entry) => JSON.parse(entry.payload).viewers?.length === 2),
      3000,
      'two viewers publish',
    );
    const twoViewers = (JSON.parse(two.payload) as { viewers: Array<{ id: string; nick: string }> }).viewers;
    expect(twoViewers.map((viewer) => viewer.nick).sort()).toEqual(['Друг', 'Сашуник']);
    expect(new Set(twoViewers.map((viewer) => viewer.id)).size).toBe(2);
    expect(twoViewers.find((viewer) => viewer.nick === 'Сашуник')?.id).toBe(ownerId);
    expect(two.payload).not.toContain('127.0.0.1');

    friend.emit('close');
    const one = await waitFor(
      () => {
        const latest = ownPublications(context).at(-1);
        if (!latest) return undefined;
        const parsed = JSON.parse(latest.payload) as { viewers: Array<{ nick: string }> };
        return parsed.viewers.length === 1 && parsed.viewers[0].nick === 'Сашуник' ? latest : undefined;
      },
      3000,
      'leave publish',
    );
    expect(one.payload).toContain('Сашуник');
    expect(one.payload).not.toContain('Друг');

    const instanceId = context.presence.globalInstanceId();
    const persisted = JSON.parse(
      fs.readFileSync(path.join(dir, 'global-presence.json'), 'utf8'),
    ) as { instanceId: string };
    expect(persisted.instanceId).toBe(instanceId);

    await context.presence.stopGlobalPresence();
    loaded = null;
    const leave = await waitFor(
      () => ownPublications(context).find((entry) => JSON.parse(entry.payload).viewers?.length === 0),
      2000,
      'empty retained leave message',
    );
    expect(leave.retain).toBe(true);

    // The installed id survives a backend restart and a second module instance uses it.
    const restarted = await loadModules();
    expect(restarted.presence.globalInstanceId()).toBe(instanceId);
    openViewer(restarted, '127.0.0.1', 'Сашуник', 'profile-owner-0001');
    expect(restarted.presence.globalViewers()).toHaveLength(1);
    expect(restarted.presence.globalViewers()[0].id).toBe(ownerId);
    owner.emit('close');
  });

  it('merges remote instances into globalViewers, ignores bad or stale payloads and expires silent ones', async () => {
    const context = await loadModules();
    openViewer(context, '127.0.0.1', 'Сашуник', 'profile-owner-0001');
    context.presence.startGlobalPresence(fastOptions(context));
    await waitFor(
      () => context.presence.globalPresenceConnected() && ownPublications(context).length > 0,
      3000,
      'owner connected and published',
    );
    await waitFor(() => broker.subscriptionCount() > 0, 2000, 'owner subscribed');

    let changes = 0;
    context.presence.globalPresenceEvents.on('change', () => {
      changes += 1;
    });

    const remoteId = 'b'.repeat(32);
    const remoteTopic = `${ROOT}/${remoteId}`;
    const remoteViewer = { id: 'c'.repeat(16), nick: 'Друг' };

    broker.inject(remoteTopic, remotePayload(remoteId, [remoteViewer], Date.now() - 5000));
    broker.inject(remoteTopic, '{not json');
    broker.inject(remoteTopic, remotePayload('d'.repeat(32), [remoteViewer]));
    broker.inject(remoteTopic, remotePayload(remoteId, [{ id: 'bad id', nick: 'X' }]));
    broker.inject(remoteTopic, Buffer.alloc(20 * 1024, 0x61));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(context.presence.globalViewers()).toHaveLength(1);
    expect(changes).toBe(0);

    broker.inject(remoteTopic, remotePayload(remoteId, [remoteViewer]));
    const merged = await waitFor(
      () => {
        const list = context.presence.globalViewers();
        return list.length === 2 ? list : undefined;
      },
      2000,
      'remote viewer merged',
    );
    const local = merged.find((viewer) => viewer.local);
    const remote = merged.find((viewer) => !viewer.local);
    expect(local).toMatchObject({ nick: 'Сашуник', local: true, address: 'loopback' });
    expect(remote).toMatchObject({ id: 'c'.repeat(16), nick: 'Друг', local: false });
    expect(remote && 'address' in remote).toBe(false);
    expect(changes).toBe(1);

    const countBeforeRepeat = changes;
    broker.inject(remoteTopic, remotePayload(remoteId, [remoteViewer]));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(changes).toBe(countBeforeRepeat);

    // A second viewer changes the remote list and the owner gets a change event immediately.
    broker.inject(
      remoteTopic,
      remotePayload(remoteId, [remoteViewer, { id: 'e'.repeat(16), nick: 'Гость' }]),
    );
    const three = await waitFor(
      () => {
        const list = context.presence.globalViewers();
        return list.length === 3 ? list : undefined;
      },
      2000,
      'second remote viewer',
    );
    expect(three.filter((viewer) => !viewer.local).map((viewer) => viewer.nick).sort()).toEqual([
      'Гость',
      'Друг',
    ]);
    expect(changes).toBe(countBeforeRepeat + 1);

    // Our own instance echoed by the broker must not duplicate local viewers.
    broker.inject(
      `${ROOT}/${context.presence.globalInstanceId()}`,
      remotePayload(context.presence.globalInstanceId(), [
        { id: 'f'.repeat(16), nick: 'Эхо' },
      ]),
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(context.presence.globalViewers().some((viewer) => viewer.nick === 'Эхо')).toBe(false);
    expect(context.presence.globalViewers()).toHaveLength(3);

    // Silence longer than TTL removes the remote instance and emits one change.
    const expired = await waitFor(
      () => {
        const list = context.presence.globalViewers();
        return list.length === 1 && list[0].local && changes >= countBeforeRepeat + 2
          ? list
          : undefined;
      },
      2500,
      'remote TTL expiry',
    );
    expect(expired).toHaveLength(1);
    expect(changes).toBe(countBeforeRepeat + 2);

    // A zero-length retained message clears an instance immediately.
    broker.inject(remoteTopic, remotePayload(remoteId, [remoteViewer]));
    await waitFor(() => context.presence.globalViewers().length === 2, 2000, 'remote again');
    broker.inject(remoteTopic, Buffer.alloc(0));
    await waitFor(() => context.presence.globalViewers().length === 1, 2000, 'remote cleared');
  });

  it('publishes from a non-owner instance without subscribing to other users', async () => {
    delete process.env.ACC_OWNER;
    const context = await loadModules();
    openViewer(context, '127.0.0.1', 'Друг', 'profile-friend-0002');
    context.presence.startGlobalPresence(fastOptions(context));
    await waitFor(
      () => ownPublications(context).some((entry) => JSON.parse(entry.payload).viewers?.length === 1),
      3000,
      'non-owner publish',
    );
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(broker.subscriptionCount()).toBe(0);

    const remoteId = 'a'.repeat(32);
    broker.inject(`${ROOT}/${remoteId}`, remotePayload(remoteId, [{ id: 'b'.repeat(16), nick: 'Чужой' }]));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(context.presence.globalViewers().map((viewer: GlobalViewer) => viewer.nick)).toEqual(['Друг']);
  });

  it('fails over to the second relay and reconnects after the broker drops the socket', async () => {
    const closedPort = await unusedPort();
    const context = await loadModules();
    openViewer(context, '127.0.0.1', 'Сашуник', 'profile-owner-0001');
    context.presence.startGlobalPresence(
      fastOptions(context, [`ws://127.0.0.1:${closedPort}`, broker.url]),
    );
    await waitFor(
      () => context.presence.globalPresenceConnected() && broker.clients.size === 1,
      4000,
      'failover to second relay',
    );
    await waitFor(() => ownPublications(context).length > 0, 2000, 'publish after failover');

    const beforeDrop = broker.published.length;
    broker.dropAll();
    await waitFor(
      () =>
        context.presence.globalPresenceConnected() &&
        broker.clients.size === 1 &&
        broker.published.length > beforeDrop,
      5000,
      'reconnect after broker drop',
    );
  });
});
