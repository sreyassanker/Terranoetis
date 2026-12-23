/**
 * Dedicated CesiumJS loaders for the newly surfaced live hazard feeds:
 * - GDACS Global Disaster Alerts (/api/gdacs/alerts)
 * - USGS ShakeMap Recent MMI Contours (/api/shakemap/recent)
 * - NOAA SPC Day 1 Convective Storm Outlooks (/api/spc/outlook)
 */
import * as Cesium from 'cesium';
import { apiGet } from '@/lib/api';

interface GdacsAlert {
  title: string;
  description: string;
  link: string;
  pubDate: string;
  lat: number | null;
  lon: number | null;
  eventType: string;
  alertLevel: string;
  severity: string;
  country: string;
}

interface ShakeMapResponse {
  events: Array<{
    id?: string;
    title?: string;
    mag?: number;
    lat?: number;
    lon?: number;
    mmi?: number;
    url?: string;
    contours?: GeoJSON.FeatureCollection;
  }>;
}

interface SpcResponse {
  day: number;
  categorical?: GeoJSON.FeatureCollection | null;
}

function levelColor(level: string): Cesium.Color {
  const l = level.toLowerCase();
  if (l === 'red') return Cesium.Color.fromCssColorString('#ef4444');
  if (l === 'orange') return Cesium.Color.fromCssColorString('#f97316');
  return Cesium.Color.fromCssColorString('#22c55e');
}

export async function loadGdacsEntities(viewer: Cesium.Viewer, show: boolean): Promise<{ entities: Cesium.Entity[]; alerts: GdacsAlert[] }> {
  const resp = await apiGet<{ alerts?: GdacsAlert[] }>('/gdacs/alerts');
  const alerts = Array.isArray(resp?.alerts) ? resp.alerts : [];
  if (viewer.isDestroyed()) return { entities: [], alerts };

  const entities: Cesium.Entity[] = [];
  for (let i = 0; i < Math.min(alerts.length, 150); i++) {
    const a = alerts[i];
    if (typeof a.lat !== 'number' || typeof a.lon !== 'number' || !Number.isFinite(a.lat) || !Number.isFinite(a.lon)) continue;
    const col = levelColor(a.alertLevel || a.severity || 'green');
    const ent = viewer.entities.add({
      id: `gdacs-alert-${i}-${a.eventType}`,
      position: Cesium.Cartesian3.fromDegrees(a.lon, a.lat),
      name: a.title || `GDACS ${a.eventType}`,
      point: {
        pixelSize: a.alertLevel?.toLowerCase() === 'red' ? 14 : a.alertLevel?.toLowerCase() === 'orange' ? 11 : 8,
        color: col.withAlpha(0.9),
        outlineColor: Cesium.Color.WHITE,
        outlineWidth: 2,
        heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      },
      properties: {
        layer: 'disaster_alerts',
        source: 'GDACS',
        eventType: a.eventType,
        alertLevel: a.alertLevel,
        country: a.country,
        description: a.description,
        url: a.link,
        lat: a.lat,
        lon: a.lon,
      },
      show,
    });
    entities.push(ent);
  }
  viewer.scene.requestRender();
  return { entities, alerts };
}

export async function loadShakeMapEntities(viewer: Cesium.Viewer, show: boolean): Promise<Cesium.Entity[]> {
  const resp = await apiGet<ShakeMapResponse>('/shakemap/recent');
  const events = Array.isArray(resp?.events) ? resp.events : [];
  if (viewer.isDestroyed()) return [];

  const entities: Cesium.Entity[] = [];
  for (let i = 0; i < Math.min(events.length, 40); i++) {
    const ev = events[i];
    const lat = Number(ev.lat);
    const lon = Number(ev.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) continue;
    const mmi = Number(ev.mmi ?? ev.mag ?? 4);
    const radiusM = Math.max(15000, Math.min(250000, mmi * 25000));
    const col = mmi >= 7 ? '#ef4444' : mmi >= 5 ? '#f97316' : '#eab308';
    const ent = viewer.entities.add({
      id: `shakemap-${ev.id ?? i}`,
      position: Cesium.Cartesian3.fromDegrees(lon, lat),
      name: ev.title || `ShakeMap M${ev.mag ?? '?'}`,
      ellipse: {
        semiMajorAxis: radiusM,
        semiMinorAxis: radiusM,
        material: Cesium.Color.fromCssColorString(col).withAlpha(0.24),
        outline: true,
        outlineColor: Cesium.Color.fromCssColorString(col).withAlpha(0.85),
        outlineWidth: 2,
      },
      properties: {
        layer: 'shakemap_recent',
        source: 'USGS ShakeMap',
        mag: ev.mag,
        mmi: ev.mmi,
        url: ev.url,
        lat,
        lon,
      },
      show,
    });
    entities.push(ent);
  }
  viewer.scene.requestRender();
  return entities;
}

export async function loadSpcOutlookEntities(viewer: Cesium.Viewer, show: boolean): Promise<Cesium.Entity[]> {
  const resp = await apiGet<SpcResponse>('/spc/outlook?day=1');
  if (viewer.isDestroyed() || !resp?.categorical?.features?.length) return [];

  const ds = await Cesium.GeoJsonDataSource.load(resp.categorical, {
    stroke: Cesium.Color.fromCssColorString('#f59e0b').withAlpha(0.9),
    fill: Cesium.Color.fromCssColorString('#f59e0b').withAlpha(0.18),
    strokeWidth: 2,
    clampToGround: true,
  });

  const entities: Cesium.Entity[] = [];
  for (const ent of ds.entities.values) {
    const label = String(ent.properties?.LABEL?.getValue?.() || ent.properties?.LABEL2?.getValue?.() || '');
    const colorHex =
      /HIGH/i.test(label) ? '#ef4444' :
      /MDT/i.test(label) ? '#f97316' :
      /ENH/i.test(label) ? '#f59e0b' :
      /SLGT/i.test(label) ? '#eab308' :
      /MRGL/i.test(label) ? '#22c55e' : '#38bdf8';
    if (ent.polygon) {
      ent.polygon.material = new Cesium.ColorMaterialProperty(Cesium.Color.fromCssColorString(colorHex).withAlpha(0.22));
      ent.polygon.outlineColor = new Cesium.ConstantProperty(Cesium.Color.fromCssColorString(colorHex).withAlpha(0.9));
    }
    ent.properties?.addProperty('layer', 'spc_outlook');
    ent.show = show;
    viewer.entities.add(ent);
    entities.push(ent);
  }
  viewer.scene.requestRender();
  return entities;
}
