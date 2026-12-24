import type {
  StudyAreaBoundingBox,
  LiveSensorAcquisition,
  ScanOptions,
  CadastralHeritageSite,
} from './types';
import {
  computeHornSlope,
  computeSLRM,
} from './rasterMath';
import { readCogWindow, type WindowedRasterResult } from './cogStreamer';
import { queryHeritageGazetteer } from './gazetteer';
import { calculateHaversineDistanceMeters } from './archaeologyEngine';

const FETCH_TIMEOUT_MS = 8000;

/**
 * Normalizes raw STAC platform identifiers into canonical display casing
 * (e.g. "sentinel-1c" -> "Sentinel-1C", "sentinel-2b" -> "Sentinel-2B").
 */
export function normalizePlatformName(raw: string | undefined, fallback: string): string {
  if (!raw || typeof raw !== 'string') return fallback;
  return raw
    .trim()
    .replace(/^sentinel-(\d+[a-z]?)$/i, (_, id: string) => `Sentinel-${id.toUpperCase()}`)
    .replace(/^LANDSAT[-_]?(\d+)$/i, (_, id: string) => `Landsat-${id}`);
}

/**
 * Official ESA WorldCover v200 (10m) class code -> UN-FAO LCCS label mapping.
 */
export const ESA_WORLDCOVER_LABELS: Record<number, string> = {
  10: 'Tree cover',
  20: 'Shrubland',
  30: 'Grassland',
  40: 'Cropland',
  50: 'Built-up',
  60: 'Bare / sparse vegetation',
  70: 'Snow and ice',
  80: 'Permanent water bodies',
  90: 'Herbaceous wetland',
  95: 'Mangroves',
  100: 'Moss and lichen',
};

export interface AcquiredRasterWindows {
  s2B05?: WindowedRasterResult | null;
  s2B8a?: WindowedRasterResult | null;
  s2B8aIsFallbackB08?: boolean;
  s2B11?: WindowedRasterResult | null;
  s2BaselineB05?: WindowedRasterResult | null;
  s2BaselineB8a?: WindowedRasterResult | null;
  s2BaselineB8aIsFallbackB08?: boolean;
  s1Vh?: WindowedRasterResult | null;
  s1Vv?: WindowedRasterResult | null;
  worldCoverMap?: WindowedRasterResult | null;
}

export interface AcquiredSensorBundle {
  liveSensors: LiveSensorAcquisition;
  rasters: AcquiredRasterWindows;
}

interface Sentinel2InternalAssets {
  b05Href?: string;
  b8aHref?: string;
  b8aIsFallbackB08?: boolean;
  baselineB05Href?: string;
  baselineB8aHref?: string;
  baselineB8aIsFallbackB08?: boolean;
  b11Href?: string;
}

interface Sentinel1InternalAssets {
  vhHref?: string;
  vvHref?: string;
  isCalibratedRtc?: boolean;
}

/**
 * Checks whether a raster's geographic coverage bounds cover the full target bbox
 * within a small tolerance (prevents stretching a single partial DEM tile across the AOI).
 */
export function doesBoundsCoverBbox(
  coverage: StudyAreaBoundingBox | undefined,
  bbox: StudyAreaBoundingBox,
  resX: number = 0,
  resY: number = 0,
): boolean {
  if (!coverage) return false;
  const tolLon = Math.max(Math.abs(resX) * 1.5, (bbox.lonMax - bbox.lonMin) * 0.03);
  const tolLat = Math.max(Math.abs(resY) * 1.5, (bbox.latMax - bbox.latMin) * 0.03);
  return (
    coverage.lonMin <= bbox.lonMin + tolLon &&
    coverage.lonMax >= bbox.lonMax - tolLon &&
    coverage.latMin <= bbox.latMin + tolLat &&
    coverage.latMax >= bbox.latMax - tolLat
  );
}

/**
 * Computes normalized spectral indices from raw TiTiler band statistics without synthetic defaults.
 * Prefers resolution-matched 20m B8A over 10m B08 for both NDRE and NDMI.
 */
export function computeBandIndicesFromStats(
  bStats: Record<string, { mean?: unknown; std?: unknown; valid_pixels?: unknown } | undefined>,
): {
  validPixels: number;
  b4Mean?: number;
  b4Std?: number;
  b5Mean?: number;
  b5Std?: number;
  b8Mean?: number;
  b8Std?: number;
  b8aMean?: number;
  b8aStd?: number;
  b11Mean?: number;
  b11Std?: number;
  computedNdre: number | null;
  computedNdvi: number | null;
  computedNdmi: number | null;
  computedNdbi: number | null;
  ndreFormula?: 'B8A-B05' | 'B08-B05';
} | null {
  const readNum = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;

  const b4Mean = readNum(bStats.B04_b1?.mean);
  const b4Std = readNum(bStats.B04_b1?.std);
  const b5Mean = readNum(bStats.B05_b1?.mean);
  const b5Std = readNum(bStats.B05_b1?.std);
  const b8Mean = readNum(bStats.B08_b1?.mean);
  const b8Std = readNum(bStats.B08_b1?.std);
  const b8aMean = readNum(bStats.B8A_b1?.mean);
  const b8aStd = readNum(bStats.B8A_b1?.std);
  const b11Mean = readNum(bStats.B11_b1?.mean);
  const b11Std = readNum(bStats.B11_b1?.std);
  const validPixels = Math.max(
    readNum(bStats.B04_b1?.valid_pixels) ?? 0,
    readNum(bStats.B05_b1?.valid_pixels) ?? 0,
    readNum(bStats.B08_b1?.valid_pixels) ?? 0,
    readNum(bStats.B8A_b1?.valid_pixels) ?? 0,
    readNum(bStats.B11_b1?.valid_pixels) ?? 0,
  );

  if (validPixels <= 0) return null;

  // Prefer resolution-matched 20m B8A/B05 for NDRE; fall back to B08/B05 only if B8A is missing
  let computedNdre: number | null = null;
  let ndreFormula: 'B8A-B05' | 'B08-B05' | undefined;
  if (b8aMean !== undefined && b5Mean !== undefined && b8aMean + b5Mean > 0) {
    computedNdre = (b8aMean - b5Mean) / (b8aMean + b5Mean);
    ndreFormula = 'B8A-B05';
  } else if (b8Mean !== undefined && b5Mean !== undefined && b8Mean + b5Mean > 0) {
    computedNdre = (b8Mean - b5Mean) / (b8Mean + b5Mean);
    ndreFormula = 'B08-B05';
  }

  const computedNdvi =
    b8Mean !== undefined && b4Mean !== undefined && b8Mean + b4Mean > 0
      ? (b8Mean - b4Mean) / (b8Mean + b4Mean)
      : null;
  // Prefer resolution-matched 20m B8A/B11 for NDMI to match per-pixel COG sampling
  const ndmiNir = b8aMean ?? b8Mean;
  const computedNdmi =
    ndmiNir !== undefined && b11Mean !== undefined && ndmiNir + b11Mean > 0
      ? (ndmiNir - b11Mean) / (ndmiNir + b11Mean)
      : null;
  const computedNdbi =
    b11Mean !== undefined && b8Mean !== undefined && b11Mean + b8Mean > 0
      ? (b11Mean - b8Mean) / (b11Mean + b8Mean)
      : null;

  return {
    validPixels,
    b4Mean,
    b4Std,
    b5Mean,
    b5Std,
    b8Mean,
    b8Std,
    b8aMean,
    b8aStd,
    b11Mean,
    b11Std,
    computedNdre,
    computedNdvi,
    computedNdmi,
    computedNdbi,
    ndreFormula,
  };
}

async function fetchWithTimeout(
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

// TiTiler band statistics query helper (no synthetic defaults — returns null for absent bands)
async function queryTitilerBandStats(
  itemId: string,
  bbox: StudyAreaBoundingBox,
): Promise<{
  validPixels: number;
  b4Mean?: number;
  b4Std?: number;
  b5Mean?: number;
  b5Std?: number;
  b8Mean?: number;
  b8Std?: number;
  b8aMean?: number;
  b8aStd?: number;
  b11Mean?: number;
  b11Std?: number;
  computedNdre: number | null;
  computedNdvi: number | null;
  computedNdmi: number | null;
  computedNdbi: number | null;
  ndreFormula?: 'B8A-B05' | 'B08-B05';
} | null> {
  try {
    const statsPayload = {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'Polygon',
          coordinates: [[
            [bbox.lonMin, bbox.latMin],
            [bbox.lonMax, bbox.latMin],
            [bbox.lonMax, bbox.latMax],
            [bbox.lonMin, bbox.latMax],
            [bbox.lonMin, bbox.latMin],
          ]],
        },
      }],
    };

    const statsUrl = `https://planetarycomputer.microsoft.com/api/data/v1/item/statistics?collection=sentinel-2-l2a&item=${itemId}&assets=B04&assets=B05&assets=B08&assets=B8A&assets=B11`;
    let statsResp: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        statsResp = await fetchWithTimeout(
          statsUrl,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(statsPayload),
          },
          15000,
        );
        if (statsResp.ok || statsResp.status < 500) break;
      } catch (err) {
        if (attempt === 1) throw err;
      }
    }

    if (!statsResp || !statsResp.ok) return null;
    const statsData = await statsResp.json();
    const bStats = statsData.features?.[0]?.properties?.statistics;
    if (!bStats) return null;

    return computeBandIndicesFromStats(bStats);
  } catch (err) {
    console.warn('[Archaeology-DataAcq] TiTiler live statistics query skipped/timed out:', (err as Error).message);
    return null;
  }
}

function buildPixelStatistics(stats: NonNullable<Awaited<ReturnType<typeof queryTitilerBandStats>>>) {
  return {
    validPixelsAnalyzed: stats.validPixels,
    b04RedMean: stats.b4Mean !== undefined ? parseFloat(stats.b4Mean.toFixed(1)) : 0,
    b04RedStdDev: stats.b4Std !== undefined ? parseFloat(stats.b4Std.toFixed(1)) : 0,
    b05RedEdgeMean: stats.b5Mean !== undefined ? parseFloat(stats.b5Mean.toFixed(1)) : 0,
    b05RedEdgeStdDev: stats.b5Std !== undefined ? parseFloat(stats.b5Std.toFixed(1)) : 0,
    b08NirMean: stats.b8Mean !== undefined ? parseFloat(stats.b8Mean.toFixed(1)) : undefined,
    b08NirStdDev: stats.b8Std !== undefined ? parseFloat(stats.b8Std.toFixed(1)) : undefined,
    b8aNirMean: stats.b8aMean !== undefined ? parseFloat(stats.b8aMean.toFixed(1)) : undefined,
    b8aNirStdDev: stats.b8aStd !== undefined ? parseFloat(stats.b8aStd.toFixed(1)) : undefined,
    b11SwirMean: stats.b11Mean !== undefined ? parseFloat(stats.b11Mean.toFixed(1)) : undefined,
    b11SwirStdDev: stats.b11Std !== undefined ? parseFloat(stats.b11Std.toFixed(1)) : undefined,
    computedNdre: stats.computedNdre !== null ? parseFloat(stats.computedNdre.toFixed(4)) : null,
    computedNdvi: stats.computedNdvi !== null ? parseFloat(stats.computedNdvi.toFixed(4)) : null,
    computedNdmi: stats.computedNdmi !== null ? parseFloat(stats.computedNdmi.toFixed(4)) : null,
    computedNdbi: stats.computedNdbi !== null ? parseFloat(stats.computedNdbi.toFixed(4)) : null,
    ndreFormula: stats.ndreFormula,
  };
}

/**
 * Internal Sentinel-2 fetcher that also exposes asset HREFs for windowed COG sampling.
 */
async function fetchLiveSentinel2Internal(
  bbox: StudyAreaBoundingBox,
  options?: ScanOptions,
): Promise<{ data: LiveSensorAcquisition['sentinel2']; assets: Sentinel2InternalAssets }> {
  const maxCloud = options?.maxCloudCoverPercent ?? 5; // Default strictly to <= 5% cloud cover!

  try {
    // 1. Dual-Date Multi-Temporal Mode (Comparing peak moisture stress vs spring baseline)
    if (options?.seasonWindow === 'multi_temporal_diff') {
      const isNorthern = bbox.latMin >= 0;
      const stressRange = isNorthern
        ? '2024-06-01T00:00:00Z/2024-08-31T23:59:59Z'
        : '2024-01-01T00:00:00Z/2024-03-31T23:59:59Z';
      const baselineRange = isNorthern
        ? '2024-03-01T00:00:00Z/2024-05-31T23:59:59Z'
        : '2024-09-01T00:00:00Z/2024-11-30T23:59:59Z';

      const [respStress, respBaseline] = await Promise.all([
        fetchWithTimeout('https://planetarycomputer.microsoft.com/api/stac/v1/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            collections: ['sentinel-2-l2a'],
            bbox: [bbox.lonMin, bbox.latMin, bbox.lonMax, bbox.latMax],
            datetime: stressRange,
            query: { 'eo:cloud_cover': { lte: Math.max(15, maxCloud * 2) } },
            sortby: [{ field: 'properties.eo:cloud_cover', direction: 'asc' }],
            limit: 1,
          }),
        }, 5000),
        fetchWithTimeout('https://planetarycomputer.microsoft.com/api/stac/v1/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            collections: ['sentinel-2-l2a'],
            bbox: [bbox.lonMin, bbox.latMin, bbox.lonMax, bbox.latMax],
            datetime: baselineRange,
            query: { 'eo:cloud_cover': { lte: Math.max(15, maxCloud * 2) } },
            sortby: [{ field: 'properties.eo:cloud_cover', direction: 'asc' }],
            limit: 1,
          }),
        }, 5000),
      ]);

      const dataStress = respStress.ok ? await respStress.json() : null;
      const dataBaseline = respBaseline.ok ? await respBaseline.json() : null;
      const featStress = dataStress?.features?.[0];
      const featBaseline = dataBaseline?.features?.[0];

      if (featStress && featBaseline) {
        const [statsStress, statsBaseline] = await Promise.all([
          queryTitilerBandStats(featStress.id, bbox),
          queryTitilerBandStats(featBaseline.id, bbox),
        ]);

        const cloudCover = typeof featStress.properties?.['eo:cloud_cover'] === 'number'
          ? parseFloat(featStress.properties['eo:cloud_cover'].toFixed(2))
          : 0;

        // Only populate multiTemporal when BOTH scenes yielded genuine measured NDRE statistics
        let multiTemporal: NonNullable<LiveSensorAcquisition['sentinel2']>['multiTemporal'];
        if (
          statsStress?.computedNdre !== null &&
          statsStress?.computedNdre !== undefined &&
          statsBaseline?.computedNdre !== null &&
          statsBaseline?.computedNdre !== undefined
        ) {
          const stressDate = (featStress.properties?.datetime || '').split('T')[0];
          const baselineDate = (featBaseline.properties?.datetime || '').split('T')[0];
          const daysSeparation = Math.max(1, Math.round(Math.abs(Date.parse(stressDate) - Date.parse(baselineDate)) / 86400000));
          const sNdre = statsStress.computedNdre;
          const bNdre = statsBaseline.computedNdre;
          const deltaNdre = parseFloat(Math.abs(bNdre - sNdre).toFixed(4));
          const deltaNdvi =
            statsBaseline.computedNdvi !== null && statsStress.computedNdvi !== null
              ? parseFloat(Math.abs(statsBaseline.computedNdvi - statsStress.computedNdvi).toFixed(4))
              : 0;
          const deltaNdmi =
            statsBaseline.computedNdmi !== null && statsStress.computedNdmi !== null
              ? parseFloat(Math.abs(statsBaseline.computedNdmi - statsStress.computedNdmi).toFixed(4))
              : 0;
          const contrastAmp = parseFloat((1.0 + deltaNdre * 5.0).toFixed(2));

          multiTemporal = {
            isMultiTemporal: true,
            stressDate,
            baselineDate,
            daysSeparation,
            stressSceneId: featStress.id,
            baselineSceneId: featBaseline.id,
            stressNdre: parseFloat(sNdre.toFixed(4)),
            baselineNdre: parseFloat(bNdre.toFixed(4)),
            deltaNdre,
            deltaNdvi,
            deltaNdmi,
            contrastAmplificationRatio: contrastAmp,
          };
        }

        return {
          data: {
            sceneId: featStress.id,
            acquisitionDate: featStress.properties?.datetime || new Date().toISOString(),
            cloudCoverPercent: cloudCover,
            platform: normalizePlatformName(featStress.properties?.platform, 'Sentinel-2'),
            bandsProcessed: ['B02 (Blue)', 'B04 (Red)', 'B05 (RedEdge 20m)', 'B08 (NIR 10m)', 'B8A (NIR 20m)', 'B11 (SWIR 20m)'],
            pixelStatistics: statsStress ? buildPixelStatistics(statsStress) : undefined,
            multiTemporal,
          },
          assets: {
            b05Href: featStress.assets?.B05?.href,
            b8aHref: featStress.assets?.B8A?.href || featStress.assets?.B08?.href,
            b8aIsFallbackB08: !featStress.assets?.B8A?.href && Boolean(featStress.assets?.B08?.href),
            b11Href: featStress.assets?.B11?.href,
            baselineB05Href: featBaseline.assets?.B05?.href,
            baselineB8aHref: featBaseline.assets?.B8A?.href || featBaseline.assets?.B08?.href,
            baselineB8aIsFallbackB08: !featBaseline.assets?.B8A?.href && Boolean(featBaseline.assets?.B08?.href),
          },
        };
      }
    }

    // 2. Standard Single-Scene STAC Search (respecting cloud and optional dry_season date filter)
    const payload: Record<string, unknown> = {
      collections: ['sentinel-2-l2a'],
      bbox: [bbox.lonMin, bbox.latMin, bbox.lonMax, bbox.latMax],
      query: {
        'eo:cloud_cover': { lte: maxCloud },
      },
      sortby: [
        { field: 'properties.datetime', direction: 'desc' },
      ],
      limit: 1,
    };

    if (options?.seasonWindow === 'dry_season') {
      const isNorthern = bbox.latMin >= 0;
      payload.datetime = isNorthern
        ? '2024-06-01T00:00:00Z/2024-08-31T23:59:59Z'
        : '2024-01-01T00:00:00Z/2024-03-31T23:59:59Z';
    } else if (options?.startDate && options?.endDate) {
      payload.datetime = `${options.startDate}/${options.endDate}`;
    }

    let resp = await fetchWithTimeout(
      'https://planetarycomputer.microsoft.com/api/stac/v1/search',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
    );

    let data = resp.ok ? await resp.json() : null;
    let feature = data?.features?.[0];

    // If no scene under strict cloud threshold (e.g. <= 5%), search archive for the lowest cloud cover scene available
    if (!feature) {
      const fallbackPayload: Record<string, unknown> = {
        collections: ['sentinel-2-l2a'],
        bbox: [bbox.lonMin, bbox.latMin, bbox.lonMax, bbox.latMax],
        sortby: [
          { field: 'properties.eo:cloud_cover', direction: 'asc' },
        ],
        limit: 1,
      };

      if (options?.startDate && options?.endDate) {
        fallbackPayload.datetime = `${options.startDate}/${options.endDate}`;
      }

      resp = await fetchWithTimeout(
        'https://planetarycomputer.microsoft.com/api/stac/v1/search',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(fallbackPayload),
        },
      );

      data = resp.ok ? await resp.json() : null;
      feature = data?.features?.[0];
    }

    if (!feature) return { data: null, assets: {} };

    const props = feature.properties || {};
    const cloudCover = typeof props['eo:cloud_cover'] === 'number'
      ? parseFloat(props['eo:cloud_cover'].toFixed(2))
      : 0;

    // 3. Query TiTiler Server-Side Statistics on Cloud-Optimized GeoTIFFs (COGs)
    const stats = await queryTitilerBandStats(feature.id, bbox);

    return {
      data: {
        sceneId: feature.id || 'S2_SCENE',
        acquisitionDate: props.datetime || new Date().toISOString(),
        cloudCoverPercent: cloudCover,
        platform: normalizePlatformName(props.platform, 'Sentinel-2'),
        bandsProcessed: ['B02 (Blue)', 'B04 (Red)', 'B05 (RedEdge 20m)', 'B08 (NIR 10m)', 'B8A (NIR 20m)', 'B11 (SWIR 20m)'],
        pixelStatistics: stats ? buildPixelStatistics(stats) : undefined,
      },
      assets: {
        b05Href: feature.assets?.B05?.href,
        b8aHref: feature.assets?.B8A?.href || feature.assets?.B08?.href,
        b8aIsFallbackB08: !feature.assets?.B8A?.href && Boolean(feature.assets?.B08?.href),
        b11Href: feature.assets?.B11?.href,
      },
    };
  } catch (err) {
    console.warn('[Archaeology-DataAcq] Sentinel-2 fetch failed:', (err as Error).message);
    return { data: null, assets: {} };
  }
}

/**
 * Queries the Microsoft Planetary Computer STAC API for the clearest
 * Copernicus Sentinel-2 Level-2A multi-spectral optical scene overlapping the bounding box.
 */
export async function fetchLiveSentinel2(
  bbox: StudyAreaBoundingBox,
  options?: ScanOptions,
): Promise<LiveSensorAcquisition['sentinel2']> {
  const { data } = await fetchLiveSentinel2Internal(bbox, options);
  return data;
}

/**
 * Internal Sentinel-1 fetcher with datetime sortby desc and asset HREFs for windowed COG reads.
 */
async function fetchLiveSentinel1Internal(
  bbox: StudyAreaBoundingBox,
): Promise<{ data: LiveSensorAcquisition['sentinel1']; assets: Sentinel1InternalAssets }> {
  try {
    // Try sentinel-1-rtc first, deterministically preferring latest acquisition
    let resp = await fetchWithTimeout(
      'https://planetarycomputer.microsoft.com/api/stac/v1/search',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          collections: ['sentinel-1-rtc'],
          bbox: [bbox.lonMin, bbox.latMin, bbox.lonMax, bbox.latMax],
          sortby: [{ field: 'properties.datetime', direction: 'desc' }],
          limit: 1,
        }),
      },
    );

    let data = resp.ok ? await resp.json() : null;
    let feature = data?.features?.[0];

    // Fallback to sentinel-1-grd if RTC has no scene for this bbox
    if (!feature) {
      resp = await fetchWithTimeout(
        'https://planetarycomputer.microsoft.com/api/stac/v1/search',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            collections: ['sentinel-1-grd'],
            bbox: [bbox.lonMin, bbox.latMin, bbox.lonMax, bbox.latMax],
            sortby: [{ field: 'properties.datetime', direction: 'desc' }],
            limit: 1,
          }),
        },
      );
      data = resp.ok ? await resp.json() : null;
      feature = data?.features?.[0];
    }

    if (!feature) return { data: null, assets: {} };
    const props = feature.properties || {};
    const polarizations = Array.isArray(props['sar:polarizations'])
      ? props['sar:polarizations']
      : ['VV', 'VH'];

    const rawCollection = feature.collection || (typeof feature.id === 'string' && feature.id.includes('_rtc') ? 'sentinel-1-rtc' : 'sentinel-1-grd');
    const collection: 'sentinel-1-rtc' | 'sentinel-1-grd' = rawCollection === 'sentinel-1-rtc' ? 'sentinel-1-rtc' : 'sentinel-1-grd';
    const isCalibratedRtc = collection === 'sentinel-1-rtc';

    let measuredVhMeanDb: number | undefined;
    let measuredVvMeanDb: number | undefined;
    let measuredCrossPolRatioDb: number | undefined;

    // Only convert linear gamma0 backscatter to dB on calibrated sentinel-1-rtc products.
    // sentinel-1-grd on Planetary Computer stores uncalibrated uint16 DN amplitude, not linear power.
    if (isCalibratedRtc) {
      try {
        const statsPayload = {
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            properties: {},
            geometry: {
              type: 'Polygon',
              coordinates: [[
                [bbox.lonMin, bbox.latMin],
                [bbox.lonMax, bbox.latMin],
                [bbox.lonMax, bbox.latMax],
                [bbox.lonMin, bbox.latMax],
                [bbox.lonMin, bbox.latMin],
              ]],
            },
          }],
        };

        const statsUrl = `https://planetarycomputer.microsoft.com/api/data/v1/item/statistics?collection=${collection}&item=${feature.id}&assets=vh&assets=vv`;
        const sResp = await fetchWithTimeout(statsUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(statsPayload),
        }, 12000);

        if (sResp.ok) {
          const sJson = await sResp.json();
          const stats = sJson.features?.[0]?.properties?.statistics;
          const vhLinear = stats?.vh_b1?.mean;
          const vvLinear = stats?.vv_b1?.mean;

          if (typeof vhLinear === 'number' && vhLinear > 0) {
            measuredVhMeanDb = parseFloat((10.0 * Math.log10(vhLinear)).toFixed(2));
          }
          if (typeof vvLinear === 'number' && vvLinear > 0) {
            measuredVvMeanDb = parseFloat((10.0 * Math.log10(vvLinear)).toFixed(2));
          }
          if (measuredVhMeanDb !== undefined && measuredVvMeanDb !== undefined) {
            measuredCrossPolRatioDb = parseFloat((measuredVhMeanDb - measuredVvMeanDb).toFixed(2));
          }
        }
      } catch {
        // Non-fatal if TiTiler stats takes too long
      }
    }

    return {
      data: {
        sceneId: feature.id || 'S1_SCENE',
        acquisitionDate: props.datetime || new Date().toISOString(),
        platform: normalizePlatformName(props.platform, 'Sentinel-1'),
        polarizations,
        mode: props['sar:instrument_mode'] || 'IW',
        collection,
        isCalibratedRtc,
        measuredVhMeanDb,
        measuredVvMeanDb,
        measuredCrossPolRatioDb,
      },
      assets: {
        vhHref: isCalibratedRtc ? feature.assets?.vh?.href : undefined,
        vvHref: isCalibratedRtc ? feature.assets?.vv?.href : undefined,
        isCalibratedRtc,
      },
    };
  } catch (err) {
    console.warn('[Archaeology-DataAcq] Sentinel-1 SAR fetch failed:', (err as Error).message);
    return { data: null, assets: {} };
  }
}

/**
 * Queries the Microsoft Planetary Computer STAC API for Copernicus Sentinel-1
 * Radiometrically Terrain Corrected (RTC) or Ground Range Detected (GRD) C-Band SAR radar data.
 */
export async function fetchLiveSentinel1(
  bbox: StudyAreaBoundingBox,
): Promise<LiveSensorAcquisition['sentinel1']> {
  const { data } = await fetchLiveSentinel1Internal(bbox);
  return data;
}

/**
 * Queries native Copernicus DEM GLO-30 (floating-point 30m COG) via Planetary Computer STAC,
 * falling back to Open-Meteo SRTM 30m (10x10 = 100 real samples) and OpenTopoData (3x3).
 * Accurately reports sampling spacing, resolution flag, and nominal vertical uncertainty floor.
 */
export async function fetchLiveDemGrid(
  bbox: StudyAreaBoundingBox,
): Promise<LiveSensorAcquisition['dem']> {
  // 1. Try native-resolution floating-point Copernicus DEM GLO-30 COG first
  try {
    const stacResp = await fetchWithTimeout(
      'https://planetarycomputer.microsoft.com/api/stac/v1/search',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          collections: ['cop-dem-glo-30'],
          bbox: [bbox.lonMin, bbox.latMin, bbox.lonMax, bbox.latMax],
          limit: 1,
        }),
      },
      8000,
    );
    if (stacResp.ok) {
      const stacJson = await stacResp.json();
      const demHref = stacJson?.features?.[0]?.assets?.data?.href;
      if (demHref) {
        const demWin = await readCogWindow(demHref, bbox, undefined, 64);
        const coversFullBbox = Boolean(
          demWin &&
          demWin.crsType === 'geographic' &&
          doesBoundsCoverBbox(demWin.coverageBounds, bbox, demWin.resX, demWin.resY),
        );
        if (demWin && coversFullBbox && demWin.width >= 8 && demWin.height >= 8) {
          const validVals: number[] = [];
          for (let i = 0; i < demWin.data.length; i++) {
            const v = demWin.data[i];
            if (Number.isFinite(v) && (demWin.nodataValue === undefined || v !== demWin.nodataValue)) {
              validVals.push(v);
            }
          }
          if (validVals.length === demWin.data.length) {
            const minElevationM = parseFloat(Math.min(...validVals).toFixed(2));
            const maxElevationM = parseFloat(Math.max(...validVals).toFixed(2));
            const meanElevationM = parseFloat((validVals.reduce((a, b) => a + b, 0) / validVals.length).toFixed(2));
            const variance = validVals.reduce((acc, el) => acc + Math.pow(el - meanElevationM, 2), 0) / validVals.length;
            const elevationStdDevM = parseFloat(Math.sqrt(variance).toFixed(2));
            const cellSpacingM = Math.max(10, demWin.pixelSpacingM);
            const hornSlope = computeHornSlope(demWin.data, demWin.width, demWin.height, cellSpacingM);
            const meanSlope = parseFloat((Array.from(hornSlope).reduce((a, b) => a + b, 0) / hornSlope.length).toFixed(1));
            const slrm = computeSLRM(demWin.data, demWin.width, demWin.height, 4);

            return {
              dataset: 'Copernicus DEM GLO-30 (30m Floating-Point COG)',
              minElevationM,
              maxElevationM,
              meanElevationM,
              slopeDegrees: isNaN(meanSlope) ? 0 : Math.min(85, meanSlope),
              elevationStdDevM,
              pointsSampled: validVals.length,
              elevationGrid: Array.from(demWin.data),
              gridRows: demWin.height,
              gridCols: demWin.width,
              slrmGrid: Array.from(slrm),
              cellSpacingM: parseFloat(cellSpacingM.toFixed(1)),
              verticalUncertaintyM: 2.0, // Typical GLO-30 RMSE (nominal absolute < 4 m LE90)
              isNativeResolution: true,
              coverageBounds: demWin.coverageBounds,
            };
          }
        }
      }
    }
  } catch (err) {
    console.warn('[Archaeology-DataAcq] Copernicus GLO-30 COG skipped, falling back to SRTM API:', (err as Error).message);
  }

  // 2. Fallback: Open-Meteo SRTM 30m multi-point API (10x10 = 100 real integer-meter points)
  const gridRows = 10;
  const gridCols = 10;
  const points: Array<[number, number]> = [];

  const latStep = (bbox.latMax - bbox.latMin) / Math.max(1, gridRows - 1);
  const lonStep = (bbox.lonMax - bbox.lonMin) / Math.max(1, gridCols - 1);

  for (let r = 0; r < gridRows; r++) {
    for (let c = 0; c < gridCols; c++) {
      points.push([bbox.latMin + r * latStep, bbox.lonMin + c * lonStep]);
    }
  }

  let elevations: number[] = [];
  let usedCoarse3x3 = false;

  try {
    const lats = points.map(p => p[0].toFixed(5)).join(',');
    const lons = points.map(p => p[1].toFixed(5)).join(',');
    const omResp = await fetchWithTimeout(
      `https://api.open-meteo.com/v1/elevation?latitude=${lats}&longitude=${lons}`,
      {},
      7500,
    );

    if (omResp.ok) {
      const omJson = await omResp.json();
      if (Array.isArray(omJson.elevation) && omJson.elevation.length >= points.length) {
        elevations = omJson.elevation.map((v: number | null) => (typeof v === 'number' ? v : 0));
      }
    }
  } catch (err) {
    console.warn('[Archaeology-DataAcq] Open-Meteo elevation query failed, trying OpenTopoData fallback:', (err as Error).message);
  }

  // 3. Fallback: OpenTopoData SRTM 30m (3x3 upscaled to 10x10 — mark higher uncertainty!)
  if (elevations.length < points.length) {
    try {
      const locString = points.slice(0, 9).map(([lat, lon]) => `${lat.toFixed(5)},${lon.toFixed(5)}`).join('|');
      const otdResp = await fetchWithTimeout(
        `https://api.opentopodata.org/v1/srtm30m?locations=${locString}`,
        {},
        4500,
      );
      if (otdResp.ok) {
        const otdJson = await otdResp.json();
        if (Array.isArray(otdJson.results) && otdJson.results.length >= 9) {
          usedCoarse3x3 = true;
          const ninePoints = otdJson.results.map((r: { elevation: number | null }) => r.elevation ?? 0);
          elevations = [];
          for (let r = 0; r < gridRows; r++) {
            const v = (r / (gridRows - 1)) * 2;
            const r0 = Math.min(1, Math.floor(v));
            const r1 = r0 + 1;
            const fr = v - r0;
            for (let c = 0; c < gridCols; c++) {
              const u = (c / (gridCols - 1)) * 2;
              const c0 = Math.min(1, Math.floor(u));
              const c1 = c0 + 1;
              const fc = u - c0;
              const p00 = ninePoints[r0 * 3 + c0];
              const p10 = ninePoints[r0 * 3 + c1];
              const p01 = ninePoints[r1 * 3 + c0];
              const p11 = ninePoints[r1 * 3 + c1];
              const top = p00 * (1 - fc) + p10 * fc;
              const bot = p01 * (1 - fc) + p11 * fc;
              elevations.push(parseFloat((top * (1 - fr) + bot * fr).toFixed(1)));
            }
          }
        }
      }
    } catch (err) {
      console.warn('[Archaeology-DataAcq] OpenTopoData fallback also failed:', (err as Error).message);
    }
  }

  if (elevations.length === 0) return null;

  const minElevationM = Math.min(...elevations);
  const maxElevationM = Math.max(...elevations);
  const meanElevationM = parseFloat((elevations.reduce((a, b) => a + b, 0) / elevations.length).toFixed(1));
  const variance = elevations.reduce((acc, el) => acc + Math.pow(el - meanElevationM, 2), 0) / elevations.length;
  const elevationStdDevM = parseFloat(Math.sqrt(variance).toFixed(2));

  const elevFloat = new Float32Array(elevations);
  const cellSpacingM = Math.max(10, calculateHaversineDistanceMeters(bbox.latMin, bbox.lonMin, bbox.latMin + latStep, bbox.lonMin));
  const hornSlope = computeHornSlope(elevFloat, gridCols, gridRows, cellSpacingM);
  const meanSlope = parseFloat((Array.from(hornSlope).reduce((a, b) => a + b, 0) / hornSlope.length).toFixed(1));
  const slrm = computeSLRM(elevFloat, gridCols, gridRows, 2);

  return {
    dataset: usedCoarse3x3
      ? 'SRTM 30m Coarse 3×3 API Sample (OpenTopoData — 1m integer)'
      : 'SRTM 30m 10×10 API Sample (Open-Meteo — 1m integer)',
    minElevationM,
    maxElevationM,
    meanElevationM,
    slopeDegrees: isNaN(meanSlope) ? 0 : Math.min(85, meanSlope),
    elevationStdDevM,
    pointsSampled: usedCoarse3x3 ? 9 : elevations.length,
    elevationGrid: elevations,
    gridRows,
    gridCols,
    slrmGrid: Array.from(slrm),
    cellSpacingM: parseFloat(cellSpacingM.toFixed(1)),
    verticalUncertaintyM: usedCoarse3x3 ? 4.0 : 2.5,
    isNativeResolution: false,
  };
}

/**
 * ISRIC SoilGrids REST service (rest.isric.org) is permanently deprecated / unreachable.
 * Returning null immediately to eliminate 7.5s connection hangs and ensure authentic telemetry.
 */
export async function fetchLiveSoil(
  _lat: number,
  _lon: number,
): Promise<LiveSensorAcquisition['soil']> {
  return null;
}

function summarizeWorldCoverCounts(
  countsByClass: Map<number, number>,
  dataset: string,
): LiveSensorAcquisition['landCover'] {
  let total = 0;
  let dominantClassCode = -1;
  let dominantCount = -1;

  for (const [code, count] of countsByClass) {
    // Class 0 is nodata in ESA WorldCover; never treat as valid land cover.
    if (code === 0 || !Number.isFinite(count) || count <= 0) continue;
    total += count;
    if (count > dominantCount) {
      dominantCount = count;
      dominantClassCode = code;
    }
  }
  if (total <= 0 || dominantClassCode < 0) return null;

  const classPct: Record<number, number> = {};
  for (const [code, count] of countsByClass) {
    if (code === 0 || !Number.isFinite(count) || count <= 0) continue;
    classPct[code] = parseFloat(((count / total) * 100).toFixed(1));
  }

  const builtUp = classPct[50] || 0;
  const cropland = classPct[40] || 0;
  const tree = classPct[10] || 0;
  const shrubland = classPct[20] || 0;
  const grass = classPct[30] || 0;
  const water = classPct[80] || 0;
  const bare = classPct[60] || 0;
  const wetland = parseFloat(((classPct[90] || 0) + (classPct[95] || 0)).toFixed(1));
  const dominantClassLabel = ESA_WORLDCOVER_LABELS[dominantClassCode] || `Class ${dominantClassCode}`;

  // Urban fabric threshold: Built-up >= 25% OR (Built-up >= 15% AND Cropland < 5%)
  const isUrbanFabric = builtUp >= 25 || (builtUp >= 15 && cropland < 5);

  return {
    dataset,
    builtUpPercent: builtUp,
    croplandPercent: cropland,
    treeCoverPercent: tree,
    shrublandPercent: shrubland,
    grasslandPercent: grass,
    waterPercent: water,
    barePercent: bare,
    wetlandPercent: wetland,
    dominantClassCode,
    dominantClassLabel,
    isUrbanFabric,
  };
}

/**
 * Internal ESA WorldCover 10m fetcher that retrieves both bbox categorical statistics
 * and the windowed 10m `map` COG raster (maxDim=256 so 10m pixels remain native up to ~2.5 km)
 * for per-polygon land-cover masking.
 */
async function fetchLiveLandCoverInternal(
  bbox: StudyAreaBoundingBox,
): Promise<{ data: LiveSensorAcquisition['landCover']; worldCoverMap: WindowedRasterResult | null }> {
  try {
    const searchBody = JSON.stringify({
      collections: ['esa-worldcover'],
      bbox: [bbox.lonMin, bbox.latMin, bbox.lonMax, bbox.latMax],
      limit: 5,
    });
    let rSearch: Response | null = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        rSearch = await fetchWithTimeout(
          'https://planetarycomputer.microsoft.com/api/stac/v1/search',
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: searchBody,
          },
          12000,
        );
        if (rSearch.ok || rSearch.status < 500) break;
      } catch (err) {
        if (attempt === 1) throw err;
      }
    }

    if (!rSearch || !rSearch.ok) return { data: null, worldCoverMap: null };
    const sData = await rSearch.json();
    const features: Array<{
      id?: string;
      bbox?: number[];
      assets?: { map?: { href?: string } };
    }> = Array.isArray(sData.features) ? sData.features : [];
    const coversBbox = (item: { bbox?: number[] }): boolean =>
      Array.isArray(item.bbox) &&
      item.bbox.length >= 4 &&
      item.bbox[0] <= bbox.lonMin &&
      item.bbox[1] <= bbox.latMin &&
      item.bbox[2] >= bbox.lonMax &&
      item.bbox[3] >= bbox.latMax;
    const isV200 = (item: { id?: string }): boolean =>
      typeof item.id === 'string' && item.id.includes('_v200_');

    // Prefer a v200 tile that fully covers the bbox, then any v200 tile, then any covering tile
    const f =
      features.find(item => isV200(item) && coversBbox(item)) ??
      features.find(isV200) ??
      features.find(coversBbox) ??
      features[0];
    if (!f?.id) return { data: null, worldCoverMap: null };

    const dataset = f.id.includes('_v100_')
      ? 'ESA WorldCover 10m Global v100'
      : 'ESA WorldCover 10m Global v200';
    const mapHref = f.assets?.map?.href;

    const payload = {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: {},
        geometry: {
          type: 'Polygon',
          coordinates: [[
            [bbox.lonMin, bbox.latMin],
            [bbox.lonMax, bbox.latMin],
            [bbox.lonMax, bbox.latMax],
            [bbox.lonMin, bbox.latMax],
            [bbox.lonMin, bbox.latMin],
          ]],
        },
      }],
    };

    const statsPromise = fetchWithTimeout(
      `https://planetarycomputer.microsoft.com/api/data/v1/item/statistics?collection=esa-worldcover&item=${f.id}&assets=map&categorical=true`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      },
      12000,
    )
      .then(async rStats => {
        if (!rStats.ok) return null;
        const statsData = await rStats.json();
        const stats = statsData?.features?.[0]?.properties?.statistics?.map_b1;
        if (!stats?.histogram) return null;
        const counts: number[] = Array.isArray(stats.histogram[0]) ? stats.histogram[0] : [];
        const classes: number[] = Array.isArray(stats.histogram[1]) ? stats.histogram[1] : [];
        const map = new Map<number, number>();
        for (let i = 0; i < Math.min(counts.length, classes.length); i++) {
          const code = Number(classes[i]);
          const count = Number(counts[i]);
          if (Number.isFinite(code) && Number.isFinite(count)) {
            map.set(code, (map.get(code) ?? 0) + count);
          }
        }
        return summarizeWorldCoverCounts(map, dataset);
      })
      .catch(() => null);

    // Nearest-neighbor keeps discrete uint8 UN-FAO LCCS class codes intact even if bbox exceeds 2.56 km.
    const cogPromise = mapHref
      ? readCogWindow(mapHref, bbox, undefined, 256, {
          resampleMethod: 'nearest',
          fallbackNoData: 0,
        })
      : Promise.resolve(null);

    const [statsSummary, rawMap] = await Promise.all([statsPromise, cogPromise]);
    const worldCoverMap =
      rawMap && rawMap.crsType === 'geographic'
        ? { ...rawMap, nodataValue: rawMap.nodataValue ?? 0 }
        : null;

    let data = statsSummary;
    if (!data && worldCoverMap) {
      const counts = new Map<number, number>();
      const nodata = worldCoverMap.nodataValue ?? 0;
      for (let i = 0; i < worldCoverMap.data.length; i++) {
        const val = worldCoverMap.data[i];
        if (!Number.isFinite(val) || val === nodata || val === 0) continue;
        counts.set(val, (counts.get(val) ?? 0) + 1);
      }
      data = summarizeWorldCoverCounts(counts, dataset);
    }

    return { data, worldCoverMap };
  } catch (err) {
    console.warn('[Archaeology-DataAcq] ESA WorldCover fetch failed:', (err as Error).message);
    return { data: null, worldCoverMap: null };
  }
}

/**
 * Queries the Microsoft Planetary Computer STAC API for ESA WorldCover 10m global land cover.
 * Determines built-up urban fabric, cropland, water body, and vegetation proportions.
 */
export async function fetchLiveLandCover(
  bbox: StudyAreaBoundingBox,
): Promise<LiveSensorAcquisition['landCover']> {
  const { data } = await fetchLiveLandCoverInternal(bbox);
  return data;
}

/**
 * Acquires live multi-modal remote sensing telemetry AND windowed COG rasters
 * for genuine per-polygon sampling (keeps large Float32Array rasters out of JSON responses).
 */
export async function acquireLiveSensoryTelemetryWithRasters(
  bbox: StudyAreaBoundingBox,
  options?: ScanOptions,
): Promise<AcquiredSensorBundle> {
  const centerLat = (bbox.latMin + bbox.latMax) / 2;
  const centerLon = (bbox.lonMin + bbox.lonMax) / 2;

  // Stream each sensor's compact COG sub-windows immediately when its STAC search resolves
  // instead of blocking behind unrelated sensors (DEM, WorldCover, etc.)
  const s2Pipeline = fetchLiveSentinel2Internal(bbox, options).then(async s2Res => {
    const [s2B05, s2B8a, s2B11, s2BaselineB05, s2BaselineB8a] = await Promise.all([
      s2Res.assets.b05Href ? readCogWindow(s2Res.assets.b05Href, bbox, undefined, 64) : Promise.resolve(null),
      s2Res.assets.b8aHref ? readCogWindow(s2Res.assets.b8aHref, bbox, undefined, 64) : Promise.resolve(null),
      s2Res.assets.b11Href ? readCogWindow(s2Res.assets.b11Href, bbox, undefined, 64) : Promise.resolve(null),
      s2Res.assets.baselineB05Href ? readCogWindow(s2Res.assets.baselineB05Href, bbox, undefined, 64) : Promise.resolve(null),
      s2Res.assets.baselineB8aHref ? readCogWindow(s2Res.assets.baselineB8aHref, bbox, undefined, 64) : Promise.resolve(null),
    ]);
    return {
      data: s2Res.data,
      s2B05,
      s2B8a,
      s2B8aIsFallbackB08: s2Res.assets.b8aIsFallbackB08,
      s2B11,
      s2BaselineB05,
      s2BaselineB8a,
      s2BaselineB8aIsFallbackB08: s2Res.assets.baselineB8aIsFallbackB08,
    };
  });

  const s1Pipeline = fetchLiveSentinel1Internal(bbox).then(async s1Res => {
    const [s1Vh, s1Vv] = await Promise.all([
      s1Res.assets.vhHref ? readCogWindow(s1Res.assets.vhHref, bbox, undefined, 64) : Promise.resolve(null),
      s1Res.assets.vvHref ? readCogWindow(s1Res.assets.vvHref, bbox, undefined, 64) : Promise.resolve(null),
    ]);
    return { data: s1Res.data, s1Vh, s1Vv };
  });

  const [s2Out, s1Out, dem, soil, landCoverOut] = await Promise.all([
    s2Pipeline,
    s1Pipeline,
    fetchLiveDemGrid(bbox),
    fetchLiveSoil(centerLat, centerLon),
    fetchLiveLandCoverInternal(bbox),
  ]);

  // No fabricated landCover fallback when ESA WorldCover is unavailable (leave null honestly)
  return {
    liveSensors: {
      sentinel2: s2Out.data,
      sentinel1: s1Out.data,
      dem,
      soil,
      landCover: landCoverOut.data,
    },
    rasters: {
      s2B05: s2Out.s2B05,
      s2B8a: s2Out.s2B8a,
      s2B8aIsFallbackB08: s2Out.s2B8aIsFallbackB08,
      s2B11: s2Out.s2B11,
      s2BaselineB05: s2Out.s2BaselineB05,
      s2BaselineB8a: s2Out.s2BaselineB8a,
      s2BaselineB8aIsFallbackB08: s2Out.s2BaselineB8aIsFallbackB08,
      s1Vh: s1Out.s1Vh,
      s1Vv: s1Out.s1Vv,
      worldCoverMap: landCoverOut.worldCoverMap,
    },
  };
}

/**
 * Concurrently acquires live multi-modal remote sensing telemetry across all physical sensors.
 */
export async function acquireLiveSensoryTelemetry(
  bbox: StudyAreaBoundingBox,
  options?: ScanOptions,
): Promise<LiveSensorAcquisition> {
  const { liveSensors } = await acquireLiveSensoryTelemetryWithRasters(bbox, options);
  return liveSensors;
}

/**
 * Curated Global Heritage Cadastre for Major Standing Historical Monuments.
 * Provides resilient authoritative baseline metadata when satellite bounds intersect known standing monuments.
 */
export const GLOBAL_CADASTRAL_HERITAGE_REGISTRY: CadastralHeritageSite[] = [
  {
    id: 'cadastral_taj_mahal',
    name: 'Taj Mahal Complex',
    category: 'standing_monument',
    historicType: 'mausoleum / imperial monument',
    periodOrEpoch: 'Mughal Empire (1632–1653 CE)',
    heritageDesignation: 'UNESCO World Heritage Site (Ref: WHC-252) · ASI Protected',
    coordinates: {
      lat: 27.1751,
      lon: 78.0421,
      elevationMeters: 171,
    },
    boundingBox: {
      latMin: 27.1680,
      latMax: 27.1800,
      lonMin: 78.0360,
      lonMax: 78.0480,
    },
    polygonCoordinates: [
      [78.0401, 27.1726],
      [78.0441, 27.1726],
      [78.0441, 27.1764],
      [78.0401, 27.1764],
      [78.0401, 27.1726],
    ],
    source: 'OpenStreetMap Heritage & UNESCO World Heritage Database',
    architecturalContext: 'White marble domed mausoleum, four 40m minarets, red sandstone gateway, and Mughal Charbagh formal garden terrace',
    isAboveGroundStanding: true,
  },
  {
    id: 'cadastral_colosseum',
    name: 'Colosseum (Flavian Amphitheatre)',
    category: 'standing_monument',
    historicType: 'amphitheatre / imperial monument',
    periodOrEpoch: 'Roman Empire, Flavian Dynasty (72–80 CE)',
    heritageDesignation: 'UNESCO World Heritage Site (Ref: WHC-91)',
    coordinates: {
      lat: 41.8902,
      lon: 12.4922,
      elevationMeters: 54,
    },
    boundingBox: {
      latMin: 41.8890,
      latMax: 41.8915,
      lonMin: 12.4905,
      lonMax: 12.4940,
    },
    polygonCoordinates: [
      [12.4907, 41.8892],
      [12.4938, 41.8892],
      [12.4938, 41.8913],
      [12.4907, 41.8913],
      [12.4907, 41.8892],
    ],
    source: 'OpenStreetMap Heritage & UNESCO World Heritage Database',
    architecturalContext: 'Travertine limestone and tuff elliptical amphitheatre with four-story arcade facade',
    isAboveGroundStanding: true,
  },
  {
    id: 'cadastral_giza_pyramids',
    name: 'Giza Necropolis & Great Pyramids',
    category: 'historic_complex',
    historicType: 'pyramid complex / necropolis',
    periodOrEpoch: 'Old Kingdom Egypt, 4th Dynasty (c. 2560–2500 BCE)',
    heritageDesignation: 'UNESCO World Heritage Site (Ref: WHC-86)',
    coordinates: {
      lat: 29.9792,
      lon: 31.1342,
      elevationMeters: 65,
    },
    boundingBox: {
      latMin: 29.9710,
      latMax: 29.9850,
      lonMin: 31.1250,
      lonMax: 31.1450,
    },
    polygonCoordinates: [
      [31.1270, 29.9720],
      [31.1430, 29.9720],
      [31.1430, 29.9840],
      [31.1270, 29.9840],
      [31.1270, 29.9720],
    ],
    source: 'UNESCO World Heritage Database & Egyptian Antiquities Authority',
    architecturalContext: 'Limestone masonry monumental standing pyramids of Khufu, Khafre, Menkaure, and Great Sphinx',
    isAboveGroundStanding: true,
  },
  {
    id: 'cadastral_angkor_wat',
    name: 'Angkor Wat Temple Complex',
    category: 'historic_complex',
    historicType: 'temple complex / religious architecture',
    periodOrEpoch: 'Khmer Empire, Suryavarman II (1113–1150 CE)',
    heritageDesignation: 'UNESCO World Heritage Site (Ref: WHC-668)',
    coordinates: {
      lat: 13.4125,
      lon: 103.8670,
      elevationMeters: 28,
    },
    boundingBox: {
      latMin: 13.4070,
      latMax: 13.4180,
      lonMin: 103.8600,
      lonMax: 103.8740,
    },
    polygonCoordinates: [
      [103.8610, 13.4080],
      [103.8730, 13.4080],
      [103.8730, 13.4170],
      [103.8610, 13.4170],
      [103.8610, 13.4080],
    ],
    source: 'APSARA National Authority & UNESCO World Heritage Database',
    architecturalContext: 'Sandstone quincunx towers, bas-relief galleries, and 190m-wide moated perimeter enclosure',
    isAboveGroundStanding: true,
  },
];

/**
 * Spatial intersection test between a point and a bounding box with tolerance in degrees (~500m).
 */
/**
 * Queries the authoritative Global Heritage Gazetteer and OpenStreetMap
 * to identify documented, above-ground standing historical monuments within the scan area.
 */
export async function fetchCadastralHeritage(
  bbox: StudyAreaBoundingBox,
): Promise<CadastralHeritageSite[]> {
  // 1. Check authoritative global cadastral registry for verified standing landmarks
  const matchedSites: CadastralHeritageSite[] = [...queryHeritageGazetteer(bbox)];

  // 2. Query live OpenStreetMap reverse geocoding with extra tags for dynamic detection (short 2.5s timeout)
  const centerLat = (bbox.latMin + bbox.latMax) / 2;
  const centerLon = (bbox.lonMin + bbox.lonMax) / 2;
  try {
    const osmUrl = `https://nominatim.openstreetmap.org/reverse?lat=${centerLat.toFixed(5)}&lon=${centerLon.toFixed(5)}&format=json&extratags=1`;
    const resp = await fetchWithTimeout(
      osmUrl,
      {
        headers: {
          'User-Agent': 'Terranoetis-Archaeology-Engine/3.0 (academic-prospection)',
          Accept: 'application/json',
        },
      },
      2500,
    );

    if (resp.ok) {
      const data = await resp.json();
      const extratags = data?.extratags || {};
      const isHistoric =
        data.class === 'historic' ||
        Boolean(extratags.historic) ||
        Boolean(extratags['ref:whc']) ||
        Boolean(extratags.heritage);

      if (isHistoric) {
        const name = data.name || data.display_name?.split(',')?.[0] || 'Historical Landmark';
        const alreadyMatched = matchedSites.some(
          s => s.name.toLowerCase().includes(name.toLowerCase()) || name.toLowerCase().includes(s.name.toLowerCase()),
        );

        if (!alreadyMatched) {
          const historicType = extratags.historic || data.type || 'monument';
          const periodOrEpoch = extratags.start_date
            ? `Historical Construction (${extratags.start_date})`
            : extratags['historic:period'] || 'Documented Heritage Period';
          const heritageDesignation = extratags['ref:whc']
            ? `UNESCO World Heritage Site (Ref: WHC-${extratags['ref:whc']})`
            : extratags.heritage || 'Registered Historical Site';

          const isStanding =
            extratags.building === 'yes' ||
            ['monument', 'tomb', 'castle', 'palace', 'memorial', 'temple', 'fort', 'tower', 'wall'].includes(historicType);

          matchedSites.push({
            id: `osm_${data.osm_type || 'way'}_${data.osm_id || Date.now()}`,
            name,
            category: isStanding ? 'standing_monument' : 'historic_complex',
            historicType,
            periodOrEpoch,
            heritageDesignation,
            coordinates: {
              lat: parseFloat(data.lat || centerLat),
              lon: parseFloat(data.lon || centerLon),
            },
            source: 'OpenStreetMap Live Heritage Cadastre',
            isAboveGroundStanding: isStanding,
          });
        }
      }
    }
  } catch (err) {
    // Non-fatal network timeout; authoritative gazetteer already evaluated
    console.warn('[Archaeology-DataAcq] Live OSM heritage lookup skipped:', (err as Error).message);
  }

  return matchedSites;
}
