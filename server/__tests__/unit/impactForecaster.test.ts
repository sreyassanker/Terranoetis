import { describe, it, expect } from 'vitest';
import {
  haversineKm,
  closeRing,
  ringAreaKm2,
  areaOfRingsKm2,
  bboxOfRings,
  pointInRing,
  pointInRings,
  polylineLengthInsideKm,
  bboxToRing,
  normalizeBbox,
  normalizeRings,
  parseWorldPopStats,
  roadDetailForZoom,
  tileXForLon,
  tileYForLat,
  tilesForBbox,
  chooseRoadZoom,
  tilePointToLonLat,
  decodeRoadTile,
  parseFloodRings,
  parseFloodList,
  buildImpactHeadline,
  exposureLevelFor,
  ImpactError,
  type Ring,
} from '../../impact/impactForecaster';

const box: Ring = [[0, 0], [1, 0], [1, 1], [0, 1], [0, 0]];

describe('impact geometry', () => {
  it('measures great-circle distance', () => {
    // San Francisco to Los Angeles is about 559 km
    const d = haversineKm([-122.42, 37.77], [-118.24, 34.05]);
    expect(d).toBeGreaterThan(540);
    expect(d).toBeLessThan(580);
  });

  it('closes rings and detects an already closed ring', () => {
    expect(closeRing([[0, 0], [1, 0], [1, 1]])).toHaveLength(4);
    expect(closeRing(box)).toHaveLength(5);
  });

  it('computes spherical polygon area', () => {
    // 1° x 1° box at the equator is about 12,360 km²
    const a = ringAreaKm2(box);
    expect(a).toBeGreaterThan(12_200);
    expect(a).toBeLessThan(12_500);
    expect(areaOfRingsKm2([box, box])).toBeCloseTo(a * 2, 6);
  });

  it('finds the bounding box of rings', () => {
    expect(bboxOfRings([box, [[-10, -5], [-9, -4], [-9, -5], [-10, -5]]])).toEqual({
      latMin: -5, latMax: 1, lonMin: -10, lonMax: 1,
    });
    expect(bboxOfRings([])).toBeNull();
  });

  it('tests point-in-ring and point-in-rings', () => {
    expect(pointInRing(0.5, 0.5, box)).toBe(true);
    expect(pointInRing(1.5, 0.5, box)).toBe(false);
    expect(pointInRings(0.5, 0.5, [box])).toBe(true);
    expect(pointInRings(5, 5, [box])).toBe(false);
  });

  it('measures the part of a segment inside the polygon', () => {
    // A line along latitude 0.5 from -1 to 2 crosses the 0..1 box; inside length is 1° lon at lat 0.5
    const full = haversineKm([0, 0.5], [1, 0.5]);
    const inside = polylineLengthInsideKm([[-1, 0.5], [2, 0.5]], [box]);
    expect(inside).toBeGreaterThan(full * 0.9);
    expect(inside).toBeLessThan(full * 1.1);
    // Fully outside
    expect(polylineLengthInsideKm([[-3, 0.5], [-2, 0.5]], [box])).toBe(0);
    // Fully inside
    const inner = polylineLengthInsideKm([[0.2, 0.5], [0.8, 0.5]], [box]);
    expect(inner).toBeCloseTo(haversineKm([0.2, 0.5], [0.8, 0.5]), 5);
  });

  it('builds a closed ring from a bbox', () => {
    const ring = bboxToRing({ latMin: 10, latMax: 12, lonMin: 20, lonMax: 24 });
    expect(ring).toHaveLength(5);
    expect(ring[0]).toEqual([20, 10]);
    expect(ring[2]).toEqual([24, 12]);
    expect(ring[4]).toEqual([20, 10]);
  });

  it('validates bounding boxes', () => {
    expect(normalizeBbox({ latMin: 10, latMax: 12, lonMin: 20, lonMax: 24 })).toEqual({ latMin: 10, latMax: 12, lonMin: 20, lonMax: 24 });
    expect(() => normalizeBbox({ latMin: 12, latMax: 10, lonMin: 20, lonMax: 24 })).toThrow(ImpactError);
    expect(() => normalizeBbox({ latMin: 10, latMax: 12, lonMin: 20 })).toThrow(ImpactError);
    expect(() => normalizeBbox({ latMin: -10, latMax: 95, lonMin: 20, lonMax: 24 })).toThrow(ImpactError);
    expect(() => normalizeBbox({ latMin: 0, latMax: 10, lonMin: -95, lonMax: 95 })).toThrow(ImpactError);
    expect(normalizeBbox({ latMin: 0, latMax: 10, lonMin: 0, lonMax: 170 })).toEqual({ latMin: 0, latMax: 10, lonMin: 0, lonMax: 170 });
  });

  it('validates and normalizes rings', () => {
    const rings = normalizeRings([[[0, 0], [1, 0], [1, 1]]]);
    expect(rings[0]).toHaveLength(4);
    expect(rings[0][3]).toEqual([0, 0]);
    expect(() => normalizeRings([])).toThrow(ImpactError);
    expect(() => normalizeRings([[[0, 0], [1, 1]]])).toThrow(ImpactError);
    expect(() => normalizeRings([[[200, 0], [1, 0], [1, 1]]])).toThrow(ImpactError);
  });
});

describe('road tile math', () => {
  const sf = { latMin: 37.76, latMax: 37.80, lonMin: -122.44, lonMax: -122.40 };

  it('finds tile indexes for a coordinate', () => {
    expect(tileXForLon(-180, 0)).toBe(0);
    expect(tileXForLon(179.9, 0)).toBe(0);
    expect(tileXForLon(0, 1)).toBe(1);
    expect(tileYForLat(85, 0)).toBe(0);
    expect(tileYForLat(0, 0)).toBe(0);
  });

  it('lists unique tiles covering a bbox', () => {
    const tiles = tilesForBbox(sf, 13);
    const keys = new Set(tiles.map(t => `${t.z}/${t.x}/${t.y}`));
    expect(keys.size).toBe(tiles.length);
    expect(tiles.length).toBeGreaterThanOrEqual(1);
    expect(tiles.length).toBeLessThanOrEqual(6);
  });

  it('picks the highest zoom within the tile budget', () => {
    const small = chooseRoadZoom(sf);
    expect(small).toBeGreaterThanOrEqual(12);
    expect(tilesForBbox(sf, small).length).toBeLessThanOrEqual(9);
    for (let z = small + 1; z <= 13; z++) {
      expect(tilesForBbox(sf, z).length).toBeGreaterThan(9);
    }
    const bigBbox = { latMin: -10, latMax: 30, lonMin: 60, lonMax: 100 };
    const big = chooseRoadZoom(bigBbox);
    expect(big).toBeLessThanOrEqual(6);
    expect(tilesForBbox(bigBbox, big).length).toBeLessThanOrEqual(9);
  });

  it('chooses road classes by zoom', () => {
    expect(roadDetailForZoom(13)).toMatchObject({ detail: 'all' });
    expect(roadDetailForZoom(13).classes).toContain('minor');
    expect(roadDetailForZoom(11)).toMatchObject({ detail: 'main' });
    expect(roadDetailForZoom(11).classes).not.toContain('minor');
    expect(roadDetailForZoom(7)).toMatchObject({ detail: 'major' });
    expect(roadDetailForZoom(7).classes).toEqual(['motorway', 'trunk', 'primary']);
  });

  it('converts tile-local points to longitude and latitude', () => {
    const topLeft = tilePointToLonLat(0, 0, 0, 4096, 0, 0);
    expect(topLeft[0]).toBeCloseTo(-180, 5);
    expect(topLeft[1]).toBeCloseTo(85.0511, 3);
    const center = tilePointToLonLat(0, 0, 0, 4096, 2048, 2048);
    expect(center[0]).toBeCloseTo(0, 5);
    expect(center[1]).toBeCloseTo(0, 5);
  });

  it('returns no roads for an invalid tile buffer', () => {
    expect(decodeRoadTile(new Uint8Array([0, 1, 2]), { z: 13, x: 1, y: 1 }, ['primary'])).toEqual([]);
  });
});

describe('population, flood and summary helpers', () => {
  it('parses WorldPop statistics', () => {
    expect(parseWorldPopStats({ statistics: [{ sum: 52108.2, count: 4, mean: 13027 }] }))
      .toEqual({ sum: 52108.2, count: 4, mean: 13027 });
    expect(parseWorldPopStats({ statistics: [{ sum: 10, count: 2 }] })).toEqual({ sum: 10, count: 2, mean: 5 });
    expect(parseWorldPopStats({})).toBeNull();
    expect(parseWorldPopStats({ statistics: [] })).toEqual({ sum: 0, count: 0, mean: 0 });
  });

  it('extracts only GDACS affected-area polygons', () => {
    const geo = {
      features: [
        { properties: { Class: 'Point_Centroid', name: 'Flood in India', alertlevel: 'Orange', country: 'India' }, geometry: { type: 'Point', coordinates: [78, 10] } },
        { properties: { Class: 'Poly_Affected' }, geometry: { type: 'MultiPolygon', coordinates: [[[[77, 9], [78, 9], [78, 10], [77, 9]]], [[ [79, 9], [80, 9], [80, 10], [79, 9] ]]] } },
        { properties: { Class: 'Poly_Global' }, geometry: { type: 'MultiPolygon', coordinates: [[[[70, 5], [90, 5], [90, 30], [70, 5]]]] } },
      ],
    };
    const parsed = parseFloodRings(geo);
    expect(parsed.rings).toHaveLength(2);
    expect(parsed.name).toBe('Flood in India');
    expect(parsed.alertLevel).toBe('Orange');
    expect(parsed.country).toBe('India');
    expect(parsed.rings[0].length).toBeGreaterThanOrEqual(4);
  });

  it('parses the GDACS flood list', () => {
    const json = {
      features: [
        { properties: { eventid: 1, episodeid: 2, name: 'Old flood', country: 'A', alertlevel: 'Green', fromdate: '2026-01-01T00:00:00', todate: '2026-01-02T00:00:00', iscurrent: false, url: { geometry: 'https://example/g1' } } },
        { properties: { eventid: 3, episodeid: 4, name: 'New flood', country: 'B', alertlevel: 'Red', fromdate: '2026-10-01T00:00:00', todate: '2026-10-05T00:00:00', iscurrent: 'true', url: { geometry: 'https://example/g2' } } },
        { properties: { eventid: 5, episodeid: 6, name: 'No geometry', url: {} } },
      ],
    };
    const list = parseFloodList(json);
    expect(list).toHaveLength(2);
    expect(list[0].name).toBe('New flood');
    expect(list[0].current).toBe(true);
    expect(list[1].name).toBe('Old flood');
  });

  it('builds the headline and exposure level', () => {
    const pop = { available: true, people: 52000, meanDensityPerKm2: 1000, cells: 52, method: 'm' };
    const roads = { available: true, totalKm: 123.4, byClass: [], zoom: 12, tilesFetched: 1, tilesFailed: 0, detail: 'all' as const, detailLabel: 'l', source: 's' };
    const coast = { available: true, totalKm: 4.5, source: 'Natural Earth' };
    expect(buildImpactHeadline('test area', pop, roads, coast)).toBe('52,000 people, 123 km of roads and 4.5 km of coast inside test area.');
    expect(buildImpactHeadline('the custom box', pop, { ...roads, totalKm: 9876.4 }, { ...coast, totalKm: 421.2 }))
      .toBe('52,000 people, 9,876 km of roads and 421 km of coast inside the custom box.');
    expect(buildImpactHeadline('small spot', pop, { ...roads, totalKm: 0.4 }, { ...coast, totalKm: 0 }))
      .toBe('52,000 people, 0.4 km of roads and 0 km of coast inside small spot.');
    const noRoads = { ...roads, available: false, totalKm: null };
    expect(buildImpactHeadline('Area', pop, noRoads, coast)).toContain('roads not measured');
    expect(exposureLevelFor(2_000_000)).toBe('very-high');
    expect(exposureLevelFor(250_000)).toBe('high');
    expect(exposureLevelFor(20_000)).toBe('moderate');
    expect(exposureLevelFor(500)).toBe('low');
    expect(exposureLevelFor(null)).toBe('unknown');
  });
});
