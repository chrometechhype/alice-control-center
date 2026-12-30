import { Router } from 'express';
import { asyncRoute, sendError, sendOk } from '../http.ts';
import { ownerMode } from '../config.ts';
import { repoInsights } from '../insights.ts';
import { onlineCount, PRESENCE_SPAN_MS, sendHeartbeat } from '../presence.ts';
import { globalViewers } from '../globalPresence.ts';
import { viewerIdentities, viewerCount } from '../viewers.ts';

export const insightsRouter = Router();

/**
 * Owner-only by design: the numbers are public on GitHub, but the card belongs to whoever runs the
 * repository. Every other panel gets the same 404 as an unknown route, so nothing hints at it.
 */
insightsRouter.get(
  '/',
  asyncRoute(async (req, res) => {
    if (!ownerMode()) {
      sendError(res, 404, 'NOT_FOUND', 'Маршрут не найден');
      return;
    }
    sendOk(res, await repoInsights(req.query.force === '1'));
  }),
);

/**
 * Two different numbers: `viewers` is how many devices hold this panel open right now (local, never
 * sent anywhere), `online` is how many panels in the world opted into the public counter — two
 * people on the same panel are one hit there, which is what made «два человека, а показывает один».
 */
insightsRouter.get(
  '/presence',
  asyncRoute(async (_req, res) => {
    if (!ownerMode()) {
      sendError(res, 404, 'NOT_FOUND', 'Маршрут не найден');
      return;
    }
    // The owner's own panel must be in the window before the counter is read, not after.
    await sendHeartbeat();
    sendOk(res, {
      online: await onlineCount(),
      viewers: viewerCount(),
      windowSec: PRESENCE_SPAN_MS / 1000,
    });
  }),
);

/**
 * One compact answer for the owner's status bar: downloads, how long this very panel has been up,
 * and which devices hold it open right now. Owner-only, and for everyone else — the same 404 as an
 * unknown route, so the panel does not hint that an admin view exists.
 */
insightsRouter.get(
  '/admin-bar',
  asyncRoute(async (_req, res) => {
    if (!ownerMode()) {
      sendError(res, 404, 'NOT_FOUND', 'Маршрут не найден');
      return;
    }
    await sendHeartbeat();
    const insights = await repoInsights();
    sendOk(res, {
      downloadsTotal: insights.totalDownloads,
      latest: insights.latest
        ? { version: insights.latest.version, downloads: insights.latest.downloads }
        : null,
      online: await onlineCount(),
      viewers: viewerCount(),
      viewersList: viewerIdentities(),
      globalViewers: globalViewers(),
      uptimeSec: Math.round(process.uptime()),
      checkedAt: insights.checkedAt,
      windowSec: PRESENCE_SPAN_MS / 1000,
    });
  }),
);
