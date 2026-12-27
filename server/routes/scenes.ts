import { Router } from 'express';
import { AccError } from '../errors.ts';
import { asyncRoute, sendOk } from '../http.ts';
import { applyScene, SCENES, sceneById } from '../scenes.ts';

export const scenesRouter = Router();

scenesRouter.get(
  '/',
  asyncRoute(async (_req, res) => {
    sendOk(res, { scenes: SCENES });
  }),
);

scenesRouter.post(
  '/:id/apply',
  asyncRoute(async (req, res) => {
    const id = Array.isArray(req.params.id) ? req.params.id[0] : req.params.id;
    const scene = sceneById(id);
    if (!scene) throw new AccError('SCENE_NOT_FOUND', 'Такой сцены нет', 404);
    sendOk(res, await applyScene(scene));
  }),
);
