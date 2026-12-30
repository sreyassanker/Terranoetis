import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Target, RefreshCw, Loader2, AlertTriangle, Users, Route as RouteIcon, Waves, Ruler } from 'lucide-react';
import Panel from '@/components/ui/Panel';
import { authHeaders } from '@/context/AuthContext';

interface Bbox {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

interface Props {
  show: boolean;
  onClose: () => void;
  zIndex?: number;
  studyAreaBbox?: Bbox | null;
  studyAreaPolygons?: Array<Array<[number, number]>> | null;
}

interface StormOption {
  id: string;
  name: string;
  basin: string;
  active: boolean;
}

interface FloodOption {
  eventId: number;
  episodeId: number;
  name: string;
  country: string;
  alertLevel: string;
  fromDate: string | null;
  toDate: string | null;
  current: boolean;
}

interface AreasResponse {
  storms: StormOption[];
  floods: FloodOption[];
  sources: Array<{ name: string; ok: boolean; note?: string }>;
}

interface PopulationResult {
  available: boolean;
  people: number | null;
  meanDensityPerKm2: number | null;
  cells: number | null;
  method: string;
  reason?: string;
}

interface RoadsResult {
  available: boolean;
  totalKm: number | null;
  byClass: Array<{ roadClass: string; km: number }>;
  zoom: number | null;
  tilesFetched: number;
  tilesFailed: number;
  detail: string | null;
  detailLabel: string | null;
  source: string;
  reason?: string;
}

interface CoastResult {
  available: boolean;
  totalKm: number | null;
  source: string;
  reason?: string;
}

interface ForecastResult {
  generatedAt: number;
  area: { name: string; source: string; bbox: Bbox; areaKm2: number; polygons: Array<Array<[number, number]>> };
  population: PopulationResult;
  roads: RoadsResult;
  coast: CoastResult;
  headline: string;
  exposureLevel: 'very-high' | 'high' | 'moderate' | 'low' | 'unknown';
  notes: string[];
  sources: Array<{ name: string; ok: boolean; note?: string }>;
}

type SourceKind = 'study' | 'storm' | 'flood' | 'bbox';

const MAP_W = 480;
const MAP_H = 220;
const EXPOSURE_COLOR: Record<string, string> = {
  'very-high': '#ef4444',
  high: '#f97316',
  moderate: '#f59e0b',
  low: '#4ade80',
  unknown: '#94a3b8',
};
const EXPOSURE_LABEL: Record<string, string> = {
  'very-high': 'Very high exposure',
  high: 'High exposure',
  moderate: 'Moderate exposure',
  low: 'Low exposure',
  unknown: 'Exposure unknown',
};

function titleFirst(text: string): string {
  return text ? text.charAt(0).toUpperCase() + text.slice(1) : text;
}

function fmtNumber(n: number | null, digits = 0): string {
  if (n === null || !Number.isFinite(n)) return '—';
  return n.toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: digits });
}

function fmtDate(iso: string | null): string {
  if (!iso) return '';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' });
}

export default React.memo(function ImpactForecasterPanel({ show, onClose, zIndex = 110, studyAreaBbox, studyAreaPolygons }: Props) {
  const [areas, setAreas] = useState<AreasResponse | null>(null);
  const [areasLoading, setAreasLoading] = useState(false);
  const [areasError, setAreasError] = useState<string | null>(null);
  const [source, setSource] = useState<SourceKind>('bbox');
  const [stormId, setStormId] = useState('');
  const [floodKey, setFloodKey] = useState('');
  const [bbox, setBbox] = useState<Bbox>({ latMin: 37.76, latMax: 37.80, lonMin: -122.44, lonMax: -122.40 });
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ForecastResult | null>(null);
  const startedRef = useRef(false);
  const runSeqRef = useRef(0);

  const hasStudyArea = Boolean((studyAreaPolygons && studyAreaPolygons.length > 0) || studyAreaBbox);

  const loadAreas = useCallback(async (pickDefault: boolean) => {
    setAreasLoading(true);
    setAreasError(null);
    try {
      const resp = await fetch('/api/impact/areas', { headers: { ...authHeaders() } });
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        setAreasError(data?.error || `Could not load storm and flood lists (HTTP ${resp.status}).`);
        return;
      }
      const res = data as AreasResponse;
      setAreas(res);
      if (pickDefault) {
        const firstStorm = res.storms[0]?.id ?? '';
        const firstFlood = res.floods[0] ? `${res.floods[0].eventId}:${res.floods[0].episodeId}` : '';
        setStormId(prev => prev || firstStorm);
        setFloodKey(prev => prev || firstFlood);
        setSource(prev => {
          if (prev === 'study') return prev;
          if (hasStudyArea) return 'study';
          if (firstStorm) return 'storm';
          if (firstFlood) return 'flood';
          return 'bbox';
        });
      }
    } catch (err: unknown) {
      setAreasError(`Could not reach the server: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAreasLoading(false);
    }
  }, [hasStudyArea]);

  useEffect(() => {
    if (!show) return;
    if (!startedRef.current) {
      startedRef.current = true;
      void loadAreas(true);
    }
  }, [show, loadAreas]);

  const handleBboxChange = useCallback((field: keyof Bbox, raw: string) => {
    const value = Number(raw);
    setBbox(prev => ({ ...prev, [field]: Number.isFinite(value) ? value : 0 }));
  }, []);

  const handleRun = useCallback(async () => {
    if (running) return;
    const seq = ++runSeqRef.current;
    setError(null);
    let payload: Record<string, unknown>;
    if (source === 'study') {
      if (!hasStudyArea) {
        setError('No active study area. Draw one on the globe or pick another area.');
        return;
      }
      if (studyAreaPolygons && studyAreaPolygons.length > 0) {
        payload = { source: 'polygons', name: 'Study area', polygons: studyAreaPolygons };
      } else if (studyAreaBbox) {
        payload = { source: 'bbox', name: 'Study area', bbox: studyAreaBbox };
      } else {
        setError('No active study area.');
        return;
      }
    } else if (source === 'storm') {
      if (!stormId) {
        setError('Pick a storm first.');
        return;
      }
      payload = { source: 'storm', stormId };
    } else if (source === 'flood') {
      const [eventId, episodeId] = floodKey.split(':').map(Number);
      if (!Number.isFinite(eventId) || !Number.isFinite(episodeId)) {
        setError('Pick a flood event first.');
        return;
      }
      payload = { source: 'flood', eventId, episodeId };
    } else {
      if (bbox.latMin >= bbox.latMax || bbox.lonMin >= bbox.lonMax) {
        setError('Check the box: latMin must be less than latMax, and lonMin less than lonMax.');
        return;
      }
      payload = { source: 'bbox', bbox };
    }

    setRunning(true);
    setResult(null);
    try {
      const resp = await fetch('/api/impact/forecast', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify(payload),
      });
      const data = await resp.json().catch(() => null);
      if (seq !== runSeqRef.current) return;
      if (!resp.ok) {
        setError(data?.error || `Impact forecast failed (HTTP ${resp.status}).`);
        return;
      }
      setResult(data as ForecastResult);
    } catch (err: unknown) {
      if (seq !== runSeqRef.current) return;
      setError(`Could not reach the server: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (seq === runSeqRef.current) setRunning(false);
    }
  }, [running, source, hasStudyArea, studyAreaPolygons, studyAreaBbox, stormId, floodKey, bbox]);

  const polygonsSvg = useMemo(() => {
    if (!result) return [];
    const b = result.area.bbox;
    const spanLon = Math.max(1e-6, b.lonMax - b.lonMin);
    const spanLat = Math.max(1e-6, b.latMax - b.latMin);
    const scale = Math.min(MAP_W / spanLon, MAP_H / spanLat) * 0.94;
    const cx = (b.lonMin + b.lonMax) / 2;
    const cy = (b.latMin + b.latMax) / 2;
    return result.area.polygons.map(ring =>
      ring.map(([lon, lat]) => {
        const x = MAP_W / 2 + (lon - cx) * scale;
        const y = MAP_H / 2 - (lat - cy) * scale;
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      }).join(' '),
    );
  }, [result]);

  const palette = result ? EXPOSURE_COLOR[result.exposureLevel] : '#38bdf8';

  return (
    <div
      data-testid="impact-panel"
      style={{
        position: 'absolute', top: 60, right: 10, zIndex, width: 450,
        maxHeight: 'calc(100vh - 92px)', display: show ? 'flex' : 'none',
        flexDirection: 'column', overflow: 'hidden',
      }}
    >
      <Panel
        title="IMPACT FORECASTER"
        icon={<Target size={14} />}
        accentColor="#f97316"
        iconColor="#fb923c"
        titleColor="#fdba74"
        onClose={onClose}
      >
        <div style={{ padding: '8px 10px', overflowY: 'auto', flex: 1 }}>
          <div style={{ fontSize: 10, color: 'var(--text-secondary)', lineHeight: 1.45, marginBottom: 8 }}>
            Measure how many people, how many km of road, and how many km of coast lie inside an area.
          </div>

          {/* Area source tabs */}
          <div style={{ display: 'flex', gap: 4, marginBottom: 8, flexWrap: 'wrap' }}>
            {([
              { id: 'study' as SourceKind, label: 'Study area', disabled: !hasStudyArea },
              { id: 'storm' as SourceKind, label: 'Storm path', disabled: !areas?.storms?.length },
              { id: 'flood' as SourceKind, label: 'Flood zone', disabled: !areas?.floods?.length },
              { id: 'bbox' as SourceKind, label: 'Custom box', disabled: false },
            ]).map(tab => (
              <button
                key={tab.id}
                type="button"
                data-testid={`impact-source-${tab.id}`}
                onClick={() => { setSource(tab.id); setError(null); }}
                disabled={tab.disabled || running}
                style={{
                  fontSize: 10, padding: '4px 9px', borderRadius: 5, cursor: tab.disabled ? 'not-allowed' : 'pointer',
                  background: source === tab.id ? 'rgba(249,115,22,0.22)' : 'rgba(15,23,42,0.6)',
                  border: `1px solid ${source === tab.id ? 'rgba(249,115,22,0.65)' : 'rgba(148,163,184,0.22)'}`,
                  color: tab.disabled ? 'var(--text-dim)' : source === tab.id ? '#fdba74' : 'var(--text-secondary)',
                  opacity: tab.disabled ? 0.55 : 1,
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>

          {source === 'study' && (
            <div data-testid="impact-study-info" style={{ fontSize: 10, color: 'var(--text-secondary)', marginBottom: 8, lineHeight: 1.5 }}>
              {hasStudyArea
                ? <>Uses the active study area drawn on the globe{studyAreaBbox ? ` (${studyAreaBbox.latMin.toFixed(3)}–${studyAreaBbox.latMax.toFixed(3)}, ${studyAreaBbox.lonMin.toFixed(3)}–${studyAreaBbox.lonMax.toFixed(3)})` : ''}.</>
                : 'No active study area. Draw one on the globe, or use a storm path, flood zone or custom box.'}
            </div>
          )}

          {source === 'storm' && (
            <div style={{ marginBottom: 8 }}>
              <select
                data-testid="impact-storm-select"
                aria-label="Storm forecast cone"
                value={stormId}
                onChange={e => setStormId(e.target.value)}
                disabled={running || !areas?.storms?.length}
                style={{
                  width: '100%', fontSize: 11, padding: '4px 6px', borderRadius: 5,
                  background: 'rgba(15,23,42,0.8)', color: 'var(--text)', border: '1px solid rgba(148,163,184,0.3)',
                }}
              >
                {(areas?.storms ?? []).length === 0 && <option value="">No NHC storms available</option>}
                {(areas?.storms ?? []).map(s => (
                  <option key={s.id} value={s.id}>{s.active ? 'ACTIVE · ' : ''}{s.name} ({s.id})</option>
                ))}
              </select>
              <div style={{ fontSize: 9, color: 'var(--text-secondary)', marginTop: 3 }}>
                Area = official NOAA NHC forecast cone of uncertainty.
              </div>
            </div>
          )}

          {source === 'flood' && (
            <div style={{ marginBottom: 8 }}>
              <select
                data-testid="impact-flood-select"
                aria-label="Flood zone"
                value={floodKey}
                onChange={e => setFloodKey(e.target.value)}
                disabled={running || !areas?.floods?.length}
                style={{
                  width: '100%', fontSize: 11, padding: '4px 6px', borderRadius: 5,
                  background: 'rgba(15,23,42,0.8)', color: 'var(--text)', border: '1px solid rgba(148,163,184,0.3)',
                }}
              >
                {(areas?.floods ?? []).length === 0 && <option value="">No GDACS flood events available</option>}
                {(areas?.floods ?? []).map(f => (
                  <option key={`${f.eventId}:${f.episodeId}`} value={`${f.eventId}:${f.episodeId}`}>
                    {f.alertLevel ? `${f.alertLevel} · ` : ''}{f.name}{f.country ? `, ${f.country}` : ''}{f.fromDate ? ` · ${fmtDate(f.fromDate)}` : ''}
                  </option>
                ))}
              </select>
              <div style={{ fontSize: 9, color: 'var(--text-secondary)', marginTop: 3 }}>
                Area = GDACS affected-area polygon for the selected flood event.
              </div>
            </div>
          )}

          {source === 'bbox' && (
            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 5, marginBottom: 8 }}>
              {([
                ['latMin', 'South latitude'], ['latMax', 'North latitude'],
                ['lonMin', 'West longitude'], ['lonMax', 'East longitude'],
              ] as Array<[keyof Bbox, string]>).map(([field, label]) => (
                <label key={field} style={{ fontSize: 9, color: 'var(--text-secondary)', display: 'flex', flexDirection: 'column', gap: 2 }}>
                  {label}
                  <input
                    data-testid={`impact-${field}`}
                    type="number"
                    step="0.01"
                    value={bbox[field]}
                    onChange={e => handleBboxChange(field, e.target.value)}
                    disabled={running}
                    style={{
                      fontSize: 11, padding: '3px 6px', borderRadius: 4,
                      background: 'rgba(15,23,42,0.8)', color: 'var(--text)', border: '1px solid rgba(148,163,184,0.3)',
                    }}
                  />
                </label>
              ))}
            </div>
          )}

          <div style={{ display: 'flex', gap: 6, marginBottom: 8, alignItems: 'center' }}>
            <button
              type="button"
              data-testid="impact-run"
              className="study-btn primary sm"
              onClick={handleRun}
              disabled={running || (source === 'study' && !hasStudyArea)}
            >
              {running ? (
                <Loader2 size={10} style={{ marginRight: 4, animation: 'spin 1s linear infinite' }} />
              ) : (
                <Target size={10} style={{ marginRight: 4 }} />
              )}
              {running ? 'Measuring...' : 'Forecast impact'}
            </button>
            <button
              type="button"
              data-testid="impact-reload-areas"
              className="btn-icon monitor-btn"
              title="Reload storm and flood lists"
              onClick={() => { void loadAreas(false); }}
              disabled={areasLoading || running}
            >
              {areasLoading ? <Loader2 size={12} style={{ animation: 'spin 1s linear infinite' }} /> : <RefreshCw size={12} />}
            </button>
            {areas && (
              <span style={{ fontSize: 9, color: 'var(--text-secondary)' }}>
                {areas.storms.length} storm cone{areas.storms.length === 1 ? '' : 's'} · {areas.floods.length} flood zone{areas.floods.length === 1 ? '' : 's'}
              </span>
            )}
          </div>

          {areasError && (
            <div data-testid="impact-areas-error" style={{ fontSize: 10, color: '#fca5a5', marginBottom: 8 }}>
              {areasError}
            </div>
          )}

          {running && (
            <div data-testid="impact-loading" className="study-status">
              Measuring people (WorldPop), roads (OpenStreetMap) and coast (Natural Earth).
            </div>
          )}

          {error && (
            <div
              data-testid="impact-error"
              role="alert"
              style={{
                padding: '8px 10px', borderRadius: 6, fontSize: 11, lineHeight: 1.45,
                color: '#fecaca', background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)',
                display: 'flex', gap: 6, alignItems: 'flex-start',
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{error}</span>
            </div>
          )}

          {result && !error && (
            <div data-testid="impact-results">
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 4 }}>
                <span data-testid="impact-area-name" style={{ fontSize: 11, fontWeight: 600, color: 'var(--text)', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {titleFirst(result.area.name)}
                </span>
                <span
                  data-testid="impact-exposure"
                  style={{
                    fontSize: 9, fontWeight: 700, letterSpacing: '0.04em', padding: '2px 7px', borderRadius: 999,
                    whiteSpace: 'nowrap',
                    color: palette, border: `1px solid ${palette}66`, background: `${palette}1a`,
                  }}
                >
                  {EXPOSURE_LABEL[result.exposureLevel]}
                </span>
              </div>
              <div data-testid="impact-headline" style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)', lineHeight: 1.45, marginBottom: 8 }}>
                {result.headline}
              </div>

              <div
                data-testid="impact-map"
                style={{
                  position: 'relative', width: '100%', height: 180, borderRadius: 6, overflow: 'hidden',
                  background: 'linear-gradient(180deg, #0b1220 0%, #020617 100%)',
                  border: '1px solid rgba(148,163,184,0.22)', marginBottom: 8,
                }}
              >
                <svg viewBox={`0 0 ${MAP_W} ${MAP_H}`} preserveAspectRatio="xMidYMid meet" style={{ width: '100%', height: '100%', display: 'block' }}>
                  {polygonsSvg.map((pts, i) => (
                    <polygon
                      key={`area-${i}`}
                      data-testid="impact-polygon"
                      points={pts}
                      fill="rgba(249,115,22,0.2)"
                      stroke="#fb923c"
                      strokeWidth={1.5}
                      vectorEffect="non-scaling-stroke"
                    />
                  ))}
                </svg>
                <div style={{ position: 'absolute', left: 7, bottom: 5, fontSize: 8, color: 'var(--text-secondary)' }}>
                  {result.area.name === 'Study area' || result.area.source === 'polygons'
                    ? 'Study area'
                    : result.area.source === 'bbox'
                      ? 'Custom box'
                      : result.area.source === 'storm'
                        ? 'Storm path'
                        : result.area.source === 'flood'
                          ? 'Flood zone'
                          : result.area.source} · {fmtNumber(result.area.areaKm2, 1)} km²
                </div>
              </div>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 8 }}>
                {([
                  { id: 'impact-people', icon: <Users size={11} />, label: 'People inside', value: result.population.available ? fmtNumber(result.population.people) : '—', sub: result.population.available ? 'WorldPop estimate' : (result.population.reason || 'not measured') },
                  { id: 'impact-roads', icon: <RouteIcon size={11} />, label: 'Roads inside', value: result.roads.available ? `${fmtNumber(result.roads.totalKm, 1)} km` : '—', sub: result.roads.available ? (result.roads.detailLabel || 'OpenStreetMap') : (result.roads.reason || 'not measured') },
                  { id: 'impact-coast', icon: <Waves size={11} />, label: 'Coast inside', value: result.coast.available ? `${fmtNumber(result.coast.totalKm, 1)} km` : '—', sub: result.coast.available ? result.coast.source : (result.coast.reason || 'not measured') },
                  { id: 'impact-area', icon: <Ruler size={11} />, label: 'Area', value: `${fmtNumber(result.area.areaKm2, 1)} km²`, sub: result.population.available && result.population.meanDensityPerKm2 !== null ? `${fmtNumber(result.population.meanDensityPerKm2, 0)} people/km² mean` : 'Measured area' },
                ] as Array<{ id: string; icon: React.ReactNode; label: string; value: string; sub: string }>).map(m => (
                  <div
                    key={m.id}
                    data-testid={m.id}
                    style={{
                      padding: '6px 8px', borderRadius: 6, minWidth: 0,
                      background: 'rgba(15,23,42,0.55)', border: '1px solid rgba(148,163,184,0.14)',
                    }}
                  >
                    <div style={{ fontSize: 8, color: 'var(--text-secondary)', letterSpacing: '0.05em', textTransform: 'uppercase', display: 'flex', alignItems: 'center', gap: 4 }}>
                      {m.icon}{m.label}
                    </div>
                    <div style={{ fontSize: 15, fontWeight: 700, color: 'var(--text)', margin: '2px 0' }}>{m.value}</div>
                    <div style={{ fontSize: 8, color: 'var(--text-secondary)', lineHeight: 1.35, overflow: 'hidden', textOverflow: 'ellipsis', display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical' }}>
                      {m.sub}
                    </div>
                  </div>
                ))}
              </div>

              {result.roads.byClass.length > 0 && (
                <div data-testid="impact-road-classes" style={{ fontSize: 9, color: 'var(--text-secondary)', marginBottom: 6, lineHeight: 1.6 }}>
                  Roads by class:{' '}
                  {result.roads.byClass.map((c, i) => (
                    <span key={c.roadClass}>
                      {i > 0 ? ' · ' : ''}{c.roadClass} {fmtNumber(c.km, 1)} km
                    </span>
                  ))}
                </div>
              )}

              <div data-testid="impact-notes" style={{ fontSize: 9, color: 'var(--text-secondary)', lineHeight: 1.55, marginBottom: 6 }}>
                {result.notes.map(n => <div key={n}>• {n}</div>)}
              </div>

              <div data-testid="impact-sources" style={{ fontSize: 9, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                {result.sources.map(s => (
                  <span key={s.name} style={{ marginRight: 8, color: s.ok ? '#4ade80' : '#f87171' }}>
                    {s.name} {s.ok ? 'OK' : 'failed'}
                  </span>
                ))}
                <div style={{ marginTop: 2, fontSize: 8 }}>
                  Computed {new Date(result.generatedAt).toLocaleTimeString()} · OpenStreetMap data © OpenStreetMap contributors
                </div>
              </div>
            </div>
          )}

          {!result && !running && !error && (
            <div style={{ fontSize: 10, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              Pick an area, then press Forecast impact. The card shows people, roads and coast inside the area before the event.
            </div>
          )}
        </div>
      </Panel>
    </div>
  );
});
