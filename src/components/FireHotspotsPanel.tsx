import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Flame, RefreshCw, AlertTriangle, Loader2, MapPin, Filter } from 'lucide-react';
import Panel from '@/components/ui/Panel';

interface Hotspot {
  latitude: number;
  longitude: number;
  [key: string]: unknown;
}

interface FirmsResponse {
  hotspots: Hotspot[];
  configured: boolean;
  source: string;
  dayRange: number;
  updatedAt?: number;
  message?: string;
}

export interface FireHotspotsPanelProps {
  show: boolean;
  onClose: () => void;
  zIndex?: number;
  studyAreaBbox?: { latMin: number; latMax: number; lonMin: number; lonMax: number } | null;
}

const DAY_OPTIONS = [1, 2, 3, 7, 14, 31];

export default function FireHotspotsPanel({ show, onClose, zIndex, studyAreaBbox }: FireHotspotsPanelProps) {
  const [dayRange, setDayRange] = useState(3);
  const [latMin, setLatMin] = useState('');
  const [latMax, setLatMax] = useState('');
  const [lonMin, setLonMin] = useState('');
  const [lonMax, setLonMax] = useState('');
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<FirmsResponse | null>(null);
  const [sortKey, setSortKey] = useState<'brightness' | 'frp' | 'date'>('brightness');

  useEffect(() => {
    if (!show) return;
    if (studyAreaBbox) {
      setLatMin(String(studyAreaBbox.latMin));
      setLatMax(String(studyAreaBbox.latMax));
      setLonMin(String(studyAreaBbox.lonMin));
      setLonMax(String(studyAreaBbox.lonMax));
    }
  }, [show, studyAreaBbox]);

  const bboxValid = useMemo(() => {
    const a = parseFloat(latMin), b = parseFloat(latMax), c = parseFloat(lonMin), d = parseFloat(lonMax);
    return Number.isFinite(a) && Number.isFinite(b) && Number.isFinite(c) && Number.isFinite(d) && a < b && c < d;
  }, [latMin, latMax, lonMin, lonMax]);

  const run = useCallback(async () => {
    if (!bboxValid || loading) return;
    setLoading(true);
    setError(null);
    try {
      const params = new URLSearchParams({
        latMin, latMax, lonMin, lonMax, dayRange: String(dayRange),
      });
      const res = await fetch(`/api/firms?${params.toString()}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      setData(await res.json());
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Failed to load fire hotspots');
    } finally {
      setLoading(false);
    }
  }, [bboxValid, loading, latMin, latMax, lonMin, lonMax, dayRange]);

  useEffect(() => {
    if (show && bboxValid && !data) void run();
  }, [show, bboxValid, data, run]);

  const sorted = useMemo(() => {
    if (!data?.hotspots) return [];
    const arr = [...data.hotspots];
    arr.sort((a, b) => {
      if (sortKey === 'brightness') {
        const va = Number(a.bright_ti4 ?? a.brightness ?? 0);
        const vb = Number(b.bright_ti4 ?? b.brightness ?? 0);
        return vb - va;
      }
      if (sortKey === 'frp') {
        return Number(b.frp ?? 0) - Number(a.frp ?? 0);
      }
      return String(b.acq_date ?? '').localeCompare(String(a.acq_date ?? ''));
    });
    return arr;
  }, [data, sortKey]);

  const summary = useMemo(() => {
    if (!data?.hotspots?.length) return null;
    const hs = data.hotspots;
    const brights = hs.map(h => Number(h.bright_ti4 ?? h.brightness ?? 0)).filter(Number.isFinite);
    const frps = hs.map(h => Number(h.frp ?? 0)).filter(Number.isFinite);
    return {
      count: hs.length,
      maxBright: brights.length ? Math.max(...brights) : 0,
      maxFrp: frps.length ? Math.max(...frps) : 0,
      avgFrp: frps.length ? frps.reduce((a, b) => a + b, 0) / frps.length : 0,
    };
  }, [data]);

  // Mini-map points
  const points = useMemo(() => {
    if (!data?.hotspots?.length || !bboxValid) return [];
    const a = parseFloat(latMin), b = parseFloat(latMax), c = parseFloat(lonMin), d = parseFloat(lonMax);
    const w = 260, h = 160;
    return data.hotspots.slice(0, 500).map(hs => ({
      x: ((Number(hs.longitude) - c) / (d - c)) * w,
      y: h - ((Number(hs.latitude) - a) / (b - a)) * h,
    }));
  }, [data, bboxValid, latMin, latMax, lonMin, lonMax]);

  if (!show) return null;

  return (
    <div
      style={{
        position: 'absolute', top: 60, right: 10, zIndex, width: 480,
        maxWidth: 'calc(100vw - 20px)', maxHeight: 'calc(100vh - 92px)',
        display: 'flex', flexDirection: 'column', overflow: 'hidden',
      }}
    >
    <Panel
      title="FIRE HOTSPOTS"
      icon={<Flame size={16} />}
      accentColor="#f97316"
      iconColor="#fb923c"
      titleColor="#fdba74"
      onClose={onClose}
      style={{ width: '100%', maxHeight: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
    >
      <div data-testid="fire-panel" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ fontSize: 10, color: 'var(--text-dim)' }}>
          Satellite fire detections from NASA FIRMS (VIIRS SNPP NRT).
        </div>

        {/* Controls */}
        <section style={{ background: 'var(--subtle-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
          <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
            <label style={{ fontSize: 10, color: 'var(--text-dim)' }}>Days</label>
            <select data-testid="fire-dayrange" value={dayRange} onChange={e => setDayRange(Number(e.target.value))}
              style={{ fontSize: 10, padding: '3px 6px', background: 'var(--input-bg)', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text)' }}>
              {DAY_OPTIONS.map(d => <option key={d} value={d}>{d}</option>)}
            </select>
            <label style={{ fontSize: 10, color: 'var(--text-dim)', marginLeft: 8 }}>Sort</label>
            <select data-testid="fire-sort" value={sortKey} onChange={e => setSortKey(e.target.value as any)}
              style={{ fontSize: 10, padding: '3px 6px', background: 'var(--input-bg)', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text)' }}>
              <option value="brightness">Brightness</option>
              <option value="frp">Fire radiative power</option>
              <option value="date">Date</option>
            </select>
            <button data-testid="fire-run" onClick={() => void run()} disabled={!bboxValid || loading}
              style={{ marginLeft: 'auto', padding: '4px 10px', fontSize: 10, fontWeight: 600, borderRadius: 4, cursor: bboxValid ? 'pointer' : 'not-allowed', background: 'rgba(249,115,22,0.2)', border: '1px solid rgba(249,115,22,0.4)', color: '#fb923c' }}>
              {loading ? 'Loading…' : 'Fetch hotspots'}
            </button>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6 }}>
            <Input label="South lat" testid="fire-latMin" value={latMin} onChange={setLatMin} />
            <Input label="North lat" testid="fire-latMax" value={latMax} onChange={setLatMax} />
            <Input label="West lon" testid="fire-lonMin" value={lonMin} onChange={setLonMin} />
            <Input label="East lon" testid="fire-lonMax" value={lonMax} onChange={setLonMax} />
          </div>
          {!bboxValid && <div style={{ fontSize: 9, color: 'var(--text-dim)', marginTop: 6 }}>Enter a valid bounding box (south &lt; north, west &lt; east).</div>}
        </section>

        {loading && <div data-testid="fire-loading" style={{ textAlign: 'center', color: 'var(--text-dim)', padding: 20, fontSize: 10 }}>Loading fire hotspots…</div>}
        {error && <div data-testid="fire-error" style={{ color: '#ef4444', fontSize: 10, padding: 8, border: '1px solid rgba(239,68,68,0.3)', borderRadius: 6 }}>{error}</div>}

        {data && (
          <>
            <div data-testid="fire-configured" style={{ fontSize: 10, color: data.configured ? '#34d399' : '#f59e0b' }}>
              {data.configured ? 'NASA FIRMS configured' : 'NASA FIRMS not configured'}
            </div>
            {data.message && <div data-testid="fire-message" style={{ fontSize: 10, color: 'var(--text-dim)' }}>{data.message}</div>}

            {summary && (
              <section style={{ background: 'var(--subtle-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                  <Filter size={12} color="#fb923c" />
                  <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)' }}>Summary</span>
                </div>
                <div data-testid="fire-summary" style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, fontSize: 10 }}>
                  <Stat label="Hotspots" value={summary.count.toLocaleString('en-US')} />
                  <Stat label="Max brightness (K)" value={summary.maxBright.toFixed(0)} />
                  <Stat label="Max FRP (MW)" value={summary.maxFrp.toFixed(1)} />
                  <Stat label="Avg FRP (MW)" value={summary.avgFrp.toFixed(1)} />
                </div>
              </section>
            )}

            {points.length > 0 && (
              <section style={{ background: 'var(--subtle-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
                <svg width={260} height={160} style={{ display: 'block', margin: '0 auto', background: 'rgba(0,0,0,0.3)', borderRadius: 4 }}>
                  <rect x={0} y={0} width={260} height={160} fill="none" stroke="var(--border)" />
                  {points.map((p, i) => (
                    <circle key={i} cx={p.x} cy={p.y} r={2} fill="#f97316" opacity={0.7} />
                  ))}
                </svg>
                <div style={{ fontSize: 9, color: 'var(--text-dim)', textAlign: 'center', marginTop: 4 }}>
                  {points.length} of {sorted.length} points shown
                </div>
              </section>
            )}

            <section data-testid="fire-results" style={{ background: 'var(--subtle-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
              <div style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)', marginBottom: 6 }}>
                Hotspots ({sorted.length})
              </div>
              {sorted.length === 0 ? (
                <div style={{ fontSize: 10, color: 'var(--text-dim)', padding: 12, textAlign: 'center' }}>
                  No fire hotspots found for this area and period.
                </div>
              ) : (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 4, maxHeight: 320, overflowY: 'auto' }}>
                  {sorted.slice(0, 200).map((h, i) => (
                    <div key={i} data-testid={`fire-hotspot-${i}`} style={{ padding: '6px 8px', borderRadius: 6, background: 'var(--input-bg)', border: '1px solid var(--border)', fontSize: 10 }}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
                        <span style={{ color: '#fb923c', fontWeight: 600 }}>{Number(h.latitude).toFixed(3)}, {Number(h.longitude).toFixed(3)}</span>
                        <span style={{ color: 'var(--text-dim)', fontSize: 9 }}>{String(h.acq_date ?? '')} {String(h.acq_time ?? '')}</span>
                      </div>
                      <div style={{ color: 'var(--text-secondary)', fontSize: 9, marginTop: 2, display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                        {h.bright_ti4 != null && <span>Brightness: {Number(h.bright_ti4).toFixed(0)} K</span>}
                        {h.frp != null && <span>FRP: {Number(h.frp).toFixed(1)} MW</span>}
                        {h.confidence != null && <span>Confidence: {String(h.confidence)}</span>}
                        {h.satellite != null && <span>{String(h.satellite)}</span>}
                      </div>
                    </div>
                  ))}
                  {sorted.length > 200 && <div style={{ fontSize: 9, color: 'var(--text-dim)', textAlign: 'center' }}>Showing first 200 of {sorted.length}</div>}
                </div>
              )}
            </section>
          </>
        )}
      </div>
    </Panel>
    </div>
  );
}

function Input({ label, value, onChange, testid }: { label: string; value: string; onChange: (v: string) => void; testid: string }) {
  return (
    <div>
      <div style={{ fontSize: 9, color: 'var(--text-dim)', marginBottom: 2 }}>{label}</div>
      <input data-testid={testid} value={value} onChange={e => onChange(e.target.value)} type="number" step="any"
        style={{ width: '100%', padding: '4px 6px', fontSize: 10, background: 'var(--input-bg)', border: '1px solid var(--border)', borderRadius: 4, color: 'var(--text)', boxSizing: 'border-box' }} />
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div style={{ background: 'var(--input-bg)', border: '1px solid var(--border)', borderRadius: 6, padding: '6px 8px' }}>
      <div style={{ fontSize: 9, color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{label}</div>
      <div style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)', marginTop: 2 }}>{value}</div>
    </div>
  );
}
