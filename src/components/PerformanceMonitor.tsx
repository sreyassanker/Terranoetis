import { useEffect, useRef, useState } from 'react';
import type * as Cesium from 'cesium';

interface PerformanceMonitorProps {
  viewer: Cesium.Viewer | null;
  visible: boolean;
  onToggle: () => void;
  sidebarCollapsed?: boolean;
}

interface Stats {
  fps: number;
  frameTime: number;
  idle: boolean;
  entityCount: number;
  primitiveCount: number;
  resScale: string;
  tilesReady: boolean;
  jsHeapUsed: string;
}

const IDLE_THRESHOLD_MS = 1200;

/**
 * Performance Monitor — tracks real Cesium render frames via postRender
 * (respecting requestRenderMode: true with zero idle rAF spin), entity and
 * primitive counts, resolution scale, tile readiness, and JS heap when exposed.
 * Toggle with Ctrl+Shift+P or the button in the toolbar.
 */
export default function PerformanceMonitor({ viewer, visible, onToggle, sidebarCollapsed = false }: PerformanceMonitorProps) {
  const [stats, setStats] = useState<Stats>({
    fps: 0,
    frameTime: 0,
    idle: true,
    entityCount: 0,
    primitiveCount: 0,
    resScale: '—',
    tilesReady: false,
    jsHeapUsed: '—',
  });
  const frameTimesRef = useRef<number[]>([]);
  const lastRenderAtRef = useRef(0);
  const updateRef = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!visible) {
      if (updateRef.current) clearInterval(updateRef.current);
      return;
    }

    frameTimesRef.current = [];
    lastRenderAtRef.current = 0;

    const onPostRender = () => {
      const now = performance.now();
      if (lastRenderAtRef.current > 0) {
        const dt = now - lastRenderAtRef.current;
        // Ignore large gaps caused by requestRenderMode idle pauses so FPS
        // reflects active frame pacing rather than wall-clock sleep time.
        if (dt > 0 && dt < 500) {
          frameTimesRef.current.push(dt);
          if (frameTimesRef.current.length > 30) frameTimesRef.current.shift();
        }
      }
      lastRenderAtRef.current = now;
    };

    const removeListener =
      viewer && !viewer.isDestroyed()
        ? viewer.scene.postRender.addEventListener(onPostRender)
        : null;

    updateRef.current = setInterval(() => {
      const now = performance.now();
      const idle = lastRenderAtRef.current === 0 || now - lastRenderAtRef.current > IDLE_THRESHOLD_MS;
      const frames = frameTimesRef.current;
      const avgDt = frames.length > 0 ? frames.reduce((a, b) => a + b, 0) / frames.length : 0;
      const fps = !idle && avgDt > 0 ? Math.round(1000 / avgDt) : 0;
      const frameTime = avgDt > 0 ? Math.round(avgDt * 10) / 10 : 0;

      let entityCount = 0;
      let primitiveCount = 0;
      let resScale = '—';
      let tilesReady = false;
      if (viewer && !viewer.isDestroyed()) {
        entityCount = viewer.entities.values.length;
        primitiveCount = viewer.scene.primitives.length;
        resScale = `${viewer.resolutionScale.toFixed(2)}×`;
        tilesReady = Boolean(viewer.scene.globe?.tilesLoaded);
      }

      let jsHeapUsed = 'N/A (WebKit)';
      const perf = performance as Performance & { memory?: { usedJSHeapSize: number } };
      if (perf.memory?.usedJSHeapSize) {
        jsHeapUsed = `${Math.round(perf.memory.usedJSHeapSize / 1048576)}MB`;
      }

      setStats({ fps, frameTime, idle, entityCount, primitiveCount, resScale, tilesReady, jsHeapUsed });
    }, 1000);

    return () => {
      if (typeof removeListener === 'function') removeListener();
      if (updateRef.current) clearInterval(updateRef.current);
    };
  }, [visible, viewer]);

  // Global keyboard shortcut: Ctrl+Shift+P
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.shiftKey && e.key === 'P') {
        e.preventDefault();
        onToggle();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [onToggle]);

  if (!visible) return null;

  const fpsColor = stats.idle ? '#38bdf8' : stats.fps >= 28 ? '#22c55e' : stats.fps >= 18 ? '#f59e0b' : '#ef4444';
  const entityColor = stats.entityCount > 500 ? '#ef4444' : stats.entityCount > 200 ? '#f59e0b' : '#22c55e';

  return (
    <div style={{
      position: 'fixed',
      top: 56,
      left: sidebarCollapsed ? 16 : 296,
      zIndex: 9999,
      background: 'rgba(5,8,20,0.85)',
      backdropFilter: 'blur(16px)',
      WebkitBackdropFilter: 'blur(16px)',
      borderRadius: 8,
      padding: '8px 12px',
      fontSize: 11,
      fontFamily: 'monospace',
      color: 'var(--text)',
      lineHeight: 1.6,
      minWidth: 196,
      pointerEvents: 'auto',
      border: '1px solid rgba(56, 189, 248, 0.25)',
      boxShadow: '0 8px 32px rgba(0,0,0,0.5)',
      transition: 'left 0.25s ease',
    }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
        <span style={{ fontWeight: 700, fontSize: 10, textTransform: 'uppercase', letterSpacing: 1, color: 'rgba(255,255,255,0.5)' }}>Performance</span>
        <button onClick={onToggle} style={{
          background: 'none', border: 'none', color: 'rgba(255,255,255,0.4)', cursor: 'pointer', fontSize: 14, padding: 0, lineHeight: 1,
        }}>✕</button>
      </div>
      <div style={{ display: 'grid', gridTemplateColumns: 'auto 1fr', gap: '1px 10px' }}>
        <span style={{ color: 'rgba(255,255,255,0.5)' }}>FPS</span>
        <span style={{ color: fpsColor, fontWeight: 600 }}>{stats.idle ? 'Idle' : stats.fps}</span>

        <span style={{ color: 'rgba(255,255,255,0.5)' }}>Frame</span>
        <span>{stats.frameTime > 0 ? `${stats.frameTime}ms` : '—'}</span>

        <span style={{ color: 'rgba(255,255,255,0.5)' }}>Res Scale</span>
        <span>{stats.resScale}</span>

        <span style={{ color: 'rgba(255,255,255,0.5)' }}>Tiles</span>
        <span>{stats.tilesReady ? 'Ready' : 'Loading'}</span>

        <span style={{ color: 'rgba(255,255,255,0.5)' }}>Entities</span>
        <span style={{ color: entityColor, fontWeight: 600 }}>{stats.entityCount}</span>

        <span style={{ color: 'rgba(255,255,255,0.5)' }}>Primitives</span>
        <span>{stats.primitiveCount}</span>

        <span style={{ color: 'rgba(255,255,255,0.5)' }}>JS Heap</span>
        <span>{stats.jsHeapUsed}</span>
      </div>
      <div style={{ marginTop: 4, fontSize: 9, color: 'rgba(255,255,255,0.3)' }}>
        Ctrl+Shift+P to toggle
      </div>
    </div>
  );
}
