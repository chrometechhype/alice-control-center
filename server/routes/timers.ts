import { Router } from 'express';
import { z } from 'zod';
import { AccError } from '../errors.ts';
import { asyncRoute, sendOk } from '../http.ts';
import { addReminder, clearSleepTimer, removeReminder, setSleepTimer, timerState } from '../timers.ts';

export const timersRouter = Router();

timersRouter.get(
  '/',
  asyncRoute(async (_req, res) => {
    sendOk(res, timerState());
  }),
);

const sleepSchema = z
  .object({
    minutes: z.number().min(0.17).max(1440).optional(),
    seconds: z.number().int().min(10).max(86_400).optional(),
    label: z.string().trim().max(60).optional(),
  })
  .refine((value) => value.minutes != null || value.seconds != null, {
    message: 'Укажите minutes или seconds',
  });

function handleSleep(body: unknown, res: Parameters<typeof sendOk>[0]): void {
  const parsed = sleepSchema.safeParse(body);
  if (!parsed.success) {
    throw new AccError(
      'BAD_SLEEP_TIMER',
      parsed.error.issues[0]?.message ?? 'Таймер сна: от 10 секунд до 24 часов',
      400,
    );
  }
  const minutes = parsed.data.minutes ?? (parsed.data.seconds ?? 0) / 60;
  sendOk(res, setSleepTimer(minutes, parsed.data.label));
}

timersRouter.put(
  '/sleep',
  asyncRoute(async (req, res) => {
    handleSleep(req.body, res);
  }),
);

timersRouter.post(
  '/sleep',
  asyncRoute(async (req, res) => {
    handleSleep(req.body, res);
  }),
);

timersRouter.delete(
  '/sleep',
  asyncRoute(async (_req, res) => {
    sendOk(res, clearSleepTimer());
  }),
);

const reminderSchema = z
  .object({
    text: z.string({ error: 'Нужен текст напоминания' }).trim().min(1, 'Введите текст напоминания').max(200, 'Текст длиннее 200 символов'),
    at: z.union([z.number(), z.string()]).optional(),
    inMinutes: z.number().min(0.05).max(60 * 24 * 30).optional(),
    repeat: z.enum(['once', 'daily']).optional(),
  })
  .refine((value) => value.at != null || value.inMinutes != null, {
    message: 'Укажите время at или inMinutes',
  });

timersRouter.post(
  '/reminders',
  asyncRoute(async (req, res) => {
    const parsed = reminderSchema.safeParse(req.body);
    if (!parsed.success) {
      throw new AccError(
        'BAD_REMINDER',
        parsed.error.issues[0]?.message ?? 'Проверьте напоминание',
        400,
      );
    }
    const now = Date.now();
    let at: number;
    if (parsed.data.inMinutes != null) {
      at = now + Math.round(parsed.data.inMinutes * 60_000);
    } else {
      at = typeof parsed.data.at === 'number' ? parsed.data.at : Date.parse(String(parsed.data.at));
    }
    if (!Number.isFinite(at)) {
      throw new AccError('BAD_REMINDER_TIME', 'Не удалось разобрать время напоминания', 400);
    }
    if (at <= now - 60_000) {
      throw new AccError('REMINDER_IN_PAST', 'Время напоминания уже прошло', 400);
    }
    if (at > now + 366 * 24 * 60 * 60 * 1000) {
      throw new AccError('REMINDER_TOO_FAR', 'Напоминание дальше чем на год вперёд не ставим', 400);
    }
    const repeat = parsed.data.repeat ?? 'once';
    // A reminder a few seconds in the past (clock skew from the browser) fires on the next tick.
    sendOk(res, addReminder(parsed.data.text, Math.max(at, now + 500), repeat));
  }),
);

timersRouter.delete(
  '/reminders/:id',
  asyncRoute(async (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    sendOk(res, removeReminder(id));
  }),
);
