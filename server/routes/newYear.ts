import { Router } from 'express';
import { z } from 'zod';
import { connectionManager } from '../connection.ts';
import { AccError } from '../errors.ts';
import { asyncRoute, sendOk } from '../http.ts';
import {
  NEW_YEAR_GAME_FINISH_AUDIO_FILE,
  finishSnowdownWithAlice,
  newYearStatus,
} from '../newYear.ts';
import {
  NEW_YEAR_PARTY_TRACK_FILE,
  newYearPartyStatus,
  startSnowdownTrackWithStation,
  stopSnowdownTrackWithStation,
} from '../newYearParty.ts';

export const newYearRouter = Router();

function stationConnected(): boolean {
  return connectionManager.getStatus().state === 'connected';
}

/** Трек «Снежного тира» для браузера: играет на компе, когда станция не подключена. */
newYearRouter.get('/track', (_req, res, next) => {
  res.sendFile(
    NEW_YEAR_PARTY_TRACK_FILE,
    { headers: { 'Cache-Control': 'private, max-age=3600' } },
    (error) => {
      if (error) next(error);
    },
  );
});

/** Записанный финал голосом Алисы: играет в браузере вместо живой озвучки со станции. */
newYearRouter.get('/game/finish-audio', (_req, res, next) => {
  res.sendFile(
    NEW_YEAR_GAME_FINISH_AUDIO_FILE,
    { headers: { 'Cache-Control': 'private, max-age=3600' } },
    (error) => {
      if (error) next(error);
    },
  );
});

newYearRouter.get(
  '/',
  asyncRoute(async (_req, res) => {
    sendOk(res, {
      ...newYearStatus(),
      party: newYearPartyStatus(),
    });
  }),
);

const gameFinishSchema = z
  .object({
    score: z.number().int().min(0).max(1_000_000).optional(),
  })
  .strict();

/** Финал раунда «Снежного тира»: Алиса говорит короткую фразу-финал, не поздравление. */
newYearRouter.post(
  '/game/finish',
  asyncRoute(async (req, res) => {
    const parsed = gameFinishSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AccError('BAD_REQUEST', 'Некорректный результат игры', 400);
    }
    sendOk(res, await finishSnowdownWithAlice());
  }),
);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const gameMusicStartSchema = z
  .object({
    elapsedMs: z.number().int().min(0).max(600_000).optional(),
  })
  .strict();

/** Музыка раунда «Снежного тира»: всегда при игре, независимо от расписания вечеринки. */
newYearRouter.post(
  '/game/music/start',
  asyncRoute(async (req, res) => {
    const parsed = gameMusicStartSchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      throw new AccError('BAD_REQUEST', 'Некорректная позиция трека', 400);
    }
    const elapsedMs = parsed.data.elapsedMs ?? 0;
    const party = newYearPartyStatus();
    // В окне вечеринки трек уже играет по расписанию — не перезапускаем его на середине.
    if (party.phase === 'playing') {
      sendOk(res, { playing: true, source: 'party' });
      return;
    }
    if (!stationConnected()) {
      // Не ждём таймаут awaitReady: фронт сразу включает трек в браузере.
      sendOk(res, { playing: false, reason: 'station-unavailable' });
      return;
    }
    try {
      const result = await startSnowdownTrackWithStation(party.year, elapsedMs);
      if (!result.playing) {
        sendOk(res, { playing: false, reason: result.reason ?? 'track-ended' });
        return;
      }
      sendOk(res, { playing: true, source: 'game', offsetMs: result.offsetMs });
    } catch (error) {
      sendOk(res, { playing: false, reason: errorText(error) });
    }
  }),
);

newYearRouter.post(
  '/game/music/stop',
  asyncRoute(async (_req, res) => {
    if (newYearPartyStatus().phase === 'playing') {
      // Игра не должна глушить трек, который ведёт вечеринка до самой полуночи.
      sendOk(res, { stopped: false, reason: 'party' });
      return;
    }
    if (!stationConnected()) {
      sendOk(res, { stopped: false, reason: 'station-unavailable' });
      return;
    }
    try {
      await stopSnowdownTrackWithStation();
      sendOk(res, { stopped: true });
    } catch (error) {
      sendOk(res, { stopped: false, reason: errorText(error) });
    }
  }),
);
