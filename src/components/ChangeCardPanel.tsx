import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import * as Cesium from 'cesium';
import { History, Globe, Calendar, Loader2, AlertTriangle, Play, ZoomIn, X, Layers, SlidersHorizontal } from 'lucide-react';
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
  /** Active study area bbox — the card adopts it automatically when set. */
  studyAreaBbox?: Bbox | null;
  /** Cesium viewer used to overlay the change map on the globe. */
  viewer?: Cesium.Viewer | null;
}

interface SceneMeta {
  sceneId: string;
  date: string;
  acquiredAt: string;
  cloudCoverPercent: number | null;
  platform: string;
}

interface ChangeMetrics {
  areaKm2: number;
  gridWidth: number;
  gridHeight: number;
  validPixelPercent: number;
  ndviBefore: number | null;
  ndviAfter: number | null;
  deltaNdvi: number | null;
  ndwiBefore: number | null;
  ndwiAfter: number | null;
  ndviLossPercent: number;
  ndviGainPercent: number;
  newWaterPercent: number;
  waterLossPercent: number;
  changedAreaKm2: number;
  thresholdNdvi: number;
  counts: {
    loss: number;
    gain: number;
    newWater: number;
    waterLoss: number;
    stable: number;
    invalid: number;
  };
}

interface ChangeResult {
  bbox: Bbox;
  before: SceneMeta;
  after: SceneMeta;
  metrics: ChangeMetrics;
  images: { before: string; after: string; diff: string };
  legend: Array<{ key: string; label: string; color: string }>;
  notes: string[];
  computedAt: number;
}

function isoDaysAgo(days: number): string {
  const d = new Date();
  d.setDate(d.getDate() - days);
  return d.toISOString().slice(0, 10);
}

const fmt = (v: number | null, digits = 2): string =>
  v === null || !Number.isFinite(v) ? '—' : v.toFixed(digits);

function deltaColor(v: number | null): string {
  if (v === null || !Number.isFinite(v)) return 'var(--text-secondary)';
  if (v <= -0.05) return '#f87171';
  if (v >= 0.05) return '#4ade80';
  return 'var(--text-secondary)';
}

export default React.memo(function ChangeCardPanel({ show, onClose, zIndex = 110, studyAreaBbox, viewer }: Props) {
  const [bbox, setBbox] = useState<Bbox>({ latMin: 37.70, latMax: 37.82, lonMin: -122.48, lonMax: -122.36 });
  const [beforeStart, setBeforeStart] = useState(() => isoDaysAgo(400));
  const [beforeEnd, setBeforeEnd] = useState(() => isoDaysAgo(360));
  const [afterStart, setAfterStart] = useState(() => isoDaysAgo(55));
  const [afterEnd, setAfterEnd] = useState(() => isoDaysAgo(15));
  const [maxCloud, setMaxCloud] = useState(40);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ChangeResult | null>(null);
  const [lightboxSrc, setLightboxSrc] = useState<string | null>(null);
  const [showOnGlobe, setShowOnGlobe] = useState(false);
  const [overlayOpacity, setOverlayOpacity] = useState(0.7);
  const [overlayError, setOverlayError] = useState<string | null>(null);
  const overlayLayerRef = useRef<Cesium.ImageryLayer | null>(null);
  const overlayOpacityRef = useRef(overlayOpacity);
  overlayOpacityRef.current = overlayOpacity;

  // Adopt the active study area (drawn on the globe or set by chat) when it changes.
  const [prevStudyArea, setPrevStudyArea] = useState<Bbox | null>(null);
  if (show && studyAreaBbox && studyAreaBbox !== prevStudyArea) {
    setPrevStudyArea(studyAreaBbox);
    setBbox({
      latMin: studyAreaBbox.latMin,
      latMax: studyAreaBbox.latMax,
      lonMin: studyAreaBbox.lonMin,
      lonMax: studyAreaBbox.lonMax,
    });
  }

  // Overlay the change map on the globe when requested.
  useEffect(() => {
    if (!viewer || viewer.isDestroyed()) return;
    const removeOverlay = () => {
      if (!overlayLayerRef.current) return;
      try {
        viewer.imageryLayers.remove(overlayLayerRef.current, true);
      } catch { /* ignore */ }
      overlayLayerRef.current = null;
      viewer.scene?.requestRender?.();
    };
    removeOverlay();
    if (!showOnGlobe || !result) return;

    const { gridWidth, gridHeight } = result.metrics;
    if (!Number.isFinite(gridWidth) || !Number.isFinite(gridHeight) || gridWidth <= 0 || gridHeight <= 0) {
      setOverlayError('Could not overlay the change map: invalid image dimensions.');
      setShowOnGlobe(false);
      return;
    }

    try {
      const provider = new Cesium.SingleTileImageryProvider({
        url: result.images.diff,
        rectangle: Cesium.Rectangle.fromDegrees(
          result.bbox.lonMin,
          result.bbox.latMin,
          result.bbox.lonMax,
          result.bbox.latMax,
        ),
        tileWidth: gridWidth,
        tileHeight: gridHeight,
      });
      const layer = viewer.imageryLayers.addImageryProvider(provider);
      layer.alpha = overlayOpacityRef.current;
      overlayLayerRef.current = layer;
      setOverlayError(null);
      viewer.scene?.requestRender?.();
    } catch (e) {
      console.warn('Change overlay failed', e);
      setOverlayError(`Could not overlay the change map on the globe: ${e instanceof Error ? e.message : String(e)}`);
      setShowOnGlobe(false);
    }
    return () => {
      if (!viewer.isDestroyed()) removeOverlay();
      else overlayLayerRef.current = null;
    };
  }, [viewer, showOnGlobe, result]);

  // Keep overlay alpha in sync without recreating the imagery layer.
  useEffect(() => {
    if (!overlayLayerRef.current || !viewer || viewer.isDestroyed()) return;
    overlayLayerRef.current.alpha = overlayOpacity;
    viewer.scene?.requestRender?.();
  }, [viewer, overlayOpacity]);

  const handleBboxChange = useCallback((field: keyof Bbox, raw: string) => {
    const value = Number(raw);
    setBbox(prev => ({ ...prev, [field]: Number.isFinite(value) ? value : 0 }));
  }, []);

  const handleCompare = useCallback(async () => {
    if (loading) return;
    setLoading(true);
    setError(null);
    setOverlayError(null);
    setResult(null);
    try {
      const resp = await fetch('/api/change/compare', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...authHeaders() },
        body: JSON.stringify({ bbox, beforeStart, beforeEnd, afterStart, afterEnd, maxCloudPercent: maxCloud }),
      });
      const data = await resp.json().catch(() => null);
      if (!resp.ok) {
        setError(data?.error || `Comparison failed (HTTP ${resp.status}).`);
        return;
      }
      setResult(data as ChangeResult);
    } catch (err: unknown) {
      setError(`Could not reach the server: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLoading(false);
    }
  }, [loading, bbox, beforeStart, beforeEnd, afterStart, afterEnd, maxCloud]);

  const aspect = useMemo(() => {
    const r = result;
    if (!r) return undefined;
    return `${r.metrics.gridWidth} / ${r.metrics.gridHeight}`;
  }, [result]);

  const totalKm = useMemo(() => {
    if (!result) return null;
    return result.metrics.changedAreaKm2;
  }, [result]);

  const inputStyle: React.CSSProperties = {
    width: '100%', background: 'var(--panel-solid)', border: '1px solid #334155',
    borderRadius: 4, padding: '3px 6px', color: 'var(--text)', fontSize: 10,
  };
  const labelStyle: React.CSSProperties = {
    fontSize: 9, color: 'var(--text-secondary)', display: 'block', marginBottom: 4,
  };

  return (
    <div
      data-testid="change-card-panel"
      style={{
        position: 'absolute', top: 60, right: 10, zIndex, width: 430,
        maxHeight: 'calc(100vh - 92px)', display: show ? 'flex' : 'none',
        flexDirection: 'column', overflow: 'hidden',
      }}
    >
      <Panel
        title="BEFORE / AFTER CHANGE"
        icon={<History size={14} />}
        accentColor="#0ea5e9"
        iconColor="#38bdf8"
        titleColor="#7dd3fc"
        onClose={onClose}
      >
        <div style={{ padding: '8px 10px', overflowY: 'auto', flex: 1 }}>
          {/* Study area */}
          <div className="study-section-title">
            <Globe size={10} style={{ marginRight: 4, verticalAlign: 'middle' }} /> Study Area (lat/lon)
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, marginBottom: 8 }}>
            {(['latMin', 'latMax', 'lonMin', 'lonMax'] as const).map(field => (
              <div key={field}>
                <label style={labelStyle} htmlFor={`change-${field}`}>{field}</label>
                <input
                  id={`change-${field}`}
                  data-testid={`change-${field}`}
                  type="number"
                  step="any"
                  value={bbox[field]}
                  onChange={e => handleBboxChange(field, e.target.value)}
                  style={inputStyle}
                />
              </div>
            ))}
          </div>

          {/* Dates */}
          <div className="study-section-title">
            <Calendar size={10} style={{ marginRight: 4, verticalAlign: 'middle' }} /> Compare Dates (locale format)
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginBottom: 8 }}>
            <div style={{ padding: 6, borderRadius: 6, border: '1px solid rgba(239,68,68,0.25)', background: 'rgba(239,68,68,0.05)' }}>
              <div style={{ fontSize: 9, fontWeight: 700, color: '#fca5a5', marginBottom: 4 }}>BEFORE</div>
              <label style={labelStyle} htmlFor="change-before-start">Start</label>
              <input
                id="change-before-start"
                data-testid="change-before-start"
                type="date"
                value={beforeStart}
                max={beforeEnd}
                onChange={e => setBeforeStart(e.target.value)}
                style={inputStyle}
              />
              <label style={{ ...labelStyle, marginTop: 4 }} htmlFor="change-before-end">End</label>
              <input
                id="change-before-end"
                data-testid="change-before-end"
                type="date"
                value={beforeEnd}
                min={beforeStart}
                onChange={e => setBeforeEnd(e.target.value)}
                style={inputStyle}
              />
            </div>
            <div style={{ padding: 6, borderRadius: 6, border: '1px solid rgba(34,197,94,0.25)', background: 'rgba(34,197,94,0.05)' }}>
              <div style={{ fontSize: 9, fontWeight: 700, color: '#86efac', marginBottom: 4 }}>AFTER</div>
              <label style={labelStyle} htmlFor="change-after-start">Start</label>
              <input
                id="change-after-start"
                data-testid="change-after-start"
                type="date"
                value={afterStart}
                max={afterEnd}
                onChange={e => setAfterStart(e.target.value)}
                style={inputStyle}
              />
              <label style={{ ...labelStyle, marginTop: 4 }} htmlFor="change-after-end">End</label>
              <input
                id="change-after-end"
                data-testid="change-after-end"
                type="date"
                value={afterEnd}
                min={afterStart}
                max={new Date().toISOString().slice(0, 10)}
                onChange={e => setAfterEnd(e.target.value)}
                style={inputStyle}
              />
            </div>
          </div>

          {/* Cloud filter */}
          <div className="sat-opacity-row">
            <label className="sat-label-row" htmlFor="change-max-cloud">
              <span>Max Cloud Cover</span>
              <span className="sat-opacity-value">{maxCloud}%</span>
            </label>
            <input
              id="change-max-cloud"
              data-testid="change-max-cloud"
              type="range"
              className="sat-opacity-slider"
              min={0}
              max={100}
              value={maxCloud}
              onChange={e => setMaxCloud(Number(e.target.value))}
            />
          </div>

          <div className="sat-action-row" style={{ marginTop: 8 }}>
            <button
              type="button"
              data-testid="change-compare"
              className="study-btn primary sm"
              onClick={handleCompare}
              disabled={loading}
            >
              {loading ? (
                <Loader2 size={10} style={{ marginRight: 4, animation: 'spin 1s linear infinite' }} />
              ) : (
                <Play size={10} style={{ marginRight: 4 }} />
              )}
              {loading ? 'Comparing...' : 'Compare'}
            </button>
            <button
              type="button"
              data-testid="change-clear"
              className="study-btn sm"
              onClick={() => { setResult(null); setError(null); setOverlayError(null); }}
              disabled={loading}
            >
              Clear
            </button>
          </div>

          {loading && (
            <div data-testid="change-loading" className="study-status" style={{ marginTop: 8 }}>
              Reading the two clearest Sentinel-2 scenes for this area. This can take 10–45 seconds on a slow connection.
            </div>
          )}

          {error && (
            <div
              data-testid="change-error"
              role="alert"
              style={{
                marginTop: 10, padding: '8px 10px', borderRadius: 6, fontSize: 11, lineHeight: 1.45,
                color: '#fecaca', background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)',
                display: 'flex', gap: 6, alignItems: 'flex-start',
              }}
            >
              <AlertTriangle size={14} style={{ flexShrink: 0, marginTop: 1 }} />
              <span>{error}</span>
            </div>
          )}

          {result && (
            <div data-testid="change-results" style={{ marginTop: 12 }}>
              {/* Image row */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr 1fr', gap: 6 }}>
                {([
                  { key: 'before', title: 'BEFORE', img: result.images.before, date: result.before.date, cloud: result.before.cloudCoverPercent },
                  { key: 'after', title: 'AFTER', img: result.images.after, date: result.after.date, cloud: result.after.cloudCoverPercent },
                  { key: 'diff', title: 'CHANGE MAP', img: result.images.diff, date: '', cloud: null },
                ] as const).map(tile => (
                  <div key={tile.key} data-testid={`change-tile-${tile.key}`} style={{ minWidth: 0 }}>
                    <div style={{ fontSize: 9, fontWeight: 700, color: 'var(--text-secondary)', marginBottom: 3, letterSpacing: '0.05em' }}>
                      {tile.title}
                    </div>
                    <div style={{ position: 'relative', cursor: 'zoom-in' }} onClick={() => setLightboxSrc(tile.img)}>
                      <img
                        src={tile.img}
                        alt={`${tile.title} satellite image`}
                        style={{
                          width: '100%', aspectRatio: aspect, display: 'block', borderRadius: 4,
                          border: '1px solid rgba(148,163,184,0.25)', background: '#0b1020', objectFit: 'cover',
                        }}
                      />
                      <div style={{ position: 'absolute', top: 4, right: 4, background: 'rgba(0,0,0,0.55)', borderRadius: 3, padding: 2, pointerEvents: 'none' }}>
                        <ZoomIn size={10} color="#e2e8f0" />
                      </div>
                    </div>
                    <div style={{ fontSize: 9, color: 'var(--text-secondary)', marginTop: 3, lineHeight: 1.35 }}>
                      {tile.key === 'diff'
                        ? `${result.metrics.changedAreaKm2.toFixed(2)} km² changed`
                        : `${tile.date}${tile.cloud !== null ? ` · cloud ${tile.cloud}%` : ''}`}
                    </div>
                  </div>
                ))}
              </div>

              {/* Globe overlay controls */}
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, marginTop: 8, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  data-testid="change-globe-toggle"
                  className="study-btn sm"
                  onClick={() => {
                    setOverlayError(null);
                    setShowOnGlobe(p => !p);
                  }}
                  style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}
                >
                  <Layers size={10} />
                  {showOnGlobe ? 'Hide change map on globe' : 'Show change map on globe'}
                </button>
                {showOnGlobe && (
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: 4, fontSize: 9, color: 'var(--text-secondary)' }}>
                    <SlidersHorizontal size={10} />
                    Opacity
                    <input
                      type="range"
                      min={0.2}
                      max={1}
                      step={0.05}
                      value={overlayOpacity}
                      onChange={e => setOverlayOpacity(Number(e.target.value))}
                      style={{ width: 80 }}
                    />
                  </label>
                )}
              </div>
              {overlayError && (
                <div
                  data-testid="change-overlay-error"
                  role="alert"
                  style={{
                    marginTop: 6, padding: '6px 8px', borderRadius: 5, fontSize: 10, lineHeight: 1.4,
                    color: '#fecaca', background: 'rgba(239,68,68,0.12)', border: '1px solid rgba(239,68,68,0.35)',
                  }}
                >
                  {overlayError}
                </div>
              )}

              {/* Legend */}
              <div data-testid="change-legend" style={{ display: 'flex', flexWrap: 'wrap', gap: '4px 10px', marginTop: 8, fontSize: 9, color: 'var(--text-secondary)' }}>
                {result.legend.map(item => (
                  <span key={item.key} style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                    <span style={{ width: 9, height: 9, borderRadius: 2, background: item.color, display: 'inline-block' }} />
                    {item.label}
                  </span>
                ))}
                <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <span style={{ width: 9, height: 9, borderRadius: 2, background: '#3a4150', display: 'inline-block' }} />
                  No major change
                </span>
              </div>

              {/* Metric tiles */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, marginTop: 10 }}>
                {[
                  {
                    label: 'Mean NDVI (vegetation greenness)',
                    value: `${fmt(result.metrics.ndviBefore, 3)} → ${fmt(result.metrics.ndviAfter, 3)}`,
                    sub: `Change ${result.metrics.deltaNdvi !== null && result.metrics.deltaNdvi > 0 ? '+' : ''}${fmt(result.metrics.deltaNdvi, 3)}`,
                    color: deltaColor(result.metrics.deltaNdvi),
                    testid: 'change-ndvi',
                  },
                  {
                    label: 'Changed area',
                    value: `${totalKm !== null ? totalKm.toFixed(2) : '—'} km²`,
                    sub: `of ${result.metrics.areaKm2.toFixed(2)} km² study area`,
                    color: '#38bdf8',
                    testid: 'change-area',
                  },
                  {
                    label: `NDVI drop ≥ ${result.metrics.thresholdNdvi}`,
                    value: `${result.metrics.ndviLossPercent.toFixed(1)}%`,
                    sub: 'Loss of green cover (burn, clearing, drought)',
                    color: '#f87171',
                    testid: 'change-loss',
                  },
                  {
                    label: `NDVI rise ≥ ${result.metrics.thresholdNdvi}`,
                    value: `${result.metrics.ndviGainPercent.toFixed(1)}%`,
                    sub: 'New growth or regrowth',
                    color: '#4ade80',
                    testid: 'change-gain',
                  },
                  {
                    label: 'New water (NDWI > 0)',
                    value: `${result.metrics.newWaterPercent.toFixed(1)}%`,
                    sub: `Water lost: ${result.metrics.waterLossPercent.toFixed(1)}%`,
                    color: '#60a5fa',
                    testid: 'change-water',
                  },
                  {
                    label: 'Valid data',
                    value: `${result.metrics.validPixelPercent.toFixed(1)}%`,
                    sub: `${result.metrics.gridWidth} × ${result.metrics.gridHeight} cells`,
                    color: 'var(--text)',
                    testid: 'change-valid',
                  },
                ].map(tile => (
                  <div
                    key={tile.testid}
                    data-testid={tile.testid}
                    style={{
                      padding: '6px 8px', borderRadius: 6, background: 'rgba(15,23,42,0.6)',
                      border: '1px solid rgba(148,163,184,0.18)', minWidth: 0,
                    }}
                  >
                    <div style={{ fontSize: 9, color: 'var(--text-secondary)', marginBottom: 2 }}>{tile.label}</div>
                    <div style={{ fontSize: 15, fontWeight: 700, color: tile.color }}>{tile.value}</div>
                    <div style={{ fontSize: 9, color: 'var(--text-secondary)', marginTop: 2, lineHeight: 1.35 }}>{tile.sub}</div>
                  </div>
                ))}
              </div>

              {/* Scene metadata */}
              <div style={{ marginTop: 8, fontSize: 9, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                <div>Before scene: {result.before.platform} · {result.before.sceneId}</div>
                <div>After scene: {result.after.platform} · {result.after.sceneId}</div>
              </div>

              {/* Notes */}
              {result.notes.length > 0 && (
                <ul data-testid="change-notes" style={{ margin: '8px 0 0', paddingLeft: 16, fontSize: 9, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                  {result.notes.map((n, i) => <li key={i}>{n}</li>)}
                </ul>
              )}
            </div>
          )}

          {!result && !loading && !error && (
            <div data-testid="change-empty" style={{ marginTop: 10, fontSize: 10, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
              Pick one area and two date ranges. The card finds the clearest Sentinel-2 scene for each range,
              reads only your area, and shows before, after and a change map.
            </div>
          )}
        </div>
      </Panel>

      {lightboxSrc && (
        <div
          data-testid="change-lightbox"
          onClick={() => setLightboxSrc(null)}
          style={{
            position: 'fixed', inset: 0, zIndex: zIndex + 1000,
            background: 'rgba(0,0,0,0.85)', display: 'flex', alignItems: 'center', justifyContent: 'center',
            cursor: 'zoom-out', padding: 24,
          }}
        >
          <button
            type="button"
            onClick={e => { e.stopPropagation(); setLightboxSrc(null); }}
            style={{ position: 'absolute', top: 16, right: 16, background: 'rgba(255,255,255,0.1)', border: 'none', borderRadius: 4, padding: 6, cursor: 'pointer', color: '#e2e8f0' }}
            aria-label="Close"
          >
            <X size={18} />
          </button>
          <img
            src={lightboxSrc}
            alt="Enlarged satellite image"
            onClick={e => e.stopPropagation()}
            style={{ width: '90vw', height: '90vh', objectFit: 'contain', imageRendering: 'auto', borderRadius: 6, boxShadow: '0 8px 40px rgba(0,0,0,0.6)' }}
          />
        </div>
      )}
    </div>
  );
});
