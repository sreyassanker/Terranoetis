import { Router } from 'express';
import type { Request, Response } from 'express';
import {
  buildStormCenter,
  fetchStormFrame,
  parseFrameQuery,
  StormError,
} from '../storm/stormCenter';

export const stormRouter = Router();

/**
 * GET /api/storm/center?storm=AL102026
 * Returns active and recent NHC storms, the selected storm's forecast cone,
 * track points and satellite loop frame list.
 */
stormRouter.get('/center', async (req: Request, res: Response) => {
  try {
    const stormId = typeof req.query.storm === 'string' ? req.query.storm : undefined;
    const result = await buildStormCenter({ stormId });
    res.json(result);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    res.status(502).json({ error: message });
  }
});

/**
 * GET /api/storm/frame?layer=...&time=...&bbox=lonMin,latMin,lonMax,latMax&w=480&h=360
 * Server-side proxy for one NASA GIBS satellite image (avoids browser CORS and
 * caches recent frames; uniform "no imagery" PNGs return 404).
 */
stormRouter.get('/frame', async (req: Request, res: Response) => {
  const parsed = parseFrameQuery(req.query as Record<string, unknown>);
  if (!parsed.ok) {
    res.status(400).json({ error: parsed.error });
    return;
  }
  try {
    const frame = await fetchStormFrame(parsed.params);
    res.setHeader('Content-Type', frame.contentType);
    res.setHeader('Cache-Control', 'public, max-age=3600');
    res.send(frame.buffer);
  } catch (err: unknown) {
    if (err instanceof StormError) {
      if (err.status === 404) {
        // No GIBS imagery available for this frame/time — return 204 so browsers
        // do not flood console with 404 errors during animation playback.
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.status(204).end();
        return;
      }
      res.status(err.status).json({ error: err.message });
      return;
    }
    res.status(502).json({ error: err instanceof Error ? err.message : String(err) });
  }
});
