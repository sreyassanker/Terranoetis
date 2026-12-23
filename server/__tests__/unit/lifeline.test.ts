import { describe, it, expect } from 'vitest';
import { evaluateRainfallThreshold, selectThresholdCurve } from '../../lifeline/landslideThreshold';
import { classifyFloodPassability } from '../../lifeline/floodPassability';
import { computeWetBulbStull, evaluateHeatSurvival } from '../../lifeline/heatSurvival';
import {
  filterSafeShelters,
  dedupeShelters,
  computeIsolatedCommunities,
  pointInRing,
  fetchNearbyShelters,
} from '../../lifeline/evacuationEngine';
import { queryOverpassWithFailover, extractElementCoords } from '../../lifeline/overpassClient';
import { parseGdacsAlertsXml, parseCapFeedXml, filterAlertsByRadius } from '../../lifeline/capAlerts';

describe('landslideThreshold (Melillo 2018 + Wayanad calibration)', () => {
  it('selects Western Ghats/Wayanad calibration curve for Kerala coords', () => {
    expect(selectThresholdCurve(11.6854, 76.132).profile).toBe('western-ghats-wayanad');
    expect(selectThresholdCurve(40.7, -74.0).profile).toBe('global-general');
  });

  it('triggers red alert on extreme 24h cloudburst exceeding 125% of T50%', () => {
    const hourly = Array(144).fill(0);
    // Inject 280 mm over 24h (> 1.25 * 207.3 = 259.1 mm)
    for (let i = 100; i < 124; i++) hourly[i] = 280 / 24;
    const res = evaluateRainfallThreshold(hourly, { lat: 11.6854, lon: 76.132, pastHoursCount: 120 });
    expect(res.alertLevel).toBe('red');
    expect(res.peakWindow.exceeded50).toBe(true);
    expect(res.peakWindow.exceedanceRatio50).toBeGreaterThan(1.25);
  });

  it('stays green on light rain', () => {
    const hourly = Array(144).fill(0.2);
    const res = evaluateRainfallThreshold(hourly, { lat: 11.6854, lon: 76.132, pastHoursCount: 120 });
    expect(res.alertLevel).toBe('green');
  });
});

describe('floodPassability (Arrighi et al. 2017)', () => {
  it('classifies dry, caution, pedestrian-unsafe, and vehicle-unsafe correctly', () => {
    expect(classifyFloodPassability(0.02, 0.5).status).toBe('passable');
    expect(classifyFloodPassability(0.18, 0.3).status).toBe('walk-caution');
    // Fast shallow water (0.28 m at 1.4 m/s -> Fr = 0.84 >= 0.8, hv = 0.39 < 0.45): unsafe for pedestrians!
    const ped = classifyFloodPassability(0.28, 1.4);
    expect(ped.pedestrianSafe).toBe(false);
    expect(ped.status).toBe('pedestrian-unsafe');
    // Deep water (0.45 m): unsafe for vehicles
    const veh = classifyFloodPassability(0.45, 0.8);
    expect(veh.vehicleSafe).toBe(false);
    expect(veh.status).toBe('vehicle-unsafe');
  });
});

describe('heatSurvival (Stull + Vecellio/Vanos 2023)', () => {
  it('computes accurate wet-bulb temperature and catches uncompensable moist heat below 35 C Tw', () => {
    const tw = computeWetBulbStull(34, 80); // ~30.9 C Tw (lethal/critical zone!)
    expect(tw).toBeGreaterThan(30);
    expect(tw).toBeLessThan(32);

    const times = ['2026-05-10T14:00', '2026-05-10T22:00', '2026-05-11T02:00'];
    const temps = [35, 30, 29];
    const rhs = [78, 82, 85];
    const res = evaluateHeatSurvival(times, temps, rhs);
    expect(res.riskLevel).toBe('critical');
    expect(res.uncompensableHoursYoung).toBeGreaterThanOrEqual(1);
    expect(res.dangerousNightHours).toBeGreaterThanOrEqual(1);
  });
});

describe('evacuationEngine & isolation triage (Sci. Rep. 2022)', () => {
  const hazardRing: Array<[number, number]> = [
    [76.12, 11.68],
    [76.14, 11.68],
    [76.14, 11.70],
    [76.12, 11.70],
    [76.12, 11.68],
  ];

  it('disqualifies shelters inside hazard polygon and detects trapped communities', () => {
    expect(pointInRing(76.13, 11.69, hazardRing)).toBe(true);
    const filtered = filterSafeShelters(
      { lat: 11.67, lon: 76.11 },
      [
        { id: 'in-zone', name: 'Flooded Hall', kind: 'shelter', lat: 11.69, lon: 76.13, source: 'overpass' },
        { id: 'safe-1', name: 'Hill School', kind: 'school', lat: 11.66, lon: 76.10, source: 'overpass' },
      ],
      [hazardRing],
    );
    expect(filtered[0].id).toBe('safe-1');
    expect(filtered[0].safe).toBe(true);
    expect(filtered[1].safe).toBe(false);

    // Village B is only connected to Shelter S through flooded node H
    const triage = computeIsolatedCommunities(
      [
        { id: 'S', lat: 11.66, lon: 76.10 },
        { id: 'A', lat: 11.67, lon: 76.10 },
        { id: 'H', lat: 11.69, lon: 76.13 }, // flooded!
        { id: 'B', lat: 11.72, lon: 76.15 },
      ],
      [
        { from: 'S', to: 'A' },
        { from: 'A', to: 'H' },
        { from: 'H', to: 'B' },
      ],
      ['S'],
      [hazardRing],
    );
    expect(triage.reachableIds).toEqual(expect.arrayContaining(['S', 'A']));
    expect(triage.isolatedIds).toEqual(expect.arrayContaining(['H', 'B']));
  });

  it('deduplicates case-variant Overpass shelters within 150 m while keeping distinct distant entries', () => {
    const deduped = dedupeShelters([
      { id: 'node/1', name: 'choothupara sub center', kind: 'community_centre', lat: 11.685, lon: 76.132, distanceKm: 0.4, safe: true, source: 'overpass' },
      { id: 'way/2', name: 'Choothupara Sub center', kind: 'clinic', lat: 11.6852, lon: 76.1321, distanceKm: 0.42, safe: true, source: 'overpass' },
      { id: 'node/3', name: 'Choothupara Sub center', kind: 'clinic', lat: 11.71, lon: 76.15, distanceKm: 3.1, safe: true, source: 'overpass' },
    ]);
    expect(deduped).toHaveLength(2);
    expect(deduped[0].id).toBe('way/2'); // higher priority kind kept
    expect(deduped[1].id).toBe('node/3'); // > 150 m away kept
  });

  it('filters shelters strictly inside bounds and measures distances from chosen origin', async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({
          elements: [
            { type: 'node', id: 1, lat: 17.411, lon: 76.445, tags: { amenity: 'shelter', name: 'Inside SW' } },
            { type: 'node', id: 2, lat: 17.420, lon: 76.455, tags: { amenity: 'hospital', name: 'Inside NE' } },
            { type: 'node', id: 3, lat: 17.450, lon: 76.490, tags: { amenity: 'hospital', name: 'Outside Far' } },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;

    try {
      const res = await fetchNearbyShelters(17.411, 76.445, 5, [], {
        latMin: 17.405,
        latMax: 17.425,
        lonMin: 76.440,
        lonMax: 76.460,
      });
      expect(res.scope).toBe('bbox');
      expect(res.shelters.map((s) => s.name)).toEqual(['Inside SW', 'Inside NE']);
      expect(res.shelters[0].distanceKm).toBe(0);
      expect(res.shelters[1].distanceKm).toBeGreaterThan(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

describe('overpassClient multi-mirror failover', () => {
  it('falls back to second mirror after first mirror returns 429', async () => {
    const calls: string[] = [];
    const fakeFetch = (async (url: string | URL | Request) => {
      calls.push(String(url));
      if (calls.length === 1) return new Response('rate limited', { status: 429 });
      return new Response(JSON.stringify({ elements: [{ type: 'way', id: 42, center: { lat: 11.68, lon: 76.13 } }] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as typeof fetch;

    const res = await queryOverpassWithFailover('[out:json];node(1);out;', {
      mirrors: ['https://m1.example', 'https://m2.example'],
      fetchImpl: fakeFetch,
    });
    expect(calls).toHaveLength(2);
    expect(res.mirror).toBe('https://m2.example');
    expect(extractElementCoords(res.elements[0])).toEqual({ lat: 11.68, lon: 76.13 });
  });
});

describe('capAlerts parsers', () => {
  it('parses GDACS RSS and CAP Atom entries and filters by radius', () => {
    const gdacsXml = `<rss><channel><item>
      <title>Green flood alert in Kerala</title>
      <description>Moderate rain</description>
      <link>https://www.gdacs.org/test</link>
      <pubDate>Wed, 23 Dec 2026 06:00:00 GMT</pubDate>
      <gdacs:eventtype>FL</gdacs:eventtype>
      <gdacs:alertlevel>Orange</gdacs:alertlevel>
      <gdacs:country>India</gdacs:country>
      <geo:lat>11.69</geo:lat><geo:long>76.13</geo:long>
    </item></channel></rss>`;
    const parsed = parseGdacsAlertsXml(gdacsXml);
    expect(parsed).toHaveLength(1);
    expect(parsed[0].severity).toBe('orange');
    expect(filterAlertsByRadius(parsed, 11.68, 76.13, 50)).toHaveLength(1);
    expect(filterAlertsByRadius(parsed, 40.7, -74.0, 50)).toHaveLength(0);

    const capXml = `<feed><entry>
      <title>Severe Flash Flood Warning</title>
      <cap:event>Flash Flood</cap:event>
      <cap:severity>Severe</cap:severity>
      <georss:point>11.7 76.1</georss:point>
      <link href="https://example.org/cap/1"/>
    </entry></feed>`;
    const cap = parseCapFeedXml(capXml);
    expect(cap).toHaveLength(1);
    expect(cap[0].severity).toBe('red');
    expect(cap[0].lat).toBe(11.7);
  });
});
