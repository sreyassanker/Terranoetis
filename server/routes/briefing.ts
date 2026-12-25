import { Router } from 'express';
import type { Request, Response } from 'express';
import { buildDailyBriefing, type BriefingArea } from '../briefing/dailyBriefing';

export const briefingRouter = Router();

/**
 * POST /api/briefing
 * Body: { since?: ISO time of last open, areas?: [{ name, latMin, latMax, lonMin, lonMax }] }
 * Returns a short catch-up briefing from live public hazard feeds since that time.
 */
briefingRouter.post('/', async (req: Request, res: Response) => {
  try {
    const body = (req.body ?? {}) as { since?: string; areas?: BriefingArea[] };
    const result = await buildDailyBriefing({ since: body.since, areas: body.areas });
    res.json(result);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(502).json({ error: message });
  }
});
