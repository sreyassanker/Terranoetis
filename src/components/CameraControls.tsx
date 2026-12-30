import { useState, useCallback, useRef, useEffect } from 'react';
import { Plus, Minus, Target } from 'lucide-react';
import * as Cesium from 'cesium';
import { getPegmanSvgUri } from '@/rendering/streetViewPegman';

interface CameraControlsProps {
  viewer: Cesium.Viewer | null;
  onTogglePegman?: () => void;
  pegmanActive?: boolean;
  /** Distance from viewport right edge (px). Tracks open right-side panels automatically. */
  rightOffset?: number;
}

const ZOOM_STEP_RATIO = 0.35;
const MIN_HEIGHT = 100;
const MAX_HEIGHT = 25000000;
const ANIMATION_DURATION = 0.6;
const HOLD_INTERVAL_MS = 80;

function setCanvasOpacity(canvas: HTMLCanvasElement, opacity: '0' | '1'): void {
  canvas.style.opacity = opacity;
}

function formatHeight(meters: number): string {
  if (meters >= 1000) return `${(meters / 1000).toFixed(meters >= 100000 ? 0 : 1)} km`;
  return `${Math.round(meters)} m`;
}

const LOG_MIN = Math.log10(MIN_HEIGHT);
const LOG_MAX = Math.log10(MAX_HEIGHT);
const LOG_RANGE = LOG_MAX - LOG_MIN;

export function CameraControls({ viewer, onTogglePegman, pegmanActive, rightOffset = 16 }: CameraControlsProps) {
  const [height, setHeight] = useState(0);
  const [isDragging, setIsDragging] = useState(false);
  const [sceneMode, setSceneMode] = useState<'3D' | '2D'>('3D');
  const holdTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const trackRef = useRef<HTMLDivElement>(null);
  const lastHeightRef = useRef<number>(0);

  useEffect(() => {
    if (!viewer) return;
    const syncMode = () => {
      if (viewer.isDestroyed()) return;
      setSceneMode(viewer.scene.mode === Cesium.SceneMode.SCENE2D ? '2D' : '3D');
    };
    syncMode();
    return viewer.scene.morphComplete.addEventListener(syncMode);
  }, [viewer]);

  useEffect(() => {
    if (!viewer) return;
    const update = () => {
      if (!isDragging) {
        const h = viewer.camera.positionCartographic?.height ?? 0;
        // Deadband filter: only update React state if height changed by >= 1m or > 0.1%
        const prev = lastHeightRef.current;
        if (Math.abs(h - prev) >= 1.0 || (prev > 0 && Math.abs(h - prev) / prev > 0.001)) {
          lastHeightRef.current = h;
          setHeight(h);
        }
      }
    };
    update();
    return viewer.scene.postRender.addEventListener(update);
  }, [viewer, isDragging]);

  const stopHold = useCallback(() => {
    if (holdTimerRef.current !== null) {
      clearInterval(holdTimerRef.current);
      holdTimerRef.current = null;
    }
  }, []);

  const flyToHeight = useCallback((targetHeight: number) => {
    if (!viewer || viewer.isDestroyed()) return;
    const cam = viewer.camera;
    const h = Math.max(MIN_HEIGHT, Math.min(MAX_HEIGHT, targetHeight));
    if (viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
      const currentH = cam.positionCartographic.height;
      const delta = currentH - h;
      if (delta > 0) cam.zoomIn(delta);
      else if (delta < 0) cam.zoomOut(-delta);
      viewer.scene.requestRender();
      return;
    }
    const direction = cam.direction;
    const newPos = Cesium.Cartesian3.add(
      cam.position,
      Cesium.Cartesian3.multiplyByScalar(
        direction,
        h - cam.positionCartographic.height,
        new Cesium.Cartesian3(),
      ),
      new Cesium.Cartesian3(),
    );
    const newCarto = Cesium.Cartographic.fromCartesian(newPos);
    newCarto.height = h;
    Cesium.Cartographic.toCartesian(newCarto, Cesium.Ellipsoid.WGS84, newPos);
    cam.flyTo({
      destination: newPos,
      orientation: { heading: cam.heading, pitch: cam.pitch, roll: cam.roll },
      duration: 0.3,
      easingFunction: Cesium.EasingFunction.QUADRATIC_IN_OUT,
    });
  }, [viewer]);

  const handleTrackMouseDown = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    setIsDragging(true);
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect) return;
    const ratio = (e.clientY - rect.top) / rect.height;
    const clamped = Math.max(0, Math.min(1, ratio));
    const targetHeight = 10 ** (LOG_MIN + clamped * LOG_RANGE);
    flyToHeight(targetHeight);
  }, [flyToHeight]);

  useEffect(() => {
    if (!isDragging) return;
    const onMove = (e: MouseEvent) => {
      const rect = trackRef.current?.getBoundingClientRect();
      if (!rect) return;
      const ratio = (e.clientY - rect.top) / rect.height;
      const clamped = Math.max(0, Math.min(1, ratio));
      const targetHeight = 10 ** (LOG_MIN + clamped * LOG_RANGE);
      flyToHeight(targetHeight);
    };
    const onUp = () => setIsDragging(false);
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  }, [isDragging, flyToHeight]);

  const startZoomIn = useCallback(() => {
    if (!viewer || viewer.isDestroyed()) return;
    const doZoom = () => {
      const cam = viewer.camera;
      const h = cam.positionCartographic.height;
      const dist = Math.min(h - MIN_HEIGHT, h * ZOOM_STEP_RATIO);
      if (dist <= 0) return;
      if (viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
        cam.zoomIn(dist);
        viewer.scene.requestRender();
        return;
      }
      const direction = cam.direction;
      const newPos = Cesium.Cartesian3.add(
        cam.position,
        Cesium.Cartesian3.multiplyByScalar(direction, h * ZOOM_STEP_RATIO, new Cesium.Cartesian3()),
        new Cesium.Cartesian3(),
      );
      const newCarto = Cesium.Cartographic.fromCartesian(newPos);
      if (newCarto.height < MIN_HEIGHT) {
        newCarto.height = MIN_HEIGHT;
        Cesium.Cartographic.toCartesian(newCarto, Cesium.Ellipsoid.WGS84, newPos);
      }
      cam.flyTo({
        destination: newPos,
        orientation: { heading: cam.heading, pitch: cam.pitch, roll: cam.roll },
        duration: ANIMATION_DURATION,
        easingFunction: Cesium.EasingFunction.QUADRATIC_IN_OUT,
      });
    };
    doZoom();
    holdTimerRef.current = setInterval(doZoom, HOLD_INTERVAL_MS * 5);
  }, [viewer]);

  const startZoomOut = useCallback(() => {
    if (!viewer || viewer.isDestroyed()) return;
    const doZoom = () => {
      const cam = viewer.camera;
      const h = cam.positionCartographic.height;
      const dist = Math.min(MAX_HEIGHT - h, h * ZOOM_STEP_RATIO);
      if (dist <= 0) return;
      if (viewer.scene.mode === Cesium.SceneMode.SCENE2D) {
        cam.zoomOut(dist);
        viewer.scene.requestRender();
        return;
      }
      const direction = cam.direction;
      const newPos = Cesium.Cartesian3.add(
        cam.position,
        Cesium.Cartesian3.multiplyByScalar(direction, -(h * ZOOM_STEP_RATIO), new Cesium.Cartesian3()),
        new Cesium.Cartesian3(),
      );
      const newCarto = Cesium.Cartographic.fromCartesian(newPos);
      if (newCarto.height > MAX_HEIGHT) {
        newCarto.height = MAX_HEIGHT;
        Cesium.Cartographic.toCartesian(newCarto, Cesium.Ellipsoid.WGS84, newPos);
      }
      cam.flyTo({
        destination: newPos,
        orientation: { heading: cam.heading, pitch: cam.pitch, roll: cam.roll },
        duration: ANIMATION_DURATION,
        easingFunction: Cesium.EasingFunction.QUADRATIC_IN_OUT,
      });
    };
    doZoom();
    holdTimerRef.current = setInterval(doZoom, HOLD_INTERVAL_MS * 5);
  }, [viewer]);

  const resetView = useCallback(() => {
    if (!viewer || viewer.isDestroyed()) return;
    const cam = viewer.camera;
    const dest = Cesium.Cartesian3.fromDegrees(78, 22, 22000000);
    cam.flyTo({
      destination: dest,
      orientation: {
        heading: 0,
        pitch: Cesium.Math.toRadians(-90),
        roll: 0,
      },
      duration: 1.6,
      easingFunction: Cesium.EasingFunction.CUBIC_IN_OUT,
    });
    viewer.scene.requestRender();
  }, [viewer]);

  const toggleSceneMode = useCallback(() => {
    if (!viewer || viewer.isDestroyed()) return;
    const cam = viewer.camera;
    const canvas = viewer.canvas;

    // Save the point under the screen centre and the camera height before
    // the morph. Cesium builds the 2D view from the whole 3D view box, so a
    // tilted camera makes the morph zoom out to the whole world. We restore
    // the saved point and height after the morph ends.
    const centrePx = new Cesium.Cartesian2(
      Math.round(viewer.canvas.clientWidth / 2),
      Math.round(viewer.canvas.clientHeight / 2),
    );
    const picked = cam.pickEllipsoid(centrePx, viewer.scene.globe.ellipsoid);
    const carto = picked
      ? Cesium.Cartographic.fromCartesian(picked)
      : cam.positionCartographic;
    const rawLon = carto ? Cesium.Math.toDegrees(carto.longitude) : 78;
    const rawLat = carto ? Cesium.Math.toDegrees(carto.latitude) : 22;
    const lon = Number.isFinite(rawLon) ? rawLon : 78;
    const lat = Number.isFinite(rawLat) ? rawLat : 22;
    const rawH = cam.positionCartographic?.height;
    const height = Number.isFinite(rawH) ? Math.max(1000, Math.min(MAX_HEIGHT, rawH)) : 22000000;
    const heading = cam.heading;
    const pitch = cam.pitch;

    // If scene3DOnly is true, Cesium cannot morph to 2D safely (causes 0,0 / 4.2M km glitch).
    if ((viewer.scene as unknown as { scene3DOnly?: boolean }).scene3DOnly) {
      cam.flyTo({
        destination: Cesium.Cartesian3.fromDegrees(lon, lat, height),
        orientation: { heading: 0, pitch: Cesium.Math.toRadians(-90), roll: 0 },
        duration: 0.75,
        easingFunction: Cesium.EasingFunction.CUBIC_IN_OUT,
      });
      setSceneMode(prev => (prev === '3D' ? '2D' : '3D'));
      viewer.scene.requestRender();
      return;
    }

    const was2D = viewer.scene.mode === Cesium.SceneMode.SCENE2D;
    if (was2D) {
      setSceneMode('3D');
      setCanvasOpacity(canvas, '0');
      const remove = viewer.scene.morphComplete.addEventListener(() => {
        remove();
        cam.setView({
          destination: Cesium.Cartesian3.fromDegrees(lon, lat, height),
          orientation: { heading, pitch, roll: 0 },
        });
        setCanvasOpacity(canvas, '1');
        viewer.scene.requestRender();
      });
      window.setTimeout(() => { setCanvasOpacity(canvas, '1'); }, 2000);
      viewer.scene.morphTo3D(0.75);
    } else {
      setSceneMode('2D');
      // Look straight down first so the morph's view box stays small.
      cam.setView({ orientation: { pitch: -Math.PI / 2 } });
      setCanvasOpacity(canvas, '0');
      const remove = viewer.scene.morphComplete.addEventListener(() => {
        remove();
        cam.setView({ destination: Cesium.Cartesian3.fromDegrees(lon, lat, height) });
        setCanvasOpacity(canvas, '1');
        viewer.scene.requestRender();
      });
      window.setTimeout(() => { setCanvasOpacity(canvas, '1'); }, 2000);
      viewer.scene.morphTo2D(0.75);
    }
    viewer.scene.requestRender();
  }, [viewer]);

  if (!viewer) return null;

  const heightPct = Math.max(0, Math.min(100, ((Math.log10(Math.max(height, MIN_HEIGHT)) - 2) / (Math.log10(MAX_HEIGHT) - 2)) * 100));

  return (
    <div
      className="cam-controls"
      style={{
        position: 'absolute',
        bottom: 62,
        right: rightOffset,
        transition: 'right 0.3s cubic-bezier(0.4, 0, 0.2, 1)',
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        gap: 4,
        zIndex: 90,
        userSelect: 'none',
      }}
    >
      <div className="cam-controls-pill">
        <button
          type="button"
          className="cam-controls-btn"
          onMouseDown={startZoomIn}
          onMouseUp={stopHold}
          onMouseLeave={stopHold}
          onTouchStart={startZoomIn}
          onTouchEnd={stopHold}
          aria-label="Zoom in"
        >
          <Plus size={16} strokeWidth={2.5} />
        </button>

        <div
          ref={trackRef}
          onMouseDown={handleTrackMouseDown}
          style={{
            width: 2,
            height: 72,
            background: 'rgba(148,163,184,0.25)',
            borderRadius: 1,
            position: 'relative',
            margin: '2px 0',
            cursor: isDragging ? 'grabbing' : 'grab',
          }}>
          <div style={{
            position: 'absolute',
            bottom: 0,
            left: 0,
            width: '100%',
            height: `${100 - heightPct}%`,
            background: 'linear-gradient(to top, rgba(59,130,246,0.65), rgba(59,130,246,0.18))',
            borderRadius: 1,
            transition: isDragging ? 'none' : 'height 0.15s',
          }} />
          <div style={{
            position: 'absolute',
            bottom: `${100 - heightPct}%`,
            left: -3,
            width: 8,
            height: 8,
            borderRadius: '50%',
            background: '#60a5fa',
            border: '2px solid rgba(15,23,42,0.85)',
            transition: isDragging ? 'none' : 'bottom 0.15s',
          }} />
        </div>

        <button
          type="button"
          className="cam-controls-btn"
          onMouseDown={startZoomOut}
          onMouseUp={stopHold}
          onMouseLeave={stopHold}
          onTouchStart={startZoomOut}
          onTouchEnd={stopHold}
          aria-label="Zoom out"
        >
          <Minus size={16} strokeWidth={2.5} />
        </button>
      </div>

      <div className="cam-controls-alt">
        {formatHeight(height)}
      </div>

      <button
        type="button"
        onClick={toggleSceneMode}
        aria-label={`Switch to ${sceneMode === '3D' ? '2D map' : '3D globe'}`}
        title={sceneMode === '3D' ? 'Switch to 2D flat map' : 'Switch to 3D globe'}
        className={`cam-controls-chip ${sceneMode === '2D' ? 'active' : ''}`}
        style={{
          fontSize: 10,
          fontWeight: 700,
          letterSpacing: 0.4,
          fontFamily: 'monospace',
        }}
      >
        {sceneMode}
      </button>

      <button
        type="button"
        onClick={resetView}
        aria-label="Reset view"
        title="Reset to default view"
        className="cam-controls-chip"
      >
        <Target size={13} />
      </button>

      {onTogglePegman && (
        <button
          type="button"
          onClick={onTogglePegman}
          aria-label="Flight & Exploration Simulator Console"
          title={pegmanActive ? 'Close Simulator Console' : 'Open Flight & Exploration Simulator Console'}
          className={`cam-controls-chip ${pegmanActive ? 'pegman-active' : ''}`}
          style={{ height: 34, position: 'relative' }}
        >
          <img
            src={getPegmanSvgUri()}
            alt="Pegman"
            style={{ width: 20, height: 20, filter: pegmanActive ? 'drop-shadow(0 0 4px #FBBC04)' : undefined }}
          />
          {pegmanActive && (
            <span
              style={{
                position: 'absolute',
                top: 2,
                right: 2,
                width: 6,
                height: 6,
                borderRadius: '50%',
                background: '#22c55e',
                boxShadow: '0 0 6px #22c55e',
              }}
            />
          )}
        </button>
      )}
    </div>
  );
}
