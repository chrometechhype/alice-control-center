import { EventEmitter } from 'node:events';
import type { WebSocket } from 'ws';
import { describe, expect, it } from 'vitest';
import {
  sanitizeClientId,
  trackViewer,
  viewerCount,
  viewerIdentities,
} from '../server/viewers.ts';

class FakeSocket extends EventEmitter {}

function open(address: string, nick?: string, client?: string, onChange?: () => void): FakeSocket {
  const socket = new FakeSocket();
  trackViewer(socket as unknown as WebSocket, address, nick, client, onChange);
  return socket;
}

describe('viewers', () => {
  it('counts two tabs on one device once', () => {
    const first = open('192.168.1.42');
    const second = open('192.168.1.42');
    expect(viewerCount()).toBe(1);
    first.emit('close');
    second.emit('close');
    expect(viewerCount()).toBe(0);
  });

  it('counts two devices separately', () => {
    const phone = open('192.168.1.42');
    const laptop = open('192.168.1.100');
    expect(viewerCount()).toBe(2);
    laptop.emit('close');
    expect(viewerCount()).toBe(1);
    phone.emit('close');
    expect(viewerCount()).toBe(0);
  });

  it('treats IPv6 forms of the same address as one device', () => {
    const v4 = open('192.168.1.42');
    const mapped = open('::ffff:192.168.1.42');
    expect(viewerCount()).toBe(1);
    v4.emit('close');
    mapped.emit('close');
  });

  it('keeps loopback in one bucket', () => {
    const local = open('127.0.0.1');
    const alias = open('::1');
    expect(viewerCount()).toBe(1);
    local.emit('close');
    alias.emit('close');
    expect(viewerCount()).toBe(0);
  });

  it('drops a connection that errored', () => {
    const socket = open('192.168.1.42');
    socket.emit('error', new Error('reset'));
    expect(viewerCount()).toBe(0);
  });

  it('keeps two people on the same address apart — same PC, NAT or reverse proxy', () => {
    const owner = open('127.0.0.1', 'Владелец', 'profile-owner-0001');
    const friend = open('127.0.0.1', 'Друг', 'profile-friend-002');
    expect(viewerCount()).toBe(2);
    expect(viewerIdentities()).toEqual([
      { address: 'loopback', nick: 'Владелец' },
      { address: 'loopback', nick: 'Друг' },
    ]);
    friend.emit('close');
    expect(viewerIdentities()).toEqual([{ address: 'loopback', nick: 'Владелец' }]);
    owner.emit('close');
    expect(viewerCount()).toBe(0);
  });

  it('collapses tabs of one browser profile into one viewer', () => {
    const first = open('192.168.1.42', 'Друг', 'shared-profile-01');
    const second = open('192.168.1.42', 'Друг', 'shared-profile-01');
    expect(viewerCount()).toBe(1);
    expect(viewerIdentities()).toHaveLength(1);
    first.emit('close');
    expect(viewerCount()).toBe(1);
    second.emit('close');
    expect(viewerCount()).toBe(0);
  });

  it('keeps different nicks on one address apart even without a client id', () => {
    const owner = open('127.0.0.1', 'Владелец');
    const friend = open('127.0.0.1', 'Друг');
    expect(viewerCount()).toBe(2);
    expect(viewerIdentities().map((viewer) => viewer.nick).sort()).toEqual(['Владелец', 'Друг']);
    owner.emit('close');
    friend.emit('close');
  });

  it('notifies on join and leave so the panel does not wait for the 30-second poll', () => {
    let changes = 0;
    const socket = open('192.168.1.100', 'Гость', 'guest-profile-001', () => {
      changes += 1;
    });
    expect(changes).toBe(1);
    socket.emit('close');
    expect(changes).toBe(2);
  });

  it('accepts only safe client ids', () => {
    expect(sanitizeClientId('abc12345')).toBe('abc12345');
    expect(sanitizeClientId('short')).toBeNull();
    expect(sanitizeClientId('<script>alert(1)</script>')).toBe('scriptalert1script');
    expect(sanitizeClientId(undefined)).toBeNull();
  });
});
