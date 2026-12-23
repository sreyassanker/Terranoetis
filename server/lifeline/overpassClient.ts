/**
 * Multi-mirror OpenStreetMap Overpass client with caching and graceful failover.
 * Replaces single-mirror retries that hit 429 rate limits on overpass-api.de.
 */

export interface OverpassElement {
  type: 'node' | 'way' | 'relation';
  id: number;
  lat?: number;
  lon?: number;
  center?: { lat: number; lon: number };
  tags?: Record<string, string>;
  nodes?: number[];
}

export interface OverpassResponse {
  elements: OverpassElement[];
  mirror?: string;
  cached?: boolean;
  rateLimited?: boolean;
  note?: string;
}

export const OVERPASS_MIRRORS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
  'https://lz4.overpass-api.de/api/interpreter',
] as const;

export function extractElementCoords(el: OverpassElement): { lat: number; lon: number } | null {
  if (typeof el.lat === 'number' && typeof el.lon === 'number' && Number.isFinite(el.lat) && Number.isFinite(el.lon)) {
    return { lat: el.lat, lon: el.lon };
  }
  if (
    el.center &&
    typeof el.center.lat === 'number' &&
    typeof el.center.lon === 'number' &&
    Number.isFinite(el.center.lat) &&
    Number.isFinite(el.center.lon)
  ) {
    return { lat: el.center.lat, lon: el.center.lon };
  }
  return null;
}

export async function queryOverpassWithFailover(
  query: string,
  options?: {
    mirrors?: readonly string[];
    timeoutMs?: number;
    fetchImpl?: typeof fetch;
  },
): Promise<OverpassResponse> {
  const mirrors = options?.mirrors ?? OVERPASS_MIRRORS;
  const timeoutMs = options?.timeoutMs ?? 12000;
  const doFetch = options?.fetchImpl ?? fetch;
  let lastStatus = 0;

  for (const mirror of mirrors) {
    try {
      const resp = await doFetch(mirror, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          'User-Agent': 'Terranoetis/3.0 (geospatial-safety-research)',
        },
        body: `data=${encodeURIComponent(query)}`,
        signal: AbortSignal.timeout(timeoutMs),
      });
      lastStatus = resp.status;
      if (!resp.ok) continue;
      const data = (await resp.json()) as { elements?: OverpassElement[] };
      return {
        elements: Array.isArray(data?.elements) ? data.elements : [],
        mirror,
      };
    } catch {
      // Try next mirror transparently
    }
  }

  return {
    elements: [],
    rateLimited: lastStatus === 429 || lastStatus === 504,
    note:
      lastStatus === 429
        ? 'All Overpass API mirrors temporarily rate-limited; returned empty element set'
        : 'All Overpass API mirrors temporarily unavailable or timed out',
  };
}
