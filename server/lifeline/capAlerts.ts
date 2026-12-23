/**
 * Unified Official Alert Normalizer (GDACS RSS + optional CAP Alert Hub feed).
 * Zero local disk bloat: fetches lightweight XML/JSON with short memory cache.
 */

import { haversineKm } from './evacuationEngine';

export interface UnifiedAlert {
  id: string;
  source: 'GDACS' | 'CAP' | 'NWS';
  eventType: string;
  severity: 'red' | 'orange' | 'green' | 'info';
  title: string;
  summary: string;
  lat: number | null;
  lon: number | null;
  distanceKm?: number;
  country?: string;
  issuedAt: string;
  url?: string;
}

export function parseGdacsAlertsXml(xml: string): UnifiedAlert[] {
  const alerts: UnifiedAlert[] = [];
  const itemRegex = /<item>([\s\S]*?)<\/item>/gi;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = itemRegex.exec(xml)) !== null) {
    const block = match[1];
    const strip = (s: string) => s.replace(/<!\[CDATA\[|\]\]>/g, '').trim();
    const title = strip((block.match(/<title>([\s\S]*?)<\/title>/i) || [])[1] || '');
    const summary = strip((block.match(/<description>([\s\S]*?)<\/description>/i) || [])[1] || '').slice(0, 320);
    const url = (block.match(/<link>([\s\S]*?)<\/link>/i) || [])[1]?.trim() || '';
    const issuedAt = (block.match(/<pubDate>([\s\S]*?)<\/pubDate>/i) || [])[1]?.trim() || '';
    const eventType = (block.match(/<gdacs:eventtype>([\s\S]*?)<\/gdacs:eventtype>/i) || [])[1]?.trim() || 'DR';
    const rawLevel = ((block.match(/<gdacs:alertlevel>([\s\S]*?)<\/gdacs:alertlevel>/i) || [])[1] || '').trim().toLowerCase();
    const country = strip((block.match(/<gdacs:country>([\s\S]*?)<\/gdacs:country>/i) || [])[1] || '');
    const latRaw = (block.match(/<geo:lat>([^<]+)<\/geo:lat>/i) || [])[1];
    const lonRaw = (block.match(/<geo:long>([^<]+)<\/geo:long>/i) || [])[1];
    const lat = latRaw !== undefined && Number.isFinite(Number(latRaw)) ? Number(latRaw) : null;
    const lon = lonRaw !== undefined && Number.isFinite(Number(lonRaw)) ? Number(lonRaw) : null;

    const severity: UnifiedAlert['severity'] =
      rawLevel === 'red' ? 'red' : rawLevel === 'orange' ? 'orange' : rawLevel === 'green' ? 'green' : 'info';

    alerts.push({
      id: `gdacs-${eventType}-${idx++}`,
      source: 'GDACS',
      eventType,
      severity,
      title,
      summary,
      lat,
      lon,
      country,
      issuedAt,
      url,
    });
  }
  return alerts;
}

export function parseCapFeedXml(xml: string): UnifiedAlert[] {
  const alerts: UnifiedAlert[] = [];
  const entryRegex = /<(?:entry|item)>([\s\S]*?)<\/(?:entry|item)>/gi;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = entryRegex.exec(xml)) !== null) {
    const block = match[1];
    const strip = (s: string) => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, '').trim();
    const title = strip((block.match(/<title[^>]*>([\s\S]*?)<\/title>/i) || [])[1] || '');
    const summary = strip((block.match(/<(?:summary|description)[^>]*>([\s\S]*?)<\/(?:summary|description)>/i) || [])[1] || '').slice(0, 320);
    const issuedAt = strip((block.match(/<(?:updated|pubDate|cap:sent)[^>]*>([\s\S]*?)<\/(?:updated|pubDate|cap:sent)>/i) || [])[1] || '');
    const hrefMatch = block.match(/<link[^>]+href=["']([^"']+)["']/i);
    const textLinkMatch = block.match(/<link>([\s\S]*?)<\/link>/i);
    const url = (hrefMatch?.[1] || textLinkMatch?.[1] || '').trim();
    const eventType = strip((block.match(/<(?:cap:event|category)[^>]*>([\s\S]*?)<\/(?:cap:event|category)>/i) || [])[1] || 'ALERT');
    const sevRaw = strip((block.match(/<cap:severity[^>]*>([\s\S]*?)<\/cap:severity>/i) || [])[1] || '').toLowerCase();

    let lat: number | null = null;
    let lon: number | null = null;
    const pt = block.match(/<georss:point>([-\d.]+)\s+([-\d.]+)<\/georss:point>/i);
    if (pt) {
      lat = Number(pt[1]);
      lon = Number(pt[2]);
    }

    const severity: UnifiedAlert['severity'] =
      sevRaw === 'extreme' || sevRaw === 'severe'
        ? 'red'
        : sevRaw === 'moderate'
          ? 'orange'
          : sevRaw === 'minor'
            ? 'green'
            : 'info';

    if (!title) continue;
    alerts.push({
      id: `cap-${idx++}`,
      source: 'CAP',
      eventType,
      severity,
      title,
      summary,
      lat: lat !== null && Number.isFinite(lat) ? lat : null,
      lon: lon !== null && Number.isFinite(lon) ? lon : null,
      issuedAt,
      url,
    });
  }
  return alerts;
}

export function filterAlertsByRadius(
  alerts: UnifiedAlert[],
  lat: number,
  lon: number,
  radiusKm: number,
): UnifiedAlert[] {
  return alerts
    .map((a) => {
      if (a.lat === null || a.lon === null) return a;
      return {
        ...a,
        distanceKm: Math.round(haversineKm({ lat, lon }, { lat: a.lat, lon: a.lon }) * 10) / 10,
      };
    })
    .filter((a) => a.distanceKm === undefined || a.distanceKm <= radiusKm)
    .sort((a, b) => (a.distanceKm ?? 99999) - (b.distanceKm ?? 99999));
}
