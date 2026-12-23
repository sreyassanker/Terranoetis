import { useState, useCallback, useRef } from 'react';
import * as Cesium from 'cesium';
import { ShieldAlert, MapPin, Navigation, FileDown, RefreshCw, Flame, Waves, Mountain, Building2, AlertTriangle } from 'lucide-react';
import Panel from '@/components/ui/Panel';
import { apiGet, apiPost } from '@/lib/api';
import { drawRouteOnGlobe } from '@/rendering/osrmRoute';

interface LandslideInfo {
  alertLevel: 'green' | 'yellow' | 'orange' | 'red';
  antecedent5dMm: number;
  forecast24hMm: number;
  calibrationProfile: string;
  estimatedLeadTimeHours: number | null;
  peakWindow: {
    durationDays: number;
    cumulativeMm: number;
    threshold50Mm: number;
    exceedanceRatio50: number;
  };
  guidance: string;
  reference: string;
}

interface HeatInfo {
  riskLevel: 'low' | 'caution' | 'extreme-caution' | 'danger' | 'critical';
  maxWetBulbC: number;
  maxTempC: number;
  maxNightWetBulbC: number;
  uncompensableHoursYoung: number;
  uncompensableHoursOlder: number;
  dangerousNightHours: number;
  guidance: string;
  reference: string;
}

interface ShelterItem {
  id: string;
  name: string;
  kind: string;
  lat: number;
  lon: number;
  distanceKm: number;
  safe: boolean;
  disqualifiedReason?: string;
}

interface UnifiedAlertItem {
  id: string;
  source: string;
  eventType: string;
  severity: 'red' | 'orange' | 'green' | 'info';
  title: string;
  distanceKm?: number;
  country?: string;
  url?: string;
}

interface LifelineAssessment {
  location: { lat: number; lon: number; elevationM: number | null };
  overallLevel: 'low' | 'moderate' | 'high' | 'critical';
  landslide: LandslideInfo | null;
  heat: HeatInfo | null;
  flood: { peakDischargeM3s: number | null; currentDischargeM3s: number | null; unit: string; source: string };
  alerts: UnifiedAlertItem[];
  shelters: ShelterItem[];
  shelterNote?: string;
  routingProvider: 'openrouteservice' | 'osrm';
  generatedAt: string;
  references: string[];
}

interface RouteResponse {
  provider: string;
  mode: 'foot' | 'drive';
  avoidanceActive: boolean;
  distanceM: number;
  durationS: number;
  polyline: Array<[number, number]>;
  hazardCrossings: number;
  steps: Array<{ instruction: string; distanceM: number; durationS: number }>;
  warning?: string;
}

export interface LifelinePanelProps {
  open: boolean;
  onClose: () => void;
  viewer: Cesium.Viewer | null;
  zIndex?: number;
}

const LEVEL_COLORS: Record<string, string> = {
  low: '#22c55e',
  green: '#22c55e',
  caution: '#eab308',
  yellow: '#eab308',
  moderate: '#eab308',
  'extreme-caution': '#f59e0b',
  high: '#f97316',
  orange: '#f97316',
  danger: '#f97316',
  red: '#ef4444',
  critical: '#ef4444',
};

function Badge({ label, level }: { label: string; level: string }) {
  const color = LEVEL_COLORS[level] || '#94a3b8';
  return (
    <span
      style={{
        display: 'inline-block',
        padding: '2px 7px',
        borderRadius: 999,
        fontSize: 9,
        fontWeight: 700,
        letterSpacing: 0.8,
        textTransform: 'uppercase',
        color,
        border: `1px solid ${color}66`,
        background: `${color}1f`,
      }}
    >
      {label}
    </span>
  );
}

export default function LifelinePanel({ open, onClose, viewer, zIndex = 1200 }: LifelinePanelProps) {
  const [latInput, setLatInput] = useState('11.6854');
  const [lonInput, setLonInput] = useState('76.1320');
  const [radiusKm, setRadiusKm] = useState(8);
  const [mode, setMode] = useState<'foot' | 'drive'>('foot');
  const [loading, setLoading] = useState(false);
  const [routingTo, setRoutingTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<LifelineAssessment | null>(null);
  const [activeRoute, setActiveRoute] = useState<{ shelter: ShelterItem; route: RouteResponse } | null>(null);
  const routeEntityRef = useRef<Cesium.Entity | null>(null);
  const shelterEntitiesRef = useRef<Cesium.Entity[]>([]);

  const clearOverlays = useCallback(() => {
    if (!viewer || viewer.isDestroyed()) return;
    if (routeEntityRef.current) {
      viewer.entities.remove(routeEntityRef.current);
      routeEntityRef.current = null;
    }
    for (const e of shelterEntitiesRef.current) {
      viewer.entities.remove(e);
    }
    shelterEntitiesRef.current = [];
    viewer.scene.requestRender();
  }, [viewer]);

  const useMapCenter = useCallback(() => {
    if (!viewer || viewer.isDestroyed()) return;
    const center = new Cesium.Cartesian2(viewer.canvas.clientWidth / 2, viewer.canvas.clientHeight / 2);
    const hit = viewer.camera.pickEllipsoid(center, Cesium.Ellipsoid.WGS84);
    if (!hit) return;
    const c = Cesium.Cartographic.fromCartesian(hit);
    setLatInput(Cesium.Math.toDegrees(c.latitude).toFixed(4));
    setLonInput(Cesium.Math.toDegrees(c.longitude).toFixed(4));
  }, [viewer]);

  const runAssess = useCallback(async () => {
    const lat = Number(latInput);
    const lon = Number(lonInput);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
      setError('Enter valid latitude (-90..90) and longitude (-180..180).');
      return;
    }
    setLoading(true);
    setError(null);
    setActiveRoute(null);
    try {
      const res = await apiGet<LifelineAssessment>(`/lifeline/assess?lat=${lat}&lon=${lon}&radiusKm=${radiusKm}`);
      setData(res);

      if (viewer && !viewer.isDestroyed()) {
        clearOverlays();
        const ents: Cesium.Entity[] = [];
        for (const s of res.shelters.slice(0, 25)) {
          ents.push(
            viewer.entities.add({
              position: Cesium.Cartesian3.fromDegrees(s.lon, s.lat),
              name: s.name,
              point: {
                pixelSize: 9,
                color: Cesium.Color.fromCssColorString(s.safe ? '#22c55e' : '#ef4444'),
                outlineColor: Cesium.Color.WHITE,
                outlineWidth: 2,
                heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
              },
              properties: { layer: 'lifeline_shelters', kind: s.kind, distanceKm: s.distanceKm },
            }),
          );
        }
        shelterEntitiesRef.current = ents;
        viewer.camera.flyTo({
          destination: Cesium.Cartesian3.fromDegrees(lon, lat, Math.max(8000, radiusKm * 2500)),
          duration: 1.2,
        });
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [latInput, lonInput, radiusKm, viewer, clearOverlays]);

  const routeToShelter = useCallback(
    async (shelter: ShelterItem) => {
      if (!data) return;
      setRoutingTo(shelter.id);
      setError(null);
      try {
        const route = await apiPost<RouteResponse>('/lifeline/route', {
          from: { lat: data.location.lat, lon: data.location.lon },
          to: { lat: shelter.lat, lon: shelter.lon },
          mode,
        });
        setActiveRoute({ shelter, route });
        if (viewer && !viewer.isDestroyed()) {
          if (routeEntityRef.current) viewer.entities.remove(routeEntityRef.current);
          routeEntityRef.current = drawRouteOnGlobe(
            viewer,
            route.polyline,
            route.hazardCrossings > 0 ? Cesium.Color.ORANGE : Cesium.Color.LIME,
          );
          viewer.scene.requestRender();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setRoutingTo(null);
      }
    },
    [data, mode, viewer],
  );

  const exportSurvivorPacket = useCallback(async () => {
    if (!data) return;
    const { jsPDF } = await import('jspdf');
    const doc = new jsPDF({ unit: 'pt', format: 'a4' });
    let y = 42;
    const line = (text: string, size = 10, bold = false) => {
      doc.setFont('helvetica', bold ? 'bold' : 'normal');
      doc.setFontSize(size);
      const wrapped = doc.splitTextToSize(text, 515) as string[];
      for (const w of wrapped) {
        if (y > 780) { doc.addPage(); y = 42; }
        doc.text(w, 40, y);
        y += size + 4;
      }
    };

    line('TERRANOETIS — OFFLINE LAST-MILE SURVIVOR PACKET', 15, true);
    line(`Generated: ${data.generatedAt} | Origin: ${data.location.lat.toFixed(4)}, ${data.location.lon.toFixed(4)} | Elevation: ${data.location.elevationM ?? 'N/A'} m`, 9);
    line(`Overall Risk Level: ${data.overallLevel.toUpperCase()}`, 12, true);
    y += 8;

    if (data.landslide) {
      line(`LANDSLIDE RAINFALL THRESHOLD [${data.landslide.alertLevel.toUpperCase()}]`, 11, true);
      line(`5d antecedent: ${data.landslide.antecedent5dMm} mm | Next 24h forecast: ${data.landslide.forecast24hMm} mm | Peak ${data.landslide.peakWindow.durationDays}d: ${data.landslide.peakWindow.cumulativeMm} / ${data.landslide.peakWindow.threshold50Mm} mm (ratio ${data.landslide.peakWindow.exceedanceRatio50}x)`);
      line(`Guidance: ${data.landslide.guidance}`);
      line(`Citation: ${data.landslide.reference}`, 8);
      y += 6;
    }

    if (data.heat) {
      line(`HEAT SURVIVAL (WET-BULB) [${data.heat.riskLevel.toUpperCase()}]`, 11, true);
      line(`Peak Tw: ${data.heat.maxWetBulbC} C | Peak Air: ${data.heat.maxTempC} C | Night Tw: ${data.heat.maxNightWetBulbC} C | Uncompensable hrs (young/older): ${data.heat.uncompensableHoursYoung}/${data.heat.uncompensableHoursOlder} | Warm nights >=25C Tw: ${data.heat.dangerousNightHours}h`);
      line(`Guidance: ${data.heat.guidance}`);
      line(`Citation: ${data.heat.reference}`, 8);
      y += 6;
    }

    line(`FLOOD DISCHARGE: current ${data.flood.currentDischargeM3s ?? 'N/A'} m3/s | 7d peak ${data.flood.peakDischargeM3s ?? 'N/A'} m3/s (${data.flood.source})`, 10, true);
    y += 8;

    line(`NEAREST SAFE SHELTERS & CRITICAL FACILITIES (${data.shelters.filter((s) => s.safe).length})`, 11, true);
    for (const s of data.shelters.filter((x) => x.safe).slice(0, 10)) {
      line(`• ${s.name} [${s.kind}] — ${s.distanceKm} km — GPS: ${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}`);
    }
    if (data.shelters.length === 0) line(data.shelterNote || 'No Overpass shelter records returned; move to nearest verified high ground / civic shelter.');
    y += 6;

    if (activeRoute) {
      line(`EVACUATION ROUTE TO: ${activeRoute.shelter.name} (${activeRoute.route.mode}, ${activeRoute.route.provider})`, 11, true);
      line(`Distance: ${(activeRoute.route.distanceM / 1000).toFixed(2)} km | Est. time: ${Math.round(activeRoute.route.durationS / 60)} min | Hazard crossings: ${activeRoute.route.hazardCrossings}`);
      for (const st of activeRoute.route.steps.slice(0, 18)) {
        line(`  - ${st.instruction} (${st.distanceM} m)`, 9);
      }
      if (activeRoute.route.warning) line(`Warning: ${activeRoute.route.warning}`, 9);
      y += 6;
    }

    if (data.alerts.length > 0) {
      line('ACTIVE OFFICIAL ALERTS (WITHIN 500 KM)', 11, true);
      for (const a of data.alerts.slice(0, 6)) {
        line(`• [${a.source}/${a.severity.toUpperCase()}] ${a.title}${a.distanceKm !== undefined ? ` (${a.distanceKm} km)` : ''}`, 9);
      }
    }

    doc.save(`terranoetis-lifeline-${data.location.lat.toFixed(2)}_${data.location.lon.toFixed(2)}.pdf`);
  }, [data, activeRoute]);

  if (!open) return null;

  return (
    <Panel
      title="LAST-MILE LIFELINE"
      icon={<ShieldAlert size={14} />}
      accentColor="#ef4444"
      iconColor="#f87171"
      titleColor="#fecaca"
      onClose={() => {
        clearOverlays();
        onClose();
      }}
      style={{
        position: 'fixed',
        top: 60,
        right: 10,
        bottom: 56,
        width: 400,
        maxWidth: 'calc(100vw - 24px)',
        zIndex,
      }}
    >
      <div style={{ padding: 12, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 10, color: '#e2e8f0' }}>
        {/* Origin Controls */}
        <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 68px', gap: 6 }}>
          <input
            aria-label="Latitude"
            value={latInput}
            onChange={(e) => setLatInput(e.target.value)}
            placeholder="Lat"
            style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 6, padding: '6px 8px', color: '#f8fafc', fontSize: 11 }}
          />
          <input
            aria-label="Longitude"
            value={lonInput}
            onChange={(e) => setLonInput(e.target.value)}
            placeholder="Lon"
            style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 6, padding: '6px 8px', color: '#f8fafc', fontSize: 11 }}
          />
          <input
            aria-label="Radius km"
            type="number"
            min={1}
            max={25}
            value={radiusKm}
            onChange={(e) => setRadiusKm(Number(e.target.value) || 8)}
            style={{ background: 'rgba(255,255,255,0.06)', border: '1px solid rgba(255,255,255,0.12)', borderRadius: 6, padding: '6px 8px', color: '#f8fafc', fontSize: 11 }}
          />
        </div>

        <div style={{ display: 'flex', gap: 6 }}>
          <button
            onClick={runAssess}
            disabled={loading}
            style={{
              flex: 1, display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
              padding: '7px 10px', borderRadius: 7, border: '1px solid rgba(239,68,68,0.45)',
              background: 'rgba(239,68,68,0.2)', color: '#fecaca', fontWeight: 700, fontSize: 11, cursor: 'pointer',
            }}
          >
            <RefreshCw size={12} /> {loading ? 'Assessing…' : 'Assess Location'}
          </button>
          <button
            onClick={useMapCenter}
            title="Use current globe center"
            style={{
              display: 'flex', alignItems: 'center', gap: 4, padding: '7px 9px', borderRadius: 7,
              border: '1px solid rgba(255,255,255,0.15)', background: 'rgba(255,255,255,0.06)', color: '#cbd5e1', fontSize: 10, cursor: 'pointer',
            }}
          >
            <MapPin size={12} /> Center
          </button>
          <button
            onClick={() => setMode((m) => (m === 'foot' ? 'drive' : 'foot'))}
            style={{
              padding: '7px 9px', borderRadius: 7, border: '1px solid rgba(255,255,255,0.15)',
              background: 'rgba(255,255,255,0.06)', color: '#cbd5e1', fontSize: 10, cursor: 'pointer', textTransform: 'uppercase',
            }}
          >
            {mode}
          </button>
        </div>

        {error && (
          <div style={{ padding: 8, borderRadius: 6, background: 'rgba(239,68,68,0.14)', border: '1px solid rgba(239,68,68,0.35)', fontSize: 10, color: '#fecaca' }}>
            {error}
          </div>
        )}

        {data && (
          <>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', padding: '8px 10px', borderRadius: 8, background: 'rgba(255,255,255,0.04)', border: '1px solid rgba(255,255,255,0.08)' }}>
              <div>
                <div style={{ fontSize: 10, color: '#94a3b8' }}>Overall Hazard Status</div>
                <div style={{ fontSize: 11, fontWeight: 600 }}>
                  {data.location.lat.toFixed(3)}, {data.location.lon.toFixed(3)} · Elev {data.location.elevationM ?? '—'}m
                </div>
              </div>
              <Badge label={data.overallLevel} level={data.overallLevel} />
            </div>

            {data.landslide && (
              <div style={{ padding: 9, borderRadius: 8, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 10 }}><Mountain size={12} /> LANDSLIDE E–D THRESHOLD</span>
                  <Badge label={data.landslide.alertLevel} level={data.landslide.alertLevel} />
                </div>
                <div style={{ fontSize: 10, color: '#cbd5e1', lineHeight: 1.5 }}>
                  5d antecedent: <b>{data.landslide.antecedent5dMm} mm</b> · 24h fcst: <b>{data.landslide.forecast24hMm} mm</b><br />
                  Peak {data.landslide.peakWindow.durationDays}d: <b>{data.landslide.peakWindow.cumulativeMm}</b> / {data.landslide.peakWindow.threshold50Mm} mm ({data.landslide.peakWindow.exceedanceRatio50}×)
                  {data.landslide.estimatedLeadTimeHours !== null ? ` · Lead: ${data.landslide.estimatedLeadTimeHours}h` : ''}
                </div>
                <div style={{ fontSize: 9, color: '#94a3b8', marginTop: 4 }}>{data.landslide.guidance}</div>
              </div>
            )}

            {data.heat && (
              <div style={{ padding: 9, borderRadius: 8, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 10 }}><Flame size={12} /> HEAT SURVIVAL (WET-BULB)</span>
                  <Badge label={data.heat.riskLevel} level={data.heat.riskLevel} />
                </div>
                <div style={{ fontSize: 10, color: '#cbd5e1', lineHeight: 1.5 }}>
                  Peak Tw: <b>{data.heat.maxWetBulbC}°C</b> · Air: <b>{data.heat.maxTempC}°C</b> · Night Tw: <b>{data.heat.maxNightWetBulbC}°C</b><br />
                  Uncompensable hrs (young/older): <b>{data.heat.uncompensableHoursYoung}h / {data.heat.uncompensableHoursOlder}h</b> · Warm nights ≥25°C Tw: <b>{data.heat.dangerousNightHours}h</b>
                </div>
              </div>
            )}

            <div style={{ padding: 9, borderRadius: 8, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 10, marginBottom: 3 }}><Waves size={12} /> RIVER FLOOD DISCHARGE</div>
              <div style={{ fontSize: 10, color: '#cbd5e1' }}>
                Current: <b>{data.flood.currentDischargeM3s ?? 'N/A'} m³/s</b> · 7d peak: <b>{data.flood.peakDischargeM3s ?? 'N/A'} m³/s</b>
              </div>
            </div>

            {data.alerts.length > 0 && (
              <div style={{ padding: 9, borderRadius: 8, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 10, marginBottom: 5 }}><AlertTriangle size={12} /> NEARBY OFFICIAL ALERTS ({data.alerts.length})</div>
                {data.alerts.slice(0, 4).map((a) => (
                  <div key={a.id} style={{ display: 'flex', justifyContent: 'space-between', gap: 6, fontSize: 9, padding: '3px 0', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                    <span style={{ color: '#e2e8f0' }}>{a.title}{a.distanceKm !== undefined ? ` (${a.distanceKm} km)` : ''}</span>
                    <Badge label={a.severity} level={a.severity} />
                  </div>
                ))}
              </div>
            )}

            <div style={{ padding: 9, borderRadius: 8, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)' }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 10, marginBottom: 6 }}>
                <Building2 size={12} /> SAFE SHELTERS ({data.shelters.filter((s) => s.safe).length}) · {data.routingProvider.toUpperCase()}
              </div>
              {data.shelters.length === 0 ? (
                <div style={{ fontSize: 9, color: '#94a3b8' }}>{data.shelterNote || 'No Overpass shelter records found in this radius.'}</div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5, maxHeight: 190, overflowY: 'auto' }}>
                  {data.shelters.slice(0, 12).map((s) => (
                    <div key={s.id} style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, padding: '5px 7px', borderRadius: 6, background: 'rgba(255,255,255,0.04)' }}>
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 10, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>{s.name}</div>
                        <div style={{ fontSize: 9, color: '#94a3b8' }}>{s.kind.replace('_', ' ')} · {s.distanceKm} km</div>
                      </div>
                      <button
                        onClick={() => routeToShelter(s)}
                        disabled={routingTo === s.id}
                        style={{
                          flexShrink: 0, display: 'flex', alignItems: 'center', gap: 4, padding: '4px 8px',
                          borderRadius: 5, border: '1px solid rgba(34,197,94,0.4)', background: 'rgba(34,197,94,0.16)',
                          color: '#bbf7d0', fontSize: 9, fontWeight: 700, cursor: 'pointer',
                        }}
                      >
                        <Navigation size={10} /> {routingTo === s.id ? '…' : 'Route'}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>

            {activeRoute && (
              <div style={{ padding: 9, borderRadius: 8, background: 'rgba(34,197,94,0.08)', border: '1px solid rgba(34,197,94,0.3)', fontSize: 10 }}>
                <div style={{ fontWeight: 700, marginBottom: 2 }}>Route → {activeRoute.shelter.name}</div>
                <div>{(activeRoute.route.distanceM / 1000).toFixed(2)} km · ~{Math.round(activeRoute.route.durationS / 60)} min ({activeRoute.route.mode}, {activeRoute.route.provider})</div>
                {activeRoute.route.warning && <div style={{ fontSize: 9, color: '#fde68a', marginTop: 3 }}>{activeRoute.route.warning}</div>}
              </div>
            )}

            <button
              onClick={exportSurvivorPacket}
              style={{
                display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6,
                padding: '8px 12px', borderRadius: 8, border: '1px solid rgba(56,189,248,0.45)',
                background: 'rgba(56,189,248,0.18)', color: '#bae6fd', fontWeight: 700, fontSize: 11, cursor: 'pointer',
              }}
            >
              <FileDown size={13} /> Export Offline Survivor Packet (PDF)
            </button>
          </>
        )}
      </div>
    </Panel>
  );
}
