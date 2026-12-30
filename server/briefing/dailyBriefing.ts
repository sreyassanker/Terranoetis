export interface BriefingArea {
  name: string;
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

export type BriefingSeverity = 'high' | 'medium' | 'low' | 'info';

export interface BriefingItem {
  id: string;
  title: string;
  detail: string;
  severity: BriefingSeverity;
  time: string | null;
  lat: number | null;
  lon: number | null;
  url?: string;
  areaNames: string[];
}

export interface BriefingSection {
  key: 'storms' | 'alerts' | 'earthquakes' | 'events';
  title: string;
  total: number;
  items: BriefingItem[];
}

export interface BriefingSourceStatus {
  name: string;
  ok: boolean;
  note?: string;
}

export interface DailyBriefingResult {
  window: { since: string; until: string; hours: number };
  headline: string;
  sections: BriefingSection[];
  areaNames: string[];
  itemsInAreas: number;
  sources: BriefingSourceStatus[];
  generatedAt: number;
}

const MAX_HISTORY_DAYS = 7;
const USGS_FEED = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/4.5_week.geojson';
const GDACS_FEED = 'https://www.gdacs.org/gdacsapi/api/events/geteventlist/SEARCH?fromDate=&toDate=&alertlevel=&eventlist=&country=';
const EONET_FEED = 'https://eonet.gsfc.nasa.gov/api/v3/events?days=7&status=open';
const NHC_FEED = 'https://www.nhc.noaa.gov/CurrentStorms.json';
const FETCH_TIMEOUT_MS = 10_000;
const GDACS_TIMEOUT_MS = 5_000;
const ITEMS_PER_SECTION = 5;
const GDACS_CACHE_TTL_MS = 10 * 60 * 1000;
let gdacsLastGood: { data: unknown; expiresAt: number } | null = null;

const GDACS_TYPE_LABELS: Record<string, string> = {
  EQ: 'Earthquake',
  TC: 'Tropical cyclone',
  FL: 'Flood',
  VO: 'Volcano',
  WF: 'Wildfire',
  DR: 'Drought',
};

/** Clamp the requested "since" time to a valid, bounded window. */
export function normalizeSince(raw: unknown, nowMs: number = Date.now()): { sinceMs: number; defaulted: boolean } {
  const maxBackMs = MAX_HISTORY_DAYS * 24 * 60 * 60 * 1000;
  const defaultSince = nowMs - 24 * 60 * 60 * 1000;
  if (typeof raw !== 'string' || !raw) return { sinceMs: defaultSince, defaulted: true };
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) return { sinceMs: defaultSince, defaulted: true };
  if (parsed >= nowMs) return { sinceMs: nowMs - 60 * 60 * 1000, defaulted: false };
  if (parsed < nowMs - maxBackMs) return { sinceMs: nowMs - maxBackMs, defaulted: false };
  return { sinceMs: parsed, defaulted: false };
}

export function inBbox(lat: number, lon: number, area: BriefingArea): boolean {
  return lat >= area.latMin && lat <= area.latMax && lon >= area.lonMin && lon <= area.lonMax;
}

function areasFor(lat: number | null, lon: number | null, areas: BriefingArea[]): string[] {
  if (lat === null || lon === null || areas.length === 0) return [];
  return areas.filter(a => inBbox(lat, lon, a)).map(a => a.name);
}

function toIso(value: unknown): string | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

interface RawFeature {
  id?: string;
  geometry?: { coordinates?: unknown };
  properties?: Record<string, unknown>;
}

export function buildEarthquakes(feed: unknown, sinceMs: number, areas: BriefingArea[]): BriefingItem[] {
  const features = (feed as { features?: RawFeature[] } | null)?.features;
  if (!Array.isArray(features)) return [];
  const items: BriefingItem[] = [];
  for (const f of features) {
    const p = f.properties ?? {};
    const timeMs = typeof p.time === 'number' ? p.time : Date.parse(String(p.time ?? ''));
    if (!Number.isFinite(timeMs) || timeMs < sinceMs) continue;
    const coords = Array.isArray(f.geometry?.coordinates) ? (f.geometry!.coordinates as number[]) : [];
    const lon = typeof coords[0] === 'number' ? coords[0] : null;
    const lat = typeof coords[1] === 'number' ? coords[1] : null;
    const depth = typeof coords[2] === 'number' ? coords[2] : null;
    const mag = typeof p.mag === 'number' ? p.mag : null;
    if (mag === null) continue;
    const place = typeof p.place === 'string' && p.place ? p.place : 'unknown location';
    items.push({
      id: String(f.id ?? `eq-${timeMs}`),
      title: `M${mag.toFixed(1)} earthquake — ${place}`,
      detail: depth !== null ? `Depth ${depth.toFixed(0)} km` : 'Magnitude from USGS',
      severity: mag >= 6 ? 'high' : mag >= 5.5 ? 'medium' : 'low',
      time: new Date(timeMs).toISOString(),
      lat,
      lon,
      url: typeof p.url === 'string' ? p.url : undefined,
      areaNames: areasFor(lat, lon, areas),
    });
  }
  return items.sort((a, b) => (b.time ?? '').localeCompare(a.time ?? ''));
}

export function buildGdacs(feed: unknown, sinceMs: number, areas: BriefingArea[]): BriefingItem[] {
  const features = (feed as { features?: RawFeature[] } | null)?.features;
  if (!Array.isArray(features)) return [];
  const items: BriefingItem[] = [];
  for (const f of features) {
    const p = f.properties ?? {};
    const modifiedMs = Date.parse(String(p.datemodified ?? ''));
    const toMs = Date.parse(String(p.todate ?? ''));
    const isCurrent = p.iscurrent === true;
    if (!isCurrent && !(Number.isFinite(modifiedMs) && modifiedMs >= sinceMs) && !(Number.isFinite(toMs) && toMs >= sinceMs)) {
      continue;
    }
    const coords = Array.isArray(f.geometry?.coordinates) ? (f.geometry!.coordinates as number[]) : [];
    const lon = typeof coords[0] === 'number' ? coords[0] : null;
    const lat = typeof coords[1] === 'number' ? coords[1] : null;
    const level = typeof p.alertlevel === 'string' ? p.alertlevel : 'Green';
    const typeCode = typeof p.eventtype === 'string' ? p.eventtype : '';
    const typeLabel = GDACS_TYPE_LABELS[typeCode] ?? typeCode ?? 'Event';
    const name = typeof p.name === 'string' && p.name ? p.name : 'Unnamed event';
    const country = typeof p.country === 'string' && p.country ? p.country : '';
    const urlObj = (p.url ?? {}) as Record<string, unknown>;
    const timeRaw = typeof p.datemodified === 'string' ? p.datemodified : typeof p.fromdate === 'string' ? p.fromdate : null;
    items.push({
      id: `gdacs-${String(p.eventid ?? name)}-${String(p.episodeid ?? '')}`,
      title: `${level} alert: ${name}`,
      detail: `${typeLabel}${country ? ` · ${country}` : ''}`,
      severity: level.toLowerCase() === 'red' ? 'high' : level.toLowerCase() === 'orange' ? 'medium' : 'low',
      time: toIso(timeRaw),
      lat,
      lon,
      url: typeof urlObj.report === 'string' ? urlObj.report : undefined,
      areaNames: areasFor(lat, lon, areas),
    });
  }
  const rank: Record<BriefingSeverity, number> = { high: 0, medium: 1, low: 2, info: 3 };
  return items.sort((a, b) => rank[a.severity] - rank[b.severity] || (b.time ?? '').localeCompare(a.time ?? ''));
}

interface RawEonetEvent {
  id?: string;
  title?: string;
  categories?: Array<{ title?: string }>;
  geometry?: Array<{ date?: string; type?: string; coordinates?: unknown; magnitudeValue?: number; magnitudeUnit?: string }>;
  sources?: Array<{ url?: string }>;
}

export function buildEonet(feed: unknown, sinceMs: number, areas: BriefingArea[]): BriefingItem[] {
  const events = (feed as { events?: RawEonetEvent[] } | null)?.events;
  if (!Array.isArray(events)) return [];
  const items: BriefingItem[] = [];
  for (const ev of events) {
    const geoms = Array.isArray(ev.geometry) ? ev.geometry : [];
    if (geoms.length === 0) continue;
    const latest = geoms[geoms.length - 1];
    const dateMs = Date.parse(String(latest.date ?? ''));
    if (!Number.isFinite(dateMs) || dateMs < sinceMs) continue;
    let lat: number | null = null;
    let lon: number | null = null;
    if (latest.type === 'Point' && Array.isArray(latest.coordinates)) {
      const c = latest.coordinates as number[];
      if (typeof c[0] === 'number' && typeof c[1] === 'number') {
        lon = c[0];
        lat = c[1];
      }
    }
    const category = ev.categories?.[0]?.title ?? 'Natural event';
    const magText = typeof latest.magnitudeValue === 'number'
      ? ` · ${latest.magnitudeValue} ${latest.magnitudeUnit ?? ''}`.trimEnd()
      : '';
    items.push({
      id: String(ev.id ?? `${ev.title}-${dateMs}`),
      title: `${category}: ${ev.title ?? 'Unnamed event'}`,
      detail: `NASA EONET${magText}`,
      severity: category.toLowerCase().includes('storm') ? 'medium' : 'low',
      time: new Date(dateMs).toISOString(),
      lat,
      lon,
      url: typeof ev.sources?.[0]?.url === 'string' ? ev.sources[0].url : undefined,
      areaNames: areasFor(lat, lon, areas),
    });
  }
  return items.sort((a, b) => (b.time ?? '').localeCompare(a.time ?? ''));
}

export function parseNhcCoordinate(value: unknown, axis: 'lat' | 'lon'): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return null;
  const m = value.trim().match(/^(-?\d+(?:\.\d+)?)\s*([NSEW])?$/i);
  if (!m) return null;
  let num = parseFloat(m[1]);
  const dir = (m[2] ?? '').toUpperCase();
  if (axis === 'lat' && dir === 'S') num = -Math.abs(num);
  if (axis === 'lon' && dir === 'W') num = -Math.abs(num);
  return num;
}

interface RawNhcStorm {
  id?: string;
  name?: string;
  classification?: string;
  intensity?: string | number;
  pressure?: string | number;
  latitude?: unknown;
  longitude?: unknown;
  lastUpdate?: string;
  publicAdvisory?: { url?: string };
}

export function buildNhcStorms(feed: unknown, areas: BriefingArea[]): BriefingItem[] {
  const storms = (feed as { activeStorms?: RawNhcStorm[] } | null)?.activeStorms;
  if (!Array.isArray(storms)) return [];
  return storms.map(storm => {
    const lat = parseNhcCoordinate(storm.latitude, 'lat');
    const lon = parseNhcCoordinate(storm.longitude, 'lon');
    const name = storm.name || 'Unnamed storm';
    const cls = storm.classification ? ` (${storm.classification})` : '';
    const parts: string[] = [];
    if (storm.intensity !== undefined && storm.intensity !== '') parts.push(`Winds ${storm.intensity} kt`);
    if (storm.pressure !== undefined && storm.pressure !== '') parts.push(`Pressure ${storm.pressure} mb`);
    return {
      id: `nhc-${storm.id ?? name}`,
      title: `${name}${cls}`,
      detail: parts.length ? parts.join(' · ') : 'Active storm (NOAA NHC)',
      severity: 'high' as BriefingSeverity,
      time: toIso(storm.lastUpdate),
      lat,
      lon,
      url: storm.publicAdvisory?.url,
      areaNames: areasFor(lat, lon, areas),
    };
  });
}

function buildSection(
  key: BriefingSection['key'],
  title: string,
  all: BriefingItem[],
  areas: BriefingArea[],
): BriefingSection {
  const ordered = [...all].sort((a, b) => {
    if (areas.length > 0) {
      const aIn = a.areaNames.length > 0 ? 0 : 1;
      const bIn = b.areaNames.length > 0 ? 0 : 1;
      if (aIn !== bIn) return aIn - bIn;
    }
    const rank: Record<BriefingSeverity, number> = { high: 0, medium: 1, low: 2, info: 3 };
    return rank[a.severity] - rank[b.severity] || (b.time ?? '').localeCompare(a.time ?? '');
  });
  return { key, title, total: ordered.length, items: ordered.slice(0, ITEMS_PER_SECTION) };
}

export function buildHeadline(sections: BriefingSection[], itemsInAreas: number, areaNames: string[]): string {
  const count = (k: BriefingSection['key']) => sections.find(s => s.key === k)?.total ?? 0;
  const parts: string[] = [];
  parts.push(`${count('earthquakes')} earthquake${count('earthquakes') === 1 ? '' : 's'} at M4.5 or higher`);
  parts.push(`${count('alerts')} GDACS alert${count('alerts') === 1 ? '' : 's'}`);
  parts.push(`${count('events')} NASA natural event${count('events') === 1 ? '' : 's'}`);
  parts.push(`${count('storms')} active NOAA storm${count('storms') === 1 ? '' : 's'}`);
  let text = `${parts.join(', ')}.`;
  if (areaNames.length > 0) {
    text += itemsInAreas > 0
      ? ` ${itemsInAreas} item${itemsInAreas === 1 ? '' : 's'} ${itemsInAreas === 1 ? 'falls' : 'fall'} inside your study area.`
      : ' Nothing falls inside your study area.';
  }
  return text;
}

async function fetchJson(url: string, timeoutMs = FETCH_TIMEOUT_MS): Promise<unknown> {
  const resp = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { Accept: 'application/json' } });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  return resp.json();
}

async function fetchGdacsWithFallback(nowMs: number): Promise<unknown> {
  if (gdacsLastGood && gdacsLastGood.expiresAt > nowMs) {
    return gdacsLastGood.data;
  }
  try {
    const data = await fetchJson(GDACS_FEED, GDACS_TIMEOUT_MS);
    gdacsLastGood = { data, expiresAt: nowMs + GDACS_CACHE_TTL_MS };
    return data;
  } catch (err) {
    // Serve stale cached GDACS payload if available instead of failing loudly
    if (gdacsLastGood) {
      return gdacsLastGood.data;
    }
    throw err;
  }
}

const briefingCache = new Map<string, { result: DailyBriefingResult; expiresAt: number }>();
const BRIEFING_CACHE_TTL_MS = 5 * 60 * 1000;
const BRIEFING_CACHE_MAX = 8;

export interface DailyBriefingInput {
  since?: string;
  areas?: BriefingArea[];
}

/**
 * Builds a short catch-up summary from live public hazard feeds since the
 * given time. Each source fails independently; the result reports which
 * sources answered.
 */
export async function buildDailyBriefing(input: DailyBriefingInput): Promise<DailyBriefingResult> {
  const nowMs = Date.now();
  const { sinceMs, defaulted } = normalizeSince(input.since, nowMs);
  const areas = (Array.isArray(input.areas) ? input.areas : []).filter(
    a => a && [a.latMin, a.latMax, a.lonMin, a.lonMax].every(v => typeof v === 'number' && Number.isFinite(v)) && a.latMin < a.latMax && a.lonMin < a.lonMax,
  ).map(a => ({ name: String(a.name || 'Study area'), latMin: a.latMin, latMax: a.latMax, lonMin: a.lonMin, lonMax: a.lonMax }));

  const cacheKey = `${Math.floor(sinceMs / 60000)}|${areas.map(a => `${a.latMin},${a.latMax},${a.lonMin},${a.lonMax}`).join(';')}`;
  const cached = briefingCache.get(cacheKey);
  if (cached && cached.expiresAt > nowMs) return cached.result;

  const [usgsRes, gdacsRes, eonetRes, nhcRes] = await Promise.allSettled([
    fetchJson(USGS_FEED),
    fetchGdacsWithFallback(nowMs),
    fetchJson(EONET_FEED),
    fetchJson(NHC_FEED),
  ]);

  const sources: BriefingSourceStatus[] = [];
  const describe = (name: string, res: PromiseSettledResult<unknown>): void => {
    if (res.status === 'fulfilled') sources.push({ name, ok: true });
    else sources.push({ name, ok: false, note: res.reason instanceof Error ? res.reason.message : String(res.reason) });
  };
  describe('USGS earthquakes', usgsRes);
  describe('GDACS alerts', gdacsRes);
  describe('NASA EONET', eonetRes);
  describe('NOAA NHC storms', nhcRes);

  if (sources.every(s => !s.ok)) {
    throw new Error('All briefing sources failed. Check the internet connection and try again.');
  }

  const earthquakes = usgsRes.status === 'fulfilled' ? buildEarthquakes(usgsRes.value, sinceMs, areas) : [];
  const alerts = gdacsRes.status === 'fulfilled' ? buildGdacs(gdacsRes.value, sinceMs, areas) : [];
  const events = eonetRes.status === 'fulfilled' ? buildEonet(eonetRes.value, sinceMs, areas) : [];
  const storms = nhcRes.status === 'fulfilled' ? buildNhcStorms(nhcRes.value, areas) : [];

  const sections: BriefingSection[] = [
    buildSection('storms', 'Active storms (NOAA NHC)', storms, areas),
    buildSection('alerts', 'Disaster alerts (GDACS)', alerts, areas),
    buildSection('earthquakes', 'Earthquakes M4.5+ (USGS)', earthquakes, areas),
    buildSection('events', 'Natural events (NASA EONET)', events, areas),
  ];
  const allItems = [...storms, ...alerts, ...earthquakes, ...events];
  const itemsInAreas = allItems.filter(i => i.areaNames.length > 0).length;
  const areaNames = areas.map(a => a.name);

  const result: DailyBriefingResult = {
    window: {
      since: new Date(sinceMs).toISOString(),
      until: new Date(nowMs).toISOString(),
      hours: Math.round(((nowMs - sinceMs) / 3600000) * 10) / 10,
    },
    headline: buildHeadline(sections, itemsInAreas, areaNames),
    sections,
    areaNames,
    itemsInAreas,
    sources,
    generatedAt: nowMs,
  };
  if (defaulted) {
    result.sources.push({ name: 'Time window', ok: true, note: 'No last-open time was sent; used the last 24 hours.' });
  }

  if (briefingCache.size >= BRIEFING_CACHE_MAX) {
    for (const [k, v] of briefingCache) if (v.expiresAt <= nowMs) briefingCache.delete(k);
    if (briefingCache.size >= BRIEFING_CACHE_MAX) {
      const oldest = briefingCache.keys().next().value;
      if (oldest !== undefined) briefingCache.delete(oldest);
    }
  }
  briefingCache.set(cacheKey, { result, expiresAt: nowMs + BRIEFING_CACHE_TTL_MS });
  return result;
}
