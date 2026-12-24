import { fromUrl } from 'geotiff';
import type { StudyAreaBoundingBox } from './types';

const FETCH_TIMEOUT_MS = 12000;

export async function fetchWithTimeout(
  url: string,
  options: RequestInit = {},
  timeoutMs: number = FETCH_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController();
  const id = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const resp = await fetch(url, { ...options, signal: controller.signal });
    return resp;
  } finally {
    clearTimeout(id);
  }
}

/**
 * Standard WGS84 Universal Transverse Mercator (UTM) forward projection.
 * Projects (lat, lon) in degrees to planar easting and northing in meters.
 */
export function latLonToUtm(lat: number, lon: number, forcedZone?: number): { easting: number; northing: number; zone: number } {
  const a = 6378137.0; // WGS84 major axis
  const f = 1 / 298.257223563; // WGS84 flattening
  const e2 = 2 * f - f * f;
  const ePrime2 = e2 / (1 - e2);

  const latRad = (lat * Math.PI) / 180;
  const lonRad = (lon * Math.PI) / 180;

  const zone = forcedZone || Math.floor((lon + 180) / 6) + 1;
  const lonOrigin = (zone - 1) * 6 - 180 + 3; // Central meridian
  const lonOriginRad = (lonOrigin * Math.PI) / 180;

  const N = a / Math.sqrt(1 - e2 * Math.sin(latRad) * Math.sin(latRad));
  const T = Math.tan(latRad) * Math.tan(latRad);
  const C = ePrime2 * Math.cos(latRad) * Math.cos(latRad);
  const A = Math.cos(latRad) * (lonRad - lonOriginRad);

  const M = a * (
    (1 - e2 / 4 - 3 * e2 * e2 / 64 - 5 * e2 * e2 * e2 / 256) * latRad
    - (3 * e2 / 8 + 3 * e2 * e2 / 32 + 45 * e2 * e2 * e2 / 1024) * Math.sin(2 * latRad)
    + (15 * e2 * e2 / 256 + 45 * e2 * e2 * e2 / 1024) * Math.sin(4 * latRad)
    - (35 * e2 * e2 * e2 / 3072) * Math.sin(6 * latRad)
  );

  const k0 = 0.9996;
  const x = k0 * N * (A + (1 - T + C) * Math.pow(A, 3) / 6 + (5 - 18 * T + T * T + 72 * C - 58 * ePrime2) * Math.pow(A, 5) / 120) + 500000.0;
  let y = k0 * (M + N * Math.tan(latRad) * (Math.pow(A, 2) / 2 + (5 - T + 9 * C + 4 * C * C) * Math.pow(A, 4) / 24 + (61 - 58 * T + T * T + 600 * C - 330 * ePrime2) * Math.pow(A, 6) / 720));
  if (lat < 0) y += 10000000.0; // False northing for southern hemisphere

  return { easting: x, northing: y, zone };
}

/**
 * Signs an Azure Blob asset URL using Microsoft Planetary Computer SAS token service.
 */
export async function signPlanetaryComputerUrl(assetHref: string): Promise<string> {
  try {
    const signUrl = `https://planetarycomputer.microsoft.com/api/sas/v1/sign?href=${encodeURIComponent(assetHref)}`;
    const resp = await fetchWithTimeout(signUrl, {}, 6000);
    if (!resp.ok) return assetHref;
    const data = await resp.json();
    return data.href || assetHref;
  } catch {
    return assetHref;
  }
}

export interface WindowedRasterResult {
  data: Float32Array;
  width: number;
  height: number;
  pixelSpacingM: number;
  crsType: 'utm' | 'geographic';
  utmZone?: number;
  minX: number;       // Projected easting (UTM) or longitude (geographic) of left edge of col 0
  maxY: number;       // Projected northing (UTM) or latitude (geographic) of top edge of row 0
  resX: number;       // Pixel width in CRS units
  resY: number;       // Pixel height in CRS units
  nodataValue?: number;
  coverageBounds?: StudyAreaBoundingBox; // Exact lat/lon bounds for geographic windows
}

const MAX_SAS_CACHE_ENTRIES = 256;
const SAS_CACHE = new Map<string, { url: string; expiresAt: number }>();
const MAX_CONCURRENT_COG_READS = 4;
let activeCogReads = 0;
const cogReadQueue: Array<() => void> = [];

async function withCogConcurrencyLimit<T>(fn: () => Promise<T>): Promise<T> {
  if (activeCogReads >= MAX_CONCURRENT_COG_READS) {
    await new Promise<void>(resolve => cogReadQueue.push(resolve));
  }
  activeCogReads++;
  try {
    return await fn();
  } finally {
    activeCogReads--;
    const next = cogReadQueue.shift();
    if (next) next();
  }
}

/**
 * Extracts an authoritative UTM zone (1–60) from GeoTIFF GeoKeys
 * (WGS84 / UTM North EPSG:32601–32660, WGS84 / UTM South EPSG:32701–32760).
 */
export function extractUtmZoneFromGeoKeys(
  geoKeys: Partial<Record<string, unknown>> | null | undefined,
): number | undefined {
  const epsg = geoKeys?.ProjectedCSTypeGeoKey;
  if (typeof epsg !== 'number' || !Number.isInteger(epsg)) return undefined;
  if ((epsg >= 32601 && epsg <= 32660) || (epsg >= 32701 && epsg <= 32760)) {
    return epsg % 100;
  }
  return undefined;
}

/**
 * Signs an Azure Blob asset URL using Microsoft Planetary Computer SAS token service,
 * with a bounded in-memory cache to avoid redundant signing calls for multi-band reads.
 */
async function signPlanetaryComputerUrlCached(assetHref: string): Promise<string> {
  const now = Date.now();
  const cached = SAS_CACHE.get(assetHref);
  if (cached && cached.expiresAt > now) return cached.url;
  if (cached) SAS_CACHE.delete(assetHref);

  try {
    const signUrl = `https://planetarycomputer.microsoft.com/api/sas/v1/sign?href=${encodeURIComponent(assetHref)}`;
    const resp = await fetchWithTimeout(signUrl, {}, 6000);
    if (!resp.ok) return assetHref;
    const data = await resp.json();
    const signed = data.href || assetHref;
    // Evict expired entries first, then oldest entry if still at capacity
    if (SAS_CACHE.size >= MAX_SAS_CACHE_ENTRIES) {
      for (const [k, v] of SAS_CACHE) {
        if (v.expiresAt <= now) SAS_CACHE.delete(k);
      }
      if (SAS_CACHE.size >= MAX_SAS_CACHE_ENTRIES) {
        const oldestKey = SAS_CACHE.keys().next().value;
        if (oldestKey !== undefined) SAS_CACHE.delete(oldestKey);
      }
    }
    // Cache for 10 minutes
    SAS_CACHE.set(assetHref, { url: signed, expiresAt: now + 10 * 60 * 1000 });
    return signed;
  } catch {
    return assetHref;
  }
}

async function withAbortableTimeout<T>(
  run: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number,
  label: string,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });
  try {
    return await Promise.race([run(controller.signal), timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface ReadCogWindowOptions {
  resampleMethod?: 'nearest' | 'bilinear';
  fallbackNoData?: number;
}

/**
 * Streams only the required study area sub-window from a Cloud-Optimized GeoTIFF
 * using HTTP Range requests. Never downloads the entire scene.
 * Supports both UTM-projected COGs (Sentinel-1 RTC, Sentinel-2 L2A) and geographic EPSG:4326 COGs (COP-DEM GLO-30, ESA WorldCover 10m).
 */
export async function readCogWindow(
  assetHref: string,
  bbox: StudyAreaBoundingBox,
  zoneNumber?: number,
  maxDim: number = 128,
  options?: ReadCogWindowOptions,
): Promise<WindowedRasterResult | null> {
  try {
    const signedUrl = await signPlanetaryComputerUrlCached(assetHref);
    const assetLabel = (() => {
      try {
        return new URL(assetHref).pathname.split('/').pop() || 'COG';
      } catch {
        return 'COG';
      }
    })();
    return await withCogConcurrencyLimit(async () => {
    const tiff = await withAbortableTimeout(
      signal => fromUrl(signedUrl, {}, signal),
      8000,
      `COG open (${assetLabel})`,
    );
    const image = await withAbortableTimeout(
      () => tiff.getImage(),
      6000,
      `COG getImage (${assetLabel})`,
    );
    const origin = image.getOrigin();
    const resolution = image.getResolution();
    const imgWidth = image.getWidth();
    const imgHeight = image.getHeight();
    const rawNoData = image.getGDALNoData();
    const parsedNoData = typeof rawNoData === 'number' && Number.isFinite(rawNoData)
      ? rawNoData
      : undefined;
    const nodataValue = parsedNoData ?? options?.fallbackNoData;
    let geoKeys: Partial<Record<string, unknown>> | null = null;
    try {
      geoKeys = image.getGeoKeys();
    } catch {
      geoKeys = null;
    }

    const absResX = Math.abs(resolution[0]);
    const absResY = Math.abs(resolution[1]);
    if (!Number.isFinite(absResX) || !Number.isFinite(absResY) || absResX === 0 || absResY === 0) {
      return null;
    }

    const geoKeyUtmZone = extractUtmZoneFromGeoKeys(geoKeys);
    const isGeographic =
      geoKeyUtmZone === undefined &&
      absResX < 0.01 &&
      absResY < 0.01 &&
      Math.abs(origin[0]) <= 180.5 &&
      Math.abs(origin[1]) <= 90.5;
    let minCol: number;
    let maxCol: number;
    let minRow: number;
    let maxRow: number;
    let utmZone: number | undefined;
    let pixelSpacingM: number;

    if (isGeographic) {
      const imgMaxLon = origin[0] + imgWidth * absResX;
      const imgMinLat = origin[1] - imgHeight * absResY;
      if (bbox.lonMax < origin[0] || bbox.lonMin > imgMaxLon || bbox.latMax < imgMinLat || bbox.latMin > origin[1]) {
        return null;
      }
      minCol = Math.max(0, Math.min(imgWidth - 1, Math.floor((bbox.lonMin - origin[0]) / absResX)));
      maxCol = Math.max(minCol + 1, Math.min(imgWidth, Math.ceil((bbox.lonMax - origin[0]) / absResX)));
      minRow = Math.max(0, Math.min(imgHeight - 1, Math.floor((origin[1] - bbox.latMax) / absResY)));
      maxRow = Math.max(minRow + 1, Math.min(imgHeight, Math.ceil((origin[1] - bbox.latMin) / absResY)));
      const midLatRad = (((bbox.latMin + bbox.latMax) / 2) * Math.PI) / 180;
      pixelSpacingM = absResX * 111320 * Math.max(0.1, Math.cos(midLatRad));
    } else {
      const centerLon = (bbox.lonMin + bbox.lonMax) / 2;
      const detectedZone = zoneNumber || geoKeyUtmZone || Math.floor((centerLon + 180) / 6) + 1;
      const utmSW = latLonToUtm(bbox.latMin, bbox.lonMin, detectedZone);
      const utmNE = latLonToUtm(bbox.latMax, bbox.lonMax, utmSW.zone);
      const utmNW = latLonToUtm(bbox.latMax, bbox.lonMin, utmSW.zone);
      const utmSE = latLonToUtm(bbox.latMin, bbox.lonMax, utmSW.zone);
      const minE = Math.min(utmSW.easting, utmNE.easting, utmNW.easting, utmSE.easting);
      const maxE = Math.max(utmSW.easting, utmNE.easting, utmNW.easting, utmSE.easting);
      const minN = Math.min(utmSW.northing, utmNE.northing, utmNW.northing, utmSE.northing);
      const maxN = Math.max(utmSW.northing, utmNE.northing, utmNW.northing, utmSE.northing);

      // Guard against UTM zone mismatch (> image extent)
      const imgMaxE = origin[0] + imgWidth * absResX;
      const imgMinN = origin[1] - imgHeight * absResY;
      if (maxE < origin[0] || minE > imgMaxE || maxN < imgMinN || minN > origin[1]) {
        return null;
      }

      minCol = Math.max(0, Math.min(imgWidth - 1, Math.floor((minE - origin[0]) / absResX)));
      maxCol = Math.max(minCol + 1, Math.min(imgWidth, Math.ceil((maxE - origin[0]) / absResX)));
      minRow = Math.max(0, Math.min(imgHeight - 1, Math.floor((origin[1] - maxN) / absResY)));
      maxRow = Math.max(minRow + 1, Math.min(imgHeight, Math.ceil((origin[1] - minN) / absResY)));
      utmZone = utmSW.zone;
      pixelSpacingM = absResX;
    }

    const winWidth = maxCol - minCol;
    const winHeight = maxRow - minRow;
    if (winWidth <= 1 || winHeight <= 1) return null;

    // Downsample large windows to stay bounded in memory and latency
    const scale = Math.min(1, maxDim / Math.max(winWidth, winHeight));
    const outWidth = Math.max(2, Math.round(winWidth * scale));
    const outHeight = Math.max(2, Math.round(winHeight * scale));

    const rasters = await withAbortableTimeout(
      signal => image.readRasters({
        window: [minCol, minRow, maxCol, maxRow],
        width: outWidth,
        height: outHeight,
        resampleMethod: options?.resampleMethod ?? 'nearest',
        signal,
      }),
      12000,
      `COG readRasters (${assetLabel})`,
    );

    const rawArray = rasters[0];
    if (!rawArray || rawArray.length === 0) return null;

    const floatData = new Float32Array(rawArray.length);
    for (let i = 0; i < rawArray.length; i++) {
      floatData[i] = Number(rawArray[i]);
    }

    const minX = origin[0] + minCol * absResX;
    const maxY = origin[1] - minRow * absResY;
    const effResX = (winWidth * absResX) / outWidth;
    const effResY = (winHeight * absResY) / outHeight;
    const coverageBounds: StudyAreaBoundingBox | undefined = isGeographic
      ? {
          lonMin: minX,
          lonMax: minX + outWidth * effResX,
          latMax: maxY,
          latMin: maxY - outHeight * effResY,
        }
      : undefined;

    return {
      data: floatData,
      width: outWidth,
      height: outHeight,
      pixelSpacingM: pixelSpacingM / scale,
      crsType: isGeographic ? 'geographic' : 'utm',
      utmZone,
      minX,
      maxY,
      resX: effResX,
      resY: effResY,
      nodataValue,
      coverageBounds,
    };
    });
  } catch (err) {
    console.warn('[COG-Streamer] Sub-window read failed:', (err as Error).message);
    return null;
  }
}

/**
 * Samples a single geographic coordinate (lat, lon) from a WindowedRasterResult.
 * Returns null if out of bounds, non-finite, or equal to nodata.
 */
export function sampleRasterAtLatLon(
  raster: WindowedRasterResult,
  lat: number,
  lon: number,
): number | null {
  let x: number;
  let y: number;
  if (raster.crsType === 'geographic') {
    x = lon;
    y = lat;
  } else {
    const pt = latLonToUtm(lat, lon, raster.utmZone);
    x = pt.easting;
    y = pt.northing;
  }
  const col = Math.floor((x - raster.minX) / raster.resX);
  const row = Math.floor((raster.maxY - y) / raster.resY);
  if (col < 0 || col >= raster.width || row < 0 || row >= raster.height) return null;
  const val = raster.data[row * raster.width + col];
  if (!Number.isFinite(val)) return null;
  if (raster.nodataValue !== undefined && val === raster.nodataValue) return null;
  return val;
}
