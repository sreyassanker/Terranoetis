import { Router } from 'express';
import type { Request, Response } from 'express';
import {
  runChangeComparison,
  ChangeCompareError,
  type ChangeCompareInput,
} from '../changeDetection/compare';

export const changeDetectionRouter = Router();

/**
 * POST /api/change/compare
 * Compares two Sentinel-2 scenes over a study area and returns before/after
 * true-color images, a change map, and measured NDVI/NDWI changes.
 */
changeDetectionRouter.post('/compare', async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as Partial<ChangeCompareInput>;
    const result = await runChangeComparison({
      bbox: body.bbox as ChangeCompareInput['bbox'],
      beforeStart: String(body.beforeStart ?? ''),
      beforeEnd: String(body.beforeEnd ?? ''),
      afterStart: String(body.afterStart ?? ''),
      afterEnd: String(body.afterEnd ?? ''),
      maxCloudPercent: body.maxCloudPercent,
    });
    res.json(result);
  } catch (err: unknown) {
    if (err instanceof ChangeCompareError) {
      res.status(err.status).json({ error: err.message });
      return;
    }
    const message = err instanceof Error ? err.message : String(err);
    res.status(500).json({ error: `Change comparison failed: ${message}` });
  }
});
