import { describe, it, expect } from 'vitest';
import {
  normalizeSince,
  inBbox,
  buildEarthquakes,
  buildGdacs,
  buildEonet,
  buildNhcStorms,
  parseNhcCoordinate,
  buildHeadline,
  type BriefingArea,
  type BriefingSection,
} from '../../briefing/dailyBriefing';

const area: BriefingArea = { name: 'Bay Area', latMin: 37.5, latMax: 38.0, lonMin: -122.6, lonMax: -121.8 };

describe('briefing time window', () => {
  const now = Date.parse('2026-12-24T12:00:00Z');

  it('defaults to the last 24 hours when no time is sent', () => {
    const r = normalizeSince(undefined, now);
    expect(r.defaulted).toBe(true);
    expect(r.sinceMs).toBe(now - 24 * 3600 * 1000);
  });

  it('clamps old times to 7 days back', () => {
    const r = normalizeSince('2020-01-01T00:00:00Z', now);
    expect(r.sinceMs).toBe(now - 7 * 24 * 3600 * 1000);
  });

  it('keeps a valid recent time', () => {
    const r = normalizeSince('2026-12-24T00:00:00Z', now);
    expect(r.sinceMs).toBe(Date.parse('2026-12-24T00:00:00Z'));
    expect(r.defaulted).toBe(false);
  });

  it('falls back to 24 hours on a bad string', () => {
    expect(normalizeSince('not-a-date', now).defaulted).toBe(true);
  });
});

describe('briefing bbox and feeds', () => {
  const since = Date.parse('2026-12-23T00:00:00Z');

  it('checks bbox containment', () => {
    expect(inBbox(37.7, -122.4, area)).toBe(true);
    expect(inBbox(40, -122.4, area)).toBe(false);
  });

  it('keeps only earthquakes since the window and flags the area', () => {
    const feed = {
      features: [
        { id: 'q1', geometry: { coordinates: [-122.4, 37.7, 8] }, properties: { mag: 5.6, place: 'San Francisco', time: Date.parse('2026-12-24T01:00:00Z'), url: 'https://example/q1' } },
        { id: 'q2', geometry: { coordinates: [140, 38, 30] }, properties: { mag: 4.8, place: 'Japan', time: Date.parse('2026-12-24T02:00:00Z') } },
        { id: 'q3', geometry: { coordinates: [140, 38, 30] }, properties: { mag: 6.0, place: 'Old quake', time: Date.parse('2026-12-01T02:00:00Z') } },
      ],
    };
    const items = buildEarthquakes(feed, since, [area]);
    expect(items).toHaveLength(2);
    const sf = items.find(i => i.id === 'q1')!;
    expect(sf.title).toBe('M5.6 earthquake — San Francisco');
    expect(sf.severity).toBe('medium');
    expect(sf.areaNames).toEqual(['Bay Area']);
    expect(items.find(i => i.id === 'q2')!.areaNames).toEqual([]);
  });

  it('parses GDACS alerts and ranks red above orange', () => {
    const feed = {
      features: [
        {
          geometry: { coordinates: [80.2, 15.8] },
          properties: { eventid: 1, episodeid: 2, eventtype: 'TC', alertlevel: 'Orange', name: 'Cyclone A', country: 'India', iscurrent: true, datemodified: '2026-12-24T05:00:00', fromdate: '2026-12-23T00:00:00', todate: '2026-12-26T00:00:00', url: { report: 'https://example/g1' } },
        },
        {
          geometry: { coordinates: [-122.4, 37.7] },
          properties: { eventid: 3, episodeid: 4, eventtype: 'WF', alertlevel: 'Red', name: 'Bay Fire', country: 'USA', iscurrent: true, datemodified: '2026-12-24T03:00:00', url: { report: 'https://example/g2' } },
        },
        {
          geometry: { coordinates: [10, 10] },
          properties: { eventid: 5, episodeid: 6, eventtype: 'FL', alertlevel: 'Orange', name: 'Old flood', iscurrent: false, datemodified: '2026-11-01T00:00:00', todate: '2026-11-05T00:00:00' },
        },
      ],
    };
    const items = buildGdacs(feed, since, [area]);
    expect(items).toHaveLength(2);
    expect(items[0].title).toBe('Red alert: Bay Fire');
    expect(items[0].severity).toBe('high');
    expect(items[0].areaNames).toEqual(['Bay Area']);
    expect(items[1].detail).toBe('Tropical cyclone · India');
  });

  it('filters EONET events by latest geometry date', () => {
    const feed = {
      events: [
        { id: 'E1', title: 'Tropical Cyclone 08P', categories: [{ title: 'Severe Storms' }], geometry: [{ date: '2026-12-24T06:00:00Z', type: 'Point', coordinates: [147, -10], magnitudeValue: 35, magnitudeUnit: 'kts' }] },
        { id: 'E2', title: 'Old wildfire', categories: [{ title: 'Wildfires' }], geometry: [{ date: '2026-12-10T06:00:00Z', type: 'Point', coordinates: [-120, 38] }] },
      ],
    };
    const items = buildEonet(feed, since, [area]);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Severe Storms: Tropical Cyclone 08P');
    expect(items[0].detail).toContain('35 kts');
  });

  it('parses NHC storm coordinates and builds a storm item', () => {
    expect(parseNhcCoordinate('15.2N', 'lat')).toBe(15.2);
    expect(parseNhcCoordinate('110.3W', 'lon')).toBe(-110.3);
    expect(parseNhcCoordinate('20S', 'lat')).toBe(-20);
    const feed = {
      activeStorms: [
        { id: 'al012026', name: 'Alex', classification: 'HU', intensity: '85', pressure: '970', latitude: '37.7N', longitude: '122.4W', lastUpdate: '2026-12-24T09:00:00Z' },
      ],
    };
    const items = buildNhcStorms(feed, [area]);
    expect(items).toHaveLength(1);
    expect(items[0].title).toBe('Alex (HU)');
    expect(items[0].detail).toBe('Winds 85 kt · Pressure 970 mb');
    expect(items[0].lat).toBeCloseTo(37.7, 5);
    expect(items[0].lon).toBeCloseTo(-122.4, 5);
    expect(items[0].areaNames).toEqual(['Bay Area']);
  });

  it('handles empty storm feed', () => {
    expect(buildNhcStorms({ activeStorms: [] }, [area])).toEqual([]);
  });

  it('builds a plain-language headline', () => {
    const sections: BriefingSection[] = [
      { key: 'storms', title: 'Storms', total: 0, items: [] },
      { key: 'alerts', title: 'Alerts', total: 2, items: [] },
      { key: 'earthquakes', title: 'Quakes', total: 1, items: [] },
      { key: 'events', title: 'Events', total: 0, items: [] },
    ];
    expect(buildHeadline(sections, 0, [])).toBe('1 earthquake at M4.5 or higher, 2 GDACS alerts, 0 NASA natural events, 0 active NOAA storms.');
    expect(buildHeadline(sections, 1, ['Bay Area'])).toContain('1 item falls inside your study area.');
    expect(buildHeadline(sections, 3, ['Bay Area'])).toContain('3 items fall inside your study area.');
  });
});
