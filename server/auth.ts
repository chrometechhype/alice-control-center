import crypto from 'node:crypto';
import os from 'node:os';
import { isIP } from 'node:net';
import type { NextFunction, Request, Response } from 'express';
import type { AuthStatus } from '../shared/types.ts';
import { getLanToken, getSessionEpoch, getSettings } from './config.ts';
import { AccError } from './errors.ts';
import { eventLog } from './events.ts';

const COOKIE_NAME = 'acc_session';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;

const MACHINE_HOSTNAME = os.hostname().toLowerCase();

/** Hostname part of a Host header, port stripped, IPv6 literals unwrapped. */
function hostNameOf(header: string): string {
  const value = header.trim().toLowerCase();
  if (value.startsWith('[')) {
    const end = value.indexOf(']');
    return end === -1 ? value.slice(1) : value.slice(1, end);
  }
  return value.split(':')[0] ?? '';
}

/**
 * A loopback request is only trusted when it was actually addressed to this machine. Without this
 * check a page from any site can rebind its own domain to 127.0.0.1 and ride the unauthenticated
 * loopback bypass (DNS rebinding) — the socket looks local while the page is someone else's.
 * IP literals, localhost, mDNS `.local` names and the machine's own hostname are the ways a
 * legitimate panel URL is ever written; anything else names a foreign origin.
 */
const LOCAL_ADDRESSES = (() => {
  const set = new Set<string>(['127.0.0.1', '::1']);
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries ?? []) set.add(entry.address.toLowerCase());
  }
  return set;
})();

function isTrustedHost(header: string | undefined): boolean {
  // Positive allow: a missing Host is not a legitimate loopback browser request.
  if (!header) return false;
  const hostname = hostNameOf(header);
  if (!hostname) return false;
  if (isIP(hostname) !== 0) {
    if (hostname === '127.0.0.1' || hostname === '::1') return true;
    if (LOCAL_ADDRESSES.has(hostname)) return true;
    // IPv4-mapped loopback forms.
    if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname)) return true;
    return false;
  }
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) return true;
  if (hostname === MACHINE_HOSTNAME || hostname.endsWith('.local')) return true;
  return false;
}

export function isLoopback(req: Request): boolean {
  if (!isTrustedHost(req.headers.host)) return false;
  const address = req.socket.remoteAddress ?? '';
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1';
}

function parseCookies(header: string | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index === -1) continue;
    const name = part.slice(0, index).trim();
    const raw = part.slice(index + 1).trim();
    try {
      result[name] = decodeURIComponent(raw);
    } catch {
      // A malformed % sequence must not throw: this runs in the WS upgrade path, where an
      // exception is an uncaughtException that takes the whole server down.
      result[name] = raw;
    }
  }
  return result;
}

function sign(payload: string): string {
  return crypto.createHmac('sha256', getLanToken()).update(payload).digest('base64url');
}

export function createSessionValue(): string {
  // `<expires>.<epoch>` — bumping sessionEpoch on LAN-access changes invalidates every old cookie.
  const payload = `${Date.now() + SESSION_TTL_MS}.${getSessionEpoch()}`;
  return `${payload}.${sign(payload)}`;
}

export function verifySessionValue(value: string | undefined): boolean {
  if (!value) return false;
  // Cookie structure is expires.epoch.signature: the payload itself contains one dot, so split at
  // the last separator or every remote cookie session fails verification.
  const lastDot = value.lastIndexOf('.');
  if (lastDot <= 0 || lastDot === value.length - 1) return false;
  const payload = value.slice(0, lastDot);
  const signature = value.slice(lastDot + 1);
  if (!payload || !signature) return false;
  const expectedBytes = Buffer.from(sign(payload));
  const actualBytes = Buffer.from(signature);
  // timingSafeEqual throws on different byte lengths: compare the UTF-8 buffers, not JS string lengths.
  if (expectedBytes.length !== actualBytes.length) return false;
  if (!crypto.timingSafeEqual(expectedBytes, actualBytes)) return false;
  const [expires, epoch] = payload.split('.');
  if (Number(epoch) !== getSessionEpoch()) return false;
  return Number(expires) > Date.now();
}

/** Re-issues the session cookie under the current token/epoch — used after a token rotation. */
export function issueSession(res: Response): void {
  res.cookie(COOKIE_NAME, createSessionValue(), {
    httpOnly: true,
    sameSite: 'strict',
    maxAge: SESSION_TTL_MS,
    path: '/',
  });
}

function safeTokenEquals(candidate: string): boolean {
  const token = Buffer.from(getLanToken());
  const actual = Buffer.from(candidate);
  if (actual.length !== token.length) return false;
  return crypto.timingSafeEqual(actual, token);
}

export function requestAuthorized(req: Request): boolean {
  if (isLoopback(req)) return true;
  const settings = getSettings();
  if (!settings.lanAccess) return false;
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ') && safeTokenEquals(auth.slice(7).trim())) return true;
  return verifySessionValue(parseCookies(req.headers.cookie)[COOKIE_NAME]);
}

export function requireAuth(req: Request, _res: Response, next: NextFunction): void {
  if (isLoopback(req)) {
    next();
    return;
  }
  if (!getSettings().lanAccess) {
    throw new AccError('LAN_DISABLED', 'Доступ по локальной сети отключён в настройках', 403);
  }
  if (!requestAuthorized(req)) {
    throw new AccError('UNAUTHORIZED', 'Требуется авторизация', 401);
  }
  next();
}

export function authStatus(req: Request): AuthStatus {
  const lanEnabled = getSettings().lanAccess;
  return {
    required: lanEnabled && !isLoopback(req),
    authenticated: isLoopback(req) || (lanEnabled && requestAuthorized(req)),
    lanEnabled,
  };
}

export function login(req: Request, res: Response): void {
  const token = typeof req.body?.token === 'string' ? req.body.token.trim() : '';
  if (!token || !safeTokenEquals(token)) {
    eventLog.append({
      level: 'warn',
      module: 'auth',
      operation: 'login',
      result: 'error',
      message: 'Неудачная попытка входа с другого устройства',
      details: { address: req.socket.remoteAddress },
    });
    throw new AccError('BAD_TOKEN', 'Неверный токен доступа', 401);
  }
  issueSession(res);
  eventLog.append({
    level: 'info',
    module: 'auth',
    operation: 'login',
    result: 'ok',
    message: 'Выполнен вход с удалённого устройства',
    details: { address: req.socket.remoteAddress },
  });
  res.json({ ok: true, data: authStatus(req) });
}

export function logout(req: Request, res: Response): void {
  res.clearCookie(COOKIE_NAME, { path: '/' });
  res.json({ ok: true, data: authStatus(req) });
}
