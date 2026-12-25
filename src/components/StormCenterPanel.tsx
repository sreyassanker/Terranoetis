import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Wind, RefreshCw, Loader2, AlertTriangle, Play, Pause, SkipBack, SkipForward } from 'lucide-react';
import Panel from '@/components/ui/Panel';
import { authHeaders } from '@/context/AuthContext';
import { resolveApiUrl } from '@/lib/desktop';

interface Props {
  show: boolean;
  onClose: () => void;
  zIndex?: number;
}

interface StormCandidate {
  id: string;
  name: string;
  basin: string;
  active: boolean;
  advisoryNum: string | null;
  advisoryTime: string | null;
}

interface StormPoint {
  lon: number;
  lat: number;
  tauHours: number | null;
  label: string;
  validAt: string | null;
  windKnots: number | null;
  windMph: number | null;
}

interface StormBbox {
  lonMin: number;
  latMin: number;
  lonMax: number;
  latMax: number;
}

interface SelectedStorm {
  id: string;
  name: string;
  stormType: string;
  basin: string;
  active: boolean;
  advisoryNum: string | null;
  advisoryTime: string | null;
  advisoryTimeIso: string | null;
  maxWindKnots: number | null;
  maxWindMph: number | null;
  maxGustMph: number | null;
  minimumPressure: number | null;
  movement: string | null;
  cone: { polygons: Array<Array<[number, number]>> };
  track: { line: Array<[number, number]>; points: StormPoint[] };
  satellite: {
    layer: string;
    label: string;
    source: string;
    bbox: StormBbox;
    width: number;
    height: number;
    frames: Array<{ time: string; url: string }>;
  };
}

interface StormCenterResult {
  generatedAt: number;
  storms: StormCandidate[];
  selected: SelectedStorm | null;
  notes: string[];
  sources: Array<{ name: string; ok: boolean; note?: string }>;
}

interface FrameState {
  time: string;
  url: string;
  status: 'loading' | 'ok' | 'failed';
}

const MAP_W = 480;
const MAP_H = 360;
const PLAY_INTERVAL_MS = 600;
const BASIN_LABEL: Record<string, string> = {
  AL: 'Atlantic', EP: 'East Pacific', CP: 'Central Pacific',
};

function formatUtc(iso: string | null): string {
  if (!iso) return 'time unknown';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return 'time unknown';
  return `${d.toLocaleString(undefined, { timeZone: 'UTC', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })} UTC`;
}

function nextAvailable(frames: FrameState[], from: number, dir: 1 | -1): number {
  const n = frames.length;
  if (n === 0) return from;
  for (let step = 1; step <= n; step++) {
    const i = ((from + dir * step) % n + n) % n;
    if (frames[i].status !== 'failed') return i;
  }
  return from;
}

export default React.memo(function StormCenterPanel({ show, onClose, zIndex = 110 }: Props) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<StormCenterResult | null>(null);
  const [selectedId, setSelectedId] = useState('');
  const [frames, setFrames] = useState<FrameState[]>([]);
  const [frameIdx, setFrameIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [imgLoading, setImgLoading] = useState(false);
  const [loopError, setLoopError] = useState<string | null>(null);
  const startedRef = useRef(false);
  const loadSeqRef = useRef(0);
  const preloadSeqRef = useRef(0);
  const framesRef = useRef<FrameState[]>([]);
  const frameIdxRef = useRef(0);

  useEffect(() => { framesRef.current = frames; }, [frames]);
  useEffect(() => { frameIdxRef.current = frameIdx; }, [frameIdx]);

  const preloadFrames = useCallback((list: Array<{ time: string; url: string }>) => {
    const seq = ++preloadSeqRef.current;
    setFrames(list.map(f => ({ time: f.time, url: resolveApiUrl(f.url), status: 'loading' as const })));
    setFrameIdx(0);
    setLoopError(null);
    if (list.length === 0) {
      setLoopError('No satellite frames are available for this storm.');
      return;
    }
    list.forEach((f, i) => {
      const img = new Image();
      img.onload = () => {
        if (preloadSeqRef.current !== seq) return;
        setFrames(prev => prev.map((p, idx) => (idx === i ? { ...p, status: 'ok' } : p)));
      };
      img.onerror = () => {
        if (preloadSeqRef.current !== seq) return;
        setFrames(prev => prev.map((p, idx) => (idx === i ? { ...p, status: 'failed' } : p)));
      };
      img.src = resolveApiUrl(f.url);
    });
  }, []);

  const load = useCallback(async (stormId?: string) => {
    const seq = ++loadSeqRef.current;
    setLoading(true);
    setError(null);
    setPlaying(false);
    try {
      const qs = stormId ? `?storm=${encodeURIComponent(stormId)}` : '';
      const resp = await fetch(`/api/storm/center${qs}`, { headers: { ...authHeaders() } });
      const data = await resp.json().catch(() => null);
      if (seq !== loadSeqRef.current) return;
      if (!resp.ok) {
        setError(data?.error || `Storm Center failed (HTTP ${resp.status}).`);
        return;
      }
      const res = data as StormCenterResult;
      setResult(res);
      setSelectedId(res.selected?.id ?? '');
      preloadFrames(res.selected?.satellite.frames ?? []);
    } catch (err: unknown) {
      if (seq !== loadSeqRef.current) return;
      setError(`Could not reach the server: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      if (seq === loadSeqRef.current) setLoading(false);
    }
  }, [preloadFrames]);

  // Load once when the panel first opens.
  useEffect(() => {
    if (!show) {
      setPlaying(false);
      return;
    }
    if (!startedRef.current) {
      startedRef.current = true;
      void load();
    }
  }, [show, load]);

  // Skip frames that have no imagery, and report when none are left.
  useEffect(() => {
    if (frames.length === 0) return;
    if (frames.every(f => f.status === 'failed')) {
      setLoopError('Satellite images are not available for this storm right now.');
      setPlaying(false);
      return;
    }
    const cur = frames[frameIdx];
    if (cur && cur.status === 'failed') {
      const next = nextAvailable(frames, frameIdx, 1);
      if (next !== frameIdx) setFrameIdx(next);
    }
  }, [frames, frameIdx]);

  // Auto-advance the loop.
  useEffect(() => {
    if (!playing || frames.length === 0) return;
    const timer = setInterval(() => {
      const list = framesRef.current;
      if (list.length === 0 || list.every(f => f.status === 'failed')) return;
      setFrameIdx(prev => nextAvailable(list, prev, 1));
    }, PLAY_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [playing, frames.length]);

  const selected = result?.selected ?? null;

  const projection = useMemo(() => {
    if (!selected) return null;
    const b = selected.satellite.bbox;
    const spanLon = b.lonMax - b.lonMin || 1;
    const spanLat = b.latMax - b.latMin || 1;
    return {
      x: (lon: number) => ((lon - b.lonMin) / spanLon) * MAP_W,
      y: (lat: number) => ((b.latMax - lat) / spanLat) * MAP_H,
    };
  }, [selected]);

  const conePaths = useMemo(() => {
    if (!selected || !projection) return [];
    return selected.cone.polygons.map(ring =>
      ring.map(([lon, lat]) => `${projection.x(lon).toFixed(1)},${projection.y(lat).toFixed(1)}`).join(' '),
    );
  }, [selected, projection]);

  const trackPath = useMemo(() => {
    if (!selected || !projection) return '';
    return selected.track.line
      .map(([lon, lat]) => `${projection.x(lon).toFixed(1)},${projection.y(lat).toFixed(1)}`)
      .join(' ');
  }, [selected, projection]);

  const currentFrame = frames[frameIdx] ?? null;
  const currentUrl = currentFrame?.url ?? '';
  useEffect(() => { setImgLoading(Boolean(currentUrl)); }, [currentUrl]);

  const handleSelect = useCallback((e: React.ChangeEvent<HTMLSelectElement>) => {
    const id = e.target.value;
    setSelectedId(id);
    void load(id);
  }, [load]);

  const handleRefresh = useCallback(() => {
    if (loading) return;
    void load(selectedId || undefined);
  }, [loading, load, selectedId]);

  const stepFrame = useCallback((dir: 1 | -1) => {
    setPlaying(false);
    setFrameIdx(prev => nextAvailable(framesRef.current, prev, dir));
  }, []);

  const availableCount = frames.filter(f => f.status !== 'failed').length;

  return (
    <div
      data-testid="storm-center-panel"
      style={{
        position: 'absolute', top: 60, right: 10, zIndex, width: 460,
        maxHeight: 'calc(100vh - 92px)', display: show ? 'flex' : 'none',
        flexDirection: 'column', overflow: 'hidden',
      }}
    >
      <Panel
        title="STORM CENTER"
        icon={<Wind size={14} />}
        accentColor="#0ea5e9"
        iconColor="#38bdf8"
        titleColor="#7dd3fc"
        onClose={onClose}
      >
        <div style={{ padding: '8px 10px', overflowY: 'auto', flex: 1 }}>
          <div style={{ display: 'flex', gap: 6, marginBottom: 8, alignItems: 'center' }}>
            <select
              data-testid="storm-select"
              aria-label="Select storm"
              value={selectedId}
              onChange={handleSelect}
              disabled={loading || !result || result.storms.length === 0}
              style={{
                flex: 1, minWidth: 0, fontSize: 11, padding: '4px 6px', borderRadius: 5,
                background: 'rgba(15,23,42,0.8)', color: 'var(--text)',
                border: '1px solid rgba(148,163,184,0.3)',
              }}
            >
              {(result?.storms ?? []).length === 0 && <option value="">No storms available</option>}
              {(result?.storms ?? []).map(s => (
                <option key={s.id} value={s.id}>
                  {s.active ? 'ACTIVE · ' : ''}{s.name} ({s.id})
                </option>
              ))}
            </select>
            <button
              type="button"
              data-testid="storm-refresh"
              className="study-btn primary sm"
              onClick={handleRefresh}
              disabled={loading}
            >
              {loading ? (
                <Loader2 size={10} style={{ marginRight: 4, animation: 'spin 1s linear infinite' }} />
              ) : (
                <RefreshCw size={10} style={{ marginRight: 4 }} />
              )}
              {loading ? 'Loading...' : 'Refresh'}
            </button>
          </div>

          {loading && (
            <div data-testid="storm-loading" className="study-status">
              Loading active storms and recent NHC forecast cones.
            </div>
          )}

          {error && (
            <div
              data-testid="storm-error"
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

          {result && !loading && !error && !selected && (
            <div data-testid="storm-empty" style={{ fontSize: 10, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              <div style={{ marginBottom: 6 }}>
                {result.notes[0] || 'No storm is selected. There are no active or recent NHC storms to show.'}
              </div>
              <div data-testid="storm-sources" style={{ fontSize: 9, lineHeight: 1.6 }}>
                {result.sources.map(s => (
                  <div key={s.name} style={{ color: s.ok ? '#4ade80' : '#f87171' }}>
                    {s.name}: {s.ok ? (s.note || 'OK') : `failed (${s.note ?? 'no answer'})`}
                  </div>
                ))}
              </div>
            </div>
          )}

          {result && selected && !error && (
            <div data-testid="storm-results">
              <div style={{ marginBottom: 6 }}>
                <div style={{ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 8 }}>
                  <span data-testid="storm-name" style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)' }}>
                    {selected.name}
                  </span>
                  <span style={{ fontSize: 9, color: selected.active ? '#4ade80' : 'var(--text-secondary)' }}>
                    {selected.active ? 'ACTIVE' : 'RECENT'} · {BASIN_LABEL[selected.basin] || selected.basin}
                  </span>
                </div>
                <div data-testid="storm-advisory" style={{ fontSize: 10, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.45 }}>
                  Advisory #{selected.advisoryNum ?? '—'}
                  {selected.stormType ? ` · ${selected.stormType}` : ''} · Issued {formatUtc(selected.advisoryTimeIso)}
                </div>
              </div>

              <div style={{ display: 'flex', gap: 6, marginBottom: 8, fontSize: 10 }}>
                {[
                  { id: 'storm-wind', label: 'Max wind', value: selected.maxWindMph !== null ? `${selected.maxWindMph} mph` : selected.maxWindKnots !== null ? `${selected.maxWindKnots} kt` : '—' },
                  { id: 'storm-pressure', label: 'Pressure', value: selected.minimumPressure !== null ? `${selected.minimumPressure} mb` : '—' },
                  { id: 'storm-movement', label: 'Motion', value: selected.movement || '—' },
                ].map(stat => (
                  <div
                    key={stat.id}
                    data-testid={stat.id}
                    style={{
                      flex: 1, padding: '4px 6px', borderRadius: 5,
                      background: 'rgba(15,23,42,0.55)', border: '1px solid rgba(148,163,184,0.14)',
                    }}
                  >
                    <div style={{ fontSize: 8, color: 'var(--text-secondary)', letterSpacing: '0.05em', textTransform: 'uppercase' }}>{stat.label}</div>
                    <div style={{ fontSize: 12, color: 'var(--text)', fontWeight: 600 }}>{stat.value}</div>
                  </div>
                ))}
              </div>

              {/* Satellite loop with forecast cone overlay */}
              <div style={{ marginBottom: 4, fontSize: 9, color: 'var(--text-secondary)', display: 'flex', justifyContent: 'space-between', gap: 6 }}>
                <span>Forecast cone + track over {selected.satellite.source} {selected.satellite.label}</span>
                <span>{selected.satellite.bbox.latMin.toFixed(1)}–{selected.satellite.bbox.latMax.toFixed(1)}°N</span>
              </div>

              <div
                data-testid="storm-map"
                style={{
                  position: 'relative', width: '100%', aspectRatio: '4 / 3',
                  borderRadius: 6, overflow: 'hidden', background: '#020617',
                  border: '1px solid rgba(148,163,184,0.25)', marginBottom: 6,
                }}
              >
                {currentFrame && (
                  <img
                    data-testid="storm-frame"
                    src={currentFrame.url}
                    alt={`Satellite image at ${formatUtc(currentFrame.time)}`}
                    onLoad={() => setImgLoading(false)}
                    onError={() => setImgLoading(false)}
                    style={{ position: 'absolute', inset: 0, width: '100%', height: '100%', objectFit: 'fill', display: 'block' }}
                  />
                )}
                {projection && (
                  <svg
                    data-testid="storm-cone-svg"
                    viewBox={`0 0 ${MAP_W} ${MAP_H}`}
                    preserveAspectRatio="none"
                    style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
                  >
                    {conePaths.map((pts, i) => (
                      <polygon
                        key={`cone-${i}`}
                        data-testid="storm-cone-polygon"
                        points={pts}
                        fill="rgba(56,189,248,0.18)"
                        stroke="#38bdf8"
                        strokeWidth={1.5}
                        vectorEffect="non-scaling-stroke"
                      />
                    ))}
                    {trackPath && (
                      <polyline
                        data-testid="storm-track-line"
                        points={trackPath}
                        fill="none"
                        stroke="#f97316"
                        strokeWidth={2}
                        strokeDasharray="5 3"
                        vectorEffect="non-scaling-stroke"
                      />
                    )}
                    {selected.track.points.map((pt, i) => {
                      const x = projection.x(pt.lon);
                      const y = projection.y(pt.lat);
                      return (
                        <g key={`pt-${i}`} data-testid="storm-point">
                          <circle cx={x} cy={y} r={i === 0 ? 4 : 3} fill="#f97316" stroke="#fff" strokeWidth={1} vectorEffect="non-scaling-stroke" />
                          {pt.label && (
                            <text
                              x={x + 6}
                              y={y - 4}
                              fontSize={9}
                              fill="#ffffff"
                              stroke="#000000"
                              strokeWidth={2}
                              paintOrder="stroke"
                              style={{ pointerEvents: 'none' }}
                            >
                              {pt.label}
                            </text>
                          )}
                        </g>
                      );
                    })}
                  </svg>
                )}
                {imgLoading && (
                  <div
                    data-testid="storm-frame-loading"
                    style={{
                      position: 'absolute', top: 6, left: 6, padding: '2px 6px', borderRadius: 4,
                      fontSize: 9, color: '#e2e8f0', background: 'rgba(2,6,23,0.7)',
                    }}
                  >
                    Loading frame...
                  </div>
                )}
                {loopError && (
                  <div
                    data-testid="storm-loop-error"
                    role="alert"
                    style={{
                      position: 'absolute', left: 6, right: 6, bottom: 6, padding: '4px 8px', borderRadius: 4,
                      fontSize: 10, color: '#fecaca', background: 'rgba(127,29,29,0.8)',
                    }}
                  >
                    {loopError}
                  </div>
                )}
              </div>

              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                <button
                  type="button"
                  data-testid="storm-loop-prev"
                  className="btn-icon monitor-btn"
                  title="Previous frame"
                  onClick={() => stepFrame(-1)}
                  disabled={frames.length === 0}
                >
                  <SkipBack size={12} />
                </button>
                <button
                  type="button"
                  data-testid="storm-loop-toggle"
                  className="study-btn primary sm"
                  onClick={() => setPlaying(p => !p)}
                  disabled={frames.length === 0 || availableCount === 0}
                  title={playing ? 'Pause the satellite loop' : 'Play the satellite loop'}
                >
                  {playing ? <Pause size={10} style={{ marginRight: 4 }} /> : <Play size={10} style={{ marginRight: 4 }} />}
                  {playing ? 'Pause' : 'Play'}
                </button>
                <button
                  type="button"
                  data-testid="storm-loop-next"
                  className="btn-icon monitor-btn"
                  title="Next frame"
                  onClick={() => stepFrame(1)}
                  disabled={frames.length === 0}
                >
                  <SkipForward size={12} />
                </button>
                <input
                  data-testid="storm-loop-scrub"
                  type="range"
                  aria-label="Satellite frame"
                  min={0}
                  max={Math.max(0, frames.length - 1)}
                  step={1}
                  value={frameIdx}
                  onChange={e => { setPlaying(false); setFrameIdx(Number(e.target.value)); }}
                  disabled={frames.length <= 1}
                  style={{ flex: 1, minWidth: 0 }}
                />
                <span data-testid="storm-frame-count" style={{ fontSize: 9, color: 'var(--text-secondary)', whiteSpace: 'nowrap' }}>
                  {frames.length ? `${frameIdx + 1} / ${frames.length}` : '0 / 0'}
                </span>
              </div>

              <div style={{ display: 'flex', justifyContent: 'space-between', gap: 6, fontSize: 9, color: 'var(--text-secondary)', marginBottom: 8 }}>
                <span data-testid="storm-frame-time">{currentFrame ? formatUtc(currentFrame.time) : '—'}</span>
                <span>10-minute frames · blank frames are skipped</span>
              </div>

              <div style={{ fontSize: 8, color: 'var(--text-secondary)', lineHeight: 1.5, marginBottom: 6 }}>
                The cone shows where the storm centre is likely to travel. It does not show the full width of the storm.
              </div>

              <div data-testid="storm-sources" style={{ fontSize: 9, color: 'var(--text-secondary)', lineHeight: 1.6 }}>
                {result.sources.map(s => (
                  <span key={s.name} style={{ marginRight: 8, color: s.ok ? '#4ade80' : '#f87171' }}>
                    {s.name} {s.ok ? 'OK' : 'failed'}
                  </span>
                ))}
                {result.notes.map(n => (
                  <div key={n} style={{ color: '#fbbf24' }}>{n}</div>
                ))}
              </div>
            </div>
          )}

          {!result && !loading && !error && (
            <div style={{ fontSize: 10, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              The Storm Center loads the active or most recent NHC storm with its forecast cone and a satellite image loop.
            </div>
          )}
        </div>
      </Panel>
    </div>
  );
});
