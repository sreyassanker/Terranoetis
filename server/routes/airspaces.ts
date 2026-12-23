/* eslint-disable @typescript-eslint/no-explicit-any */
import type express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export interface AirspaceFeatureCollection {
  type: string;
  features: any[];
}

export interface AirspaceRouteDeps {
  cache: {
    get: <T>(key: string) => T | undefined;
    set: (key: string, value: unknown, ttlSeconds?: number) => unknown;
  };
  logger: {
    info: (...args: any[]) => void;
    warn: (...args: any[]) => void;
    error: (...args: any[]) => void;
  };
  baseDir: string;
}

const AIRSPACE_COUNTRY_CODES = [
  'at', 'au', 'ba', 'be', 'bf', 'bg', 'bh', 'bj', 'bn', 'br',
  'bw', 'by', 'de', 'al', 'am', 'ao', 'ar', 'ae', 'af',
];
const AIRSPACE_BASE_URL = 'https://storage.googleapis.com/29f98e10-a489-4c82-ae5e-489dbcd4912f';
const MIN_AREA_DEG2 = 0.001; // skip features smaller than ~0.001 sq deg

/**
 * Simplify GeoJSON airspaces: round coordinates to 3 decimals (~110m) and drop tiny polygons.
 */
export function simplifyAirspaces(features: any[]): any[] {
  return features.filter((f) => {
    const coords = f?.geometry?.coordinates;
    if (!coords?.length) return false;
    if (f.geometry.type === 'Polygon') {
      f.geometry.coordinates = coords.map((ring: number[][]) =>
        ring.map((p: number[]) => [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000]),
      );
      const lats = f.geometry.coordinates[0].map((p: number[]) => p[1]);
      const lons = f.geometry.coordinates[0].map((p: number[]) => p[0]);
      const area = (Math.max(...lats) - Math.min(...lats)) * (Math.max(...lons) - Math.min(...lons));
      return area >= MIN_AREA_DEG2;
    }
    if (f.geometry.type === 'MultiPolygon') {
      f.geometry.coordinates = coords.map((poly: number[][][]) =>
        poly.map((ring: number[][]) =>
          ring.map((p: number[]) => [Math.round(p[0] * 1000) / 1000, Math.round(p[1] * 1000) / 1000]),
        ),
      );
      const lats = f.geometry.coordinates[0][0].map((p: number[]) => p[1]);
      const lons = f.geometry.coordinates[0][0].map((p: number[]) => p[0]);
      const area = (Math.max(...lats) - Math.min(...lats)) * (Math.max(...lons) - Math.min(...lons));
      return area >= MIN_AREA_DEG2;
    }
    return true;
  });
}

export function findLocalAirspacesAsset(baseDir: string): { filePath: string; gzipped: boolean } | null {
  const gzCandidates = [
    path.join(baseDir, 'data/combined_airspaces.geojson.gz'),
    path.join(baseDir, 'combined_airspaces.geojson.gz'),
    path.join(process.cwd(), 'server/data/combined_airspaces.geojson.gz'),
    path.join(process.cwd(), 'dist-server/data/combined_airspaces.geojson.gz'),
  ];
  for (const p of gzCandidates) {
    if (fs.existsSync(p)) return { filePath: p, gzipped: true };
  }

  const rawCandidates = [
    path.join(baseDir, 'combined_airspaces.geojson'),
    path.join(baseDir, 'data/combined_airspaces.geojson'),
    path.join(baseDir, '../public/data/combined_airspaces.geojson'),
    path.join(process.cwd(), 'public/data/combined_airspaces.geojson'),
  ];
  for (const p of rawCandidates) {
    if (fs.existsSync(p)) return { filePath: p, gzipped: false };
  }

  return null;
}

export function readLocalAirspaces(baseDir: string): AirspaceFeatureCollection | null {
  const asset = findLocalAirspacesAsset(baseDir);
  if (!asset) return null;
  const raw = fs.readFileSync(asset.filePath);
  const jsonBuf = asset.gzipped ? zlib.gunzipSync(raw) : raw;
  const parsed = JSON.parse(jsonBuf.toString('utf8')) as AirspaceFeatureCollection;
  return parsed?.features ? parsed : null;
}

/**
 * Registers lazy /api/airspaces serving. Prefers live OpenAIP mirror, then falls
 * back to the pre-simplified 1.35 MB gzipped asset — streamed straight with
 * Content-Encoding: gzip when supported to avoid eager heap spikes.
 */
export function registerAirspaceRoutes(app: express.Express, deps: AirspaceRouteDeps): void {
  const { cache, logger, baseDir } = deps;
  const cacheKey = 'airspaces_gz';

  app.get('/api/airspaces', async (req: express.Request, res: express.Response) => {
    try {
      const acceptsGzip = Boolean(req.acceptsEncodings?.('gzip'));

      // 1. Fast path: already cached compressed buffer (only ~1.3 MB in RAM)
      const cachedGz = cache.get<Buffer>(cacheKey);
      if (cachedGz) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        if (acceptsGzip) {
          res.setHeader('Content-Encoding', 'gzip');
          res.send(cachedGz);
        } else {
          res.send(zlib.gunzipSync(cachedGz));
        }
        return;
      }

      // 2. Try upstream OpenAIP bucket first
      const features: any[] = [];
      const results = await Promise.allSettled(
        AIRSPACE_COUNTRY_CODES.map((code) =>
          fetch(`${AIRSPACE_BASE_URL}/${code}_asp.geojson`, { signal: AbortSignal.timeout(10000) })
            .then((r) => (r.ok ? r.json() : Promise.reject(new Error(`${code}: ${r.status}`)))),
        ),
      );
      for (const result of results) {
        if (result.status === 'fulfilled' && (result.value as any)?.features) {
          features.push(...(result.value as any).features);
        }
      }

      if (features.length > 0) {
        const simplified = simplifyAirspaces(features);
        const gz = zlib.gzipSync(
          Buffer.from(JSON.stringify({ type: 'FeatureCollection', features: simplified }), 'utf8'),
          { level: 6 },
        );
        cache.set(cacheKey, gz, 3600);
        logger.info({ features: simplified.length, gzBytes: gz.length }, 'Cached simplified airspace data (gzipped)');
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Vary', 'Accept-Encoding');
        res.setHeader('Cache-Control', 'public, max-age=3600');
        if (acceptsGzip) {
          res.setHeader('Content-Encoding', 'gzip');
          res.send(gz);
        } else {
          res.send(zlib.gunzipSync(gz));
        }
        return;
      }

      // 3. Zero-parse fallback: stream local pre-simplified .geojson.gz straight from disk
      const asset = findLocalAirspacesAsset(baseDir);
      if (!asset) {
        res.status(502).json({ error: 'No airspace data available' });
        return;
      }

      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Cache-Control', 'public, max-age=3600');

      if (asset.gzipped && acceptsGzip) {
        res.setHeader('Content-Encoding', 'gzip');
        fs.createReadStream(asset.filePath).pipe(res);
        return;
      }

      const raw = fs.readFileSync(asset.filePath);
      if (asset.gzipped) {
        res.send(zlib.gunzipSync(raw));
      } else {
        const parsed = JSON.parse(raw.toString('utf8')) as AirspaceFeatureCollection;
        const simplified = simplifyAirspaces(parsed.features ?? []);
        const gz = zlib.gzipSync(
          Buffer.from(JSON.stringify({ type: 'FeatureCollection', features: simplified }), 'utf8'),
          { level: 6 },
        );
        cache.set(cacheKey, gz, 3600);
        if (acceptsGzip) {
          res.setHeader('Content-Encoding', 'gzip');
          res.send(gz);
        } else {
          res.send(zlib.gunzipSync(gz));
        }
      }
    } catch (e) {
      logger.error({ err: e }, 'Failed to serve airspace data');
      res.status(502).json({ error: 'Failed to load airspace data' });
    }
  });
}
