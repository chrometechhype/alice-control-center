import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Request } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';

function remoteRequest(address: string, cookie?: string): Request {
  return {
    socket: { remoteAddress: address },
    headers: {
      host: '127.0.0.1:8722',
      ...(cookie ? { cookie } : {}),
    },
  } as unknown as Request;
}

function withTempConfig(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'acc-session-'));
  fs.writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ settings: { theme: 'light', pollIntervalMs: 5000, lanAccess: true, autoConnect: true } }),
  );
  process.env.ACC_DATA_DIR = dir;
  vi.resetModules();
  return dir;
}

describe('cookie sessions over LAN', () => {
  let dir = '';

  afterEach(() => {
    delete process.env.ACC_DATA_DIR;
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('round-trips a session cookie whose payload contains a dot', async () => {
    dir = withTempConfig();
    const auth = await import('../server/auth.ts');
    const value = auth.createSessionValue();
    // expires.epoch.signature — three dot-separated parts, payload has one dot of its own.
    expect(value.split('.')).toHaveLength(3);
    expect(auth.verifySessionValue(value)).toBe(true);
    expect(auth.requestAuthorized(remoteRequest('192.168.1.42', `acc_session=${value}`))).toBe(true);
    expect(auth.requestAuthorized(remoteRequest('192.168.1.42', 'acc_session=expires.0.bad'))).toBe(false);
    const [expires, epoch, signature] = value.split('.');
    expect(auth.verifySessionValue(`${expires}.${epoch}.${signature}x`)).toBe(false);
    expect(auth.verifySessionValue(`${Number(expires) - 1}.${epoch}.${signature}`)).toBe(false);
    expect(auth.verifySessionValue('garbage')).toBe(false);
    expect(auth.verifySessionValue(undefined)).toBe(false);
  });
});
