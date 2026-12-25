import React, { useCallback, useEffect, useState } from 'react';
import { Box, Layers, Cpu, RefreshCw, Trash2, Building2, Zap } from 'lucide-react';
import Panel from '@/components/ui/Panel';
import { getHardwareProfile, setQualityMode, type QualityMode } from '@/lib/hardwareProfile';
import { loadOsmBuildings, removeOsmBuildings, getOsmBuildingsTileset } from '@/rendering/osmBuildings';

interface Stats {
  entityCount: number;
  primitiveCount: number;
  tilesReady: boolean;
  jsHeapUsed: string;
}

export interface Compact3DModelsPanelProps {
  show: boolean;
  onClose: () => void;
  zIndex?: number;
  viewer: any;
}

export default function Compact3DModelsPanel({ show, onClose, zIndex, viewer }: Compact3DModelsPanelProps) {
  const [mode, setMode] = useState<QualityMode>('auto');
  const [profile, setProfile] = useState(getHardwareProfile());
  const [stats, setStats] = useState<Stats>({ entityCount: 0, primitiveCount: 0, tilesReady: false, jsHeapUsed: 'N/A' });
  const [osmLoaded, setOsmLoaded] = useState<boolean>(!!getOsmBuildingsTileset());
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);

  useEffect(() => {
    if (!show) return;
    const p = getHardwareProfile();
    setProfile(p);
    setMode(p.mode);
  }, [show]);

  useEffect(() => {
    if (!show) return;
    const t = setInterval(() => {
      let entityCount = 0, primitiveCount = 0, tilesReady = false;
      if (viewer && !viewer.isDestroyed()) {
        entityCount = viewer.entities.values.length;
        primitiveCount = viewer.scene.primitives.length;
        tilesReady = Boolean(viewer.scene.globe?.tilesLoaded);
      }
      const perf = performance as Performance & { memory?: { usedJSHeapSize: number } };
      const jsHeapUsed = perf.memory?.usedJSHeapSize ? `${Math.round(perf.memory.usedJSHeapSize / 1048576)} MB` : 'N/A';
      setStats({ entityCount, primitiveCount, tilesReady, jsHeapUsed });
      setOsmLoaded(!!getOsmBuildingsTileset());
    }, 1000);
    return () => clearInterval(t);
  }, [show, viewer]);

  const changeMode = useCallback((m: QualityMode) => {
    const p = setQualityMode(m);
    setMode(m);
    setProfile(p);
    setMessage(`Quality mode set to ${m}. Reload heavy layers to apply.`);
  }, []);

  const toggleOsm = useCallback(async () => {
    if (!viewer || viewer.isDestroyed()) return;
    setBusy(true);
    try {
      if (getOsmBuildingsTileset()) {
        removeOsmBuildings(viewer);
        setOsmLoaded(false);
        setMessage('OSM buildings removed.');
      } else {
        await loadOsmBuildings(viewer);
        setOsmLoaded(true);
        setMessage('OSM buildings loaded.');
      }
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Failed to toggle OSM buildings');
    } finally {
      setBusy(false);
    }
  }, [viewer]);

  const compactNow = useCallback(() => {
    setBusy(true);
    try {
      const p = setQualityMode('performance');
      setMode('performance');
      setProfile(p);
      if (viewer && !viewer.isDestroyed()) removeOsmBuildings(viewer);
      setOsmLoaded(false);
      setMessage('Compacted: performance mode, OSM buildings removed, caches reduced.');
    } catch (e) {
      setMessage(e instanceof Error ? e.message : 'Compact failed');
    } finally {
      setBusy(false);
    }
  }, [viewer]);

  if (!show) return null;

  return (
    <div
      style={{
        position: 'absolute', top: 60, right: 10, zIndex, width: 460,
        maxWidth: 'calc(100vw - 20px)', maxHeight: 'calc(100vh - 92px)',
        display: 'flex', flexDirection: 'column', overflow: 'hidden',
      }}
    >
    <Panel
      title="COMPACT 3D MODELS"
      icon={<Box size={16} />}
      accentColor="#38bdf8"
      iconColor="#7dd3fc"
      titleColor="#bae6fd"
      onClose={onClose}
      style={{ width: '100%', maxHeight: '100%', display: 'flex', flexDirection: 'column', overflow: 'hidden' }}
    >
      <div data-testid="compact3d-panel" style={{ flex: 1, minHeight: 0, overflowY: 'auto', padding: 10, display: 'flex', flexDirection: 'column', gap: 10 }}>
        <div style={{ fontSize: 10, color: 'var(--text-dim)' }}>
          Reduce 3D rendering load and memory on constrained machines.
        </div>

        {/* Quality mode */}
        <section style={{ background: 'var(--subtle-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
            <Zap size={12} color="#7dd3fc" />
            <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)' }}>Quality mode</span>
          </div>
          <div style={{ display: 'flex', gap: 6, marginBottom: 8 }}>
            {(['performance', 'auto', 'high'] as QualityMode[]).map(m => (
              <button
                key={m}
                data-testid={`compact3d-mode-${m}`}
                onClick={() => changeMode(m)}
                style={{
                  flex: 1, padding: '6px 8px', fontSize: 10, fontWeight: 600, borderRadius: 4, cursor: 'pointer',
                  background: mode === m ? 'rgba(56,189,248,0.25)' : 'var(--input-bg)',
                  border: mode === m ? '1px solid rgba(56,189,248,0.5)' : '1px solid var(--border)',
                  color: mode === m ? '#7dd3fc' : 'var(--text-dim)',
                }}
              >
                {m === 'auto' ? 'Auto' : m === 'performance' ? 'Performance' : 'High'}
              </button>
            ))}
          </div>
          <div style={{ fontSize: 9, color: 'var(--text-dim)', lineHeight: 1.4 }}>
            Tier: {profile.tier} · Device memory: {profile.deviceMemoryGb ?? 'unknown'} GB · Cores: {profile.hardwareConcurrency ?? 'unknown'} · DPR: {profile.devicePixelRatio.toFixed(2)}
          </div>
          <div style={{ fontSize: 9, color: 'var(--text-dim)', marginTop: 2 }}>
            Tile cache: {Math.round(profile.tilesetCacheBytes / 1048576)} MB · SSE: {profile.tilesetMaximumScreenSpaceError} · Resolution scale: {profile.resolutionScale.toFixed(2)}x
          </div>
        </section>

        {/* 3D layers */}
        <section style={{ background: 'var(--subtle-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 8 }}>
            <Building2 size={12} color="#7dd3fc" />
            <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)' }}>3D layers</span>
          </div>
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', fontSize: 10 }}>
            <span style={{ color: 'var(--text-secondary)' }}>OSM buildings (Cesium 3D Tiles)</span>
            <button
              data-testid="compact3d-osm-toggle"
              onClick={() => void toggleOsm()}
              disabled={busy}
              style={{ padding: '4px 10px', fontSize: 10, fontWeight: 600, borderRadius: 4, cursor: 'pointer', background: osmLoaded ? 'rgba(239,68,68,0.15)' : 'rgba(56,189,248,0.15)', border: '1px solid var(--border)', color: osmLoaded ? '#ef4444' : '#7dd3fc' }}
            >
              {osmLoaded ? 'Remove' : 'Load'}
            </button>
          </div>
          <div style={{ fontSize: 9, color: 'var(--text-dim)', marginTop: 4 }}>
            Status: {osmLoaded ? 'loaded' : 'not loaded'}
          </div>
        </section>

        {/* Live stats */}
        <section style={{ background: 'var(--subtle-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 6 }}>
            <Layers size={12} color="#7dd3fc" />
            <span style={{ fontSize: 11, fontWeight: 700, color: 'var(--text)' }}>Scene stats</span>
          </div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, fontSize: 10 }}>
            <Stat label="Entities" value={stats.entityCount.toLocaleString('en-US')} testid="compact3d-entities" />
            <Stat label="Primitives" value={stats.primitiveCount.toLocaleString('en-US')} testid="compact3d-primitives" />
            <Stat label="Tiles ready" value={stats.tilesReady ? 'Yes' : 'No'} testid="compact3d-tiles" />
            <Stat label="JS heap" value={stats.jsHeapUsed} testid="compact3d-heap" />
          </div>
        </section>

        {/* Compact action */}
        <section style={{ background: 'var(--subtle-bg)', border: '1px solid var(--border)', borderRadius: 8, padding: 10 }}>
          <button
            data-testid="compact3d-compact-now"
            onClick={compactNow}
            disabled={busy}
            style={{ width: '100%', padding: '8px 10px', fontSize: 11, fontWeight: 700, borderRadius: 6, cursor: 'pointer', background: 'rgba(56,189,248,0.2)', border: '1px solid rgba(56,189,248,0.4)', color: '#7dd3fc', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: 6 }}
          >
            <Trash2 size={12} /> Compact scene now
          </button>
          <div style={{ fontSize: 9, color: 'var(--text-dim)', marginTop: 6 }}>
            Sets performance mode, removes OSM buildings, and lowers tile caches.
          </div>
          {message && <div data-testid="compact3d-message" style={{ fontSize: 10, color: '#34d399', marginTop: 6 }}>{message}</div>}
        </section>
      </div>
    </Panel>
    </div>
  );
}

function Stat({ label, value, testid }: { label: string; value: string; testid: string }) {
  return (
    <div style={{ background: 'var(--input-bg)', border: '1px solid var(--border)', borderRadius: 6, padding: '6px 8px' }}>
      <div style={{ fontSize: 9, color: 'var(--text-dim)', textTransform: 'uppercase', letterSpacing: '0.04em' }}>{label}</div>
      <div data-testid={testid} style={{ fontSize: 13, fontWeight: 700, color: 'var(--text)', marginTop: 2 }}>{value}</div>
    </div>
  );
}
