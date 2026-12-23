/**
 * Safe-Shelter Filtering, Cut-Off / Trapped-Pocket Triage, and Hazard-Avoiding Routing.
 *
 * Scientific basis:
 * - Scientific Reports (2022). Local impacts on road networks and access to
 *   critical locations during extreme floods. doi:10.1038/s41598-022-04927-3
 * - NHESS (2024). Open GIS toolbox for transportation network damage due to
 *   natural hazards. doi:10.5194/nhess-24-309-2024
 */

import { queryOverpassWithFailover, extractElementCoords } from './overpassClient';

export interface LatLon {
  lat: number;
  lon: number;
}

export type HazardPolygon = Array<[number, number]>; // [lon, lat] ring

export interface ShelterCandidate {
  id: string;
  name: string;
  kind: 'shelter' | 'hospital' | 'clinic' | 'school' | 'fire_station' | 'community_centre' | 'assembly_point' | 'place';
  lat: number;
  lon: number;
  distanceKm: number;
  safe: boolean;
  disqualifiedReason?: string;
  source: 'overpass' | 'places';
}

export interface NetworkNode {
  id: string;
  lat: number;
  lon: number;
  label?: string;
}

export interface NetworkEdge {
  from: string;
  to: string;
  blocked?: boolean;
}

export interface IsolationTriageResult {
  reachableIds: string[];
  isolatedIds: string[];
  isolationFraction: number;
  reference: string;
}

export interface EscapeRouteResult {
  provider: 'openrouteservice' | 'osrm';
  mode: 'foot' | 'drive';
  avoidanceActive: boolean;
  distanceM: number;
  durationS: number;
  polyline: Array<[number, number]>; // [lat, lon]
  hazardCrossings: number;
  steps: Array<{ instruction: string; distanceM: number; durationS: number }>;
  warning?: string;
}

export function haversineKm(a: LatLon, b: LatLon): number {
  const R = 6371;
  const dLat = ((b.lat - a.lat) * Math.PI) / 180;
  const dLon = ((b.lon - a.lon) * Math.PI) / 180;
  const lat1 = (a.lat * Math.PI) / 180;
  const lat2 = (b.lat * Math.PI) / 180;
  const h =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLon / 2) * Math.sin(dLon / 2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(h)));
}

/** Ray-casting point-in-polygon check; ring coordinates are [lon, lat]. */
export function pointInRing(lon: number, lat: number, ring: HazardPolygon): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

export function filterSafeShelters(
  origin: LatLon,
  candidates: Array<Omit<ShelterCandidate, 'distanceKm' | 'safe' | 'disqualifiedReason'>>,
  hazardPolygons: HazardPolygon[] = [],
): ShelterCandidate[] {
  return candidates
    .map((c) => {
      const distanceKm = Math.round(haversineKm(origin, { lat: c.lat, lon: c.lon }) * 100) / 100;
      const inHazard = hazardPolygons.some((ring) => ring.length >= 3 && pointInRing(c.lon, c.lat, ring));
      return {
        ...c,
        distanceKm,
        safe: !inHazard,
        ...(inHazard ? { disqualifiedReason: 'Inside active hazard polygon' } : {}),
      };
    })
    .sort((a, b) => {
      if (a.safe !== b.safe) return a.safe ? -1 : 1;
      return a.distanceKm - b.distanceKm;
    });
}

/**
 * Graph reachability triage (BFS from safe shelter nodes across unblocked edges)
 * to identify cut-off / trapped communities when hazard polygons sever roads.
 */
export function computeIsolatedCommunities(
  nodes: NetworkNode[],
  edges: NetworkEdge[],
  shelterIds: string[],
  hazardPolygons: HazardPolygon[] = [],
): IsolationTriageResult {
  const nodeMap = new Map(nodes.map((n) => [n.id, n]));
  const blockedNodes = new Set<string>();
  for (const n of nodes) {
    if (hazardPolygons.some((ring) => ring.length >= 3 && pointInRing(n.lon, n.lat, ring))) {
      blockedNodes.add(n.id);
    }
  }

  const adj = new Map<string, string[]>();
  for (const n of nodes) adj.set(n.id, []);
  for (const e of edges) {
    if (e.blocked) continue;
    if (blockedNodes.has(e.from) || blockedNodes.has(e.to)) continue;
    if (!nodeMap.has(e.from) || !nodeMap.has(e.to)) continue;
    adj.get(e.from)!.push(e.to);
    adj.get(e.to)!.push(e.from);
  }

  const visited = new Set<string>();
  const queue: string[] = [];
  for (const sid of shelterIds) {
    if (nodeMap.has(sid) && !blockedNodes.has(sid) && !visited.has(sid)) {
      visited.add(sid);
      queue.push(sid);
    }
  }
  while (queue.length > 0) {
    const cur = queue.shift()!;
    for (const next of adj.get(cur) ?? []) {
      if (!visited.has(next)) {
        visited.add(next);
        queue.push(next);
      }
    }
  }

  const reachableIds = nodes.filter((n) => visited.has(n.id)).map((n) => n.id);
  const isolatedIds = nodes.filter((n) => !visited.has(n.id)).map((n) => n.id);
  return {
    reachableIds,
    isolatedIds,
    isolationFraction: nodes.length > 0 ? Math.round((isolatedIds.length / nodes.length) * 1000) / 1000 : 0,
    reference: 'Scientific Reports (2022) doi:10.1038/s41598-022-04927-3; NHESS (2024) doi:10.5194/nhess-24-309-2024',
  };
}

const KIND_PRIORITY: Record<string, number> = {
  hospital: 0,
  shelter: 1,
  clinic: 2,
  fire_station: 3,
  assembly_point: 4,
  school: 5,
  community_centre: 6,
  place: 7,
};

/**
 * Deduplicates near-identical Overpass shelter entries (e.g. case variants
 * or adjacent node+way duplicates within 150 m) while keeping the highest-
 * priority facility classification and closest distance.
 */
export function dedupeShelters(candidates: ShelterCandidate[], maxDistanceKm = 0.15): ShelterCandidate[] {
  const sorted = [...candidates].sort((a, b) => {
    if (a.safe !== b.safe) return a.safe ? -1 : 1;
    const pa = KIND_PRIORITY[a.kind] ?? 9;
    const pb = KIND_PRIORITY[b.kind] ?? 9;
    if (pa !== pb) return pa - pb;
    return a.distanceKm - b.distanceKm;
  });
  const kept: ShelterCandidate[] = [];
  for (const c of sorted) {
    const norm = c.name.trim().toLowerCase().replace(/\s+/g, ' ');
    const isDup = kept.some((k) => {
      const kNorm = k.name.trim().toLowerCase().replace(/\s+/g, ' ');
      return kNorm === norm && haversineKm({ lat: k.lat, lon: k.lon }, { lat: c.lat, lon: c.lon }) <= maxDistanceKm;
    });
    if (!isDup) kept.push(c);
  }
  return kept.sort((a, b) => {
    if (a.safe !== b.safe) return a.safe ? -1 : 1;
    return a.distanceKm - b.distanceKm;
  });
}

export interface GeoBounds {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

export async function fetchNearbyShelters(
  lat: number,
  lon: number,
  radiusKm = 8,
  hazardPolygons: HazardPolygon[] = [],
  bounds?: GeoBounds,
): Promise<{ shelters: ShelterCandidate[]; scope: 'bbox' | 'radius'; mirror?: string; note?: string }> {
  let s: string;
  let w: string;
  let n: string;
  let e: string;
  let scope: 'bbox' | 'radius' = 'radius';

  if (
    bounds &&
    Number.isFinite(bounds.latMin) &&
    Number.isFinite(bounds.latMax) &&
    Number.isFinite(bounds.lonMin) &&
    Number.isFinite(bounds.lonMax) &&
    bounds.latMin < bounds.latMax &&
    bounds.lonMin < bounds.lonMax
  ) {
    s = bounds.latMin.toFixed(5);
    w = bounds.lonMin.toFixed(5);
    n = bounds.latMax.toFixed(5);
    e = bounds.lonMax.toFixed(5);
    scope = 'bbox';
  } else {
    const clampedKm = Math.min(Math.max(radiusKm, 1), 25);
    const dLat = clampedKm / 111.0;
    const dLon = clampedKm / Math.max(15, 111.0 * Math.cos((lat * Math.PI) / 180));
    s = (lat - dLat).toFixed(4);
    n = (lat + dLat).toFixed(4);
    w = (lon - dLon).toFixed(4);
    e = (lon + dLon).toFixed(4);
  }

  const query = `[out:json][timeout:12];(
    nwr["amenity"~"^(shelter|hospital|clinic|school|fire_station|community_centre)$"](${s},${w},${n},${e});
    nwr["emergency"="assembly_point"](${s},${w},${n},${e});
  );out center 80;`;

  const ov = await queryOverpassWithFailover(query, { timeoutMs: 10000 });
  const rawCandidates: Array<Omit<ShelterCandidate, 'distanceKm' | 'safe' | 'disqualifiedReason'>> = [];
  const seen = new Set<string>();

  for (const el of ov.elements) {
    const coords = extractElementCoords(el);
    if (!coords) continue;
    // Strictly enforce rectangle containment when querying by study-area bbox
    if (
      scope === 'bbox' &&
      bounds &&
      (coords.lat < bounds.latMin || coords.lat > bounds.latMax || coords.lon < bounds.lonMin || coords.lon > bounds.lonMax)
    ) {
      continue;
    }
    const id = `${el.type}/${el.id}`;
    if (seen.has(id)) continue;
    seen.add(id);

    const tags = el.tags ?? {};
    const kindRaw = tags.emergency === 'assembly_point' ? 'assembly_point' : tags.amenity;
    const kind =
      kindRaw === 'shelter' ||
      kindRaw === 'hospital' ||
      kindRaw === 'clinic' ||
      kindRaw === 'school' ||
      kindRaw === 'fire_station' ||
      kindRaw === 'community_centre' ||
      kindRaw === 'assembly_point'
        ? kindRaw
        : 'shelter';
    const name = tags.name || tags['name:en'] || `${kind.replace('_', ' ')} #${el.id}`;
    rawCandidates.push({ id, name, kind, lat: coords.lat, lon: coords.lon, source: 'overpass' });
  }

  return {
    shelters: dedupeShelters(filterSafeShelters({ lat, lon }, rawCandidates, hazardPolygons)).slice(0, 40),
    scope,
    mirror: ov.mirror,
    note: ov.note,
  };
}

function decodePolyline(encoded: string): Array<[number, number]> {
  const points: Array<[number, number]> = [];
  let index = 0;
  let lat = 0;
  let lng = 0;
  while (index < encoded.length) {
    let b: number;
    let shift = 0;
    let result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lat += result & 1 ? ~(result >> 1) : result >> 1;
    shift = 0;
    result = 0;
    do {
      b = encoded.charCodeAt(index++) - 63;
      result |= (b & 0x1f) << shift;
      shift += 5;
    } while (b >= 0x20);
    lng += result & 1 ? ~(result >> 1) : result >> 1;
    points.push([lat / 1e5, lng / 1e5]);
  }
  return points;
}

/**
 * Computes an evacuation route preferring OpenRouteService avoid_polygons when
 * ORS_API_KEY is configured, otherwise falling back to keyless OSRM with hazard
 * intersection auditing.
 */
export async function computeEscapeRoute(
  from: LatLon,
  to: LatLon,
  mode: 'foot' | 'drive',
  avoidPolygons: HazardPolygon[] = [],
  orsApiKey?: string,
): Promise<EscapeRouteResult> {
  const validRings = avoidPolygons.filter((r) => r.length >= 4);

  if (orsApiKey?.trim()) {
    const profile = mode === 'foot' ? 'foot-walking' : 'driving-car';
    const body: Record<string, unknown> = {
      coordinates: [
        [from.lon, from.lat],
        [to.lon, to.lat],
      ],
    };
    if (validRings.length > 0) {
      body.options = {
        avoid_polygons: {
          type: 'MultiPolygon',
          coordinates: validRings.map((ring) => [ring]),
        },
      };
    }
    const resp = await fetch(`https://api.openrouteservice.org/v2/directions/${profile}/geojson`, {
      method: 'POST',
      headers: {
        Authorization: orsApiKey.trim(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (resp.ok) {
      const data = (await resp.json()) as {
        features?: Array<{
          geometry?: { coordinates?: Array<[number, number]> };
          properties?: {
            summary?: { distance?: number; duration?: number };
            segments?: Array<{ steps?: Array<{ instruction?: string; distance?: number; duration?: number }> }>;
          };
        }>;
      };
      const feat = data.features?.[0];
      if (feat?.geometry?.coordinates?.length) {
        const polyline: Array<[number, number]> = feat.geometry.coordinates.map(([lon, lat]) => [lat, lon]);
        const steps = (feat.properties?.segments?.[0]?.steps ?? []).map((s) => ({
          instruction: s.instruction || 'Continue',
          distanceM: Math.round(s.distance ?? 0),
          durationS: Math.round(s.duration ?? 0),
        }));
        return {
          provider: 'openrouteservice',
          mode,
          avoidanceActive: validRings.length > 0,
          distanceM: Math.round(feat.properties?.summary?.distance ?? 0),
          durationS: Math.round(feat.properties?.summary?.duration ?? 0),
          polyline,
          hazardCrossings: 0,
          steps,
        };
      }
    }
  }

  // Keyless fallback: public OSRM with post-route hazard intersection check
  const osrmProfile = mode === 'foot' ? 'walking' : 'driving';
  const url = `https://router.project-osrm.org/route/v1/${osrmProfile}/${from.lon},${from.lat};${to.lon},${to.lat}?overview=full&geometries=polyline&steps=true`;
  const resp = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!resp.ok) throw new Error(`OSRM routing returned HTTP ${resp.status}`);
  const data = (await resp.json()) as {
    routes?: Array<{
      geometry: string;
      distance: number;
      duration: number;
      legs?: Array<{ steps?: Array<{ maneuver?: { instruction?: string }; name?: string; distance?: number; duration?: number }> }>;
    }>;
  };
  const route = data.routes?.[0];
  if (!route) throw new Error('No route found between origin and shelter');

  const polyline = decodePolyline(route.geometry);
  let hazardCrossings = 0;
  if (validRings.length > 0) {
    for (const [lat, lon] of polyline) {
      if (validRings.some((ring) => pointInRing(lon, lat, ring))) hazardCrossings++;
    }
  }
  const steps = (route.legs?.[0]?.steps ?? []).map((s) => ({
    instruction: s.maneuver?.instruction || (s.name ? `Head along ${s.name}` : 'Continue'),
    distanceM: Math.round(s.distance ?? 0),
    durationS: Math.round(s.duration ?? 0),
  }));

  const distanceM = Math.round(route.distance ?? 0);
  const rawDurationS = Math.round(route.duration ?? 0);
  // Public OSRM demo server sometimes falls back to car speeds (~50 km/h) on the
  // /walking/ path; clamp unrealistic pedestrian ETAs to ~4.8 km/h (1.33 m/s).
  const durationS =
    mode === 'foot' && rawDurationS > 0 && distanceM / rawDurationS > 2.5
      ? Math.round(distanceM / 1.33)
      : rawDurationS;

  return {
    provider: 'osrm',
    mode,
    avoidanceActive: false,
    distanceM,
    durationS,
    polyline,
    hazardCrossings,
    steps,
    ...(hazardCrossings > 0
      ? {
          warning: `OSRM route intersects ${hazardCrossings} sample point(s) inside hazard polygon(s). Set ORS_API_KEY in API Vault for automatic polygon-avoidance rerouting.`,
        }
      : !orsApiKey
        ? { warning: 'Using keyless OSRM routing; add ORS_API_KEY in API Vault for active avoid_polygons rerouting.' }
        : {}),
  };
}
