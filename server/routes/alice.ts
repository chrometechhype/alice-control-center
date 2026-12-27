import { Router } from 'express';
import { z } from 'zod';
import { AccError } from '../errors.ts';
import { asyncRoute, sendOk } from '../http.ts';
import {
  getAlicePlayerStatus,
  sendAliceCommand,
  sendPlayerAction,
  getCurrentTrackFromLogs,
  type AlicePlayerAction,
} from '../stationCli.ts';

export const aliceRouter = Router();

const commandSchema = z.object({
  text: z.string({ error: 'Нужен текст команды' }).trim().min(1, 'Введите команду для Алисы').max(300, 'Команда длиннее 300 символов'),
});

aliceRouter.post(
  '/command',
  asyncRoute(async (req, res) => {
    const parsed = commandSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AccError('BAD_ALICE_COMMAND', parsed.error.issues[0]?.message ?? 'Проверьте команду', 400);
    }
    sendOk(res, await sendAliceCommand(parsed.data.text));
  }),
);

aliceRouter.get(
  '/player',
  asyncRoute(async (_req, res) => {
    sendOk(res, getAlicePlayerStatus());
  }),
);

aliceRouter.post(
  '/player',
  asyncRoute(async (req, res) => {
    const parsed = z
      .object({ action: z.enum(['play_pause', 'play', 'pause', 'stop', 'next', 'prev']) })
      .safeParse(req.body);
    if (!parsed.success) {
      throw new AccError('BAD_PLAYER_ACTION', 'Действие плеера: play_pause, play, pause, stop, next или prev', 400);
    }
    sendOk(res, await sendPlayerAction(parsed.data.action as AlicePlayerAction));
  }),
);

aliceRouter.get(
  '/player/track',
  asyncRoute(async (_req, res) => {
    const track = await getCurrentTrackFromLogs();
    sendOk(res, { track });
  }),
);
