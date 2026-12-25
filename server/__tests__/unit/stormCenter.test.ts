import { describe, it, expect } from 'vitest';
import {
  parseAdvisoryTime,
  floorToStep,
  parseSlotListing,
  findStormIdInSlot,
  parseArchivePage,
  parseConeFileTime,
  pickRecentArchiveIds,
  slotForStormId,
  simplifyRing,
  parseConeGeoJson,
  parseLabelsGeoJson,
  parseTrackGeoJson,
  chooseSatelliteLayer,
  expandSatelliteBbox,
  buildFrameTimes,
  parseFrameQuery,
  buildGibsUrl,
} from '../../storm/stormCenter';

describe('storm advisory time', () => {
  it('parses an AST advisory time to UTC', () => {
    // 5:00 PM AST (UTC-4) = 21:00 UTC
    expect(parseAdvisoryTime('500 PM AST Thu Oct 22 2026')).toBe('2026-10-22T21:00:00.000Z');
  });

  it('parses a Cape Verde time advisory', () => {
    // 8:00 PM CVT (UTC-1) = 21:00 UTC
    expect(parseAdvisoryTime('800 PM CVT Sat Sep 26 2026')).toBe('2026-09-26T21:00:00.000Z');
  });

  it('parses midnight and noon correctly', () => {
    expect(parseAdvisoryTime('1200 AM UTC Thu Oct 22 2026')).toBe('2026-10-22T00:00:00.000Z');
    expect(parseAdvisoryTime('1200 PM UTC Thu Oct 22 2026')).toBe('2026-10-22T12:00:00.000Z');
  });

  it('rejects bad strings', () => {
    expect(parseAdvisoryTime('')).toBeNull();
    expect(parseAdvisoryTime('not a time')).toBeNull();
    expect(parseAdvisoryTime('500 PM XYZ Thu Oct 22 2026')).toBeNull();
    expect(parseAdvisoryTime(null)).toBeNull();
  });

  it('floors to a 10 minute step', () => {
    expect(floorToStep(Date.parse('2026-10-22T21:07:32Z'))).toBe('2026-10-22T21:00:00.000Z');
  });
});

describe('NHC directory parsing', () => {
  const indexHtml = `
    <tr><td><a href="AT09/">AT09/</a></td><td align="right">2026-12-01 17:29  </td></tr>
    <tr><td><a href="AT10/">AT10/</a>                  </td><td align="right">2026-10-22 21:23  </td></tr>
    <tr><td><a href="EP22/">EP22/</a></td><td align="right">2026-10-30 02:40  </td></tr>
  `;

  it('parses slot names and modification times', () => {
    const slots = parseSlotListing(indexHtml);
    expect(slots).toHaveLength(3);
    expect(slots[1]).toEqual({ slot: 'AT10', modifiedMs: Date.parse('2026-10-22T21:23:00Z') });
  });

  it('finds the latest storm id in a slot listing', () => {
    expect(findStormIdInSlot('<a href="AL102026_CONE_latest.geojson">x</a>')).toBe('AL102026');
    expect(findStormIdInSlot('nothing here')).toBeNull();
  });

  it('parses the yearly archive page into storm ids and names', () => {
    const html = `<a href="/gis/archive_forecast_results.php?id=al10&year=2026&name=Subtropical Storm JOSEPHINE">x</a>
      <a href="/gis/archive_forecast_results.php?id=cp04&year=2026&name=Tropical Storm PENA">x</a>
      <a href="/gis/archive_forecast_results.php?id=al10&year=2026&name=Subtropical Storm JOSEPHINE">dup</a>`;
    const list = parseArchivePage(html, 2026);
    expect(list).toEqual([
      { id: 'AL102026', name: 'Subtropical Storm JOSEPHINE' },
      { id: 'CP042026', name: 'Tropical Storm PENA' },
    ]);
  });

  it('keeps the newest entries per basin from the archive list', () => {
    const list = [
      { id: 'AL092026', name: 'A' }, { id: 'AL102026', name: 'B' },
      { id: 'EP212026', name: 'C' }, { id: 'EP222026', name: 'D' },
    ];
    expect(pickRecentArchiveIds(list, 1).map(e => e.id)).toEqual(['AL102026', 'EP222026']);
  });

  it('reads the cone file time from a slot directory listing', () => {
    const html = `<a href="AL102026_CONE_latest.geojson">AL102026_CONE_latest..&gt;</a></td><td align="right">2026-10-22 20:42  </td>`;
    expect(parseConeFileTime(html, 'AL102026')).toBe(Date.parse('2026-10-22T20:42:00Z'));
    expect(parseConeFileTime(html, 'EP222026')).toBeNull();
  });

  it('maps storm ids to slot directories', () => {
    expect(slotForStormId('AL102026')).toBe('AT10');
    expect(slotForStormId('EP222026')).toBe('EP22');
    expect(slotForStormId('CP012026')).toBe('CP01');
    expect(slotForStormId('bad')).toBeNull();
  });
});

describe('NHC cone, track and labels parsing', () => {
  it('simplifies long rings but keeps the end point', () => {
    const ring: Array<[number, number]> = Array.from({ length: 1000 }, (_, i) => [i, i]);
    const s = simplifyRing(ring, 100);
    expect(s.length).toBeLessThanOrEqual(102);
    expect(s[0]).toEqual([0, 0]);
    expect(s[s.length - 1]).toEqual([999, 999]);
  });

  it('extracts cone outer rings and metadata', () => {
    const geo = {
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: { storm: 'Tropical Storm Test', atcfid: 'AL012026', advisoryNum: '3', advisoryDate: '500 PM AST Thu Oct 22 2026', basin: 'AL', stormType: 'TS' },
        geometry: { type: 'Polygon', coordinates: [[[-70, 20, 0], [-65, 22, 0], [-62, 26, 0], [-68, 27, 0], [-70, 20, 0]]] },
      }],
    };
    const { polygons, meta } = parseConeGeoJson(geo);
    expect(polygons).toHaveLength(1);
    expect(polygons[0]).toHaveLength(5);
    expect(meta.storm).toBe('Tropical Storm Test');
    expect(meta.atcfid).toBe('AL012026');
    expect(meta.advisoryNum).toBe('3');
  });

  it('extracts point labels in order', () => {
    const geo = {
      features: [
        { geometry: { type: 'LineString', coordinates: [[-70, 20], [-69, 19]] }, properties: { name: 'Pointer Line' } },
        { geometry: { type: 'Point', coordinates: [-69, 19] }, properties: { name: 'Label Point', label_en: '5 PM Thu' } },
        { geometry: { type: 'Point', coordinates: [-68, 18] }, properties: { name: 'Label Point', label_en: '2 PM Fri' } },
      ],
    };
    expect(parseLabelsGeoJson(geo)).toEqual(['5 PM Thu', '2 PM Fri']);
  });

  it('extracts track line, points, wind and metadata', () => {
    const pointDesc = (label: string, wind: string) => `Post-Tropical Cyclone Test<br>${label}<br><br>Valid at: ${label} Oct 22 2026<br>Location: 40.0 N, -65.8 W<br>Maximum Wind: ${wind}`;
    const geo = {
      features: [
        {
          geometry: { type: 'LineString', coordinates: [[-65.8, 40, 0], [-62.7, 41.3, 0], [-58.6, 42.9, 0]] },
          properties: { storm: 'Tropical Storm Test', atcfid: 'AL012026', advisoryNum: '5', pubAdvTime: '500 PM AST Thu Oct 22 2026', stormType: 'TS', basin: 'AL', maxWindKnots: '55', maxWindMPH: '65', maxGustMPH: '75', minimumPressure: '988', stormMovement: 'NE' },
        },
        { geometry: { type: 'Point', coordinates: [-65.8, 40, 0] }, properties: { description: pointDesc('Advisory Information', '55 knots (65 mph)') } },
        { geometry: { type: 'Point', coordinates: [-62.7, 41.3, 0] }, properties: { description: pointDesc('12 hr Forecast', '65 knots (75 mph)') } },
      ],
    };
    const { line, points, meta } = parseTrackGeoJson(geo, ['5 PM Thu', '2 AM Fri']);
    expect(line).toHaveLength(3);
    expect(points).toHaveLength(2);
    expect(points[0]).toMatchObject({ lon: -65.8, lat: 40, tauHours: 0, label: '5 PM Thu', windKnots: 55, windMph: 65 });
    expect(points[1]).toMatchObject({ tauHours: 12, label: '2 AM Fri', windKnots: 65 });
    expect(meta).toMatchObject({ storm: 'Tropical Storm Test', maxWindKnots: 55, maxWindMph: 65, maxGustMph: 75, minimumPressure: 988, movement: 'NE', basin: 'AL' });
  });
});

describe('satellite frames', () => {
  it('chooses the geostationary satellite by longitude', () => {
    expect(chooseSatelliteLayer(-65.8).layer).toBe('GOES-East_ABI_Band13_Clean_Infrared');
    expect(chooseSatelliteLayer(-125).layer).toBe('GOES-West_ABI_Band13_Clean_Infrared');
    expect(chooseSatelliteLayer(135).layer).toBe('Himawari_AHI_Band13_Clean_Infrared');
  });

  it('grows the bbox into a padded 4:3 frame', () => {
    const b = expandSatelliteBbox({ lonMin: -70, lonMax: -60, latMin: 20, latMax: 30 });
    const lonSpan = b.lonMax - b.lonMin;
    const latSpan = b.latMax - b.latMin;
    expect(lonSpan / latSpan).toBeCloseTo(4 / 3, 2);
    expect(b.lonMin).toBeLessThan(-70);
    expect(b.lonMax).toBeGreaterThan(-60);
    expect(b.latMin).toBeLessThan(20);
    expect(b.latMax).toBeGreaterThan(30);
  });

  it('builds rising frame times ending at the base time', () => {
    const times = buildFrameTimes('2026-10-22T21:07:00Z', 3, 10);
    expect(times).toEqual(['2026-10-22T20:40:00Z', '2026-10-22T20:50:00Z', '2026-10-22T21:00:00Z']);
    expect(buildFrameTimes('bad')).toEqual([]);
  });

  it('validates frame query parameters', () => {
    const good = parseFrameQuery({
      layer: 'GOES-East_ABI_Band13_Clean_Infrared',
      time: '2026-10-22T20:00:00Z',
      bbox: '-95,15,-55,45',
      w: '480',
      h: '360',
    });
    expect(good.ok).toBe(true);
    if (good.ok) {
      expect(good.params.bbox).toEqual({ lonMin: -95, latMin: 15, lonMax: -55, latMax: 45 });
      expect(good.params.width).toBe(480);
    }
    expect(parseFrameQuery({ layer: 'evil', time: '2026-10-22T20:00:00Z', bbox: '-95,15,-55,45' }).ok).toBe(false);
    expect(parseFrameQuery({ layer: 'GOES-East_ABI_Band13_Clean_Infrared', time: 'now', bbox: '-95,15,-55,45' }).ok).toBe(false);
    expect(parseFrameQuery({ layer: 'GOES-East_ABI_Band13_Clean_Infrared', time: '2026-10-22T20:00:00Z', bbox: '-55,15,-95,45' }).ok).toBe(false);
    expect(parseFrameQuery({ layer: 'GOES-East_ABI_Band13_Clean_Infrared', time: '2026-10-22T20:00:00Z', bbox: '-95,15,-55' }).ok).toBe(false);
  });

  it('builds a GIBS WMS GetMap URL', () => {
    const url = buildGibsUrl({
      layer: 'GOES-East_ABI_Band13_Clean_Infrared',
      time: '2026-10-22T20:00:00Z',
      bbox: { lonMin: -95, latMin: 15, lonMax: -55, latMax: 45 },
      width: 480,
      height: 360,
    });
    expect(url.startsWith('https://gibs.earthdata.nasa.gov/wms/epsg4326/best/wms.cgi?')).toBe(true);
    expect(url).toContain('LAYERS=GOES-East_ABI_Band13_Clean_Infrared');
    expect(url).toContain('TIME=2026-10-22T20%3A00%3A00Z');
    expect(url).toContain('SRS=EPSG%3A4326');
  });
});
