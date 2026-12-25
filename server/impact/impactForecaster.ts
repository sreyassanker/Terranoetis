/**
 * Impact Forecaster — per-area exposure card.
 *
 * Measures how many people, how many km of road, and how many km of coast
 * lie inside an area: an NHC storm forecast cone, a GDACS flood zone, the
 * active study area, or a custom lat/lon box.
 *
 * Sources (all free, no API key):
 *  - Population: WorldPop 1 km population density grid (ArcGIS ImageServer zonal statistics).
 *  - Roads: OpenStreetMap vector tiles from OpenFreeMap (clipped to the area).
 *  - Coast: Natural Earth 1:50m coastline (1:110m fallback), clipped to the area.
 *  - Storm cone: NOAA NHC storm graphics GeoJSON (via the Storm Center module).
 *  - Flood zone: GDACS flood event geometry (affected-area polygons).
 */

import { PbfReader } from 'pbf';
import { VectorTile } from '@mapbox/vector-tile';
import {
  buildStormCenter,
  listStormCandidates,
  simplifyRing,
  type StormCandidate,
  type StormSourceStatus,
} from '../storm/stormCenter';

export type LonLat = [number, number];
export type Ring = LonLat[];

export interface ImpactBbox {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

export type ImpactSource = 'bbox' | 'polygons' | 'storm' | 'flood';

export interface ImpactInput {
  source?: string;
  name?: string;
  bbox?: Partial<ImpactBbox>;
  polygons?: unknown;
  stormId?: string;
  eventId?: number;
  episodeId?: number;
}

export interface PopulationResult {
  available: boolean;
  people: number | null;
  meanDensityPerKm2: number | null;
  cells: number | null;
  method: string;
  reason?: string;
}

export interface RoadClassLength {
  roadClass: string;
  km: number;
}

export interface RoadsResult {
  available: boolean;
  totalKm: number | null;
  byClass: RoadClassLength[];
  zoom: number | null;
  tilesFetched: number;
  tilesFailed: number;
  detail: 'all' | 'main' | 'major' | null;
  detailLabel: string | null;
  source: string;
  reason?: string;
}

export interface CoastResult {
  available: boolean;
  totalKm: number | null;
  source: string;
  reason?: string;
}

export interface ImpactAreaResult {
  name: string;
  source: string;
  bbox: ImpactBbox;
  areaKm2: number;
  polygons: Ring[];
}

export type ExposureLevel = 'very-high' | 'high' | 'moderate' | 'low' | 'unknown';

export interface ImpactForecastResult {
  generatedAt: number;
  area: ImpactAreaResult;
  population: PopulationResult;
  roads: RoadsResult;
  coast: CoastResult;
  headline: string;
  exposureLevel: ExposureLevel;
  notes: string[];
  sources: StormSourceStatus[];
}

export class ImpactError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'ImpactError';
    this.status = status;
  }
}

const EARTH_RADIUS_KM = 6371.0088;
const MAX_RING_POINTS = 240;
const MAX_POLYGONS = 60;
const WORLDPOP_URL = 'https://worldpop.arcgis.com/arcgis/rest/services/WorldPop_Population_Density_1km/ImageServer/computeStatisticsHistograms';
const WORLDPOP_POLYGONS_MAX = 6;
const WORLDPOP_RING_POINTS = 60;
const OFM_TILEJSON_URL = 'https://tiles.openfreemap.org/planet';
const NE_COAST_50M = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_50m_coastline.geojson';
const NE_COAST_110M = 'https://raw.githubusercontent.com/nvkelso/natural-earth-vector/master/geojson/ne_110m_coastline.geojson';
const GDACS_FLOOD_LIST = 'https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH?eventlist=FL&alertlevel=&fromDate=&toDate=';
const GDACS_GEOMETRY = 'https://www.gdacs.org/gdacsapi/api/polygons/getgeometry';
const ROAD_FETCH_TIMEOUT_MS = 15_000;
const ROAD_MAX_TILES = 9;
const COAST_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

/* ── Small TTL cache ─────────────────────────────────────────── */

interface CacheEntry { exp: number; val: unknown }
const ttlCache = new Map<string, CacheEntry>();

function cacheGet<T>(key: string, now = Date.now()): T | null {
  const hit = ttlCache.get(key);
  if (!hit) return null;
  if (hit.exp <= now) { ttlCache.delete(key); return null; }
  return hit.val as T;
}

function cacheSet(key: string, val: unknown, ttlMs: number, now = Date.now()): void {
  if (ttlCache.size > 80) ttlCache.clear();
  ttlCache.set(key, { exp: now + ttlMs, val });
}

async function fetchText(url: string, timeoutMs: number): Promise<string> {
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'Terranoetis/1.0 (impact-forecaster)' } });
  if (!resp.ok) throw new Error(`upstream HTTP ${resp.status}`);
  return resp.text();
}

/* ── Geometry helpers (pure) ─────────────────────────────────── */

export function haversineKm(a: LonLat, b: LonLat): number {
  const toRad = Math.PI / 180;
  const lat1 = a[1] * toRad, lat2 = b[1] * toRad;
  const dLat = (b[1] - a[1]) * toRad;
  const dLon = (b[0] - a[0]) * toRad;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_KM * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Close a ring so the first and last points match. */
export function closeRing(ring: Ring): Ring {
  if (ring.length === 0) return ring;
  const first = ring[0];
  const last = ring[ring.length - 1];
  if (first[0] === last[0] && first[1] === last[1]) return ring;
  return [...ring, [first[0], first[1]]];
}

function ringBbox(ring: Ring): { minLon: number; maxLon: number; minLat: number; maxLat: number } {
  let minLon = Infinity, maxLon = -Infinity, minLat = Infinity, maxLat = -Infinity;
  for (const [lon, lat] of ring) {
    if (lon < minLon) minLon = lon;
    if (lon > maxLon) maxLon = lon;
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
  }
  return { minLon, maxLon, minLat, maxLat };
}

/** Bounding box that contains all rings, or null for empty input. */
export function bboxOfRings(rings: Ring[]): ImpactBbox | null {
  let lonMin = Infinity, lonMax = -Infinity, latMin = Infinity, latMax = -Infinity;
  for (const ring of rings) {
    for (const [lon, lat] of ring) {
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
      if (lon < lonMin) lonMin = lon;
      if (lon > lonMax) lonMax = lon;
      if (lat < latMin) latMin = lat;
      if (lat > latMax) latMax = lat;
    }
  }
  if (!Number.isFinite(lonMin) || !Number.isFinite(latMin)) return null;
  return { latMin, latMax, lonMin, lonMax };
}

/** Spherical polygon area in km² for one outer ring. */
export function ringAreaKm2(ring: Ring): number {
  const n = ring.length;
  if (n < 3) return 0;
  const toRad = Math.PI / 180;
  let total = 0;
  for (let i = 0; i < n; i++) {
    const [lon1, lat1] = ring[i];
    const [lon2, lat2] = ring[(i + 1) % n];
    total += (lon2 - lon1) * toRad * (2 + Math.sin(lat1 * toRad) + Math.sin(lat2 * toRad));
  }
  return Math.abs(total) * EARTH_RADIUS_KM * EARTH_RADIUS_KM / 2;
}

export function areaOfRingsKm2(rings: Ring[]): number {
  return rings.reduce((sum, r) => sum + ringAreaKm2(r), 0);
}

/** Ray-casting point-in-polygon test for one ring. */
export function pointInRing(lon: number, lat: number, ring: Ring): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0], yi = ring[i][1];
    const xj = ring[j][0], yj = ring[j][1];
    if (((yi > lat) !== (yj > lat)) && (lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi)) {
      inside = !inside;
    }
  }
  return inside;
}

/** Point inside any ring (rings are treated as a union of outer rings). */
export function pointInRings(lon: number, lat: number, rings: Ring[]): boolean {
  for (const ring of rings) {
    if (ring.length >= 3 && pointInRing(lon, lat, ring)) return true;
  }
  return false;
}

interface PreparedRings {
  rings: Ring[];
  bboxes: Array<{ minLon: number; maxLon: number; minLat: number; maxLat: number }>;
}

function prepareRings(rings: Ring[]): PreparedRings {
  return { rings: rings.filter(r => r.length >= 3), bboxes: rings.filter(r => r.length >= 3).map(ringBbox) };
}

/**
 * Length in km of the segment a→b that lies inside the rings.
 * The segment is cut at every ring edge intersection; each piece is kept
 * when its midpoint is inside a ring.
 */
function clipSegmentWithPrepared(a: LonLat, b: LonLat, prepared: PreparedRings): number {
  const minLon = Math.min(a[0], b[0]), maxLon = Math.max(a[0], b[0]);
  const minLat = Math.min(a[1], b[1]), maxLat = Math.max(a[1], b[1]);
  const rx = b[0] - a[0], ry = b[1] - a[1];
  let ts: number[] | null = null;

  for (let ri = 0; ri < prepared.rings.length; ri++) {
    const bb = prepared.bboxes[ri];
    if (bb.maxLon < minLon || bb.minLon > maxLon || bb.maxLat < minLat || bb.minLat > maxLat) continue;
    const ring = prepared.rings[ri];
    for (let i = 0; i < ring.length; i++) {
      const p = ring[i];
      const q = ring[(i + 1) % ring.length];
      const sx = q[0] - p[0], sy = q[1] - p[1];
      const denom = rx * sy - ry * sx;
      if (Math.abs(denom) < 1e-14) continue;
      const t = ((p[0] - a[0]) * sy - (p[1] - a[1]) * sx) / denom;
      if (t <= 0 || t >= 1) continue;
      const u = ((p[0] - a[0]) * ry - (p[1] - a[1]) * rx) / denom;
      if (u < 0 || u > 1) continue;
      if (!ts) ts = [0, 1];
      ts.push(t);
    }
  }

  if (!ts) {
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2;
    return pointInRings(mx, my, prepared.rings) ? haversineKm(a, b) : 0;
  }

  ts.sort((x, y) => x - y);
  let total = 0;
  for (let i = 0; i < ts.length - 1; i++) {
    const t0 = ts[i], t1 = ts[i + 1];
    if (t1 - t0 < 1e-12) continue;
    const tm = (t0 + t1) / 2;
    const mx = a[0] + rx * tm, my = a[1] + ry * tm;
    if (!pointInRings(mx, my, prepared.rings)) continue;
    const s: LonLat = [a[0] + rx * t0, a[1] + ry * t0];
    const e: LonLat = [a[0] + rx * t1, a[1] + ry * t1];
    total += haversineKm(s, e);
  }
  return total;
}

/** Length in km of a polyline inside the rings. */
export function polylineLengthInsideKm(coords: LonLat[], rings: Ring[]): number {
  return polylineLengthWithPrepared(coords, prepareRings(rings));
}

function polylineLengthWithPrepared(coords: LonLat[], prepared: PreparedRings): number {
  if (coords.length < 2 || prepared.rings.length === 0) return 0;
  let total = 0;
  for (let i = 0; i < coords.length - 1; i++) {
    total += clipSegmentWithPrepared(coords[i], coords[i + 1], prepared);
  }
  return total;
}

export function bboxToRing(b: ImpactBbox): Ring {
  return [
    [b.lonMin, b.latMin],
    [b.lonMax, b.latMin],
    [b.lonMax, b.latMax],
    [b.lonMin, b.latMax],
    [b.lonMin, b.latMin],
  ];
}

/** Validate and normalize incoming ring data (array of rings of [lon, lat]). */
export function normalizeRings(raw: unknown): Ring[] {
  if (!Array.isArray(raw)) throw new ImpactError('polygons must be an array of rings.', 400);
  if (raw.length === 0) throw new ImpactError('No area polygon was given.', 400);
  if (raw.length > MAX_POLYGONS) throw new ImpactError(`Too many polygons (limit ${MAX_POLYGONS}).`, 400);
  const out: Ring[] = [];
  for (const rawRing of raw) {
    if (!Array.isArray(rawRing) || rawRing.length < 3) throw new ImpactError('Each polygon ring needs at least 3 points.', 400);
    const ring: Ring = [];
    for (const pt of rawRing) {
      if (!Array.isArray(pt) || pt.length < 2) throw new ImpactError('Each point must be [lon, lat].', 400);
      const lon = Number(pt[0]);
      const lat = Number(pt[1]);
      if (!Number.isFinite(lon) || !Number.isFinite(lat) || lon < -180 || lon > 180 || lat < -90 || lat > 90) {
        throw new ImpactError('Polygon coordinates are out of range.', 400);
      }
      ring.push([lon, lat]);
    }
    const closed = closeRing(ring);
    out.push(closeRing(simplifyRing(closed, MAX_RING_POINTS)));
  }
  return out;
}

export function normalizeBbox(raw: Partial<ImpactBbox> | undefined): ImpactBbox {
  const latMin = Number(raw?.latMin), latMax = Number(raw?.latMax), lonMin = Number(raw?.lonMin), lonMax = Number(raw?.lonMax);
  if (![latMin, latMax, lonMin, lonMax].every(Number.isFinite)) {
    throw new ImpactError('latMin, latMax, lonMin and lonMax are required.', 400);
  }
  if (latMin >= latMax || lonMin >= lonMax) throw new ImpactError('Bounding box min values must be less than max values.', 400);
  if (latMin < -90 || latMax > 90 || lonMin < -180 || lonMax > 180) throw new ImpactError('Bounding box is out of range.', 400);
  if (lonMax - lonMin > 180 || latMax - latMin > 90) throw new ImpactError('Area is too large (limit 180° longitude by 90° latitude).', 400);
  return { latMin, latMax, lonMin, lonMax };
}

/* ── Population (WorldPop zonal statistics) ─────────────────── */

export interface WorldPopStats { sum: number; count: number; mean: number }

export function parseWorldPopStats(json: unknown): WorldPopStats | null {
  const stats = (json as { statistics?: Array<Record<string, unknown>> } | null)?.statistics;
  if (!Array.isArray(stats)) return null;
  // WorldPop covers land only. An empty statistics list means the area has no
  // land cells (open ocean), which is zero people, not a failed lookup.
  if (stats.length === 0) return { sum: 0, count: 0, mean: 0 };
  const s = stats[0];
  const sum = Number(s?.sum);
  const count = Number(s?.count);
  const mean = Number(s?.mean);
  if (!Number.isFinite(sum) || !Number.isFinite(count)) return null;
  return { sum, count, mean: Number.isFinite(mean) ? mean : count > 0 ? sum / count : 0 };
}

async function fetchWorldPopForRing(ring: Ring): Promise<WorldPopStats> {
  const simplified = closeRing(simplifyRing(ring, WORLDPOP_RING_POINTS));
  const geometry = JSON.stringify({
    rings: [simplified],
    spatialReference: { wkid: 4326 },
    hasZ: false,
    hasM: false,
  });
  const qs = new URLSearchParams({
    f: 'json',
    geometry,
    geometryType: 'esriGeometryPolygon',
  });
  const resp = await fetch(`${WORLDPOP_URL}?${qs.toString()}`, {
    signal: AbortSignal.timeout(15_000),
    headers: { 'User-Agent': 'Terranoetis/1.0 (impact-forecaster)' },
  });
  if (!resp.ok) throw new Error(`WorldPop HTTP ${resp.status}`);
  const json = await resp.json();
  const parsed = parseWorldPopStats(json);
  if (!parsed) throw new Error((json as { error?: { message?: string } })?.error?.message || 'WorldPop returned no statistics');
  return parsed;
}

async function runLimited<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<Array<PromiseSettledResult<R>>> {
  const results: Array<PromiseSettledResult<R>> = new Array(items.length);
  let next = 0;
  async function worker() {
    while (next < items.length) {
      const idx = next++;
      try {
        results[idx] = { status: 'fulfilled', value: await fn(items[idx]) };
      } catch (reason) {
        results[idx] = { status: 'rejected', reason };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

async function measurePopulation(rings: Ring[]): Promise<PopulationResult> {
  const method = 'WorldPop 1 km population grid (zonal statistics)';
  const ranked = rings
    .filter(r => r.length >= 4)
    .map(r => ({ ring: r, area: ringAreaKm2(r) }))
    .sort((a, b) => b.area - a.area)
    .slice(0, WORLDPOP_POLYGONS_MAX);
  if (ranked.length === 0) {
    return { available: false, people: null, meanDensityPerKm2: null, cells: null, method, reason: 'No usable polygon.' };
  }
  const settled = await runLimited(ranked, 3, r => fetchWorldPopForRing(r.ring));
  let sum = 0, count = 0, lastErr = '';
  for (const r of settled) {
    if (r.status === 'fulfilled') {
      sum += r.value.sum;
      count += r.value.count;
    } else {
      lastErr = r.reason instanceof Error ? r.reason.message : String(r.reason);
    }
  }
  if (settled.length > 0 && settled.every(r => r.status === 'rejected')) {
    return { available: false, people: null, meanDensityPerKm2: null, cells: null, method, reason: lastErr || 'WorldPop did not answer.' };
  }
  return {
    available: true,
    people: Math.round(sum),
    meanDensityPerKm2: count > 0 ? Math.round((sum / count) * 10) / 10 : 0,
    cells: count,
    method,
  };
}

/* ── Roads (OpenStreetMap vector tiles via OpenFreeMap) ─────── */

export const ROAD_CLASSES_ALL = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service'];
export const ROAD_CLASSES_MAIN = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary'];
export const ROAD_CLASSES_MAJOR = ['motorway', 'trunk', 'primary'];

export function roadDetailForZoom(zoom: number): { classes: string[]; detail: 'all' | 'main' | 'major'; label: string } {
  if (zoom >= 12) return { classes: ROAD_CLASSES_ALL, detail: 'all', label: 'OpenStreetMap roads (all classes)' };
  if (zoom >= 10) return { classes: ROAD_CLASSES_MAIN, detail: 'main', label: 'OpenStreetMap main roads (motorway to tertiary)' };
  return { classes: ROAD_CLASSES_MAJOR, detail: 'major', label: 'OpenStreetMap major highways only (motorway, trunk, primary)' };
}

function clampTile(v: number, z: number): number {
  const max = (1 << z) - 1;
  return Math.min(max, Math.max(0, v));
}

export function tileXForLon(lon: number, z: number): number {
  return clampTile(Math.floor(((lon + 180) / 360) * (1 << z)), z);
}

export function tileYForLat(lat: number, z: number): number {
  const clampedLat = Math.min(85.0511, Math.max(-85.0511, lat));
  const rad = (clampedLat * Math.PI) / 180;
  const n = (1 - Math.asinh(Math.tan(rad)) / Math.PI) / 2;
  return clampTile(Math.floor(n * (1 << z)), z);
}

export interface TileRef { z: number; x: number; y: number }

export function tilesForBbox(bbox: ImpactBbox, z: number): TileRef[] {
  const xMin = tileXForLon(bbox.lonMin, z), xMax = tileXForLon(bbox.lonMax, z);
  const yMin = tileYForLat(bbox.latMax, z), yMax = tileYForLat(bbox.latMin, z);
  const tiles: TileRef[] = [];
  for (let x = xMin; x <= xMax; x++) {
    for (let y = yMin; y <= yMax; y++) tiles.push({ z, x, y });
  }
  return tiles;
}

/** Coarsest-from-the-top zoom whose tile grid uses at most maxTiles tiles. */
export function chooseRoadZoom(bbox: ImpactBbox, maxTiles = ROAD_MAX_TILES, zMax = 13, zMin = 3): number {
  for (let z = zMax; z >= zMin; z--) {
    if (tilesForBbox(bbox, z).length <= maxTiles) return z;
  }
  return zMin;
}

/** Convert a tile-local point (pixel units, y down) to [lon, lat]. */
export function tilePointToLonLat(z: number, tileX: number, tileY: number, extent: number, px: number, py: number): LonLat {
  const n = 1 << z;
  const lon = ((tileX + px / extent) / n) * 360 - 180;
  const latRad = Math.atan(Math.sinh(Math.PI * (1 - (2 * (tileY + py / extent)) / n)));
  return [lon, (latRad * 180) / Math.PI];
}

export interface DecodedRoadLine { roadClass: string; coords: LonLat[] }

/** Decode the `transportation` layer of one MVT tile and keep the wanted road classes. */
export function decodeRoadTile(buffer: Uint8Array, tile: TileRef, allowedClasses: string[]): DecodedRoadLine[] {
  const out: DecodedRoadLine[] = [];
  const allowed = new Set(allowedClasses);
  let vt: VectorTile;
  try {
    vt = new VectorTile(new PbfReader(buffer));
  } catch {
    return out;
  }
  const layer = vt.layers['transportation'];
  if (!layer) return out;
  const extent = layer.extent || 4096;
  for (let i = 0; i < layer.length; i++) {
    const f = layer.feature(i);
    if (f.type !== 2) continue; // LineString only
    const roadClass = String(f.properties?.class ?? '');
    if (!allowed.has(roadClass)) continue;
    const geometry = f.loadGeometry();
    for (const line of geometry) {
      if (line.length < 2) continue;
      const coords: LonLat[] = line.map(p => tilePointToLonLat(tile.z, tile.x, tile.y, extent, p.x, p.y));
      out.push({ roadClass, coords });
    }
  }
  return out;
}

async function getOfmTileTemplate(): Promise<string> {
  const cached = cacheGet<string>('impact:ofm-template');
  if (cached) return cached;
  const json = JSON.parse(await fetchText(OFM_TILEJSON_URL, 12_000)) as { tiles?: string[] };
  const template = Array.isArray(json.tiles) ? json.tiles[0] : '';
  if (!template || !template.includes('{z}')) throw new Error('OpenFreeMap tile index has no tile URL.');
  cacheSet('impact:ofm-template', template, 60 * 60 * 1000);
  return template;
}

async function fetchTileBuffer(url: string): Promise<Uint8Array | null> {
  try {
    const resp = await fetch(url, { signal: AbortSignal.timeout(ROAD_FETCH_TIMEOUT_MS), headers: { 'User-Agent': 'Terranoetis/1.0 (impact-forecaster)' } });
    if (!resp.ok) return null;
    return new Uint8Array(await resp.arrayBuffer());
  } catch {
    return null;
  }
}

async function measureRoads(rings: Ring[], bbox: ImpactBbox): Promise<RoadsResult> {
  const source = 'OpenStreetMap data via OpenFreeMap vector tiles';
  const detail = roadDetailForZoom(chooseRoadZoom(bbox));
  const zoom = chooseRoadZoom(bbox);
  const tiles = tilesForBbox(bbox, zoom);
  const base: RoadsResult = {
    available: false, totalKm: null, byClass: [], zoom, tilesFetched: 0, tilesFailed: 0,
    detail: detail.detail, detailLabel: detail.label, source,
  };
  let template: string;
  try {
    template = await getOfmTileTemplate();
  } catch (err) {
    return { ...base, reason: `Road tile index failed: ${err instanceof Error ? err.message : String(err)}` };
  }
  const prepared = prepareRings(rings);
  const buffers = await runLimited(tiles, 4, t => {
    const url = template.replace('{z}', String(t.z)).replace('{x}', String(t.x)).replace('{y}', String(t.y));
    return fetchTileBuffer(url);
  });
  let fetched = 0, failed = 0;
  const byClass = new Map<string, number>();
  for (let i = 0; i < tiles.length; i++) {
    const r = buffers[i];
    if (r.status !== 'fulfilled' || !r.value) { failed++; continue; }
    fetched++;
    const lines = decodeRoadTile(r.value, tiles[i], detail.classes);
    for (const line of lines) {
      const km = polylineLengthWithPrepared(line.coords, prepared);
      if (km > 0) byClass.set(line.roadClass, (byClass.get(line.roadClass) ?? 0) + km);
    }
  }
  if (fetched === 0) {
    return { ...base, tilesFailed: failed, reason: 'Road tiles could not be downloaded.' };
  }
  let total = 0;
  const byClassArr: RoadClassLength[] = [];
  for (const cls of detail.classes) {
    const km = byClass.get(cls);
    if (km && km > 0) {
      total += km;
      byClassArr.push({ roadClass: cls, km: Math.round(km * 10) / 10 });
    }
  }
  byClassArr.sort((a, b) => b.km - a.km);
  return {
    ...base,
    available: true,
    totalKm: Math.round(total * 10) / 10,
    byClass: byClassArr,
    tilesFetched: fetched,
    tilesFailed: failed,
    reason: failed > 0 ? `${failed} of ${tiles.length} road tiles could not be downloaded.` : undefined,
  };
}

/* ── Coastline (Natural Earth) ──────────────────────────────── */

interface CoastLine { coords: LonLat[]; bbox: { minLon: number; maxLon: number; minLat: number; maxLat: number } }

function parseCoastGeoJson(geo: unknown): CoastLine[] {
  const lines: CoastLine[] = [];
  const features = (geo as { features?: Array<{ geometry?: { type?: string; coordinates?: unknown } }> } | null)?.features ?? [];
  const pushLine = (rawCoords: unknown) => {
    if (!Array.isArray(rawCoords)) return;
    const coords: LonLat[] = [];
    for (const pt of rawCoords) {
      if (!Array.isArray(pt)) continue;
      const lon = Number(pt[0]), lat = Number(pt[1]);
      if (Number.isFinite(lon) && Number.isFinite(lat)) coords.push([lon, lat]);
    }
    if (coords.length >= 2) lines.push({ coords, bbox: ringBbox(coords) });
  };
  for (const f of features) {
    const g = f.geometry;
    if (!g || !Array.isArray(g.coordinates)) continue;
    if (g.type === 'LineString') pushLine(g.coordinates);
    else if (g.type === 'MultiLineString') {
      for (const line of g.coordinates as unknown[]) pushLine(line);
    }
  }
  return lines;
}

async function loadCoastlines(): Promise<{ lines: CoastLine[]; source: string }> {
  const cached = cacheGet<{ lines: CoastLine[]; source: string }>('impact:coastlines');
  if (cached) return cached;
  const attempts: Array<{ url: string; source: string; timeout: number }> = [
    { url: NE_COAST_50M, source: 'Natural Earth 1:50m coastline', timeout: 25_000 },
    { url: NE_COAST_110M, source: 'Natural Earth 1:110m coastline', timeout: 15_000 },
  ];
  let lastErr = '';
  for (const a of attempts) {
    try {
      const text = await fetchText(a.url, a.timeout);
      const lines = parseCoastGeoJson(JSON.parse(text));
      if (lines.length > 0) {
        const val = { lines, source: a.source };
        cacheSet('impact:coastlines', val, COAST_CACHE_TTL_MS);
        return val;
      }
      lastErr = 'coastline file had no lines';
    } catch (err) {
      lastErr = err instanceof Error ? err.message : String(err);
    }
  }
  throw new Error(lastErr || 'Coastline data could not be downloaded.');
}

async function measureCoast(rings: Ring[], bbox: ImpactBbox): Promise<CoastResult> {
  let data: { lines: CoastLine[]; source: string };
  try {
    data = await loadCoastlines();
  } catch (err) {
    return { available: false, totalKm: null, source: 'Natural Earth coastline', reason: err instanceof Error ? err.message : String(err) };
  }
  const prepared = prepareRings(rings);
  let total = 0;
  let relevantLines = 0;
  for (const line of data.lines) {
    if (line.bbox.maxLon < bbox.lonMin || line.bbox.minLon > bbox.lonMax || line.bbox.maxLat < bbox.latMin || line.bbox.minLat > bbox.latMax) continue;
    relevantLines++;
    total += polylineLengthWithPrepared(line.coords, prepared);
  }
  return {
    available: true,
    totalKm: Math.round(total * 10) / 10,
    source: data.source,
    reason: relevantLines === 0 ? 'No mapped coastline crosses this area.' : undefined,
  };
}

/* ── Flood zones (GDACS) ─────────────────────────────────────── */

export interface FloodEvent {
  eventId: number;
  episodeId: number;
  name: string;
  country: string;
  alertLevel: string;
  fromDate: string | null;
  toDate: string | null;
  current: boolean;
}

/** Extract the GDACS "affected area" polygons (not the centroid or global hull). */
export function parseFloodRings(geo: unknown): { rings: Ring[]; name: string; alertLevel: string; country: string } {
  const rings: Ring[] = [];
  let name = '', alertLevel = '', country = '';
  const features = (geo as { features?: Array<{ geometry?: { type?: string; coordinates?: unknown }; properties?: Record<string, unknown> }> } | null)?.features ?? [];
  for (const f of features) {
    const p = f.properties ?? {};
    if (typeof p.name === 'string' && p.name) name = name || p.name;
    if (typeof p.alertlevel === 'string' && p.alertlevel) alertLevel = alertLevel || p.alertlevel;
    if (typeof p.country === 'string' && p.country) country = country || p.country;
    if (p.Class !== 'Poly_Affected') continue;
    const g = f.geometry;
    if (!g || !Array.isArray(g.coordinates)) continue;
    const pushPolygon = (poly: unknown) => {
      if (!Array.isArray(poly) || !Array.isArray(poly[0])) return;
      const ring: Ring = [];
      for (const pt of poly[0] as unknown[]) {
        if (!Array.isArray(pt)) continue;
        const lon = Number(pt[0]), lat = Number(pt[1]);
        if (Number.isFinite(lon) && Number.isFinite(lat)) ring.push([lon, lat]);
      }
      if (ring.length >= 3) rings.push(closeRing(simplifyRing(closeRing(ring), MAX_RING_POINTS)));
    };
    if (g.type === 'Polygon') pushPolygon(g.coordinates);
    else if (g.type === 'MultiPolygon') {
      for (const poly of g.coordinates as unknown[]) pushPolygon(poly);
    }
  }
  rings.sort((a, b) => ringAreaKm2(b) - ringAreaKm2(a));
  return { rings: rings.slice(0, MAX_POLYGONS), name, alertLevel, country };
}

export function parseFloodList(json: unknown): FloodEvent[] {
  const features = (json as { features?: Array<{ properties?: Record<string, unknown> }> } | null)?.features ?? [];
  const out: FloodEvent[] = [];
  for (const f of features) {
    const p = f.properties ?? {};
    const eventId = Number(p.eventid);
    const episodeId = Number(p.episodeid);
    const url = p.url as { geometry?: string } | undefined;
    if (!Number.isFinite(eventId) || !Number.isFinite(episodeId) || !url?.geometry) continue;
    out.push({
      eventId,
      episodeId,
      name: typeof p.name === 'string' ? p.name : `Flood event ${eventId}`,
      country: typeof p.country === 'string' ? p.country : '',
      alertLevel: typeof p.alertlevel === 'string' ? p.alertlevel : '',
      fromDate: typeof p.fromdate === 'string' ? p.fromdate : null,
      toDate: typeof p.todate === 'string' ? p.todate : null,
      current: p.iscurrent === true || String(p.iscurrent) === 'true',
    });
  }
  out.sort((a, b) => (b.fromDate || '').localeCompare(a.fromDate || ''));
  return out;
}

async function fetchFloodList(): Promise<{ floods: FloodEvent[]; ok: boolean; note?: string }> {
  const cached = cacheGet<FloodEvent[]>('impact:floods');
  if (cached) return { floods: cached, ok: true };
  try {
    const json = JSON.parse(await fetchText(GDACS_FLOOD_LIST, 15_000));
    const floods = parseFloodList(json);
    if (floods.length > 0) cacheSet('impact:floods', floods, 10 * 60 * 1000);
    return { floods, ok: true, note: floods.length ? `${floods.length} flood events` : 'no flood events' };
  } catch (err) {
    return { floods: [], ok: false, note: err instanceof Error ? err.message : String(err) };
  }
}

async function fetchFloodGeometry(eventId: number, episodeId: number): Promise<unknown> {
  const key = `impact:flood-geom:${eventId}:${episodeId}`;
  const cached = cacheGet<unknown>(key);
  if (cached) return cached;
  const qs = new URLSearchParams({ eventtype: 'FL', eventid: String(eventId), episodeid: String(episodeId) });
  const json = JSON.parse(await fetchText(`${GDACS_GEOMETRY}?${qs.toString()}`, 25_000));
  cacheSet(key, json, 60 * 60 * 1000);
  return json;
}

/* ── Public API ──────────────────────────────────────────────── */

export async function listImpactAreas(): Promise<{
  storms: StormCandidate[];
  floods: FloodEvent[];
  sources: StormSourceStatus[];
}> {
  const sources: StormSourceStatus[] = [];
  const [stormRes, floodRes] = await Promise.allSettled([listStormCandidates(), fetchFloodList()]);
  let storms: StormCandidate[] = [];
  let floods: FloodEvent[] = [];
  if (stormRes.status === 'fulfilled') {
    storms = stormRes.value.storms;
    sources.push(...stormRes.value.sources);
  } else {
    sources.push({ name: 'NOAA NHC storms', ok: false, note: 'request failed' });
  }
  if (floodRes.status === 'fulfilled') {
    floods = floodRes.value.floods;
    sources.push({ name: 'GDACS flood events', ok: floodRes.value.ok, note: floodRes.value.note });
  } else {
    sources.push({ name: 'GDACS flood events', ok: false, note: 'request failed' });
  }
  return { storms, floods, sources };
}

interface ResolvedArea {
  name: string;
  source: string;
  rings: Ring[];
  extraSources: StormSourceStatus[];
  notes: string[];
}

async function resolveArea(input: ImpactInput): Promise<ResolvedArea> {
  const source = String(input.source || '').trim().toLowerCase();
  if (source === 'bbox') {
    const b = normalizeBbox(input.bbox);
    return { name: input.name?.trim() || 'the custom box', source: 'Custom box', rings: [bboxToRing(b)], extraSources: [], notes: [] };
  }
  if (source === 'polygons') {
    const rings = normalizeRings(input.polygons);
    return { name: input.name?.trim() || 'Study area', source: 'Study area', rings, extraSources: [], notes: [] };
  }
  if (source === 'storm') {
    const stormId = String(input.stormId || '').trim().toUpperCase();
    if (!/^[A-Z]{2}\d{6}$/.test(stormId)) throw new ImpactError('stormId must look like AL102026.', 400);
    const center = await buildStormCenter({ stormId });
    const sel = center.selected;
    if (!sel || sel.cone.polygons.length === 0) {
      throw new ImpactError(center.notes[0] || `The NHC forecast cone for ${stormId} is not available right now.`, 404);
    }
    return {
      name: `${sel.name} forecast cone`,
      source: 'Storm forecast cone (NOAA NHC)',
      rings: sel.cone.polygons.map(closeRing),
      extraSources: center.sources,
      notes: [`NOAA NHC ${sel.name}, advisory #${sel.advisoryNum ?? '—'}${sel.advisoryTimeIso ? `, issued ${sel.advisoryTimeIso.slice(0, 16).replace('T', ' ')} UTC` : ''}.`],
    };
  }
  if (source === 'flood') {
    const eventId = Number(input.eventId);
    const episodeId = Number(input.episodeId);
    if (!Number.isInteger(eventId) || !Number.isInteger(episodeId) || eventId <= 0 || episodeId <= 0) {
      throw new ImpactError('eventId and episodeId are required for a flood zone.', 400);
    }
    let geo: unknown;
    try {
      geo = await fetchFloodGeometry(eventId, episodeId);
    } catch (err) {
      throw new ImpactError(`GDACS flood geometry failed: ${err instanceof Error ? err.message : String(err)}`, 502);
    }
    const parsed = parseFloodRings(geo);
    if (parsed.rings.length === 0) throw new ImpactError('GDACS has no affected-area polygon for this flood event.', 404);
    const label = parsed.name || input.name?.trim() || `Flood event ${eventId}`;
    return {
      name: `${label} — affected area`,
      source: `GDACS flood zone${parsed.alertLevel ? ` (${parsed.alertLevel} alert)` : ''}`,
      rings: parsed.rings,
      extraSources: [{ name: 'GDACS flood geometry', ok: true }],
      notes: [],
    };
  }
  throw new ImpactError('source must be one of: bbox, polygons, storm, flood.', 400);
}

export function buildImpactHeadline(
  name: string,
  population: PopulationResult,
  roads: RoadsResult,
  coast: CoastResult,
): string {
  const fmt = (n: number) => Math.round(n).toLocaleString('en-US');
  // Keep one decimal for short lengths; round longer ones to whole km.
  const fmtKm = (n: number) => (n < 10 ? (Math.round(n * 10) / 10).toLocaleString('en-US') : fmt(n));
  const peoplePart = population.available && population.people !== null
    ? `${fmt(population.people)} people`
    : 'people not measured';
  const roadsPart = roads.available && roads.totalKm !== null
    ? `${fmtKm(roads.totalKm)} km of roads`
    : 'roads not measured';
  const coastPart = coast.available && coast.totalKm !== null
    ? `${fmtKm(coast.totalKm)} km of coast`
    : 'coast not measured';
  const sentence = `${peoplePart}, ${roadsPart} and ${coastPart} inside ${name}.`;
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

export function exposureLevelFor(people: number | null | undefined): ExposureLevel {
  if (people === null || people === undefined || !Number.isFinite(people)) return 'unknown';
  if (people >= 1_000_000) return 'very-high';
  if (people >= 100_000) return 'high';
  if (people >= 10_000) return 'moderate';
  return 'low';
}

export async function buildImpactForecast(input: ImpactInput): Promise<ImpactForecastResult> {
  const resolved = await resolveArea(input);
  const rings = resolved.rings.map(r => closeRing(simplifyRing(closeRing(r), MAX_RING_POINTS)));
  const bbox = bboxOfRings(rings);
  if (!bbox) throw new ImpactError('The area has no valid coordinates.', 400);
  if (bbox.lonMax - bbox.lonMin > 180 || bbox.latMax - bbox.latMin > 90) {
    throw new ImpactError('Area is too large (limit 180° longitude by 90° latitude).', 400);
  }
  const areaKm2 = areaOfRingsKm2(rings);
  if (!(areaKm2 > 0)) throw new ImpactError('The area polygon is empty.', 400);

  const [popRes, roadsRes, coastRes] = await Promise.allSettled([
    measurePopulation(rings),
    measureRoads(rings, bbox),
    measureCoast(rings, bbox),
  ]);
  const population: PopulationResult = popRes.status === 'fulfilled'
    ? popRes.value
    : { available: false, people: null, meanDensityPerKm2: null, cells: null, method: 'WorldPop 1 km population grid (zonal statistics)', reason: 'Population lookup failed.' };
  const roads: RoadsResult = roadsRes.status === 'fulfilled'
    ? roadsRes.value
    : { available: false, totalKm: null, byClass: [], zoom: null, tilesFetched: 0, tilesFailed: 0, detail: null, detailLabel: null, source: 'OpenStreetMap data via OpenFreeMap vector tiles', reason: 'Road lookup failed.' };
  const coast: CoastResult = coastRes.status === 'fulfilled'
    ? coastRes.value
    : { available: false, totalKm: null, source: 'Natural Earth coastline', reason: 'Coastline lookup failed.' };

  const notes = [...resolved.notes];
  notes.push(roads.available && roads.detailLabel
    ? `Road length counts ${roads.detailLabel} inside the area (zoom ${roads.zoom} tiles${roads.tilesFailed > 0 ? `, ${roads.tilesFailed} tile(s) missing` : ''}).`
    : `Roads: ${roads.reason || 'not measured'}`);
  notes.push(coast.available
    ? `Coast length uses the ${coast.source}.`
    : `Coast: ${coast.reason || 'not measured'}`);
  notes.push(population.available
    ? `Population is a ${population.method} estimate for the grid cells in the area.`
    : `Population: ${population.reason || 'not measured'}`);

  const sources: StormSourceStatus[] = [
    ...resolved.extraSources,
    { name: 'WorldPop population grid', ok: population.available, note: population.available ? undefined : population.reason },
    { name: 'OpenStreetMap roads (OpenFreeMap)', ok: roads.available, note: roads.available ? undefined : roads.reason },
    { name: 'Natural Earth coastline', ok: coast.available, note: coast.available ? (coast.reason || undefined) : coast.reason },
  ];

  const headline = buildImpactHeadline(resolved.name, population, roads, coast);
  return {
    generatedAt: Date.now(),
    area: {
      name: resolved.name,
      source: resolved.source,
      bbox,
      areaKm2: Math.round(areaKm2 * 10) / 10,
      polygons: rings,
    },
    population,
    roads,
    coast,
    headline,
    exposureLevel: exposureLevelFor(population.people),
    notes,
    sources,
  };
}
