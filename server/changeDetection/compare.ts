import { createRequire } from 'node:module';
import type { StudyAreaBoundingBox } from '../archaeology/types';
import { encodeRgbPng, toDataUrl } from './png';

const require = createRequire(import.meta.url);
interface PngImage { width: number; height: number; data: Buffer }
const { PNG } = require('pngjs') as { PNG: { sync: { read(buf: Buffer): PngImage } } };

const PC_STAC_URL = 'https://planetarycomputer.microsoft.com/api/stac/v1/search';
const PC_ITEM_BBOX_URL = 'https://planetarycomputer.microsoft.com/api/data/v1/item/bbox';
const REQUIRED_BANDS = ['B02', 'B03', 'B04', 'B08'] as const;
const STAC_TIMEOUT_MS = 12_000;
const PREVIEW_TIMEOUT_MS = 25_000;
const PREVIEW_RETRIES = 3;
const GRID_MAX_DIM = 256;
const RESCALE_MAX = 6000; // surface reflectance 0–0.60 stored in 8-bit band previews
const CHANGE_NDVI_THRESHOLD = 0.15;
const MAX_SPAN_DEG = 5;
const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX_ENTRIES = 12;
const MAX_CONCURRENT_PREVIEWS = 2;

export class ChangeCompareError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = 'ChangeCompareError';
    this.status = status;
  }
}

export interface ChangeCompareInput {
  bbox: StudyAreaBoundingBox;
  beforeStart: string;
  beforeEnd: string;
  afterStart: string;
  afterEnd: string;
  maxCloudPercent?: number;
}

export interface SceneMeta {
  sceneId: string;
  date: string;
  acquiredAt: string;
  cloudCoverPercent: number | null;
  platform: string;
}

export interface ChangeMetrics {
  areaKm2: number;
  gridWidth: number;
  gridHeight: number;
  validPixelPercent: number;
  ndviBefore: number | null;
  ndviAfter: number | null;
  deltaNdvi: number | null;
  ndwiBefore: number | null;
  ndwiAfter: number | null;
  ndviLossPercent: number;
  ndviGainPercent: number;
  newWaterPercent: number;
  waterLossPercent: number;
  changedAreaKm2: number;
  thresholdNdvi: number;
  counts: {
    loss: number;
    gain: number;
    newWater: number;
    waterLoss: number;
    stable: number;
    invalid: number;
  };
}

export interface ChangeCompareResult {
  bbox: StudyAreaBoundingBox;
  before: SceneMeta;
  after: SceneMeta;
  metrics: ChangeMetrics;
  images: {
    before: string;
    after: string;
    diff: string;
  };
  legend: Array<{ key: 'loss' | 'gain' | 'newWater' | 'waterLoss'; label: string; color: string }>;
  notes: string[];
  computedAt: number;
}

interface StacFeature {
  id?: string;
  bbox?: number[];
  properties?: Record<string, unknown>;
  assets?: Record<string, { href?: string } | undefined>;
}

export interface SceneBands {
  red: Float32Array;
  green: Float32Array;
  blue: Float32Array;
  nir: Float32Array;
}

const resultCache = new Map<string, { result: ChangeCompareResult; expiresAt: number }>();

export function haversineKm(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371.0088;
  const toRad = (d: number) => (d * Math.PI) / 180;
  const dLat = toRad(lat2 - lat1);
  const dLon = toRad(lon2 - lon1);
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLon / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

export function bboxAreaKm2(bbox: StudyAreaBoundingBox): number {
  const widthKm = haversineKm((bbox.latMin + bbox.latMax) / 2, bbox.lonMin, (bbox.latMin + bbox.latMax) / 2, bbox.lonMax);
  const heightKm = haversineKm(bbox.latMin, (bbox.lonMin + bbox.lonMax) / 2, bbox.latMax, (bbox.lonMin + bbox.lonMax) / 2);
  return widthKm * heightKm;
}

export function validateChangeInput(input: ChangeCompareInput): void {
  const { bbox, beforeStart, beforeEnd, afterStart, afterEnd } = input;
  if (
    !bbox ||
    ![bbox.latMin, bbox.latMax, bbox.lonMin, bbox.lonMax].every(v => typeof v === 'number' && Number.isFinite(v))
  ) {
    throw new ChangeCompareError('Invalid study area. Provide latMin, latMax, lonMin, lonMax as numbers.');
  }
  if (bbox.latMin >= bbox.latMax || bbox.lonMin >= bbox.lonMax) {
    throw new ChangeCompareError('Invalid study area: latMin must be less than latMax, and lonMin less than lonMax.');
  }
  if (bbox.latMin < -90 || bbox.latMax > 90 || bbox.lonMin < -180 || bbox.lonMax > 180) {
    throw new ChangeCompareError('Invalid study area: coordinates are outside the valid lat/lon range.');
  }
  if (bbox.latMax - bbox.latMin > MAX_SPAN_DEG || bbox.lonMax - bbox.lonMin > MAX_SPAN_DEG) {
    throw new ChangeCompareError(`Study area is too large. Keep each side to ${MAX_SPAN_DEG} degrees or less.`);
  }

  const dateRe = /^\d{4}-\d{2}-\d{2}$/;
  for (const [label, value] of [
    ['Before start date', beforeStart],
    ['Before end date', beforeEnd],
    ['After start date', afterStart],
    ['After end date', afterEnd],
  ] as const) {
    if (!value || !dateRe.test(value) || Number.isNaN(Date.parse(value))) {
      throw new ChangeCompareError(`${label} is invalid. Use the YYYY-MM-DD format.`);
    }
  }
  if (beforeStart > beforeEnd) throw new ChangeCompareError('Before start date must be on or before the before end date.');
  if (afterStart > afterEnd) throw new ChangeCompareError('After start date must be on or before the after end date.');
  if (beforeEnd >= afterStart) {
    throw new ChangeCompareError('The before date range must end before the after range starts.');
  }
  const today = new Date().toISOString().slice(0, 10);
  if (afterStart > today) throw new ChangeCompareError('The after range cannot start in the future.');
}

async function fetchWithTimeout(url: string, init: RequestInit, timeoutMs: number): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

let activePreviews = 0;
const previewQueue: Array<() => void> = [];

async function withPreviewSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activePreviews >= MAX_CONCURRENT_PREVIEWS) {
    await new Promise<void>(resolve => previewQueue.push(resolve));
  }
  activePreviews++;
  try {
    return await fn();
  } finally {
    activePreviews--;
    const next = previewQueue.shift();
    if (next) next();
  }
}

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

/**
 * Builds a Planetary Computer TiTiler crop URL for a single item.
 * Note: `/item/preview.png` ignores the `bbox` query parameter and returns the
 * full Sentinel-2 tile, so we must use `/item/bbox/{minx},{miny},{maxx},{maxy}.png`.
 */
export function buildCropUrl(
  itemId: string,
  bbox: StudyAreaBoundingBox,
  width: number,
  height: number,
  params: string,
): string {
  const bboxParam = `${bbox.lonMin},${bbox.latMin},${bbox.lonMax},${bbox.latMax}`;
  return (
    `${PC_ITEM_BBOX_URL}/${bboxParam}.png` +
    `?collection=sentinel-2-l2a&item=${encodeURIComponent(itemId)}` +
    `&coord_crs=epsg:4326&dst_crs=epsg:4326` +
    `&width=${width}&height=${height}&${params}`
  );
}

/**
 * Fetches one rendered crop from the Planetary Computer image service.
 * Retries when the shared service asks us to wait (HTTP 503).
 */
async function fetchPreview(
  itemId: string,
  bbox: StudyAreaBoundingBox,
  width: number,
  height: number,
  params: string,
  label: string,
): Promise<Buffer> {
  const url = buildCropUrl(itemId, bbox, width, height, params);

  return withPreviewSlot(async () => {
    let lastError = 'unknown error';
    for (let attempt = 0; attempt < PREVIEW_RETRIES; attempt++) {
      try {
        const resp = await fetchWithTimeout(url, {}, PREVIEW_TIMEOUT_MS);
        if (resp.ok) {
          const buf = Buffer.from(await resp.arrayBuffer());
          if (buf.length > 8) return buf;
          lastError = 'empty image response';
        } else {
          const text = await resp.text().catch(() => '');
          lastError = `HTTP ${resp.status}${text ? `: ${text.slice(0, 120)}` : ''}`;
          // Only wait-and-retry on transient capacity or server errors.
          if (resp.status !== 503 && resp.status !== 429 && resp.status < 500) break;
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
      if (attempt < PREVIEW_RETRIES - 1) await sleep(3000 + attempt * 2500);
    }
    throw new Error(`${label} failed: ${lastError}`);
  });
}

/**
 * Picks the best Sentinel-2 scene from a STAC result page: requires the four
 * optical bands, strongly prefers scenes whose footprint covers the entire
 * study area, and favors lower cloud cover with a modest penalty for partial
 * tiles (high `s2:nodata_pixel_percentage`).
 */
export function pickBestScene(features: StacFeature[], bbox: StudyAreaBoundingBox): StacFeature | null {
  const candidates = features.filter(f => REQUIRED_BANDS.every(b => Boolean(f.assets?.[b]?.href)));
  if (candidates.length === 0) return null;

  const coversBbox = (f: StacFeature): boolean =>
    Array.isArray(f.bbox) &&
    f.bbox.length >= 4 &&
    f.bbox[0] <= bbox.lonMin &&
    f.bbox[1] <= bbox.latMin &&
    f.bbox[2] >= bbox.lonMax &&
    f.bbox[3] >= bbox.latMax;

  const score = (f: StacFeature): number => {
    const props = f.properties ?? {};
    const cloud = typeof props['eo:cloud_cover'] === 'number' && Number.isFinite(props['eo:cloud_cover'])
      ? props['eo:cloud_cover']
      : 100;
    const nodata = typeof props['s2:nodata_pixel_percentage'] === 'number' && Number.isFinite(props['s2:nodata_pixel_percentage'])
      ? props['s2:nodata_pixel_percentage']
      : 0;
    const coverPenalty = coversBbox(f) ? 0 : 1000;
    const nodataPenalty = nodata > 5 ? Math.min(nodata, 100) * 0.25 : 0;
    return coverPenalty + cloud + nodataPenalty;
  };

  let best = candidates[0];
  let bestScore = score(best);
  for (let i = 1; i < candidates.length; i++) {
    const s = score(candidates[i]);
    if (s < bestScore) {
      best = candidates[i];
      bestScore = s;
    }
  }
  return best;
}

/**
 * Finds the clearest Sentinel-2 L2A scene inside a date range that has the
 * optical bands (B02, B03, B04, B08) needed for true color and index change.
 */
export async function findSentinel2Scene(
  bbox: StudyAreaBoundingBox,
  start: string,
  end: string,
  maxCloudPercent: number,
): Promise<StacFeature | null> {
  const bboxArr = [bbox.lonMin, bbox.latMin, bbox.lonMax, bbox.latMax];
  const datetime = `${start}T00:00:00Z/${end}T23:59:59Z`;

  const queries: Array<Record<string, unknown>> = [
    {
      collections: ['sentinel-2-l2a'],
      bbox: bboxArr,
      datetime,
      query: { 'eo:cloud_cover': { lte: maxCloudPercent } },
      sortby: [{ field: 'properties.eo:cloud_cover', direction: 'asc' }],
      limit: 8,
    },
    {
      collections: ['sentinel-2-l2a'],
      bbox: bboxArr,
      datetime,
      sortby: [{ field: 'properties.datetime', direction: 'desc' }],
      limit: 8,
    },
  ];

  for (const body of queries) {
    try {
      const resp = await fetchWithTimeout(
        PC_STAC_URL,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
        STAC_TIMEOUT_MS,
      );
      if (!resp.ok) continue;
      const json = (await resp.json()) as { features?: StacFeature[] };
      const feature = pickBestScene(json.features ?? [], bbox);
      if (feature) return feature;
    } catch (err) {
      console.warn('[ChangeDetection] STAC search failed:', (err as Error).message);
    }
  }
  return null;
}

/** Decodes a grayscale band preview PNG into reflectance values (0–RESCALE_MAX). */
export function decodeBandPng(buf: Buffer, expectedWidth: number, expectedHeight: number): Float32Array {
  const png = PNG.sync.read(buf);
  if (png.width !== expectedWidth || png.height !== expectedHeight) {
    throw new Error(`Unexpected image size ${png.width}x${png.height}, expected ${expectedWidth}x${expectedHeight}`);
  }
  const out = new Float32Array(png.width * png.height);
  for (let i = 0; i < out.length; i++) {
    const p = i * 4;
    const alpha = png.data[p + 3];
    const gray = png.data[p];
    out[i] = alpha === 0 || gray === 0 ? NaN : (gray / 255) * RESCALE_MAX;
  }
  return out;
}

function sceneMeta(feature: StacFeature): SceneMeta {
  const props = feature.properties ?? {};
  const acquiredAt = typeof props.datetime === 'string' ? props.datetime : '';
  const cloud = props['eo:cloud_cover'];
  const platformRaw = typeof props.platform === 'string' && props.platform
    ? props.platform.replace(/^sentinel-(\d+[a-z]?)$/i, (_m, id: string) => `Sentinel-${id.toUpperCase()}`)
    : 'Sentinel-2';
  return {
    sceneId: feature.id ?? 'unknown',
    date: acquiredAt ? acquiredAt.slice(0, 10) : '',
    acquiredAt,
    cloudCoverPercent: typeof cloud === 'number' && Number.isFinite(cloud) ? Math.round(cloud * 100) / 100 : null,
    platform: platformRaw,
  };
}

async function loadSceneBands(
  feature: StacFeature,
  bbox: StudyAreaBoundingBox,
  width: number,
  height: number,
): Promise<SceneBands> {
  const itemId = feature.id ?? '';
  const [redPng, greenPng, bluePng, nirPng] = await Promise.all([
    fetchPreview(itemId, bbox, width, height, `assets=B04&rescale=0,${RESCALE_MAX}&colormap_name=gray`, 'red band (B04)'),
    fetchPreview(itemId, bbox, width, height, `assets=B03&rescale=0,${RESCALE_MAX}&colormap_name=gray`, 'green band (B03)'),
    fetchPreview(itemId, bbox, width, height, `assets=B02&rescale=0,${RESCALE_MAX}&colormap_name=gray`, 'blue band (B02)'),
    fetchPreview(itemId, bbox, width, height, `assets=B08&rescale=0,${RESCALE_MAX}&colormap_name=gray`, 'near-infrared band (B08)'),
  ]);
  return {
    red: decodeBandPng(redPng, width, height),
    green: decodeBandPng(greenPng, width, height),
    blue: decodeBandPng(bluePng, width, height),
    nir: decodeBandPng(nirPng, width, height),
  };
}

async function loadTrueColor(
  feature: StacFeature,
  bbox: StudyAreaBoundingBox,
  width: number,
  height: number,
): Promise<string> {
  const png = await fetchPreview(
    feature.id ?? '',
    bbox,
    width,
    height,
    'assets=B04&assets=B03&assets=B02&rescale=0,3200&rescale=0,3200&rescale=0,3200',
    'true-color image',
  );
  return toDataUrl(png);
}

function validReflectance(v: number): boolean {
  return Number.isFinite(v) && v > 0 && v <= RESCALE_MAX + 500;
}

function ndviOf(red: number, nir: number): number | null {
  if (!validReflectance(red) || !validReflectance(nir)) return null;
  const denom = nir + red;
  if (denom <= 0) return null;
  return (nir - red) / denom;
}

function ndwiOf(green: number, nir: number): number | null {
  if (!validReflectance(green) || !validReflectance(nir)) return null;
  const denom = green + nir;
  if (denom <= 0) return null;
  return (green - nir) / denom;
}

export interface ChangeClassification {
  metrics: ChangeMetrics;
  diffRgb: Uint8Array;
}

/**
 * Compares two aligned Sentinel-2 band grids pixel by pixel.
 * Input values are reflectance scaled to 0–6000 (from 8-bit band previews).
 * Pure function: no network, so it is unit tested directly.
 */
export function classifyChange(
  before: SceneBands,
  after: SceneBands,
  width: number,
  height: number,
  areaKm2: number,
): ChangeClassification {
  const total = width * height;
  const diffRgb = new Uint8Array(total * 3);
  const counts = { loss: 0, gain: 0, newWater: 0, waterLoss: 0, stable: 0, invalid: 0 };
  let ndviBeforeSum = 0;
  let ndviAfterSum = 0;
  let ndwiBeforeSum = 0;
  let ndwiAfterSum = 0;
  let ndviCount = 0;
  let ndwiCount = 0;

  for (let i = 0; i < total; i++) {
    const ndviB = ndviOf(before.red[i], before.nir[i]);
    const ndviA = ndviOf(after.red[i], after.nir[i]);
    const ndwiB = ndwiOf(before.green[i], before.nir[i]);
    const ndwiA = ndwiOf(after.green[i], after.nir[i]);

    if (ndviB === null || ndviA === null) {
      counts.invalid++;
      diffRgb[i * 3] = 20;
      diffRgb[i * 3 + 1] = 24;
      diffRgb[i * 3 + 2] = 32;
      continue;
    }

    ndviBeforeSum += ndviB;
    ndviAfterSum += ndviA;
    ndviCount++;
    if (ndwiB !== null && ndwiA !== null) {
      ndwiBeforeSum += ndwiB;
      ndwiAfterSum += ndwiA;
      ndwiCount++;
    }

    const delta = ndviA - ndviB;
    const waterGained = ndwiA !== null && ndwiB !== null && ndwiA > 0 && ndwiB <= 0;
    const waterLost = ndwiA !== null && ndwiB !== null && ndwiA <= 0 && ndwiB > 0;

    let r: number;
    let g: number;
    let b: number;
    if (waterGained) {
      counts.newWater++;
      r = 59; g = 130; b = 246;
    } else if (waterLost) {
      counts.waterLoss++;
      r = 245; g = 158; b = 11;
    } else if (delta <= -CHANGE_NDVI_THRESHOLD) {
      counts.loss++;
      r = 239; g = 68; b = 68;
    } else if (delta >= CHANGE_NDVI_THRESHOLD) {
      counts.gain++;
      r = 34; g = 197; b = 94;
    } else {
      counts.stable++;
      // Dim true-color backdrop for unchanged land.
      const baseR = validReflectance(after.red[i]) ? after.red[i] / RESCALE_MAX : 0;
      const baseG = validReflectance(after.green[i]) ? after.green[i] / RESCALE_MAX : 0;
      const baseB = validReflectance(after.blue[i]) ? after.blue[i] / RESCALE_MAX : 0;
      const lum = (baseR + baseG + baseB) / 3;
      r = Math.round(40 + lum * 120);
      g = Math.round(44 + lum * 120);
      b = Math.round(52 + lum * 120);
    }
    diffRgb[i * 3] = r;
    diffRgb[i * 3 + 1] = g;
    diffRgb[i * 3 + 2] = b;
  }

  const valid = ndviCount;
  const validFraction = total > 0 ? valid / total : 0;
  const pct = (n: number) => (total > 0 ? (n / total) * 100 : 0);
  const changedPixels = counts.loss + counts.gain + counts.newWater + counts.waterLoss;
  const round = (v: number, digits: number) => {
    const f = 10 ** digits;
    return Math.round(v * f) / f;
  };

  return {
    metrics: {
      areaKm2: round(areaKm2, 2),
      gridWidth: width,
      gridHeight: height,
      validPixelPercent: round(validFraction * 100, 1),
      ndviBefore: valid ? round(ndviBeforeSum / valid, 4) : null,
      ndviAfter: valid ? round(ndviAfterSum / valid, 4) : null,
      deltaNdvi: valid ? round((ndviAfterSum - ndviBeforeSum) / valid, 4) : null,
      ndwiBefore: ndwiCount ? round(ndwiBeforeSum / ndwiCount, 4) : null,
      ndwiAfter: ndwiCount ? round(ndwiAfterSum / ndwiCount, 4) : null,
      ndviLossPercent: round(pct(counts.loss), 2),
      ndviGainPercent: round(pct(counts.gain), 2),
      newWaterPercent: round(pct(counts.newWater), 2),
      waterLossPercent: round(pct(counts.waterLoss), 2),
      changedAreaKm2: round(total > 0 ? (changedPixels / total) * areaKm2 : 0, 2),
      thresholdNdvi: CHANGE_NDVI_THRESHOLD,
      counts,
    },
    diffRgb,
  };
}

function cacheKey(input: ChangeCompareInput): string {
  const b = input.bbox;
  return [
    b.latMin.toFixed(5), b.latMax.toFixed(5), b.lonMin.toFixed(5), b.lonMax.toFixed(5),
    input.beforeStart, input.beforeEnd, input.afterStart, input.afterEnd,
    input.maxCloudPercent ?? 40,
  ].join('|');
}

/**
 * Compares two Sentinel-2 L2A scenes over one study area:
 * finds the clearest scene in each date range, requests only study-area crops
 * from the Planetary Computer image service, and returns true-color images,
 * a change map, and measured index changes.
 */
export async function runChangeComparison(input: ChangeCompareInput): Promise<ChangeCompareResult> {
  validateChangeInput(input);
  const maxCloud = typeof input.maxCloudPercent === 'number' && Number.isFinite(input.maxCloudPercent)
    ? Math.min(100, Math.max(0, input.maxCloudPercent))
    : 40;
  const key = cacheKey(input);
  const cached = resultCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.result;

  const { bbox } = input;
  const [beforeFeature, afterFeature] = await Promise.all([
    findSentinel2Scene(bbox, input.beforeStart, input.beforeEnd, maxCloud),
    findSentinel2Scene(bbox, input.afterStart, input.afterEnd, maxCloud),
  ]);

  if (!beforeFeature && !afterFeature) {
    throw new ChangeCompareError('No Sentinel-2 scenes found for either date range. Try wider date ranges or another area.', 404);
  }
  if (!beforeFeature) {
    throw new ChangeCompareError('No Sentinel-2 scene found for the before date range. Try a wider before date range or another area.', 404);
  }
  if (!afterFeature) {
    throw new ChangeCompareError('No Sentinel-2 scene found for the after date range. Try a wider after date range or another area.', 404);
  }

  const areaKm2 = bboxAreaKm2(bbox);
  const midLat = (bbox.latMin + bbox.latMax) / 2;
  const lonKm = haversineKm(midLat, bbox.lonMin, midLat, bbox.lonMax);
  const latKm = haversineKm(bbox.latMin, (bbox.lonMin + bbox.lonMax) / 2, bbox.latMax, (bbox.lonMin + bbox.lonMax) / 2);
  const aspect = latKm > 0 ? lonKm / latKm : 1;
  const gridWidth = aspect >= 1 ? GRID_MAX_DIM : Math.max(16, Math.round(GRID_MAX_DIM * aspect));
  const gridHeight = aspect >= 1 ? Math.max(16, Math.round(GRID_MAX_DIM / aspect)) : GRID_MAX_DIM;

  let beforeBands: SceneBands;
  let afterBands: SceneBands;
  let beforeImage: string;
  let afterImage: string;
  try {
    [beforeBands, afterBands, beforeImage, afterImage] = await Promise.all([
      loadSceneBands(beforeFeature, bbox, gridWidth, gridHeight),
      loadSceneBands(afterFeature, bbox, gridWidth, gridHeight),
      loadTrueColor(beforeFeature, bbox, gridWidth, gridHeight),
      loadTrueColor(afterFeature, bbox, gridWidth, gridHeight),
    ]);
  } catch (err) {
    console.warn('[ChangeDetection] image service failed:', (err as Error).message);
    throw new ChangeCompareError(
      `The satellite image service could not return this area right now (${err instanceof Error ? err.message : String(err)}). Try again in a minute, or use a smaller area.`,
      502,
    );
  }

  const { metrics, diffRgb } = classifyChange(beforeBands, afterBands, gridWidth, gridHeight, areaKm2);
  if (metrics.validPixelPercent === 0) {
    throw new ChangeCompareError('Satellite image data could not be read for this area. Try a smaller area or another location.', 502);
  }

  const diffPng = encodeRgbPng(gridWidth, gridHeight, diffRgb);
  const before = sceneMeta(beforeFeature);
  const after = sceneMeta(afterFeature);
  const notes: string[] = [];
  if (metrics.validPixelPercent < 90) {
    notes.push(`Only ${metrics.validPixelPercent}% of the area has usable data in both scenes. The rest is masked, cloud, or outside the image.`);
  }
  if (before.cloudCoverPercent !== null && before.cloudCoverPercent > 20) {
    notes.push(`The before scene has ${before.cloudCoverPercent}% cloud cover. Clouds can look like change.`);
  }
  if (after.cloudCoverPercent !== null && after.cloudCoverPercent > 20) {
    notes.push(`The after scene has ${after.cloudCoverPercent}% cloud cover. Clouds can look like change.`);
  }
  notes.push('Clouds are not masked in this card. Check the true-color images before you trust a red or blue patch.');
  notes.push('Index change uses 8-bit band previews. Treat this card as a screening view, not survey-grade measurement.');
  notes.push('Each date range uses its clearest Sentinel-2 scene in the area.');

  const result: ChangeCompareResult = {
    bbox,
    before,
    after,
    metrics,
    images: {
      before: beforeImage,
      after: afterImage,
      diff: toDataUrl(diffPng),
    },
    legend: [
      { key: 'loss', label: `NDVI drop ≥ ${CHANGE_NDVI_THRESHOLD}`, color: '#ef4444' },
      { key: 'gain', label: `NDVI rise ≥ ${CHANGE_NDVI_THRESHOLD}`, color: '#22c55e' },
      { key: 'newWater', label: 'New water (NDWI > 0)', color: '#3b82f6' },
      { key: 'waterLoss', label: 'Water lost (NDWI ≤ 0)', color: '#f59e0b' },
    ],
    notes,
    computedAt: Date.now(),
  };

  if (resultCache.size >= CACHE_MAX_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of resultCache) {
      if (v.expiresAt <= now) resultCache.delete(k);
    }
    if (resultCache.size >= CACHE_MAX_ENTRIES) {
      const oldest = resultCache.keys().next().value;
      if (oldest !== undefined) resultCache.delete(oldest);
    }
  }
  resultCache.set(key, { result, expiresAt: Date.now() + CACHE_TTL_MS });
  return result;
}
