/* eslint-disable @typescript-eslint/no-explicit-any */
import type express from 'express';
import { evaluateRainfallThreshold } from '../lifeline/landslideThreshold';
import { classifyFloodPassability } from '../lifeline/floodPassability';
import { evaluateHeatSurvival } from '../lifeline/heatSurvival';
import {
  fetchNearbyShelters,
  computeEscapeRoute,
  computeIsolatedCommunities,
  type GeoBounds,
  type HazardPolygon,
  type NetworkNode,
  type NetworkEdge,
  type ShelterCandidate,
} from '../lifeline/evacuationEngine';
import {
  parseGdacsAlertsXml,
  parseCapFeedXml,
  filterAlertsByRadius,
  type UnifiedAlert,
} from '../lifeline/capAlerts';

export interface LifelineRouteDeps {
  cache: {
    get: <T>(key: string) => T | undefined;
    set: (key: string, value: unknown, ttlSeconds?: number) => unknown;
  };
  keyManager: {
    get: (key: string) => string | undefined;
  };
  logger: {
    info: (...args: any[]) => void;
    warn: (...args: any[]) => void;
    error: (...args: any[]) => void;
  };
}

function parseLatLon(rawLat: unknown, rawLon: unknown): { lat: number; lon: number } | null {
  const lat = Number(rawLat);
  const lon = Number(rawLon);
  if (!Number.isFinite(lat) || !Number.isFinite(lon)) return null;
  if (lat < -90 || lat > 90 || lon < -180 || lon > 180) return null;
  return { lat, lon };
}

/** Parses `bbox=latMin,lonMin,latMax,lonMax` and flags oversized boxes (> 0.5 deg). */
function parseBboxParam(raw: unknown): { bounds?: GeoBounds; note?: string } {
  if (typeof raw !== 'string' || !raw.trim()) return {};
  const parts = raw.split(',').map((p) => Number(p.trim()));
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n))) {
    return { note: 'Ignored malformed bbox parameter; expected latMin,lonMin,latMax,lonMax.' };
  }
  const [latMin, lonMin, latMax, lonMax] = parts;
  if (latMin < -90 || latMax > 90 || lonMin < -180 || lonMax > 180 || latMin >= latMax || lonMin >= lonMax) {
    return { note: 'Ignored out-of-range bbox parameter.' };
  }
  if (latMax - latMin > 0.5 || lonMax - lonMin > 0.5) {
    return { note: 'Study area spans more than ~55 km; querying within radius of chosen origin instead.' };
  }
  return { bounds: { latMin, lonMin, latMax, lonMax } };
}

async function fetchUnifiedAlerts(deps: LifelineRouteDeps): Promise<UnifiedAlert[]> {
  const { cache, logger } = deps;
  const cached = cache.get<UnifiedAlert[]>('lifeline_unified_alerts');
  if (cached) return cached;

  const alerts: UnifiedAlert[] = [];

  // 1. Live GDACS global RSS feed (reuses existing cache key if warm)
  try {
    let gdacsXml = cache.get<string>('gdacs_rss');
    if (!gdacsXml) {
      const resp = await fetch('https://www.gdacs.org/xml/rss.xml', { signal: AbortSignal.timeout(10000) });
      if (resp.ok) {
        gdacsXml = await resp.text();
        cache.set('gdacs_rss', gdacsXml, 300);
      }
    }
    if (gdacsXml) alerts.push(...parseGdacsAlertsXml(gdacsXml));
  } catch (err) {
    logger.warn({ err: String(err) }, '[Lifeline] GDACS feed unavailable');
  }

  // 2. Optional CAP Alert Hub / official regional CAP Atom/RSS feed
  const capUrl = process.env.CAP_ALERT_HUB_URL?.trim();
  if (capUrl) {
    try {
      const resp = await fetch(capUrl, {
        headers: { 'User-Agent': 'Terranoetis/3.0 (lifeline-alerts)' },
        signal: AbortSignal.timeout(10000),
      });
      if (resp.ok) alerts.push(...parseCapFeedXml(await resp.text()));
    } catch (err) {
      logger.warn({ err: String(err) }, '[Lifeline] CAP feed unavailable');
    }
  }

  cache.set('lifeline_unified_alerts', alerts, 300);
  return alerts;
}

export function registerLifelineRoutes(app: express.Express, deps: LifelineRouteDeps): void {
  const { cache, keyManager, logger } = deps;

  /**
   * GET /api/lifeline/cap-alerts?lat=11.68&lon=76.13&radiusKm=500
   * Returns normalized official GDACS + optional CAP Alert Hub warnings.
   */
  app.get('/api/lifeline/cap-alerts', async (req: express.Request, res: express.Response) => {
    try {
      const all = await fetchUnifiedAlerts(deps);
      const pos = parseLatLon(req.query.lat, req.query.lon);
      const radiusKm = Math.min(Math.max(Number(req.query.radiusKm) || 500, 10), 5000);
      const filtered = pos ? filterAlertsByRadius(all, pos.lat, pos.lon, radiusKm) : all;
      res.json({
        alerts: filtered.slice(0, 60),
        total: filtered.length,
        capHubConfigured: Boolean(process.env.CAP_ALERT_HUB_URL?.trim()),
        updatedAt: new Date().toISOString(),
      });
    } catch (err) {
      logger.error({ err: String(err) }, '[Lifeline] cap-alerts error');
      res.status(502).json({ error: String(err) });
    }
  });

  /**
   * GET /api/lifeline/shelters?lat=11.68&lon=76.13&radiusKm=8
   * Multi-mirror Overpass lookup for hospitals, shelters, schools, fire stations,
   * and assembly points with distance sorting and optional hazard exclusion.
   */
  app.get('/api/lifeline/shelters', async (req: express.Request, res: express.Response) => {
    const pos = parseLatLon(req.query.lat, req.query.lon);
    if (!pos) return res.status(400).json({ error: 'Valid numeric lat and lon query params required' });
    const radiusKm = Math.min(Math.max(Number(req.query.radiusKm) || 8, 1), 25);
    const { bounds, note: bboxNote } = parseBboxParam(req.query.bbox);
    const bboxKey = bounds
      ? `${bounds.latMin.toFixed(3)}_${bounds.lonMin.toFixed(3)}_${bounds.latMax.toFixed(3)}_${bounds.lonMax.toFixed(3)}`
      : `r${radiusKm}`;

    const cacheKey = `lifeline_shelters_${pos.lat.toFixed(3)}_${pos.lon.toFixed(3)}_${bboxKey}`;
    const hit = cache.get(cacheKey);
    if (hit) {
      res.json(hit);
      return;
    }

    try {
      const data = await fetchNearbyShelters(pos.lat, pos.lon, radiusKm, [], bounds);
      const payload = { ...data, bbox: bounds ?? null, bboxNote: bboxNote ?? null, origin: pos, radiusKm, fetchedAt: new Date().toISOString() };
      if (data.shelters.length > 0) cache.set(cacheKey, payload, 1800);
      res.json(payload);
    } catch (err) {
      res.status(502).json({ error: String(err) });
    }
  });

  /**
   * GET /api/lifeline/assess?lat=11.6854&lon=76.1320&radiusKm=8
   * Keyless live multi-hazard Last-Mile Lifeline assessment combining:
   * - Landslide E-D rainfall threshold (Melillo 2018 + Wayanad calibration)
   * - Physiological heat-survival hours (Vecellio / Vanos 2023)
   * - Open-Meteo river discharge / flood outlook
   * - Nearby GDACS / CAP alerts (radius 500 km)
   * - Safe shelters from multi-mirror Overpass
   */
  app.get('/api/lifeline/assess', async (req: express.Request, res: express.Response) => {
    const pos = parseLatLon(req.query.lat, req.query.lon);
    if (!pos) return res.status(400).json({ error: 'Valid numeric lat and lon query params required' });
    const radiusKm = Math.min(Math.max(Number(req.query.radiusKm) || 8, 1), 25);
    const { bounds, note: bboxNote } = parseBboxParam(req.query.bbox);
    const bboxKey = bounds
      ? `${bounds.latMin.toFixed(3)}_${bounds.lonMin.toFixed(3)}_${bounds.latMax.toFixed(3)}_${bounds.lonMax.toFixed(3)}`
      : `r${radiusKm}`;

    const cacheKey = `lifeline_assess_${pos.lat.toFixed(3)}_${pos.lon.toFixed(3)}_${bboxKey}`;
    const hit = cache.get(cacheKey);
    if (hit) {
      res.json(hit);
      return;
    }

    try {
      const meteoUrl =
        `https://api.open-meteo.com/v1/forecast?latitude=${pos.lat}&longitude=${pos.lon}` +
        `&hourly=temperature_2m,relative_humidity_2m,precipitation&past_days=5&forecast_days=3&timezone=auto`;
      const floodUrl =
        `https://flood-api.open-meteo.com/v1/flood?latitude=${pos.lat}&longitude=${pos.lon}` +
        `&daily=river_discharge,river_discharge_max&forecast_days=7`;

      const [meteoSettled, floodSettled, alertsSettled, sheltersSettled] = await Promise.allSettled([
        fetch(meteoUrl, { signal: AbortSignal.timeout(12000) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Open-Meteo HTTP ${r.status}`)))),
        fetch(floodUrl, { signal: AbortSignal.timeout(12000) }).then((r) => (r.ok ? r.json() : Promise.reject(new Error(`Flood API HTTP ${r.status}`)))),
        fetchUnifiedAlerts(deps),
        fetchNearbyShelters(pos.lat, pos.lon, radiusKm, [], bounds),
      ]);

      let landslide = null;
      let heat = null;
      let elevationM: number | null = null;
      if (meteoSettled.status === 'fulfilled') {
        const m = meteoSettled.value as {
          elevation?: number;
          hourly?: { time?: string[]; temperature_2m?: number[]; relative_humidity_2m?: number[]; precipitation?: number[] };
        };
        elevationM = typeof m.elevation === 'number' ? m.elevation : null;
        const times = m.hourly?.time ?? [];
        const temps = m.hourly?.temperature_2m ?? [];
        const rhs = m.hourly?.relative_humidity_2m ?? [];
        const precip = m.hourly?.precipitation ?? [];
        const pastHours = Math.min(120, precip.length);
        landslide = evaluateRainfallThreshold(precip, { lat: pos.lat, lon: pos.lon, pastHoursCount: pastHours });
        // Evaluate upcoming 48h window starting from "now"
        heat = evaluateHeatSurvival(
          times.slice(pastHours, pastHours + 48),
          temps.slice(pastHours, pastHours + 48),
          rhs.slice(pastHours, pastHours + 48),
        );
      }

      let flood: { peakDischargeM3s: number | null; currentDischargeM3s: number | null; unit: string; source: string } = {
        peakDischargeM3s: null,
        currentDischargeM3s: null,
        unit: 'm3/s',
        source: 'Open-Meteo GloFAS Flood API',
      };
      if (floodSettled.status === 'fulfilled') {
        const f = floodSettled.value as {
          daily?: { river_discharge?: Array<number | null>; river_discharge_max?: Array<number | null> };
        };
        const series = (f.daily?.river_discharge ?? []).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        const maxSeries = (f.daily?.river_discharge_max ?? []).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
        flood = {
          currentDischargeM3s: series.length ? Math.round(series[0] * 100) / 100 : null,
          peakDischargeM3s: maxSeries.length ? Math.round(Math.max(...maxSeries) * 100) / 100 : series.length ? Math.round(Math.max(...series) * 100) / 100 : null,
          unit: 'm3/s',
          source: 'Open-Meteo GloFAS Flood API',
        };
      }

      const nearbyAlerts =
        alertsSettled.status === 'fulfilled'
          ? filterAlertsByRadius(alertsSettled.value, pos.lat, pos.lon, 500).slice(0, 10)
          : [];
      const shelterResult =
        sheltersSettled.status === 'fulfilled'
          ? sheltersSettled.value
          : { shelters: [], scope: (bounds ? 'bbox' : 'radius') as 'bbox' | 'radius', note: 'Shelter lookup unavailable' };

      // When a strict study-area rectangle contains 0 shelters, fetch up to 6 nearest
      // safe shelters outside the box so the user gets an honest fallback option.
      let outsideFallbackShelters: ShelterCandidate[] = [];
      if (bounds && shelterResult.scope === 'bbox' && shelterResult.shelters.length === 0) {
        try {
          const fallback = await fetchNearbyShelters(pos.lat, pos.lon, Math.max(radiusKm, 8));
          outsideFallbackShelters = fallback.shelters
            .filter(
              (s) =>
                s.lat < bounds.latMin ||
                s.lat > bounds.latMax ||
                s.lon < bounds.lonMin ||
                s.lon > bounds.lonMax,
            )
            .slice(0, 6);
        } catch {
          outsideFallbackShelters = [];
        }
      }

      const overallLevel =
        landslide?.alertLevel === 'red' || heat?.riskLevel === 'critical' || nearbyAlerts.some((a) => a.severity === 'red')
          ? 'critical'
          : landslide?.alertLevel === 'orange' || heat?.riskLevel === 'danger' || nearbyAlerts.some((a) => a.severity === 'orange')
            ? 'high'
            : landslide?.alertLevel === 'yellow' || heat?.riskLevel === 'extreme-caution'
              ? 'moderate'
              : 'low';

      const payload = {
        location: { ...pos, elevationM },
        overallLevel,
        landslide,
        heat,
        flood,
        alerts: nearbyAlerts,
        shelters: shelterResult.shelters,
        shelterScope: shelterResult.scope,
        bbox: bounds ?? null,
        bboxNote: bboxNote ?? null,
        outsideFallbackShelters,
        shelterNote: shelterResult.note,
        routingProvider: keyManager.get('ORS_API_KEY') ? 'openrouteservice' : 'osrm',
        generatedAt: new Date().toISOString(),
        references: [
          'Melillo et al. (2018) doi:10.1016/j.envsoft.2018.03.024',
          'Arrighi et al. (2017) doi:10.5194/hess-21-515-2017',
          'Vecellio et al. (2023) doi:10.1073/pnas.2305427120',
          'Vanos et al. (2023) doi:10.1038/s41467-023-43121-5',
          'Scientific Reports (2022) doi:10.1038/s41598-022-04927-3',
        ],
      };

      cache.set(cacheKey, payload, 600);
      res.json(payload);
    } catch (err) {
      logger.error({ err: String(err) }, '[Lifeline] assess error');
      res.status(502).json({ error: String(err) });
    }
  });

  /**
   * POST /api/lifeline/route
   * Body: { from: {lat, lon}, to: {lat, lon}, mode?: 'foot'|'drive', avoidPolygons?: [ [[lon,lat], ...] ] }
   */
  app.post('/api/lifeline/route', async (req: express.Request, res: express.Response) => {
    const body = req.body || {};
    const from = parseLatLon(body.from?.lat, body.from?.lon);
    const to = parseLatLon(body.to?.lat, body.to?.lon);
    if (!from || !to) {
      return res.status(400).json({ error: 'Valid from {lat, lon} and to {lat, lon} required' });
    }
    const mode: 'foot' | 'drive' = body.mode === 'drive' ? 'drive' : 'foot';
    const avoidPolygons: HazardPolygon[] = Array.isArray(body.avoidPolygons) ? body.avoidPolygons : [];
    const orsApiKey = keyManager.get('ORS_API_KEY') || process.env.ORS_API_KEY;

    try {
      const route = await computeEscapeRoute(from, to, mode, avoidPolygons, orsApiKey);
      res.json(route);
    } catch (err) {
      res.status(502).json({ error: String(err) });
    }
  });

  /**
   * POST /api/lifeline/passability
   * Body: { depthM, velocityMps } OR { segments: [{ id?, depthM, velocityMps }] }
   */
  app.post('/api/lifeline/passability', (req: express.Request, res: express.Response) => {
    const body = req.body || {};
    if (Array.isArray(body.segments)) {
      const results = body.segments.slice(0, 500).map((seg: { id?: string; depthM?: number; velocityMps?: number }) => ({
        id: seg.id ?? null,
        ...classifyFloodPassability(Number(seg.depthM), Number(seg.velocityMps)),
      }));
      res.json({ results });
      return;
    }
    if (!Number.isFinite(Number(body.depthM))) {
      return res.status(400).json({ error: 'depthM (and optional velocityMps) or segments[] required' });
    }
    res.json(classifyFloodPassability(Number(body.depthM), Number(body.velocityMps ?? 0)));
  });

  /**
   * POST /api/lifeline/triage
   * Body: { nodes: NetworkNode[], edges: NetworkEdge[], shelterIds: string[], hazardPolygons?: HazardPolygon[] }
   */
  app.post('/api/lifeline/triage', (req: express.Request, res: express.Response) => {
    const body = req.body || {};
    if (!Array.isArray(body.nodes) || !Array.isArray(body.edges) || !Array.isArray(body.shelterIds)) {
      return res.status(400).json({ error: 'nodes[], edges[], and shelterIds[] are required' });
    }
    const result = computeIsolatedCommunities(
      body.nodes as NetworkNode[],
      body.edges as NetworkEdge[],
      body.shelterIds as string[],
      Array.isArray(body.hazardPolygons) ? (body.hazardPolygons as HazardPolygon[]) : [],
    );
    res.json(result);
  });
}
