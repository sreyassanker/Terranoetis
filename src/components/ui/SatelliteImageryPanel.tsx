import React, { useState, useCallback, useMemo, useRef, useEffect } from 'react';
import * as Cesium from 'cesium';
import { Satellite, Globe, Calendar, Eye, Loader2, X, Key } from 'lucide-react';
import Panel from '@/components/ui/Panel';
import { throttledRender } from '@/lib/throttledRender';
import { authHeaders } from '@/context/AuthContext';
import {
  GIBS_PRODUCTS, EXTERNAL_DATA_SOURCES, GROUP_LABELS,
  groupProducts,
  loadGibsImageryForBbox,
  loadXyzImageryForBbox,
  loadWmsImageryForBbox,
  removeGibsImageryForStudyArea,
  updateGibsImageryOpacity,
} from '@/rendering/satelliteImagery';

interface Props {
  viewer: Cesium.Viewer | null;
  show: boolean;
  onClose: () => void;
  zIndex?: number;
  /** Active study area bbox (user-drawn OR chat-resolved) — the panel adopts
   *  it automatically so an area resolved in the AI chat feeds the imagery
   *  request without a manual redraw. */
  studyAreaBbox?: { latMin: number; latMax: number; lonMin: number; lonMax: number } | null;
}

export default React.memo(function SatelliteImageryPanel({ viewer, show, onClose, zIndex = 110, studyAreaBbox }: Props) {
  const [satStartDate, setSatStartDate] = useState(() => {
    const d = new Date(); d.setDate(d.getDate() - 7);
    return d.toISOString().slice(0, 10);
  });
  const [satEndDate, setSatEndDate] = useState(() => {
    const d = new Date(); d.setDate(d.getDate() - 1);
    return d.toISOString().slice(0, 10);
  });
  const [satProduct, setSatProduct] = useState('terra_true_color');
  const resolveSource = useCallback((id: string) => {
    if (GIBS_PRODUCTS.some(p => p.id === id)) return 'gibs';
    return 'external';
  }, []);
  const externalByGroup = useMemo(() => {
    const map: Record<string, typeof EXTERNAL_DATA_SOURCES> = {};
    for (const s of EXTERNAL_DATA_SOURCES) {
      const key = s.group || 'other';
      if (!map[key]) map[key] = [];
      map[key].push(s);
    }
    return map;
  }, []);
  const availabilityInfo = useMemo(() => {
    const byCategory: Record<string, number> = {};
    for (const p of GIBS_PRODUCTS) {
      const cat = GROUP_LABELS[p.group] || p.group;
      byCategory[cat] = (byCategory[cat] || 0) + 1;
    }
    for (const s of EXTERNAL_DATA_SOURCES) {
      const cat = GROUP_LABELS[s.group] || s.group;
      byCategory[cat] = (byCategory[cat] || 0) + 1;
    }
    return { byCategory };
  }, []);
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [satOpacity, setSatOpacity] = useState(70);
  const [satCloudCover, setSatCloudCover] = useState(100);
  const [satLoading, setSatLoading] = useState(false);
  const [satStatus, setSatStatus] = useState('');
  const activeSatLayerRef = useRef<Cesium.ImageryLayer | null>(null);
  const [productSearch, setProductSearch] = useState('');
  const [sentinelHubConfigured, setSentinelHubConfigured] = useState(false);

  useEffect(() => {
    let cancelled = false;
    const checkVault = async () => {
      try {
        const resp = await fetch('/api/config/vault', { headers: { ...authHeaders() } });
        if (resp.ok && !cancelled) {
          const data = await resp.json() as { keys?: Record<string, { configured?: boolean }> };
          const configured = Boolean(
            data.keys?.SENTINEL_HUB_CLIENT_ID?.configured ||
            data.keys?.SENTINEL_HUB_CLIENT_SECRET?.configured ||
            data.keys?.COPERNICUS_CLIENT_SECRET?.configured,
          );
          setSentinelHubConfigured(configured);
        }
      } catch { /* ignore */ }
    };
    checkVault();
    window.addEventListener('terranoetis:vault-updated', checkVault);
    return () => {
      cancelled = true;
      window.removeEventListener('terranoetis:vault-updated', checkVault);
    };
  }, []);

  /* ── Bounding box state ── */
  const [bbox, setBbox] = useState({ latMin: 24, latMax: 49, lonMin: -125, lonMax: -66 });

  // Adopt the active study area (incl. chat-resolved boundaries) whenever it
  // changes while the panel is open; manual edits survive until the next area
  // change. Render-time state adjustment (React's sync-from-props pattern) —
  // setState inside an effect would only sync after an extra painted frame.
  const [prevStudyArea, setPrevStudyArea] = useState<{ latMin: number; latMax: number; lonMin: number; lonMax: number } | null>(null);
  if (show && studyAreaBbox && studyAreaBbox !== prevStudyArea) {
    setPrevStudyArea(studyAreaBbox);
    setBbox({ latMin: studyAreaBbox.latMin, latMax: studyAreaBbox.latMax, lonMin: studyAreaBbox.lonMin, lonMax: studyAreaBbox.lonMax });
  }

  const handleSelectProduct = useCallback((value: string) => {
    setSatProduct(value);
  }, []);

  /* ── Satellite: load imagery ── */
  const handleLoadSatellite = useCallback(() => {
    if (!viewer) return;
    const sessionId = 'standalone';
    setSatLoading(true);
    setSatStatus('Loading satellite imagery...');
    removeGibsImageryForStudyArea(viewer, sessionId);
    if (activeSatLayerRef.current) activeSatLayerRef.current = null;
    const source = resolveSource(satProduct);
    if (source === 'gibs') {
      const product = GIBS_PRODUCTS.find(p => p.id === satProduct);
      if (!product) { setSatLoading(false); setSatStatus('Unknown product'); return; }
      const cc = satCloudCover < 100 ? satCloudCover : undefined;
      try {
        const imgLayer = loadGibsImageryForBbox(
          viewer, product.layer, bbox, satStartDate, satOpacity / 100, sessionId, cc,
        );
        activeSatLayerRef.current = imgLayer;
        throttledRender(viewer);
        const ccMsg = cc !== undefined ? ` · max cloud ${cc}%` : '';
        setSatStatus(`Loaded ${product.label} (${satStartDate} — ${satEndDate}${ccMsg})`);
      } catch (err: unknown) {
        setSatStatus(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    } else {
      const src = EXTERNAL_DATA_SOURCES.find(s => s.id === satProduct);
      if (!src) { setSatLoading(false); setSatStatus('Unknown external source'); return; }
      if (src.url.includes('{key}') && !sentinelHubConfigured) {
        setSatLoading(false);
        setSatStatus('Sentinel Hub credentials required — configure them in Settings -> API Vault to access SAR data');
        return;
      }
      const resolvedUrl = src.url.replace('{key}', '');
      const cc = satCloudCover < 100 ? satCloudCover : undefined;
      try {
        const imgLayer = src.type === 'xyz'
          ? loadXyzImageryForBbox(viewer, resolvedUrl, bbox, satOpacity / 100, sessionId, src.id)
          : loadWmsImageryForBbox(viewer, resolvedUrl, src.layer || '', bbox, satOpacity / 100, sessionId, cc);
        activeSatLayerRef.current = imgLayer;
        throttledRender(viewer);
        const ccMsg = cc !== undefined && src.type !== 'xyz' ? ` · max cloud ${cc}%` : '';
        setSatStatus(`Loaded ${src.label}${ccMsg}`);
      } catch (err: unknown) {
        setSatStatus(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    setSatLoading(false);
  }, [viewer, satStartDate, satEndDate, satProduct, resolveSource, satOpacity, satCloudCover, sentinelHubConfigured, bbox]);

  /* ── Satellite: update opacity ── */
  const handleOpacityChange = useCallback((val: number) => {
    setSatOpacity(val);
    if (viewer) {
      updateGibsImageryOpacity(viewer, 'standalone', val / 100);
      throttledRender(viewer);
    }
  }, [viewer]);

  /* ── Satellite: remove imagery ── */
  const handleRemoveSatellite = useCallback(() => {
    if (viewer) {
      removeGibsImageryForStudyArea(viewer, 'standalone');
      activeSatLayerRef.current = null;
      throttledRender(viewer);
      setSatStatus('Satellite imagery removed');
    }
  }, [viewer]);

  const handleBboxChange = useCallback((field: string, value: number) => {
    setBbox(prev => ({ ...prev, [field]: value }));
  }, []);

  useEffect(() => {
    if (!show && viewer) {
      removeGibsImageryForStudyArea(viewer, 'standalone');
      activeSatLayerRef.current = null;
    }
  }, [show, viewer]);

  return (
    <div style={{ position: 'absolute', top: 60, right: 10, zIndex, width: 370, maxHeight: 'calc(100vh - 92px)', display: show ? 'flex' : 'none', flexDirection: 'column', overflow: 'hidden' }}>
      <Panel title="SATELLITE IMAGERY" icon={<Satellite size={14} />} accentColor="#3b82f6" iconColor="#60a5fa" titleColor="#93c5fd" onClose={onClose}>
        <div style={{ padding: '8px 10px', overflowY: 'auto', flex: 1 }}>
          {/* Bounding Box Inputs */}
          <div className="study-section-title"><Globe size={10} style={{ marginRight: 4, verticalAlign: 'middle' }} /> Bounding Box</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 4, marginBottom: 8 }}>
            {(['latMin', 'latMax', 'lonMin', 'lonMax'] as const).map(field => (
              <div key={field}>
                <label style={{ fontSize: 9, color: 'var(--text-secondary)', display: 'block', marginBottom: 2 }}>{field}</label>
                <input type="number" step="any" value={bbox[field]} onChange={e => handleBboxChange(field, Number(e.target.value))}
                  style={{ width: '100%', background: 'var(--panel-solid)', border: '1px solid #334155', borderRadius: 4, padding: '3px 6px', color: 'var(--text)', fontSize: 10 }} />
              </div>
            ))}
          </div>

          {/* Date Range */}
          <div className="study-section-title"><Calendar size={10} style={{ marginRight: 4, verticalAlign: 'middle' }} /> Date Range</div>
          <div className="sat-date-row" style={{ marginBottom: 8 }}>
            <div className="sat-date-group">
              <label className="sat-label">Start</label>
              <input type="date" className="sat-date-input" value={satStartDate} max={satEndDate}
                onChange={e => setSatStartDate(e.target.value)} />
            </div>
            <div className="sat-date-group">
              <label className="sat-label">End</label>
              <input type="date" className="sat-date-input" value={satEndDate} min={satStartDate}
                max={new Date().toISOString().slice(0, 10)} onChange={e => setSatEndDate(e.target.value)} />
            </div>
          </div>

          {/* Availability summary badge & scrollable category chips */}
          <div style={{ marginBottom: 10 }}>
            <div style={{
              display: 'flex', alignItems: 'center', justifyContent: 'space-between',
              padding: '6px 9px', borderRadius: 6, background: 'rgba(56, 189, 248, 0.08)',
              border: '1px solid rgba(56, 189, 248, 0.2)', marginBottom: 6, fontSize: 10, color: '#38bdf8'
            }}>
              <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 600 }}>
                <Satellite size={12} /> 200+ Satellite Datasets
              </span>
              <span style={{ fontSize: 9, color: 'var(--text-secondary)' }}>15 Domains</span>
            </div>
            <div style={{ display: 'flex', gap: 4, overflowX: 'auto', paddingBottom: 4, scrollbarWidth: 'thin' }}>
              <button
                type="button"
                onClick={() => setSelectedCategory('all')}
                style={{
                  padding: '3px 8px', borderRadius: 4, border: '1px solid',
                  borderColor: selectedCategory === 'all' ? '#38bdf8' : 'rgba(255,255,255,0.1)',
                  background: selectedCategory === 'all' ? 'rgba(56,189,248,0.2)' : 'rgba(255,255,255,0.02)',
                  color: selectedCategory === 'all' ? '#38bdf8' : 'var(--text-secondary)',
                  fontSize: 9, cursor: 'pointer', whiteSpace: 'nowrap', fontWeight: selectedCategory === 'all' ? 600 : 400
                }}
              >
                All
              </button>
              {Object.entries(availabilityInfo.byCategory).map(([cat, count]) => {
                const isCatActive = selectedCategory === cat;
                return (
                  <button
                    key={cat}
                    type="button"
                    onClick={() => setSelectedCategory(cat)}
                    style={{
                      padding: '3px 8px', borderRadius: 4, border: '1px solid',
                      borderColor: isCatActive ? '#38bdf8' : 'rgba(255,255,255,0.1)',
                      background: isCatActive ? 'rgba(56,189,248,0.2)' : 'rgba(255,255,255,0.02)',
                      color: isCatActive ? '#38bdf8' : 'var(--text-secondary)',
                      fontSize: 9, cursor: 'pointer', whiteSpace: 'nowrap', fontWeight: isCatActive ? 600 : 400
                    }}
                  >
                    {cat} ({count})
                  </button>
                );
              })}
            </div>
          </div>

          {/* Product Selector */}
          <div className="sat-product-section">
            <input type="text" className="sat-search-input" placeholder="Search products..." value={productSearch}
              onChange={e => setProductSearch(e.target.value.toLowerCase())} />
            <select className="sat-product-select" value={satProduct} onChange={e => handleSelectProduct(e.target.value)}>
              <option value="" disabled>Select a product...</option>
              {Object.entries(groupProducts(GIBS_PRODUCTS)).map(([group, products]) => {
                const catLabel = GROUP_LABELS[group] || group;
                if (selectedCategory !== 'all' && selectedCategory !== catLabel && selectedCategory !== group) return null;
                const filtered = productSearch ? products.filter(p => p.label.toLowerCase().includes(productSearch) || p.description.toLowerCase().includes(productSearch)) : products;
                if (filtered.length === 0) return null;
                return (
                  <optgroup key={`gibs-${group}`} label={`${catLabel} (${filtered.length})`}>
                    {filtered.map(p => (
                      <option key={p.id} value={p.id}>{p.label}{p.resolution ? `  [${p.resolution}]` : ''}</option>
                    ))}
                  </optgroup>
                );
              })}
              {Object.entries(externalByGroup).map(([group, sources]) => {
                const catLabel = GROUP_LABELS[group] || group;
                if (selectedCategory !== 'all' && selectedCategory !== catLabel && selectedCategory !== group) return null;
                const filtered = productSearch ? sources.filter(s => s.label.toLowerCase().includes(productSearch) || s.description.toLowerCase().includes(productSearch)) : sources;
                if (filtered.length === 0) return null;
                const needsKey = (s: typeof EXTERNAL_DATA_SOURCES[0]) => s.url.includes('{key}') && !sentinelHubConfigured;
                return (
                  <optgroup key={`ext-${group}`} label={`${catLabel} (${filtered.length})`}>
                    {filtered.map(src => (
                      <option key={src.id} value={src.id}>
                        {src.label}  [{src.resolution || '?'}]{needsKey(src) ? '  [key required]' : ''}
                      </option>
                    ))}
                  </optgroup>
                );
              })}
            </select>
            <div className="sat-product-meta">
              {(() => {
                const gibsP = GIBS_PRODUCTS.find(p => p.id === satProduct);
                if (gibsP) {
                  const cat = GROUP_LABELS[gibsP.group] || gibsP.group;
                  return `${gibsP.label} · ${cat}${gibsP.resolution ? ` · ${gibsP.resolution}` : ''}${gibsP.temporal ? ' · temporal' : ' · static'}`;
                }
                const extP = EXTERNAL_DATA_SOURCES.find(s => s.id === satProduct);
                if (extP) {
                  const cat = GROUP_LABELS[extP.group] || extP.group;
                  return `${extP.label} · ${cat} · ${extP.resolution || '?'}`;
                }
                return 'Select a product from the list above';
              })()}
            </div>
          </div>

          {/* Cloud Cover */}
          <div className="sat-opacity-row">
            <label className="sat-label-row">
              <span>Max Cloud Cover</span>
              <span className="sat-opacity-value">{satCloudCover < 100 ? `${satCloudCover}%` : 'Any'}</span>
            </label>
            <input type="range" className="sat-opacity-slider" min={0} max={100} value={satCloudCover}
              onChange={e => setSatCloudCover(Number(e.target.value))} />
          </div>

          {/* Availability context */}
          <div className="sat-avail-msg" key={`${satStartDate}-${satEndDate}-${satProduct}`}>
            {(() => {
              const gibsP = GIBS_PRODUCTS.find(p => p.id === satProduct);
              if (gibsP) {
                if (gibsP.temporal) {
                  const startY = parseInt(satStartDate.slice(0, 4));
                  if (startY < 2000) return 'Temporal product — selected date may be before mission start (most GIBS data from 2000 onward)';
                  return 'Temporal product — data expected for the selected date range';
                }
                return 'Static product — date range not applied';
              }
              const extP = EXTERNAL_DATA_SOURCES.find(s => s.id === satProduct);
              if (extP) return 'Static external source — date range not applied';
              return '';
            })()}
          </div>

          {/* API Key */}
          {(() => {
            const selSrc = EXTERNAL_DATA_SOURCES.find(s => s.id === satProduct);
            const needsKey = Boolean(selSrc?.url?.includes('{key}'));
            if (!needsKey) return null;
            return (
              <div className={`sat-key-box ${sentinelHubConfigured ? 'configured' : 'pending'}`}>
                <div className="sat-key-header">
                  <span className={`sat-key-status ${sentinelHubConfigured ? 'ok' : 'warn'}`}>
                    <Key size={14} style={{ display: 'inline', marginRight: 4, verticalAlign: 'text-bottom' }} />
                    {sentinelHubConfigured ? 'Sentinel Hub credentials configured (Vault)' : 'Sentinel Hub credentials required'}
                  </span>
                </div>
                {!sentinelHubConfigured && (
                  <div className="sat-key-hint" style={{ marginTop: 6 }}>
                    Sentinel-1 SAR and high-resolution optical bands require Sentinel Hub credentials. Please configure them securely in <strong>Settings &rarr; API Configuration Vault</strong>.
                  </div>
                )}
              </div>
            );
          })()}

          {/* Opacity */}
          <div className="sat-opacity-row">
            <label className="sat-label-row">
              <span>Opacity</span>
              <span className="sat-opacity-value">{satOpacity}%</span>
            </label>
            <input type="range" className="sat-opacity-slider" min={5} max={100} value={satOpacity}
              onChange={e => handleOpacityChange(Number(e.target.value))} />
          </div>

          {/* Action Buttons */}
          <div className="sat-action-row">
            <button className="study-btn primary sm" onClick={handleLoadSatellite} disabled={satLoading}>
              {satLoading ? <Loader2 size={10} style={{ marginRight: 4, animation: 'spin 1s linear infinite' }} /> : <Eye size={10} style={{ marginRight: 4 }} />}
              {satLoading ? 'Loading...' : 'Load'}
            </button>
            <button className="study-btn sm" onClick={handleRemoveSatellite} disabled={satLoading}>
              <X size={10} style={{ marginRight: 4 }} /> Clear
            </button>
          </div>

          {satStatus && (
            <div className="study-status" style={{ marginTop: 8 }}>{satStatus}</div>
          )}

          {/* Quick select chips */}
          <div className="sat-quick-row">
            <div className="sat-quick-label" style={{ fontSize: 10, color: 'var(--text-secondary)', fontWeight: 600, letterSpacing: '0.05em', marginBottom: 6 }}>
              QUICK SELECT PRESETS
            </div>
            <div className="sat-quick-chips">
              {[
                { id: 'terra_true_color', label: 'Terra True Color', icon: '🌍' },
                { id: 'terra_ndvi', label: 'Terra NDVI Veg', icon: '🌱' },
                { id: 'viirs_fires', label: 'VIIRS Active Fires', icon: '🔥' },
                { id: 'terra_false_721', label: 'Terra False Color', icon: '🌈' },
                { id: 'eox_s2_cloudless', label: 'Sentinel-2 Cloudless', icon: '🛰️' },
                { id: 'esa_worldcover_2021', label: 'ESA WorldCover 10m', icon: '🌲' },
                { id: 'tropomi_no2', label: 'TROPOMI NO₂', icon: '💨' },
                { id: 'esri_imagery', label: 'Esri Satellite', icon: '🗺️' },
              ].map(chip => {
                const isActive = satProduct === chip.id;
                return (
                  <button
                    key={chip.id}
                    type="button"
                    className={`sat-chip ${isActive ? 'active' : ''}`}
                    onClick={() => handleSelectProduct(chip.id)}
                    title={chip.label}
                  >
                    <span style={{ fontSize: 12 }}>{chip.icon}</span>
                    <span style={{ flex: 1, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{chip.label}</span>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      </Panel>
    </div>
  );
});
