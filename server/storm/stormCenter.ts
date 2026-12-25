/**
 * Storm Center — tropical cyclone forecast cone + satellite imagery loop.
 *
 * Data sources (all live, public, no API key):
 *  - NOAA NHC CurrentStorms.json: active storms.
 *  - NOAA NHC storm graphics GeoJSON: forecast cone, forecast track and points.
 *  - NOAA NHC storm_graphics directory listing: recent storms when none are active.
 *  - NASA GIBS WMS (GOES-East / GOES-West / Himawari clean infrared): loop frames.
 */

export interface StormBbox {
  lonMin: number;
  latMin: number;
  lonMax: number;
  latMax: number;
}

export interface StormCandidate {
  id: string;
  name: string;
  basin: string;
  active: boolean;
  advisoryNum: string | null;
  advisoryTime: string | null;
}

export interface StormPoint {
  lon: number;
  lat: number;
  tauHours: number | null;
  label: string;
  validAt: string | null;
  windKnots: number | null;
  windMph: number | null;
}

export interface SatelliteFrame {
  time: string;
  url: string;
}

export interface SatelliteInfo {
  layer: string;
  label: string;
  source: string;
  bbox: StormBbox;
  width: number;
  height: number;
  frames: SatelliteFrame[];
}

export interface SelectedStorm {
  id: string;
  name: string;
  stormType: string;
  basin: string;
  active: boolean;
  advisoryNum: string | null;
  advisoryTime: string | null;
  advisoryTimeIso: string | null;
  maxWindKnots: number | null;
  maxWindMph: number | null;
  maxGustMph: number | null;
  minimumPressure: number | null;
  movement: string | null;
  cone: { polygons: Array<Array<[number, number]>> };
  track: { line: Array<[number, number]>; points: StormPoint[] };
  satellite: SatelliteInfo;
}

export interface StormSourceStatus {
  name: string;
  ok: boolean;
  note?: string;
}

export interface StormCenterResult {
  generatedAt: number;
  storms: StormCandidate[];
  selected: SelectedStorm | null;
  notes: string[];
  sources: StormSourceStatus[];
}

export class StormError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.name = 'StormError';
    this.status = status;
  }
}

const NHC_ACTIVE_FEED = 'https://www.nhc.noaa.gov/CurrentStorms.json';
const NHC_GRAPHICS_BASE = 'https://www.nhc.noaa.gov/storm_graphics/';
const NHC_ARCHIVE_PAGE = 'https://www.nhc.noaa.gov/gis/archive_forecast.php';
const GIBS_WMS = 'https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi';

export const SATELLITE_LAYERS: Record<string, string> = {
  'GOES-East_ABI_Band13_Clean_Infrared': 'GOES-East clean infrared (Band 13)',
  'GOES-West_ABI_Band13_Clean_Infrared': 'GOES-West clean infrared (Band 13)',
  'Himawari_AHI_Band13_Clean_Infrared': 'Himawari-9 clean infrared (Band 13)',
};

const FRAME_WIDTH = 480;
const FRAME_HEIGHT = 360;
const FRAME_COUNT = 12;
const FRAME_STEP_MIN = 10;
const FRAME_MIN_BYTES = 8000; // Smaller PNGs are uniform (no imagery at that time).
const LISTING_TTL_MS = 6 * 60 * 60 * 1000;
const DETAIL_TTL_MS = 30 * 60 * 1000;

const TZ_OFFSETS: Record<string, number> = {
  UTC: 0, GMT: 0, AST: -4, ADT: -3, EST: -5, EDT: -4, CST: -6, CDT: -5,
  MST: -7, MDT: -6, PST: -8, PDT: -7, AKST: -9, AKDT: -8, HST: -10,
  SST: -11, CHST: 10, CVT: -1,
};

const MONTHS: Record<string, number> = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};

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
  if (ttlCache.size > 60) ttlCache.clear();
  ttlCache.set(key, { exp: now + ttlMs, val });
}

async function fetchText(url: string, timeoutMs: number): Promise<string> {
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { 'User-Agent': 'Terranoetis/1.0 (storm-center)' } });
  if (!resp.ok) throw new Error(`upstream ${resp.status}`);
  return resp.text();
}

/* ── Pure parsers (unit tested) ──────────────────────────────── */

/**
 * Parse an NHC advisory time string like "500 PM AST Thu Oct 22 2026"
 * into an ISO UTC string. Returns null when the string is not understood.
 */
export function parseAdvisoryTime(text: unknown): string | null {
  if (typeof text !== 'string') return null;
  const m = text.trim().match(/^(\d{1,2})(\d{2})\s*(AM|PM)\s*([A-Z]{2,5})\s+[A-Za-z]{3}\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{4})$/);
  if (!m) return null;
  let hour = Number(m[1]);
  const minute = Number(m[2]);
  const ampm = m[3];
  const tz = TZ_OFFSETS[m[4]];
  const month = MONTHS[m[5].toUpperCase()];
  const day = Number(m[6]);
  const year = Number(m[7]);
  if (!Number.isFinite(hour) || hour < 1 || hour > 12 || minute > 59) return null;
  if (tz === undefined || month === undefined || !Number.isFinite(day) || day < 1 || day > 31) return null;
  if (ampm === 'AM' && hour === 12) hour = 0;
  if (ampm === 'PM' && hour !== 12) hour += 12;
  const utc = Date.UTC(year, month, day, hour, minute) - tz * 3600 * 1000;
  if (!Number.isFinite(utc)) return null;
  return new Date(utc).toISOString();
}

/** Round an ISO time down to the nearest step (default 10 minutes). */
export function floorToStep(isoMs: number, stepMin = 10): string {
  const step = stepMin * 60 * 1000;
  return new Date(Math.floor(isoMs / step) * step).toISOString();
}

/** Parse the Apache directory listing of /storm_graphics/ into slot dirs with mtimes. */
export function parseSlotListing(html: string): Array<{ slot: string; modifiedMs: number }> {
  const out: Array<{ slot: string; modifiedMs: number }> = [];
  const re = /<a href="((?:AT|EP|CP)\d{2})\/">[^<]*<\/a>\s*<\/td><td align="right">\s*(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const modifiedMs = Date.parse(`${m[2].replace(' ', 'T')}:00Z`);
    if (Number.isFinite(modifiedMs)) out.push({ slot: m[1], modifiedMs });
  }
  return out;
}

/** Find the latest storm ID (e.g. AL102026) in a slot directory listing. */
export function findStormIdInSlot(html: string): string | null {
  const m = html.match(/\b([A-Z]{2}\d{6})_CONE_latest\.geojson\b/);
  return m ? m[1] : null;
}

/** Parse the NHC GIS archive page for one year into storm ids and names (in page order). */
export function parseArchivePage(html: string, year: number): Array<{ id: string; name: string }> {
  const out: Array<{ id: string; name: string }> = [];
  const seen = new Set<string>();
  const re = /archive_forecast_results\.php\?id=([a-z]{2})(\d{2})&(?:amp;)?year=(\d{4})(?:&(?:amp;)?name=([^"']+))?/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const basin = m[1].toUpperCase();
    const num = m[2];
    const y = Number(m[3]) || year;
    const id = `${basin}${num}${y}`;
    if (seen.has(id)) continue;
    seen.add(id);
    let name = id;
    if (m[4]) {
      const raw = m[4].replace(/&amp;/g, '&').replace(/\+/g, ' ');
      try { name = decodeURIComponent(raw); } catch { name = raw; }
    }
    out.push({ id, name });
  }
  return out;
}

/** Modification time of the *_CONE_latest.geojson row in a slot directory listing. */
export function parseConeFileTime(html: string, stormId: string): number | null {
  const needle = `${stormId}_CONE_latest.geojson`;
  const idx = html.indexOf(needle);
  if (idx < 0) return null;
  const row = html.slice(idx, idx + 400);
  const m = row.match(/<td align="right">\s*(\d{4}-\d{2}-\d{2} \d{2}:\d{2})/);
  if (!m) return null;
  const ms = Date.parse(`${m[1].replace(' ', 'T')}:00Z`);
  return Number.isFinite(ms) ? ms : null;
}

/** Map a storm ID (AL102026) to its storm_graphics slot directory (AT10). */
export function slotForStormId(id: string): string | null {
  const m = id.toUpperCase().match(/^(AL|EP|CP)(\d{2})(\d{4})$/);
  if (!m) return null;
  const prefix = m[1] === 'AL' ? 'AT' : m[1];
  return `${prefix}${m[2]}`;
}

function toLonLat(pair: unknown): [number, number] | null {
  if (!Array.isArray(pair) || pair.length < 2) return null;
  const lon = Number(pair[0]);
  const lat = Number(pair[1]);
  if (!Number.isFinite(lon) || !Number.isFinite(lat)) return null;
  return [lon, lat];
}

/** Reduce a long ring to at most maxPoints vertices. Keeps the closing shape. */
export function simplifyRing(ring: Array<[number, number]>, maxPoints = 240): Array<[number, number]> {
  if (ring.length <= maxPoints) return ring;
  const stride = Math.ceil(ring.length / maxPoints);
  const out: Array<[number, number]> = [];
  for (let i = 0; i < ring.length; i += stride) out.push(ring[i]);
  const last = ring[ring.length - 1];
  const prev = out[out.length - 1];
  if (!prev || prev[0] !== last[0] || prev[1] !== last[1]) out.push(last);
  return out;
}

export interface ConeMeta {
  storm?: string;
  stormName?: string;
  atcfid?: string;
  advisoryNum?: string;
  advisoryDate?: string;
  stormType?: string;
  basin?: string;
}

/** Extract the outer ring of every cone polygon from NHC cone GeoJSON. */
export function parseConeGeoJson(geo: unknown): { polygons: Array<Array<[number, number]>>; meta: ConeMeta } {
  const polygons: Array<Array<[number, number]>> = [];
  let meta: ConeMeta = {};
  const features = (geo as { features?: unknown[] } | null)?.features;
  if (!Array.isArray(features)) return { polygons, meta };
  for (const f of features) {
    const ft = f as { geometry?: { type?: string; coordinates?: unknown }; properties?: Record<string, unknown> };
    if (Object.keys(meta).length === 0 && ft.properties) {
      const p = ft.properties;
      meta = {
        storm: typeof p.storm === 'string' ? p.storm : undefined,
        stormName: typeof p.stormName === 'string' ? p.stormName : undefined,
        atcfid: typeof p.atcfid === 'string' ? p.atcfid : undefined,
        advisoryNum: p.advisoryNum != null ? String(p.advisoryNum) : undefined,
        advisoryDate: typeof p.advisoryDate === 'string' ? p.advisoryDate : undefined,
        stormType: typeof p.stormType === 'string' ? p.stormType : undefined,
        basin: typeof p.basin === 'string' ? p.basin : undefined,
      };
    }
    const g = ft.geometry;
    if (!g || !Array.isArray(g.coordinates)) continue;
    if (g.type === 'Polygon') {
      const outer = (g.coordinates as unknown[])[0];
      if (Array.isArray(outer)) {
        const ring = outer.map(toLonLat).filter(Boolean) as Array<[number, number]>;
        if (ring.length >= 3) polygons.push(simplifyRing(ring));
      }
    } else if (g.type === 'MultiPolygon') {
      for (const poly of g.coordinates as unknown[]) {
        const outer = Array.isArray(poly) ? poly[0] : null;
        if (Array.isArray(outer)) {
          const ring = outer.map(toLonLat).filter(Boolean) as Array<[number, number]>;
          if (ring.length >= 3) polygons.push(simplifyRing(ring));
        }
      }
    }
  }
  return { polygons, meta };
}

/** Extract ordered forecast point labels ("5 PM Thu") from the TrackLabels GeoJSON. */
export function parseLabelsGeoJson(geo: unknown): string[] {
  const labels: string[] = [];
  const features = (geo as { features?: unknown[] } | null)?.features;
  if (!Array.isArray(features)) return labels;
  for (const f of features) {
    const ft = f as { geometry?: { type?: string }; properties?: Record<string, unknown> };
    if (ft.geometry?.type !== 'Point' || !ft.properties) continue;
    if (ft.properties.name !== 'Label Point') continue;
    if (typeof ft.properties.label_en === 'string') labels.push(ft.properties.label_en);
  }
  return labels;
}

function htmlToText(html: unknown): string {
  return String(html ?? '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface TrackMeta {
  storm?: string;
  stormName?: string;
  atcfid?: string;
  advisoryNum?: string;
  pubAdvTime?: string;
  stormType?: string;
  basin?: string;
  maxWindKnots?: number;
  maxWindMph?: number;
  maxGustMph?: number;
  minimumPressure?: number;
  movement?: string;
}

function numOrUndef(v: unknown): number | undefined {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** Extract the forecast line, forecast points and advisory metadata from NHC track GeoJSON. */
export function parseTrackGeoJson(geo: unknown, labels: string[] = []): { line: Array<[number, number]>; points: StormPoint[]; meta: TrackMeta } {
  const points: StormPoint[] = [];
  let line: Array<[number, number]> = [];
  let meta: TrackMeta = {};
  const features = (geo as { features?: unknown[] } | null)?.features;
  if (!Array.isArray(features)) return { line, points, meta };

  for (const f of features) {
    const ft = f as { geometry?: { type?: string; coordinates?: unknown }; properties?: Record<string, unknown> };
    const g = ft.geometry;
    const p = ft.properties ?? {};

    if (Object.keys(meta).length === 0 && g?.type === 'LineString' && p.atcfid) {
      meta = {
        storm: typeof p.storm === 'string' ? p.storm : undefined,
        stormName: typeof p.stormName === 'string' ? p.stormName : undefined,
        atcfid: typeof p.atcfid === 'string' ? p.atcfid : undefined,
        advisoryNum: p.advisoryNum != null ? String(p.advisoryNum) : undefined,
        pubAdvTime: typeof p.pubAdvTime === 'string' ? p.pubAdvTime : undefined,
        stormType: typeof p.stormType === 'string' ? p.stormType : undefined,
        basin: typeof p.basin === 'string' ? p.basin : undefined,
        maxWindKnots: numOrUndef(p.maxWindKnots),
        maxWindMph: numOrUndef(p.maxWindMPH),
        maxGustMph: numOrUndef(p.maxGustMPH),
        minimumPressure: numOrUndef(p.minimumPressure),
        movement: typeof p.stormMovement === 'string' ? p.stormMovement : undefined,
      };
    }

    if (g?.type === 'LineString' && Array.isArray(g.coordinates)) {
      const coords = g.coordinates.map(toLonLat).filter(Boolean) as Array<[number, number]>;
      if (coords.length > line.length) line = coords;
      continue;
    }

    if (g?.type === 'Point') {
      const pt = toLonLat(g.coordinates);
      if (!pt) continue;
      const text = htmlToText(p.description);
      let tauHours: number | null = null;
      if (/Advisory Information/i.test(text)) tauHours = 0;
      else {
        const hm = text.match(/(\d+)\s*hr Forecast/i);
        if (hm) tauHours = Number(hm[1]);
      }
      const wm = text.match(/Maximum Wind:\s*(\d+)\s*knots\s*\((\d+)\s*mph\)/i);
      const va = text.match(/Valid at:\s*(.*?)\s*Location:/i);
      const idx = points.length;
      points.push({
        lon: pt[0],
        lat: pt[1],
        tauHours,
        label: labels[idx] ?? (tauHours === 0 ? 'Now' : tauHours !== null ? `+${tauHours}h` : ''),
        validAt: va ? va[1] : null,
        windKnots: wm ? Number(wm[1]) : null,
        windMph: wm ? Number(wm[2]) : null,
      });
    }
  }
  return { line, points, meta };
}

/** Pick the geostationary satellite that covers the storm longitude. */
export function chooseSatelliteLayer(lon: number): { layer: string; label: string } {
  let layer: string;
  if (lon > 100 || lon < -160) layer = 'Himawari_AHI_Band13_Clean_Infrared';
  else if (lon < -105) layer = 'GOES-West_ABI_Band13_Clean_Infrared';
  else layer = 'GOES-East_ABI_Band13_Clean_Infrared';
  return { layer, label: SATELLITE_LAYERS[layer] };
}

/** Grow the storm bounds into a padded 4:3 frame that covers the whole cone and track. */
export function expandSatelliteBbox(bbox: StormBbox): StormBbox {
  const centerLon = (bbox.lonMin + bbox.lonMax) / 2;
  const centerLat = (bbox.latMin + bbox.latMax) / 2;
  let lonSpan = Math.max(bbox.lonMax - bbox.lonMin, 24) * 1.15;
  let latSpan = Math.max(bbox.latMax - bbox.latMin, 18) * 1.15;
  // Match the 4:3 image aspect ratio.
  if (lonSpan < latSpan * (FRAME_WIDTH / FRAME_HEIGHT)) lonSpan = latSpan * (FRAME_WIDTH / FRAME_HEIGHT);
  else latSpan = lonSpan * (FRAME_HEIGHT / FRAME_WIDTH);
  const round = (v: number) => Math.round(v * 1000) / 1000;
  return {
    lonMin: round(Math.max(-180, centerLon - lonSpan / 2)),
    lonMax: round(Math.min(180, centerLon + lonSpan / 2)),
    latMin: round(Math.max(-85, centerLat - latSpan / 2)),
    latMax: round(Math.min(85, centerLat + latSpan / 2)),
  };
}

/** Build ISO frame times, oldest first, ending at the base time. */
export function buildFrameTimes(baseIso: string, count = FRAME_COUNT, stepMin = FRAME_STEP_MIN): string[] {
  const baseMs = Date.parse(baseIso);
  if (!Number.isFinite(baseMs)) return [];
  const step = stepMin * 60 * 1000;
  const roundedBase = Math.floor(baseMs / step) * step;
  const times: string[] = [];
  for (let i = count - 1; i >= 0; i--) {
    times.push(`${new Date(roundedBase - i * step).toISOString().slice(0, 19)}Z`);
  }
  return times;
}

export interface FrameParams {
  layer: string;
  time: string;
  bbox: StormBbox;
  width: number;
  height: number;
}

/** Validate the query string of GET /api/storm/frame. */
export function parseFrameQuery(q: Record<string, unknown>): { ok: true; params: FrameParams } | { ok: false; error: string } {
  const layer = typeof q.layer === 'string' ? q.layer : '';
  if (!(layer in SATELLITE_LAYERS)) return { ok: false, error: 'Unknown satellite layer.' };
  const time = typeof q.time === 'string' ? q.time : '';
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{3})?)?Z$/.test(time) || !Number.isFinite(Date.parse(time))) {
    return { ok: false, error: 'time must be an ISO UTC time (YYYY-MM-DDTHH:MM:SSZ).' };
  }
  const rawBbox = typeof q.bbox === 'string' ? q.bbox : '';
  const parts = rawBbox.split(',').map(Number);
  if (parts.length !== 4 || parts.some(v => !Number.isFinite(v))) {
    return { ok: false, error: 'bbox must be lonMin,latMin,lonMax,latMax.' };
  }
  const [lonMin, latMin, lonMax, latMax] = parts;
  if (lonMin >= lonMax || latMin >= latMax) return { ok: false, error: 'bbox min values must be less than max values.' };
  if (lonMin < -180 || lonMax > 180 || latMin < -90 || latMax > 90) return { ok: false, error: 'bbox is out of range.' };
  const clampDim = (v: unknown, fallback: number) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(800, Math.max(64, Math.round(n)));
  };
  return {
    ok: true,
    params: {
      layer, time,
      bbox: { lonMin, latMin, lonMax, latMax },
      width: clampDim(q.w, FRAME_WIDTH),
      height: clampDim(q.h, FRAME_HEIGHT),
    },
  };
}

/** Build the NASA GIBS WMS 1.1.1 GetMap URL for one satellite frame. */
export function buildGibsUrl(params: FrameParams): string {
  const { layer, time, bbox, width, height } = params;
  const qs = new URLSearchParams({
    SERVICE: 'WMS',
    VERSION: '1.1.1',
    REQUEST: 'GetMap',
    LAYERS: layer,
    TIME: time,
    FORMAT: 'image/png',
    STYLES: '',
    WIDTH: String(width),
    HEIGHT: String(height),
    SRS: 'EPSG:4326',
    BBOX: `${bbox.lonMin},${bbox.latMin},${bbox.lonMax},${bbox.latMax}`,
    TRANSPARENT: 'FALSE',
  });
  return `${GIBS_WMS}?${qs.toString()}`;
}

/* ── Satellite frame proxy cache ─────────────────────────────── */

interface FrameCacheEntry { contentType: string; buffer: Buffer }
const frameCache = new Map<string, FrameCacheEntry>();
const FRAME_CACHE_MAX = 30;
const FRAME_FETCH_TIMEOUT_MS = 20_000;

export async function fetchStormFrame(params: FrameParams): Promise<FrameCacheEntry> {
  const key = buildGibsUrl(params);
  const hit = frameCache.get(key);
  if (hit) return hit;
  let resp: Response;
  try {
    resp = await fetch(key, { signal: AbortSignal.timeout(FRAME_FETCH_TIMEOUT_MS), headers: { 'User-Agent': 'Terranoetis/1.0 (storm-center)' } });
  } catch (err) {
    throw new StormError(`Satellite image service did not answer: ${err instanceof Error ? err.message : String(err)}`, 504);
  }
  if (!resp.ok) throw new StormError(`Satellite image service returned HTTP ${resp.status}.`, resp.status === 404 ? 404 : 502);
  const contentType = resp.headers.get('content-type') || '';
  if (!contentType.startsWith('image/')) throw new StormError('Satellite image service returned no image.', 502);
  const buffer = Buffer.from(await resp.arrayBuffer());
  if (buffer.length < FRAME_MIN_BYTES) throw new StormError('No satellite imagery for this time.', 404);
  if (frameCache.size >= FRAME_CACHE_MAX) {
    const oldest = frameCache.keys().next().value;
    if (oldest !== undefined) frameCache.delete(oldest);
  }
  const entry = { contentType, buffer };
  frameCache.set(key, entry);
  return entry;
}

/* ── Storm discovery ─────────────────────────────────────────── */

interface ActiveNhcStorm {
  id?: string;
  name?: string;
  classification?: string;
  intensity?: number;
  pressure?: number;
  lastUpdate?: string;
}

async function fetchActiveCandidates(): Promise<{ candidates: StormCandidate[]; ok: boolean; note?: string }> {
  try {
    const text = await fetchText(NHC_ACTIVE_FEED, 12_000);
    const data = JSON.parse(text) as { activeStorms?: ActiveNhcStorm[] };
    const candidates: StormCandidate[] = (data.activeStorms ?? []).map(s => {
      const id = String(s.id ?? '').toUpperCase();
      return {
        id,
        name: s.name || id || 'Unnamed storm',
        basin: id.slice(0, 2) || 'AL',
        active: true,
        advisoryNum: null,
        advisoryTime: typeof s.lastUpdate === 'string' ? s.lastUpdate : null,
      };
    }).filter(c => /^[A-Z]{2}\d{6}$/.test(c.id));
    return { candidates, ok: true, note: candidates.length ? `${candidates.length} active` : 'no active storms' };
  } catch (err) {
    return { candidates: [], ok: false, note: err instanceof Error ? err.message : String(err) };
  }
}

async function fetchArchiveYear(year: number): Promise<Array<{ id: string; name: string }>> {
  const html = await fetchText(`${NHC_ARCHIVE_PAGE}?year=${year}`, 20_000);
  return parseArchivePage(html, year);
}

/** Latest 3 storm links per basin from the archive page, so recent storms come first. */
export function pickRecentArchiveIds(list: Array<{ id: string; name: string }>, perBasin = 3): Array<{ id: string; name: string }> {
  const byBasin = new Map<string, Array<{ id: string; name: string }>>();
  for (const entry of list) {
    const basin = entry.id.slice(0, 2);
    const arr = byBasin.get(basin) ?? [];
    arr.push(entry);
    byBasin.set(basin, arr);
  }
  const out: Array<{ id: string; name: string }> = [];
  for (const arr of byBasin.values()) out.push(...arr.slice(-perBasin));
  return out;
}

async function fetchRecentCandidates(): Promise<{ candidates: StormCandidate[]; ok: boolean; note?: string }> {
  const cached = cacheGet<StormCandidate[]>('storm:recent');
  if (cached) return { candidates: cached, ok: true };
  try {
    const year = new Date().getUTCFullYear();
    let archive = await fetchArchiveYear(year);
    if (archive.length === 0) archive = await fetchArchiveYear(year - 1);
    const shortlist = pickRecentArchiveIds(archive, 3);
    if (shortlist.length === 0) return { candidates: [], ok: false, note: 'no recent storms found' };

    const withTimes = await Promise.allSettled(shortlist.map(async entry => {
      const slot = slotForStormId(entry.id);
      if (!slot) return null;
      const html = await fetchText(`${NHC_GRAPHICS_BASE}${slot}/`, 15_000);
      const modifiedMs = parseConeFileTime(html, entry.id);
      if (modifiedMs === null) return null;
      return { entry, modifiedMs };
    }));

    const candidates: StormCandidate[] = [];
    for (const r of withTimes) {
      if (r.status !== 'fulfilled' || !r.value) continue;
      const { entry } = r.value;
      candidates.push({
        id: entry.id,
        name: entry.name,
        basin: entry.id.slice(0, 2),
        active: false,
        advisoryNum: null,
        advisoryTime: null,
      });
    }
    candidates.sort((a, b) => {
      const ta = withTimes.find(r => r.status === 'fulfilled' && r.value?.entry.id === a.id);
      const tb = withTimes.find(r => r.status === 'fulfilled' && r.value?.entry.id === b.id);
      const ma = ta && ta.status === 'fulfilled' && ta.value ? ta.value.modifiedMs : 0;
      const mb = tb && tb.status === 'fulfilled' && tb.value ? tb.value.modifiedMs : 0;
      return mb - ma;
    });
    cacheSet('storm:recent', candidates, LISTING_TTL_MS);
    return { candidates, ok: true, note: candidates.length ? `${candidates.length} recent` : 'no recent storms' };
  } catch (err) {
    return { candidates: [], ok: false, note: err instanceof Error ? err.message : String(err) };
  }
}

/* ── Build the selected storm ────────────────────────────────── */

async function fetchStormGeoJson(id: string, kind: 'CONE' | 'TRACK' | 'TrackLabels'): Promise<unknown> {
  const slot = slotForStormId(id);
  if (!slot) throw new Error(`Unsupported storm id: ${id}`);
  const url = `${NHC_GRAPHICS_BASE}${slot}/${id}_${kind}_latest.geojson`;
  const text = await fetchText(url, 20_000);
  return JSON.parse(text);
}

function boundsFromGeometry(polygons: Array<Array<[number, number]>>, line: Array<[number, number]>, points: StormPoint[]): StormBbox | null {
  let lonMin = Infinity, lonMax = -Infinity, latMin = Infinity, latMax = -Infinity;
  const add = (lon: number, lat: number) => {
    if (!Number.isFinite(lon) || !Number.isFinite(lat)) return;
    if (lon < lonMin) lonMin = lon;
    if (lon > lonMax) lonMax = lon;
    if (lat < latMin) latMin = lat;
    if (lat > latMax) latMax = lat;
  };
  for (const ring of polygons) for (const [lon, lat] of ring) add(lon, lat);
  for (const [lon, lat] of line) add(lon, lat);
  for (const p of points) add(p.lon, p.lat);
  if (!Number.isFinite(lonMin) || !Number.isFinite(latMin)) return null;
  return { lonMin, latMin, lonMax, latMax };
}

/**
 * List active and recent NHC storms (shared by the Storm Center and the
 * Impact Forecaster). Sources are returned so callers can report failures.
 */
export async function listStormCandidates(): Promise<{ storms: StormCandidate[]; sources: StormSourceStatus[] }> {
  const sources: StormSourceStatus[] = [];
  const [activeRes, recentRes] = await Promise.allSettled([fetchActiveCandidates(), fetchRecentCandidates()]);
  const active = activeRes.status === 'fulfilled' ? activeRes.value : { candidates: [], ok: false, note: 'request failed' };
  const recent = recentRes.status === 'fulfilled' ? recentRes.value : { candidates: [], ok: false, note: 'request failed' };
  sources.push({ name: 'NOAA NHC active storms', ok: active.ok, note: active.note });
  sources.push({ name: 'NOAA NHC recent storms', ok: recent.ok, note: recent.note });
  const storms: StormCandidate[] = [];
  for (const c of [...(active.ok ? active.candidates : []), ...(recent.ok ? recent.candidates : [])]) {
    if (!storms.some(s => s.id === c.id)) storms.push(c);
  }
  return { storms, sources };
}

export interface StormCenterInput {
  stormId?: string;
  nowMs?: number;
}

export async function buildStormCenter(input: StormCenterInput = {}): Promise<StormCenterResult> {
  const nowMs = input.nowMs ?? Date.now();
  const notes: string[] = [];
  const { storms, sources } = await listStormCandidates();

  const requested = (input.stormId || '').trim().toUpperCase();
  const selectedId = requested && /^[A-Z]{2}\d{6}$/.test(requested)
    ? requested
    : storms[0]?.id ?? '';
  const cachedSelected = selectedId ? cacheGet<SelectedStorm>(`storm:selected:${selectedId}:${Math.floor(nowMs / DETAIL_TTL_MS)}`) : null;

  if (!selectedId) {
    notes.push('No active storms and no recent NHC storms were found.');
    return { generatedAt: nowMs, storms: [], selected: null, notes, sources };
  }

  let selected: SelectedStorm | null = cachedSelected;
  if (!selected) {
    const candidate = storms.find(s => s.id === selectedId);
    const [coneRes, trackRes, labelRes] = await Promise.allSettled([
      fetchStormGeoJson(selectedId, 'CONE'),
      fetchStormGeoJson(selectedId, 'TRACK'),
      fetchStormGeoJson(selectedId, 'TrackLabels'),
    ]);
    const coneOk = coneRes.status === 'fulfilled';
    const trackOk = trackRes.status === 'fulfilled';
    sources.push({ name: 'NOAA NHC forecast cone', ok: coneOk, note: coneOk ? undefined : 'cone data unavailable' });
    sources.push({ name: 'NOAA NHC forecast track', ok: trackOk, note: trackOk ? undefined : 'track data unavailable' });

    if (!coneOk && !trackOk) {
      notes.push(`NHC forecast data for ${selectedId} is not available right now.`);
      return { generatedAt: nowMs, storms, selected: null, notes, sources };
    }

    const cone = coneOk ? parseConeGeoJson(coneRes.value) : { polygons: [], meta: {} as ConeMeta };
    const labels = labelRes.status === 'fulfilled' ? parseLabelsGeoJson(labelRes.value) : [];
    const track = trackOk ? parseTrackGeoJson(trackRes.value, labels) : { line: [], points: [], meta: {} as TrackMeta };

    const id = selectedId;
    const name = track.meta.storm || cone.meta.storm || candidate?.name || id;
    const stormType = track.meta.stormType || cone.meta.stormType || '';
    const basin = (track.meta.basin || cone.meta.basin || candidate?.basin || id.slice(0, 2)).toUpperCase();
    const advisoryNum = track.meta.advisoryNum ?? cone.meta.advisoryNum ?? candidate?.advisoryNum ?? null;
    const activeFlag = candidate?.active ?? false;
    const advisoryText = track.meta.pubAdvTime || cone.meta.advisoryDate || candidate?.advisoryTime || null;
    const advisoryTimeIso = parseAdvisoryTime(advisoryText) ?? (candidate?.advisoryTime && /^\d{4}-\d{2}-\d{2}T/.test(candidate.advisoryTime) ? candidate.advisoryTime : null);

    const bboxRaw = boundsFromGeometry(cone.polygons, track.line, track.points);
    if (!bboxRaw) {
      notes.push('The forecast geometry for this storm is empty.');
      return { generatedAt: nowMs, storms, selected: null, notes, sources };
    }
    const satBbox = expandSatelliteBbox(bboxRaw);

    // Reference point for satellite choice: current storm position if known.
    const refLon = track.points[0]?.lon ?? track.line[0]?.[0] ?? (bboxRaw.lonMin + bboxRaw.lonMax) / 2;
    const sat = chooseSatelliteLayer(refLon);

    // Active storms: loop near now (imagery lags a little). Past storms: loop at advisory time.
    const baseIso = activeFlag || !advisoryTimeIso
      ? floorToStep(nowMs - 30 * 60 * 1000, FRAME_STEP_MIN)
      : advisoryTimeIso;
    const times = buildFrameTimes(baseIso, FRAME_COUNT, FRAME_STEP_MIN);
    const frames: SatelliteFrame[] = times.map(time => {
      const qs = new URLSearchParams({
        layer: sat.layer,
        time,
        bbox: `${satBbox.lonMin},${satBbox.latMin},${satBbox.lonMax},${satBbox.latMax}`,
        w: String(FRAME_WIDTH),
        h: String(FRAME_HEIGHT),
      });
      return { time, url: `/api/storm/frame?${qs.toString()}` };
    });

    selected = {
      id,
      name,
      stormType,
      basin,
      active: activeFlag,
      advisoryNum,
      advisoryTime: advisoryText,
      advisoryTimeIso,
      maxWindKnots: track.meta.maxWindKnots ?? null,
      maxWindMph: track.meta.maxWindMph ?? null,
      maxGustMph: track.meta.maxGustMph ?? null,
      minimumPressure: track.meta.minimumPressure ?? null,
      movement: track.meta.movement ?? null,
      cone: { polygons: cone.polygons },
      track: { line: track.line, points: track.points },
      satellite: {
        layer: sat.layer,
        label: sat.label,
        source: 'NASA GIBS',
        bbox: satBbox,
        width: FRAME_WIDTH,
        height: FRAME_HEIGHT,
        frames,
      },
    };
    cacheSet(`storm:selected:${selectedId}:${Math.floor(nowMs / DETAIL_TTL_MS)}`, selected, DETAIL_TTL_MS);
  }

  return { generatedAt: nowMs, storms, selected, notes, sources };
}
