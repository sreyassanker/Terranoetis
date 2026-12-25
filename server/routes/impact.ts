import { Router } from 'express';
import type { Request, Response } from 'express';
import {
  buildImpactForecast,
  listImpactAreas,
  ImpactError,
  type ImpactInput,
} from '../impact/impactForecaster';

export const impactRouter = Router();

/**
 * GET /api/impact/areas
 * Lists NHC storm forecast cones (active + recent) and GDACS flood events
 * that the Impact Forecaster can measure.
 */
impactRouter.get('/areas', async (_req: Request, res: Response) => {
  try {
    const result = await listImpactAreas();
    res.json(result);
  } catch (err: unknown) {
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**
 * POST /api/impact/forecast
 * Body: { source: 'bbox'|'polygons'|'storm'|'flood', ... }
 * Returns people, road km and coast km inside the area.
 */
impactRouter.post('/forecast', async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as ImpactInput;
    const result = await buildImpactForecast(body);
    res.json(result);
  } catch (err: unknown) {
    if (err instanceof ImpactError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    res.status(502).json({ error: `Impact forecast failed: ${message}` });
  }
});
