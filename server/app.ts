import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import multer from 'multer';
import { WebSocket, WebSocketServer } from 'ws';
import { ZodError } from 'zod';
import type { WsMessage } from '../shared/types.ts';
import { authStatus, login, logout, requestAuthorized, requireAuth } from './auth.ts';
import { ownerMode, projectRoot } from './config.ts';
import { connectionManager } from './connection.ts';
import { AccError } from './errors.ts';
import { eventLog } from './events.ts';
import { sendError, sendOk } from './http.ts';
import { connectionRouter } from './routes/connection.ts';
import { eventsRouter } from './routes/events.ts';
import { settingsRouter } from './routes/settings.ts';
import { systemRouter } from './routes/system.ts';
import { soundsRouter } from './routes/sounds.ts';
import { backupsRouter } from './routes/backups.ts';
import { filesRouter } from './routes/files.ts';
import { terminalRouter } from './routes/terminal.ts';
import { ledRouter } from './routes/led.ts';
import { wifiRouter } from './routes/wifi.ts';
import { audioRouter } from './routes/audio.ts';
import { aliceRouter } from './routes/alice.ts';
import { pluginsRouter } from './routes/plugins.ts';
import { automationRouter } from './routes/automation.ts';
import { aiRouter } from './routes/ai.ts';
import { updatesRouter } from './routes/updates.ts';
import { insightsRouter } from './routes/insights.ts';
import { timersRouter } from './routes/timers.ts';
import { scenesRouter } from './routes/scenes.ts';
import { currentVersion, mandatoryUpdateNow } from './update.ts';
import { newYearEvents } from './newYear.ts';
import { newYearPartyEvents, newYearPartyStatus } from './newYearParty.ts';
import { newYearRouter } from './routes/newYear.ts';
import {
  globalPresenceEvents,
  globalViewers,
  notifyLocalViewersChanged,
} from './globalPresence.ts';
import {
  sanitizeClientId,
  sanitizeNick,
  trackViewer,
  viewerCount,
  viewerIdentities,
} from './viewers.ts';
import { getNowPlaying, nowPlaying } from './nowPlaying.ts';
import { timerEvents, timerState } from './timers.ts';

let listenersAttached = false;

export interface AppBundle {
  app: express.Express;
  server: http.Server;
  wss: WebSocketServer;
  broadcast: (message: WsMessage) => void;
}

export function createApp(): AppBundle {
  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self' ws: wss:; font-src 'self' data:; object-src 'none'; base-uri 'self'; form-action 'self'",
    );
    if (req.path.startsWith('/api')) res.setHeader('Cache-Control', 'no-store');
    next();
  });

  app.use(express.json({ limit: '2mb' }));

  // Cross-site pages can reach the loopback listener with a simple no-cors POST and ride the
  // localhost bypass. Browsers always attach Origin (or Sec-Fetch-Site) to such requests, so any
  // state-changing /api call whose origin does not match our own Host is refused.
  app.use((req, res, next) => {
    if (req.method === 'GET' || req.method === 'HEAD' || req.method === 'OPTIONS') {
      next();
      return;
    }
    if (!req.path.startsWith('/api/')) {
      next();
      return;
    }
    const fetchSite = req.headers['sec-fetch-site'];
    if (typeof fetchSite === 'string' && fetchSite === 'cross-site') {
      sendError(res, 403, 'CROSS_ORIGIN_BLOCKED', 'Запрос с другого сайта отклонён');
      return;
    }
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin && origin !== 'null') {
      let originHost = '';
      try {
        originHost = new URL(origin).host.toLowerCase();
      } catch {
        originHost = '';
      }
      const host = (req.headers.host ?? '').toLowerCase();
      if (!originHost || !host || originHost !== host) {
        sendError(res, 403, 'CROSS_ORIGIN_BLOCKED', 'Запрос с другого сайта отклонён');
        return;
      }
    }
    next();
  });

  const attempts = new Map<string, { count: number; reset: number }>();
  const loginLimiter = (req: Request, res: Response, next: NextFunction) => {
    const ip = req.socket.remoteAddress ?? 'unknown';
    const now = Date.now();
    if (attempts.size > 1000) {
      for (const [key, record] of attempts) {
        if (record.reset <= now) attempts.delete(key);
      }
    }
    const record = attempts.get(ip);
    if (record && record.reset > now && record.count >= 10) {
      sendError(res, 429, 'RATE_LIMITED', 'Слишком много попыток входа. Повторите через минуту.');
      return;
    }
    // Count only failures: ten successful logins from one NAT used to lock the operator out.
    res.once('finish', () => {
      const current = attempts.get(ip);
      if (res.statusCode === 401) {
        if (!current || current.reset <= now) attempts.set(ip, { count: 1, reset: Date.now() + 60_000 });
        else current.count += 1;
      } else if (res.statusCode < 400) {
        attempts.delete(ip);
      }
    });
    next();
  };

  app.get('/api/health', (_req, res) => {
    sendOk(res, {
      status: 'ok',
      version: currentVersion(),
      uptimeSec: Math.round(process.uptime()),
      connection: connectionManager.getStatus().state,
    });
  });

  app.get('/api/auth/status', (req, res) => {
    sendOk(res, authStatus(req));
  });
  app.post('/api/auth/login', loginLimiter, login);
  app.post('/api/auth/logout', logout);

  app.use('/api', requireAuth);

  // Обязательное обновление: старая панель не может продолжать работу, пока не установит
  // последнюю версию. Оставляем доступными только проверку обновлений, настройки (тема/язык
  // нужны для отрисовки экрана блокировки) и сами маршруты авторизации/health выше.
  app.use('/api', (req, res, next) => {
    if (
      req.path === '/updates' ||
      req.path.startsWith('/updates/') ||
      req.path === '/settings' ||
      req.path.startsWith('/settings/')
    ) {
      next();
      return;
    }
    const gate = mandatoryUpdateNow();
    if (!gate) {
      next();
      return;
    }
    sendError(
      res,
      426,
      'MANDATORY_UPDATE',
      `Обязательное обновление: установите версию ${gate.latestVersion}, чтобы продолжить пользоваться панелью.`,
      {
        currentVersion: gate.currentVersion,
        latestVersion: gate.latestVersion,
        releaseUrl: gate.releaseUrl,
      },
    );
  });

  app.use('/api/connection', connectionRouter);
  app.use('/api/system', systemRouter);
  app.get('/api/device', (_req, res) => sendOk(res, connectionManager.snapshot()));
  app.use('/api/events', eventsRouter);
  app.use('/api/settings', settingsRouter);
  app.use('/api/sounds', soundsRouter);
  app.use('/api/backups', backupsRouter);
  app.use('/api/files', filesRouter);
  app.use('/api/terminal', terminalRouter);
  app.use('/api/led', ledRouter);
  app.use('/api/timers', timersRouter);
  app.use('/api/new-year', newYearRouter);
  app.use('/api/scenes', scenesRouter);
  app.use('/api/wifi', wifiRouter);
  app.use('/api/audio', audioRouter);
  app.use('/api/alice', aliceRouter);
  app.use('/api/plugins', pluginsRouter);
  app.use('/api/automation', automationRouter);
  app.use('/api/ai', aiRouter);
  app.use('/api/updates', updatesRouter);
  app.use('/api/insights', insightsRouter);

  app.use('/api', (_req, res) => {
    sendError(res, 404, 'NOT_FOUND', 'Маршрут не найден');
  });

  // The phone build cannot sit in a project directory: the APK is read-only, so the wrapper says
  // explicitly where the built panel was unpacked next to the node bundle.
  const distDir = process.env.ACC_DIST_DIR ?? path.join(projectRoot, 'dist');
  if (fs.existsSync(path.join(distDir, 'index.html'))) {
    app.use(express.static(distDir, { index: false, maxAge: '1h' }));
    app.use((req, res, next) => {
      if (req.method !== 'GET' || req.path.startsWith('/api')) {
        next();
        return;
      }
      res.sendFile(path.join(distDir, 'index.html'));
    });
  }

  app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (error instanceof AccError) {
      sendError(res, error.status, error.code, error.message, error.details);
      return;
    }
    if (error instanceof ZodError) {
      sendError(res, 400, 'VALIDATION_ERROR', 'Некорректные входные данные', error.issues);
      return;
    }
    if (error instanceof multer.MulterError) {
      if (error.code === 'LIMIT_FILE_SIZE') {
        sendError(res, 413, 'FILE_TOO_LARGE', 'Файл превышает разрешённый размер');
      } else {
        sendError(res, 400, 'BAD_UPLOAD', 'Некорректная загрузка файла');
      }
      return;
    }
    const errorType = error instanceof Error ? (error as { type?: string }).type : undefined;
    if (errorType === 'entity.parse.failed') {
      sendError(res, 400, 'BAD_JSON', 'Некорректный JSON в теле запроса');
      return;
    }
    if (errorType === 'entity.too.large') {
      sendError(res, 413, 'PAYLOAD_TOO_LARGE', 'Тело запроса больше разрешённого лимита');
      return;
    }
    // Internal failures stay in the server log: raw messages leak file paths and stack details.
    console.error('[acc] unhandled error:', error);
    sendError(res, 500, 'INTERNAL_ERROR', 'Внутренняя ошибка сервера. Подробности в журнале backend.');
  });

  const server = http.createServer(app);
  const wss = new WebSocketServer({ noServer: true, maxPayload: 1024 * 1024 });

  server.on('upgrade', (req, socket, head) => {
    try {
      if (!req.url || !/^\/ws(?:$|[/?#])/.test(req.url)) {
        socket.destroy();
        return;
      }
      // A browser always sends Origin on WebSocket handshakes. Foreign pages could otherwise open
      // ws://127.0.0.1:<port>/ws and listen to station events through the loopback bypass.
      const wsOrigin = req.headers.origin;
      if (typeof wsOrigin === 'string' && wsOrigin) {
        let originHost = '';
        try {
          originHost = new URL(wsOrigin).host.toLowerCase();
        } catch {
          originHost = '';
        }
        const host = (req.headers.host ?? '').toLowerCase();
        if (!originHost || !host || originHost !== host) {
          socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }
      }
      if (!requestAuthorized(req as unknown as Request)) {
        socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        wss.emit('connection', ws, req);
      });
    } catch {
      // An auth check that throws (a hostile header, a config hiccup) must not surface as an
      // uncaughtException from this listener — that would take the whole panel down.
      socket.destroy();
    }
  });

  const broadcast = (message: WsMessage) => {
    const payload = JSON.stringify(message);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) client.send(payload);
    }
  };

  const broadcastViewers = () => {
    if (!ownerMode()) return;
    broadcast({
      type: 'viewers',
      data: {
        viewers: viewerCount(),
        viewersList: viewerIdentities(),
        globalViewers: globalViewers(),
      },
    });
  };

  wss.on('connection', (ws, req) => {
    // Ник и id браузерного профиля приходят в адресе WS-запроса (?nick=…&client=…).
    const params = new URL(req.url ?? '/ws', 'http://local').searchParams;
    const nick = sanitizeNick(params.get('nick'));
    const client = sanitizeClientId(params.get('client'));
    trackViewer(ws, req.socket.remoteAddress, nick, client, () => {
      broadcastViewers();
      notifyLocalViewersChanged();
    });
    const socket = ws as WebSocket & { isAlive?: boolean };
    socket.isAlive = true;
    socket.on('pong', () => {
      socket.isAlive = true;
    });
    socket.send(JSON.stringify({ type: 'hello', data: connectionManager.snapshot() }));
    socket.send(JSON.stringify({ type: 'now-playing', data: getNowPlaying() }));
    socket.send(JSON.stringify({ type: 'timers', data: timerState() }));
    socket.send(JSON.stringify({ type: 'new-year-party', data: newYearPartyStatus() }));
  });

  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      const socket = client as WebSocket & { isAlive?: boolean };
      if (!socket.isAlive) {
        socket.terminate();
        continue;
      }
      socket.isAlive = false;
      socket.ping();
    }
  }, 30_000);
  server.on('close', () => clearInterval(heartbeat));

  if (!listenersAttached) {
    listenersAttached = true;
    eventLog.on('event', (event) => broadcast({ type: 'event', data: event }));
    nowPlaying.on('change', (value: unknown) => broadcast({ type: 'now-playing', data: value }));
    connectionManager.on('status', (status) =>
      broadcast({ type: 'connection', data: status }),
    );
    connectionManager.on('probe', (probe: { info: unknown; capabilities: unknown; warnings: string[] }) =>
      broadcast({
        type: 'capabilities',
        data: {
          info: probe.info,
          capabilities: probe.capabilities,
          warnings: probe.warnings,
        },
      }),
    );
    connectionManager.on('metrics', (sample) => broadcast({ type: 'metrics', data: sample }));
    timerEvents.on('state', (state: unknown) => broadcast({ type: 'timers', data: state }));
    timerEvents.on('fired', (item: unknown) => broadcast({ type: 'reminder', data: item }));
    timerEvents.on('sleep-done', (item: unknown) => broadcast({ type: 'sleep-done', data: item }));
    newYearEvents.on('announced', (item: unknown) => broadcast({ type: 'new-year', data: item }));
    newYearPartyEvents.on('state', (item: unknown) => broadcast({ type: 'new-year-party', data: item }));
    globalPresenceEvents.on('change', () => broadcastViewers());
  }

  return { app, server, wss, broadcast };
}
