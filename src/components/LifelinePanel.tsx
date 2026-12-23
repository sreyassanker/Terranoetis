import { useState, useCallback, useRef, useEffect } from 'react';
import * as Cesium from 'cesium';
import {
  ShieldAlert,
  MapPin,
  Navigation,
  FileDown,
  RefreshCw,
  Flame,
  Waves,
  Mountain,
  Building2,
  AlertTriangle,
  Crosshair,
  Trash2,
  ChevronDown,
  ChevronUp,
  MousePointerClick,
  X,
} from 'lucide-react';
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
  shelterScope?: 'bbox' | 'radius';
  bbox?: StudyAreaBounds | null;
  bboxNote?: string | null;
  outsideFallbackShelters?: ShelterItem[];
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

export interface StudyAreaBounds {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

interface LifelineSessionCache {
  latInput: string;
  lonInput: string;
  radiusKm: number;
  mode: 'foot' | 'drive';
  data: LifelineAssessment | null;
  activeRoute: { shelter: ShelterItem; route: RouteResponse } | null;
  lastSyncedBboxKey: string | null;
  awaitingOrigin: boolean;
  originPoint: { lat: number; lon: number } | null;
  showOutsideFallback: boolean;
}

// Preserves the last assessment & chosen origin across panel close/reopen.
let sessionCache: LifelineSessionCache = {
  latInput: '11.6854',
  lonInput: '76.1320',
  radiusKm: 8,
  mode: 'foot',
  data: null,
  activeRoute: null,
  lastSyncedBboxKey: null,
  awaitingOrigin: false,
  originPoint: null,
  showOutsideFallback: false,
};

export interface LifelinePanelProps {
  open: boolean;
  onClose: () => void;
  viewer: Cesium.Viewer | null;
  zIndex?: number;
  studyAreaBbox?: StudyAreaBounds | null;
  studyAreaName?: string | null;
  studyAreaPolygon?: Array<Array<[number, number]>> | null;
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

const SHELTER_KIND_COLORS: Record<string, string> = {
  hospital: '#fb7185',
  clinic: '#f43f5e',
  shelter: '#22c55e',
  assembly_point: '#10b981',
  fire_station: '#f59e0b',
  school: '#38bdf8',
  community_centre: '#60a5fa',
};

const INPUT_STYLE = {
  width: '100%',
  minWidth: 0,
  boxSizing: 'border-box' as const,
  background: 'rgba(255,255,255,0.06)',
  border: '1px solid rgba(255,255,255,0.14)',
  borderRadius: 6,
  padding: '6px 8px',
  color: '#f8fafc',
  fontSize: 11,
  fontVariantNumeric: 'tabular-nums' as const,
  outline: 'none',
};

const CARD_STYLE = {
  flexShrink: 0,
  padding: 9,
  borderRadius: 8,
  background: 'rgba(255,255,255,0.03)',
  border: '1px solid rgba(255,255,255,0.08)',
  minWidth: 0,
};

function haversineKmLocal(lat1: number, lon1: number, lat2: number, lon2: number): number {
  const R = 6371;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLon = ((lon2 - lon1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLon / 2) *
      Math.sin(dLon / 2);
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(a)));
}

/** Ray-casting check on GeoJSON `[lon, lat]` rings. */
function pointInLonLatRing(lon: number, lat: number, ring: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const xi = ring[i][0];
    const yi = ring[i][1];
    const xj = ring[j][0];
    const yj = ring[j][1];
    const intersect = yi > lat !== yj > lat && lon < ((xj - xi) * (lat - yi)) / (yj - yi || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function isPointInStudyArea(
  lat: number,
  lon: number,
  bbox: StudyAreaBounds,
  polygon?: Array<Array<[number, number]>> | null,
): boolean {
  if (lat < bbox.latMin || lat > bbox.latMax || lon < bbox.lonMin || lon > bbox.lonMax) return false;
  if (polygon && polygon.length > 0) {
    return polygon.some((ring) => ring.length >= 3 && pointInLonLatRing(lon, lat, ring));
  }
  return true;
}

function studyAreaSummary(bbox: StudyAreaBounds): {
  key: string;
  centerLat: number;
  centerLon: number;
  radiusKm: number;
  rawRadiusKm: number;
  spanKm: number;
} {
  const centerLat = (bbox.latMin + bbox.latMax) / 2;
  const centerLon = (bbox.lonMin + bbox.lonMax) / 2;
  const halfDiagKm = haversineKmLocal(centerLat, centerLon, bbox.latMax, bbox.lonMax);
  const rawRadiusKm = Math.max(1, Math.round(halfDiagKm));
  const radiusKm = Math.min(25, rawRadiusKm);
  const key = `${bbox.latMin.toFixed(4)}_${bbox.latMax.toFixed(4)}_${bbox.lonMin.toFixed(4)}_${bbox.lonMax.toFixed(4)}`;
  return { key, centerLat, centerLon, radiusKm, rawRadiusKm, spanKm: Math.round(halfDiagKm * 2) };
}

function Badge({ label, level }: { label: string; level: string }) {
  const color = LEVEL_COLORS[level] || '#94a3b8';
  return (
    <span
      style={{
        display: 'inline-block',
        flexShrink: 0,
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

/** Shifts camera target east by half the right-panel width so overlays sit centered in the visible gap. */
function flyToWithPanelInset(
  viewer: Cesium.Viewer,
  lat: number,
  lon: number,
  heightM: number,
  duration = 1.1,
) {
  const canvasW = Math.max(viewer.canvas.clientWidth || 1280, 640);
  const rightInsetPx = Math.min(410, canvasW * 0.48);
  const pixelShiftX = rightInsetPx * 0.5;
  const fovy = (viewer.camera.frustum as Cesium.PerspectiveFrustum)?.fovy ?? Cesium.Math.toRadians(60);
  const metersPerPx = (2 * heightM * Math.tan(fovy / 2)) / Math.max(viewer.canvas.clientHeight || 720, 480);
  const dLonDeg = (pixelShiftX * metersPerPx) / Math.max(15000, 111320 * Math.cos(Cesium.Math.toRadians(lat)));

  viewer.camera.flyTo({
    destination: Cesium.Cartesian3.fromDegrees(lon + dLonDeg, lat, heightM),
    duration,
  });
}

function buildOriginEntity(viewer: Cesium.Viewer, lat: number, lon: number): Cesium.Entity {
  return viewer.entities.add({
    position: Cesium.Cartesian3.fromDegrees(lon, lat),
    name: 'Lifeline Origin',
    point: {
      pixelSize: 11,
      color: Cesium.Color.fromCssColorString('#f8fafc'),
      outlineColor: Cesium.Color.fromCssColorString('#ef4444'),
      outlineWidth: 3,
      heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
    label: {
      text: 'ORIGIN',
      font: '700 10px Inter, sans-serif',
      fillColor: Cesium.Color.fromCssColorString('#fecaca'),
      showBackground: true,
      backgroundColor: Cesium.Color.fromCssColorString('#0b1220').withAlpha(0.84),
      backgroundPadding: new Cesium.Cartesian2(5, 3),
      verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
      pixelOffset: new Cesium.Cartesian2(0, -14),
      heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
      disableDepthTestDistance: Number.POSITIVE_INFINITY,
    },
    properties: { layer: 'lifeline_origin' },
  });
}

function drawAssessmentEntities(
  viewer: Cesium.Viewer,
  origin: { lat: number; lon: number },
  shelters: ShelterItem[],
  isFallback = false,
): Cesium.Entity[] {
  const ents: Cesium.Entity[] = [buildOriginEntity(viewer, origin.lat, origin.lon)];

  shelters.slice(0, 25).forEach((s, idx) => {
    const css = !s.safe ? '#94a3b8' : isFallback ? '#f59e0b' : SHELTER_KIND_COLORS[s.kind] || '#22c55e';
    const shortName = s.name.length > 22 ? `${s.name.slice(0, 21)}…` : s.name;
    ents.push(
      viewer.entities.add({
        position: Cesium.Cartesian3.fromDegrees(s.lon, s.lat),
        name: `${s.name} (${s.kind.replace('_', ' ')}, ${s.distanceKm} km${isFallback ? ' — outside box' : ''})`,
        point: {
          pixelSize: idx < 6 ? 10 : 8,
          color: Cesium.Color.fromCssColorString(css),
          outlineColor: Cesium.Color.WHITE,
          outlineWidth: 2,
          heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
          disableDepthTestDistance: Number.POSITIVE_INFINITY,
        },
        ...(idx < 8
          ? {
              label: {
                text: shortName,
                font: '600 10px Inter, sans-serif',
                fillColor: Cesium.Color.WHITE,
                outlineColor: Cesium.Color.BLACK,
                outlineWidth: 2,
                style: Cesium.LabelStyle.FILL_AND_OUTLINE,
                showBackground: true,
                backgroundColor: Cesium.Color.fromCssColorString('#0b1220').withAlpha(0.72),
                backgroundPadding: new Cesium.Cartesian2(4, 2),
                verticalOrigin: Cesium.VerticalOrigin.BOTTOM,
                pixelOffset: new Cesium.Cartesian2(0, -12),
                heightReference: Cesium.HeightReference.CLAMP_TO_GROUND,
                disableDepthTestDistance: Number.POSITIVE_INFINITY,
                distanceDisplayCondition: new Cesium.DistanceDisplayCondition(0, 35000),
              },
            }
          : {}),
        properties: { layer: 'lifeline_shelters', kind: s.kind, distanceKm: s.distanceKm, safe: s.safe, outside: isFallback },
      }),
    );
  });

  return ents;
}

export default function LifelinePanel({
  open,
  onClose,
  viewer,
  zIndex = 1200,
  studyAreaBbox = null,
  studyAreaName = null,
  studyAreaPolygon = null,
}: LifelinePanelProps) {
  const [latInput, setLatInput] = useState(sessionCache.latInput);
  const [lonInput, setLonInput] = useState(sessionCache.lonInput);
  const [radiusKm, setRadiusKm] = useState(sessionCache.radiusKm);
  const [mode, setMode] = useState<'foot' | 'drive'>(sessionCache.mode);
  const [loading, setLoading] = useState(false);
  const [routingTo, setRoutingTo] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [data, setData] = useState<LifelineAssessment | null>(sessionCache.data);
  const [activeRoute, setActiveRoute] = useState<{ shelter: ShelterItem; route: RouteResponse } | null>(sessionCache.activeRoute);
  const [showAllShelters, setShowAllShelters] = useState(false);
  const [showSteps, setShowSteps] = useState(false);
  const [lastSyncedBboxKey, setLastSyncedBboxKey] = useState<string | null>(sessionCache.lastSyncedBboxKey);
  const [awaitingOrigin, setAwaitingOrigin] = useState(sessionCache.awaitingOrigin);
  const [originPoint, setOriginPoint] = useState<{ lat: number; lon: number } | null>(sessionCache.originPoint);
  const [pickingOrigin, setPickingOrigin] = useState(false);
  const [showOutsideFallback, setShowOutsideFallback] = useState(sessionCache.showOutsideFallback);

  const routeEntityRef = useRef<Cesium.Entity | null>(null);
  const shelterEntitiesRef = useRef<Cesium.Entity[]>([]);
  const pickHandlerRef = useRef<Cesium.ScreenSpaceEventHandler | null>(null);
  const prevCursorRef = useRef<string>('');

  // Persist state across close/reopen
  useEffect(() => {
    sessionCache = {
      latInput,
      lonInput,
      radiusKm,
      mode,
      data,
      activeRoute,
      lastSyncedBboxKey,
      awaitingOrigin,
      originPoint,
      showOutsideFallback,
    };
  }, [latInput, lonInput, radiusKm, mode, data, activeRoute, lastSyncedBboxKey, awaitingOrigin, originPoint, showOutsideFallback]);

  const stopPicking = useCallback(() => {
    if (pickHandlerRef.current) {
      pickHandlerRef.current.destroy();
      pickHandlerRef.current = null;
    }
    if (viewer && !viewer.isDestroyed()) {
      viewer.canvas.style.cursor = prevCursorRef.current || '';
    }
    setPickingOrigin(false);
  }, [viewer]);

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

  // Helper to filter shelters strictly by polygon when a non-rectangular Study Area is active
  const getDisplayShelters = useCallback(
    (assessment: LifelineAssessment | null, bbox: StudyAreaBounds | null, poly: Array<Array<[number, number]>> | null | undefined) => {
      if (!assessment) return [];
      if (assessment.shelterScope === 'bbox' && bbox && poly && poly.length > 0) {
        return assessment.shelters.filter((s) => isPointInStudyArea(s.lat, s.lon, bbox, poly));
      }
      return assessment.shelters;
    },
    [],
  );

  // Restore globe markers/route on reopen; clean up handlers & overlays on close
  useEffect(() => {
    if (!open || !viewer || viewer.isDestroyed()) return;
    if (data && shelterEntitiesRef.current.length === 0) {
      const inside = getDisplayShelters(data, studyAreaBbox, studyAreaPolygon);
      const useFallback = inside.length === 0 && showOutsideFallback && (data.outsideFallbackShelters?.length ?? 0) > 0;
      const toDraw = useFallback ? data.outsideFallbackShelters ?? [] : inside;
      shelterEntitiesRef.current = drawAssessmentEntities(viewer, data.location, toDraw, useFallback);
      if (activeRoute) {
        if (routeEntityRef.current) viewer.entities.remove(routeEntityRef.current);
        routeEntityRef.current = drawRouteOnGlobe(
          viewer,
          activeRoute.route.polyline,
          activeRoute.route.hazardCrossings > 0 ? Cesium.Color.ORANGE : Cesium.Color.LIME,
        );
      }
      viewer.scene.requestRender();
    } else if (originPoint && !data && shelterEntitiesRef.current.length === 0) {
      shelterEntitiesRef.current = [buildOriginEntity(viewer, originPoint.lat, originPoint.lon)];
      viewer.scene.requestRender();
    }
    return () => {
      stopPicking();
      clearOverlays();
    };
  }, [open, viewer]); // eslint-disable-line react-hooks/exhaustive-deps

  // When a new Study Area is drawn/activated, DO NOT auto-assume the box center as ORIGIN —
  // prompt the user to select an ORIGIN inside the drawn rectangle (Click map / GPS / Center).
  useEffect(() => {
    if (!open) return;
    if (!studyAreaBbox) {
      setAwaitingOrigin(false);
      return;
    }
    const derived = studyAreaSummary(studyAreaBbox);
    if (derived.key === sessionCache.lastSyncedBboxKey) return;
    sessionCache.lastSyncedBboxKey = derived.key;
    setLastSyncedBboxKey(derived.key);
    setRadiusKm(derived.radiusKm);
    setAwaitingOrigin(true);
    setOriginPoint(null);
    setData(null);
    setActiveRoute(null);
    setShowOutsideFallback(false);
    setError(null);
    stopPicking();
    clearOverlays();
  }, [open, studyAreaBbox, stopPicking, clearOverlays]);

  // Cancel pick-on-map mode with Escape
  useEffect(() => {
    if (!pickingOrigin) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') stopPicking();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [pickingOrigin, stopPicking]);

  const resetSession = useCallback(() => {
    stopPicking();
    clearOverlays();
    setData(null);
    setActiveRoute(null);
    setOriginPoint(null);
    setShowOutsideFallback(false);
    setError(null);
    setShowAllShelters(false);
    setShowSteps(false);
    if (studyAreaBbox) setAwaitingOrigin(true);
  }, [stopPicking, clearOverlays, studyAreaBbox]);

  const runAssessAt = useCallback(
    async (
      lat: number,
      lon: number,
      rawRadius: number,
      opts?: { skipFlyTo?: boolean; bbox?: StudyAreaBounds | null },
    ) => {
      if (!Number.isFinite(lat) || !Number.isFinite(lon) || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        setError('Enter valid latitude (-90..90) and longitude (-180..180).');
        return;
      }
      setLoading(true);
      setError(null);
      setActiveRoute(null);
      setShowSteps(false);
      setShowAllShelters(false);
      setShowOutsideFallback(false);

      const useBbox = opts?.bbox !== undefined ? opts.bbox : studyAreaBbox;
      const bboxParam =
        useBbox && isPointInStudyArea(lat, lon, useBbox, studyAreaPolygon)
          ? `&bbox=${useBbox.latMin.toFixed(5)},${useBbox.lonMin.toFixed(5)},${useBbox.latMax.toFixed(5)},${useBbox.lonMax.toFixed(5)}`
          : '';

      if (viewer && !viewer.isDestroyed()) {
        clearOverlays();
        shelterEntitiesRef.current = [buildOriginEntity(viewer, lat, lon)];
        viewer.scene.requestRender();
      }

      try {
        const clampedRadius = Math.min(Math.max(Number(rawRadius) || 8, 1), 25);
        const res = await apiGet<LifelineAssessment>(
          `/lifeline/assess?lat=${lat}&lon=${lon}&radiusKm=${clampedRadius}${bboxParam}`,
        );
        setData(res);
        setOriginPoint({ lat, lon });
        setAwaitingOrigin(false);

        if (viewer && !viewer.isDestroyed()) {
          clearOverlays();
          const inside = getDisplayShelters(res, useBbox ?? null, studyAreaPolygon);
          shelterEntitiesRef.current = drawAssessmentEntities(viewer, { lat, lon }, inside, false);
          if (!opts?.skipFlyTo) {
            flyToWithPanelInset(viewer, lat, lon, Math.max(4500, clampedRadius * 2400), 1.0);
          }
          viewer.scene.requestRender();
        }
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setLoading(false);
      }
    },
    [viewer, clearOverlays, studyAreaBbox, studyAreaPolygon, getDisplayShelters],
  );

  const commitChosenOrigin = useCallback(
    (lat: number, lon: number, skipFlyTo = true) => {
      const fLat = Number(lat.toFixed(5));
      const fLon = Number(lon.toFixed(5));
      setLatInput(fLat.toFixed(4));
      setLonInput(fLon.toFixed(4));
      setOriginPoint({ lat: fLat, lon: fLon });
      setAwaitingOrigin(false);
      setError(null);
      const rad = studyAreaBbox ? studyAreaSummary(studyAreaBbox).radiusKm : Number(radiusKm) || 8;
      if (studyAreaBbox) setRadiusKm(rad);
      void runAssessAt(fLat, fLon, rad, { skipFlyTo, bbox: studyAreaBbox });
    },
    [studyAreaBbox, radiusKm, runAssessAt],
  );

  const startPickOriginOnMap = useCallback(() => {
    if (!viewer || viewer.isDestroyed()) {
      setError('Globe viewer is not ready yet.');
      return;
    }
    stopPicking();
    setError(null);
    prevCursorRef.current = viewer.canvas.style.cursor;
    viewer.canvas.style.cursor = 'crosshair';
    setPickingOrigin(true);

    const handler = new Cesium.ScreenSpaceEventHandler(viewer.scene.canvas);
    handler.setInputAction((movement: Cesium.ScreenSpaceEventHandler.PositionedEvent) => {
      const ray = viewer.camera.getPickRay(movement.position);
      const cartesian =
        (ray ? viewer.scene.globe.pick(ray, viewer.scene) : undefined) ||
        viewer.camera.pickEllipsoid(movement.position, Cesium.Ellipsoid.WGS84);
      if (!cartesian) return;

      const carto = Cesium.Cartographic.fromCartesian(cartesian);
      const lat = Cesium.Math.toDegrees(carto.latitude);
      const lon = Cesium.Math.toDegrees(carto.longitude);

      if (studyAreaBbox && !isPointInStudyArea(lat, lon, studyAreaBbox, studyAreaPolygon)) {
        setError(
          `Clicked point (${lat.toFixed(4)}, ${lon.toFixed(4)}) is outside the drawn study area. Click inside the green boundary.`,
        );
        return;
      }

      stopPicking();
      commitChosenOrigin(lat, lon, true);
    }, Cesium.ScreenSpaceEventType.LEFT_CLICK);
    pickHandlerRef.current = handler;
  }, [viewer, stopPicking, studyAreaBbox, studyAreaPolygon, commitChosenOrigin]);

  const useGps = useCallback(() => {
    if (!navigator.geolocation) {
      setError('Geolocation is not available in this environment.');
      return;
    }
    setError(null);
    navigator.geolocation.getCurrentPosition(
      (pos) => {
        const { latitude, longitude } = pos.coords;
        if (studyAreaBbox && !isPointInStudyArea(latitude, longitude, studyAreaBbox, studyAreaPolygon)) {
          setError(
            `Your GPS (${latitude.toFixed(4)}, ${longitude.toFixed(4)}) is outside the drawn study area. Click "Pick on Map" inside the green boundary or "Use Center".`,
          );
          return;
        }
        stopPicking();
        if (studyAreaBbox) {
          commitChosenOrigin(latitude, longitude, false);
        } else {
          setLatInput(latitude.toFixed(4));
          setLonInput(longitude.toFixed(4));
          setOriginPoint({ lat: latitude, lon: longitude });
        }
      },
      (err) => setError(`Location unavailable: ${err.message}`),
      { enableHighAccuracy: true, timeout: 10000 },
    );
  }, [studyAreaBbox, studyAreaPolygon, stopPicking, commitChosenOrigin]);

  const useStudyAreaCenter = useCallback(() => {
    if (!studyAreaBbox) return;
    stopPicking();
    const s = studyAreaSummary(studyAreaBbox);
    commitChosenOrigin(s.centerLat, s.centerLon, true);
  }, [studyAreaBbox, stopPicking, commitChosenOrigin]);

  const useMapCenter = useCallback(() => {
    if (!viewer || viewer.isDestroyed()) return;
    const center = new Cesium.Cartesian2(viewer.canvas.clientWidth / 2, viewer.canvas.clientHeight / 2);
    const hit = viewer.camera.pickEllipsoid(center, Cesium.Ellipsoid.WGS84);
    if (!hit) return;
    const c = Cesium.Cartographic.fromCartesian(hit);
    const lat = Cesium.Math.toDegrees(c.latitude);
    const lon = Cesium.Math.toDegrees(c.longitude);
    setLatInput(lat.toFixed(4));
    setLonInput(lon.toFixed(4));
    if (studyAreaBbox && !isPointInStudyArea(lat, lon, studyAreaBbox, studyAreaPolygon)) {
      setError('Map center is outside the drawn study area — assessing by radius around this point, or pick inside the green box.');
    } else {
      setError(null);
    }
  }, [viewer, studyAreaBbox, studyAreaPolygon]);

  const runAssess = useCallback(() => {
    const lat = Number(latInput);
    const lon = Number(lonInput);
    if (studyAreaBbox && !isPointInStudyArea(lat, lon, studyAreaBbox, studyAreaPolygon)) {
      setError(
        `Origin (${lat.toFixed(4)}, ${lon.toFixed(4)}) is outside the drawn study area. Click "Pick on Map" inside the rectangle, use GPS inside it, or use Center.`,
      );
      return;
    }
    void runAssessAt(lat, lon, Number(radiusKm) || 8, { bbox: studyAreaBbox });
  }, [runAssessAt, latInput, lonInput, radiusKm, studyAreaBbox, studyAreaPolygon]);

  const toggleOutsideFallback = useCallback(() => {
    if (!data) return;
    const next = !showOutsideFallback;
    setShowOutsideFallback(next);
    if (viewer && !viewer.isDestroyed()) {
      clearOverlays();
      const inside = getDisplayShelters(data, studyAreaBbox, studyAreaPolygon);
      const list = next ? data.outsideFallbackShelters ?? [] : inside;
      shelterEntitiesRef.current = drawAssessmentEntities(viewer, data.location, list, next);
      if (next && list.length > 0) {
        const first = list[0];
        const midLat = (data.location.lat + first.lat) / 2;
        const midLon = (data.location.lon + first.lon) / 2;
        flyToWithPanelInset(viewer, midLat, midLon, Math.max(6000, first.distanceKm * 2800), 0.9);
      }
      viewer.scene.requestRender();
    }
  }, [data, showOutsideFallback, viewer, clearOverlays, getDisplayShelters, studyAreaBbox, studyAreaPolygon]);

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
        setShowSteps(false);
        if (viewer && !viewer.isDestroyed()) {
          if (routeEntityRef.current) viewer.entities.remove(routeEntityRef.current);
          routeEntityRef.current = drawRouteOnGlobe(
            viewer,
            route.polyline,
            route.hazardCrossings > 0 ? Cesium.Color.ORANGE : Cesium.Color.LIME,
          );
          const midLat = (data.location.lat + shelter.lat) / 2;
          const midLon = (data.location.lon + shelter.lon) / 2;
          const heightM = Math.max(5500, route.distanceM * 2.2);
          flyToWithPanelInset(viewer, midLat, midLon, heightM, 0.9);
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
    line(`Overall Risk Level: ${data.overallLevel.toUpperCase()} | Search Scope: ${data.shelterScope === 'bbox' ? 'Study Area Rectangle' : 'Radius'}`, 11, true);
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

    const insideShelters = getDisplayShelters(data, studyAreaBbox, studyAreaPolygon);
    const exportList = insideShelters.length > 0 ? insideShelters : showOutsideFallback ? data.outsideFallbackShelters ?? [] : [];
    const listLabel = insideShelters.length > 0
      ? `NEAREST SAFE SHELTERS ${data.shelterScope === 'bbox' ? 'INSIDE RECTANGLE' : ''} (${exportList.filter((s) => s.safe).length})`
      : `FALLBACK SHELTERS OUTSIDE RECTANGLE (${exportList.length})`;

    line(listLabel, 11, true);
    for (const s of exportList.filter((x) => x.safe).slice(0, 10)) {
      line(`• ${s.name} [${s.kind}] — ${s.distanceKm} km from origin — GPS: ${s.lat.toFixed(5)}, ${s.lon.toFixed(5)}`);
    }
    if (exportList.length === 0) line(data.shelterNote || 'No Overpass shelter records inside this area; move to nearest verified high ground / civic shelter.');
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
  }, [data, activeRoute, getDisplayShelters, studyAreaBbox, studyAreaPolygon, showOutsideFallback]);

  if (!open) return null;

  const insideShelters = getDisplayShelters(data, studyAreaBbox, studyAreaPolygon);
  const outsideFallbacks = data?.outsideFallbackShelters ?? [];
  const activeList = insideShelters.length === 0 && showOutsideFallback ? outsideFallbacks : insideShelters;
  const isShowingOutside = insideShelters.length === 0 && showOutsideFallback && outsideFallbacks.length > 0;
  const visibleShelters = showAllShelters ? activeList : activeList.slice(0, 8);
  const safeCount = insideShelters.filter((s) => s.safe).length;
  const activeStudyInfo = studyAreaBbox ? studyAreaSummary(studyAreaBbox) : null;

  return (
    <Panel
      title="LAST-MILE LIFELINE"
      icon={<ShieldAlert size={14} />}
      accentColor="#ef4444"
      iconColor="#f87171"
      titleColor="#fecaca"
      onClose={() => {
        stopPicking();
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
      {/* Fixed Controls Header */}
      <div
        style={{
          flexShrink: 0,
          padding: '10px 12px',
          display: 'flex',
          flexDirection: 'column',
          gap: 8,
          borderBottom: '1px solid rgba(255,255,255,0.08)',
          background: 'rgba(10,12,26,0.55)',
          boxSizing: 'border-box',
          width: '100%',
        }}
      >
        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'minmax(0, 1fr) minmax(0, 1fr) 62px',
            gap: 6,
            width: '100%',
          }}
        >
          <label style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
            <span style={{ fontSize: 9, color: '#94a3b8', letterSpacing: 0.4 }}>ORIGIN LAT</span>
            <input
              aria-label="Latitude"
              value={latInput}
              onChange={(e) => setLatInput(e.target.value)}
              placeholder="Lat"
              style={INPUT_STYLE}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
            <span style={{ fontSize: 9, color: '#94a3b8', letterSpacing: 0.4 }}>ORIGIN LON</span>
            <input
              aria-label="Longitude"
              value={lonInput}
              onChange={(e) => setLonInput(e.target.value)}
              placeholder="Lon"
              style={INPUT_STYLE}
            />
          </label>
          <label style={{ display: 'flex', flexDirection: 'column', gap: 2, minWidth: 0 }}>
            <span style={{ fontSize: 9, color: '#94a3b8', letterSpacing: 0.4 }}>RADIUS</span>
            <input
              aria-label="Radius km"
              type="number"
              min={1}
              max={25}
              value={radiusKm}
              onChange={(e) => setRadiusKm(Number(e.target.value) || 8)}
              style={INPUT_STYLE}
            />
          </label>
        </div>

        <div style={{ display: 'flex', gap: 5, width: '100%', minWidth: 0 }}>
          <button
            type="button"
            onClick={runAssess}
            disabled={loading}
            style={{
              flex: '1 1 auto',
              minWidth: 0,
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 5,
              padding: '7px 8px',
              borderRadius: 7,
              border: '1px solid rgba(239,68,68,0.45)',
              background: loading ? 'rgba(239,68,68,0.12)' : 'rgba(239,68,68,0.22)',
              color: '#fecaca',
              fontWeight: 700,
              fontSize: 11,
              cursor: loading ? 'wait' : 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            <RefreshCw size={12} /> {loading ? 'Assessing…' : 'Assess'}
          </button>
          <button
            type="button"
            onClick={pickingOrigin ? stopPicking : startPickOriginOnMap}
            title={pickingOrigin ? 'Cancel origin picking (Esc)' : 'Click on globe to place origin'}
            aria-label="Pick origin on map"
            style={{
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              gap: 3,
              padding: '7px 7px',
              borderRadius: 7,
              border: pickingOrigin ? '1px solid rgba(245,158,11,0.7)' : '1px solid rgba(255,255,255,0.15)',
              background: pickingOrigin ? 'rgba(245,158,11,0.22)' : 'rgba(255,255,255,0.06)',
              color: pickingOrigin ? '#fde68a' : '#cbd5e1',
              fontSize: 10,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            {pickingOrigin ? <X size={11} /> : <MousePointerClick size={11} />} {pickingOrigin ? 'Cancel' : 'Pick'}
          </button>
          <button
            type="button"
            onClick={useMapCenter}
            title="Use current globe center"
            style={{
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              gap: 3,
              padding: '7px 7px',
              borderRadius: 7,
              border: '1px solid rgba(255,255,255,0.15)',
              background: 'rgba(255,255,255,0.06)',
              color: '#cbd5e1',
              fontSize: 10,
              cursor: 'pointer',
              whiteSpace: 'nowrap',
            }}
          >
            <MapPin size={11} />
          </button>
          <button
            type="button"
            onClick={useGps}
            title="Use device GPS as origin"
            aria-label="Use GPS"
            style={{
              flexShrink: 0,
              display: 'flex',
              alignItems: 'center',
              padding: '7px 7px',
              borderRadius: 7,
              border: '1px solid rgba(255,255,255,0.15)',
              background: 'rgba(255,255,255,0.06)',
              color: '#cbd5e1',
              cursor: 'pointer',
            }}
          >
            <Crosshair size={12} />
          </button>
          <button
            type="button"
            onClick={() => setMode((m) => (m === 'foot' ? 'drive' : 'foot'))}
            title="Toggle foot / drive evacuation routing"
            style={{
              flexShrink: 0,
              padding: '7px 7px',
              borderRadius: 7,
              border: '1px solid rgba(255,255,255,0.15)',
              background: 'rgba(255,255,255,0.06)',
              color: '#cbd5e1',
              fontSize: 10,
              cursor: 'pointer',
              textTransform: 'uppercase',
              minWidth: 42,
            }}
          >
            {mode}
          </button>
          {(data || originPoint) && (
            <button
              type="button"
              onClick={resetSession}
              title="Clear assessment and map markers"
              aria-label="Clear assessment"
              style={{
                flexShrink: 0,
                display: 'flex',
                alignItems: 'center',
                padding: '7px 6px',
                borderRadius: 7,
                border: '1px solid rgba(255,255,255,0.12)',
                background: 'rgba(255,255,255,0.04)',
                color: '#94a3b8',
                cursor: 'pointer',
              }}
            >
              <Trash2 size={12} />
            </button>
          )}
        </div>

        {activeStudyInfo && studyAreaBbox && (
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 6,
              padding: '5px 8px',
              borderRadius: 6,
              background: 'rgba(34,197,94,0.09)',
              border: '1px solid rgba(34,197,94,0.28)',
              fontSize: 9,
              color: '#bbf7d0',
              minWidth: 0,
            }}
          >
            <span style={{ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              Box: <b>{studyAreaName || 'Active area'}</b>
              {activeStudyInfo.rawRadiusKm > 25
                ? ` · ~${activeStudyInfo.spanKm} km (cap 25 km)`
                : ` · ~${activeStudyInfo.spanKm} km`}
            </span>
            <button
              type="button"
              onClick={useStudyAreaCenter}
              title="Set origin to rectangle center"
              style={{
                flexShrink: 0,
                padding: '2px 6px',
                borderRadius: 4,
                border: '1px solid rgba(34,197,94,0.4)',
                background: 'rgba(34,197,94,0.18)',
                color: '#dcfce7',
                fontSize: 9,
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              Use Center
            </button>
          </div>
        )}
      </div>

      {/* Single Vertical Scroll Body */}
      <div
        className="cockpit-scroll"
        style={{
          flex: '1 1 0',
          minHeight: 0,
          overflowY: 'auto',
          overflowX: 'hidden',
          padding: 12,
          display: 'flex',
          flexDirection: 'column',
          gap: 10,
          color: '#e2e8f0',
          boxSizing: 'border-box',
          width: '100%',
        }}
      >
        {pickingOrigin && (
          <div
            style={{
              flexShrink: 0,
              padding: '8px 10px',
              borderRadius: 8,
              background: 'rgba(245,158,11,0.14)',
              border: '1px solid rgba(245,158,11,0.45)',
              fontSize: 10,
              color: '#fde68a',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span>
              {studyAreaBbox
                ? 'Click a point inside the green study-area rectangle to set your ORIGIN (Esc to cancel).'
                : 'Click any point on the globe to set your ORIGIN (Esc to cancel).'}
            </span>
            <button
              type="button"
              onClick={stopPicking}
              style={{ flexShrink: 0, background: 'transparent', border: 'none', color: '#fde68a', cursor: 'pointer', padding: 2 }}
              aria-label="Cancel picking"
            >
              <X size={13} />
            </button>
          </div>
        )}

        {error && (
          <div
            style={{
              flexShrink: 0,
              padding: 8,
              borderRadius: 6,
              background: 'rgba(239,68,68,0.14)',
              border: '1px solid rgba(239,68,68,0.35)',
              fontSize: 10,
              color: '#fecaca',
              wordBreak: 'break-word',
            }}
          >
            {error}
          </div>
        )}

        {/* Explicit Origin Prompt right after a Study Area rectangle is drawn */}
        {awaitingOrigin && studyAreaBbox && !loading && (
          <div
            style={{
              flexShrink: 0,
              padding: '14px 12px',
              borderRadius: 10,
              background: 'rgba(34,197,94,0.08)',
              border: '1px solid rgba(34,197,94,0.35)',
              display: 'flex',
              flexDirection: 'column',
              gap: 10,
              fontSize: 10,
              lineHeight: 1.5,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#bbf7d0', fontWeight: 700, fontSize: 11 }}>
              <Crosshair size={14} /> Select ORIGIN inside {studyAreaName || 'rectangle'}
            </div>
            <div style={{ color: '#cbd5e1' }}>
              Your drawn rectangle sets the search boundary. Now choose your exact starting{' '}
              <b>ORIGIN</b> inside it to assess hazards and list safe shelters strictly inside the box.
            </div>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              <button
                type="button"
                onClick={startPickOriginOnMap}
                style={{
                  flex: '1 1 auto',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  padding: '7px 10px',
                  borderRadius: 7,
                  border: '1px solid rgba(245,158,11,0.55)',
                  background: 'rgba(245,158,11,0.2)',
                  color: '#fef3c7',
                  fontSize: 10,
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                <MousePointerClick size={12} /> Pick on Map
              </button>
              <button
                type="button"
                onClick={useGps}
                style={{
                  flex: '1 1 auto',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 5,
                  padding: '7px 10px',
                  borderRadius: 7,
                  border: '1px solid rgba(56,189,248,0.45)',
                  background: 'rgba(56,189,248,0.16)',
                  color: '#bae6fd',
                  fontSize: 10,
                  fontWeight: 700,
                  cursor: 'pointer',
                }}
              >
                <Crosshair size={12} /> Use GPS
              </button>
              <button
                type="button"
                onClick={useStudyAreaCenter}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  gap: 4,
                  padding: '7px 9px',
                  borderRadius: 7,
                  border: '1px solid rgba(34,197,94,0.4)',
                  background: 'rgba(34,197,94,0.15)',
                  color: '#bbf7d0',
                  fontSize: 10,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                Center
              </button>
            </div>
          </div>
        )}

        {!data && !loading && !awaitingOrigin && (
          <div
            style={{
              flexShrink: 0,
              padding: '16px 14px',
              borderRadius: 10,
              background: 'rgba(255,255,255,0.03)',
              border: '1px dashed rgba(255,255,255,0.14)',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              fontSize: 10,
              lineHeight: 1.55,
              color: '#94a3b8',
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 7, color: '#e2e8f0', fontWeight: 700, fontSize: 11 }}>
              <ShieldAlert size={14} color="#f87171" /> Ready for Multi-Hazard Assessment
            </div>
            <div>
              Draw a Study Area rectangle to define a search zone (you will be asked to pick an <b>ORIGIN</b> inside it),
              or use <b>Pick</b> / <b>GPS</b> and click <b style={{ color: '#fecaca' }}>Assess</b>.
            </div>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 2 }}>
              <span style={{ fontSize: 9, padding: '2px 7px', borderRadius: 999, background: 'rgba(251,113,133,0.12)', color: '#fda4af', border: '1px solid rgba(251,113,133,0.3)' }}>Hospital / Clinic</span>
              <span style={{ fontSize: 9, padding: '2px 7px', borderRadius: 999, background: 'rgba(34,197,94,0.12)', color: '#86efac', border: '1px solid rgba(34,197,94,0.3)' }}>Shelter</span>
              <span style={{ fontSize: 9, padding: '2px 7px', borderRadius: 999, background: 'rgba(56,189,248,0.12)', color: '#7dd3fc', border: '1px solid rgba(56,189,248,0.3)' }}>School / Hall</span>
              <span style={{ fontSize: 9, padding: '2px 7px', borderRadius: 999, background: 'rgba(245,158,11,0.12)', color: '#fcd34d', border: '1px solid rgba(245,158,11,0.3)' }}>Fire Station</span>
            </div>
          </div>
        )}

        {loading && !data && (
          <div style={{ flexShrink: 0, padding: 14, borderRadius: 8, background: 'rgba(255,255,255,0.03)', border: '1px solid rgba(255,255,255,0.08)', fontSize: 10, color: '#cbd5e1' }}>
            Querying Open-Meteo rainfall & heat, GloFAS river discharge, GDACS/CAP alerts, and Overpass shelters…
          </div>
        )}

        {data && (
          <>
            <div style={{ ...CARD_STYLE, display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, padding: '8px 10px' }}>
              <div style={{ minWidth: 0 }}>
                <div style={{ fontSize: 10, color: '#94a3b8' }}>Overall Hazard Status</div>
                <div style={{ fontSize: 11, fontWeight: 600, fontVariantNumeric: 'tabular-nums' }}>
                  {data.location.lat.toFixed(4)}, {data.location.lon.toFixed(4)} · Elev {data.location.elevationM ?? '—'}m
                </div>
              </div>
              <Badge label={data.overallLevel} level={data.overallLevel} />
            </div>

            {data.bboxNote && (
              <div style={{ flexShrink: 0, padding: '6px 8px', borderRadius: 6, background: 'rgba(245,158,11,0.1)', border: '1px solid rgba(245,158,11,0.3)', fontSize: 9, color: '#fde68a' }}>
                {data.bboxNote}
              </div>
            )}

            {data.landslide && (
              <div style={CARD_STYLE}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 10, minWidth: 0 }}><Mountain size={12} /> LANDSLIDE E–D THRESHOLD</span>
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
              <div style={CARD_STYLE}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 4 }}>
                  <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 10, minWidth: 0 }}><Flame size={12} /> HEAT SURVIVAL (WET-BULB)</span>
                  <Badge label={data.heat.riskLevel} level={data.heat.riskLevel} />
                </div>
                <div style={{ fontSize: 10, color: '#cbd5e1', lineHeight: 1.5 }}>
                  Peak Tw: <b>{data.heat.maxWetBulbC}°C</b> · Air: <b>{data.heat.maxTempC}°C</b> · Night Tw: <b>{data.heat.maxNightWetBulbC}°C</b><br />
                  Uncompensable hrs (young/older): <b>{data.heat.uncompensableHoursYoung}h / {data.heat.uncompensableHoursOlder}h</b> · Warm nights ≥25°C Tw: <b>{data.heat.dangerousNightHours}h</b>
                </div>
              </div>
            )}

            <div style={CARD_STYLE}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 10, marginBottom: 3 }}><Waves size={12} /> RIVER FLOOD DISCHARGE</div>
              <div style={{ fontSize: 10, color: '#cbd5e1' }}>
                Current: <b>{data.flood.currentDischargeM3s ?? 'N/A'} m³/s</b> · 7d peak: <b>{data.flood.peakDischargeM3s ?? 'N/A'} m³/s</b>
              </div>
            </div>

            {data.alerts.length > 0 && (
              <div style={CARD_STYLE}>
                <div style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 10, marginBottom: 5 }}><AlertTriangle size={12} /> NEARBY OFFICIAL ALERTS ({data.alerts.length})</div>
                {data.alerts.slice(0, 4).map((a) => (
                  <div key={a.id} style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: 6, fontSize: 9, padding: '3px 0', borderBottom: '1px solid rgba(255,255,255,0.05)' }}>
                    <span style={{ color: '#e2e8f0', minWidth: 0, wordBreak: 'break-word' }}>{a.title}{a.distanceKm !== undefined ? ` (${a.distanceKm} km)` : ''}</span>
                    <Badge label={a.severity} level={a.severity} />
                  </div>
                ))}
              </div>
            )}

            <div style={CARD_STYLE}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginBottom: 6 }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: 5, fontWeight: 700, fontSize: 10, minWidth: 0 }}>
                  <Building2 size={12} />{' '}
                  {data.shelterScope === 'bbox'
                    ? `SHELTERS INSIDE BOX (${safeCount})`
                    : `SAFE SHELTERS (${safeCount})`}{' '}
                  · {data.routingProvider.toUpperCase()}
                </span>
              </div>

              {insideShelters.length === 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
                  <div style={{ fontSize: 9, color: '#94a3b8' }}>
                    {data.shelterScope === 'bbox'
                      ? '0 Overpass shelters found strictly inside the drawn rectangle.'
                      : data.shelterNote || 'No Overpass shelter records found in this radius.'}
                  </div>
                  {outsideFallbacks.length > 0 && (
                    <div
                      style={{
                        padding: '7px 8px',
                        borderRadius: 6,
                        background: 'rgba(245,158,11,0.1)',
                        border: '1px solid rgba(245,158,11,0.35)',
                        display: 'flex',
                        flexDirection: 'column',
                        gap: 6,
                      }}
                    >
                      <div style={{ fontSize: 9, color: '#fde68a', lineHeight: 1.45 }}>
                        Fallback: nearest safe shelter outside the rectangle is{' '}
                        <b>{outsideFallbacks[0].name}</b> ({outsideFallbacks[0].distanceKm} km from your origin).
                      </div>
                      <button
                        type="button"
                        onClick={toggleOutsideFallback}
                        style={{
                          alignSelf: 'flex-start',
                          padding: '4px 8px',
                          borderRadius: 5,
                          border: '1px solid rgba(245,158,11,0.5)',
                          background: showOutsideFallback ? 'rgba(245,158,11,0.28)' : 'rgba(245,158,11,0.16)',
                          color: '#fef3c7',
                          fontSize: 9,
                          fontWeight: 700,
                          cursor: 'pointer',
                        }}
                      >
                        {showOutsideFallback
                          ? 'Hide outside shelters'
                          : `Show nearest outside (${outsideFallbacks.length})`}
                      </button>
                    </div>
                  )}
                </div>
              )}

              {activeList.length > 0 && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 5, marginTop: insideShelters.length === 0 ? 8 : 0 }}>
                  {visibleShelters.map((s) => {
                    const isSelected = activeRoute?.shelter.id === s.id;
                    const dotColor = !s.safe ? '#94a3b8' : isShowingOutside ? '#f59e0b' : SHELTER_KIND_COLORS[s.kind] || '#22c55e';
                    return (
                      <div
                        key={s.id}
                        style={{
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 6,
                          padding: '5px 7px',
                          borderRadius: 6,
                          background: isSelected ? 'rgba(34,197,94,0.14)' : 'rgba(255,255,255,0.04)',
                          border: isSelected ? '1px solid rgba(34,197,94,0.4)' : '1px solid transparent',
                          minWidth: 0,
                        }}
                      >
                        <div style={{ display: 'flex', alignItems: 'center', gap: 7, minWidth: 0, flex: 1 }}>
                          <span style={{ width: 7, height: 7, borderRadius: '50%', background: dotColor, flexShrink: 0 }} />
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div style={{ fontSize: 10, fontWeight: 600, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                              {s.name}
                            </div>
                            <div style={{ fontSize: 9, color: '#94a3b8' }}>
                              {s.kind.replace('_', ' ')} · {s.distanceKm} km from origin
                              {isShowingOutside ? ' · OUTSIDE' : ''}
                              {!s.safe ? ' · UNSAFE' : ''}
                            </div>
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => routeToShelter(s)}
                          disabled={routingTo === s.id}
                          style={{
                            flexShrink: 0,
                            display: 'flex',
                            alignItems: 'center',
                            gap: 4,
                            padding: '4px 8px',
                            borderRadius: 5,
                            border: '1px solid rgba(34,197,94,0.4)',
                            background: isSelected ? 'rgba(34,197,94,0.28)' : 'rgba(34,197,94,0.16)',
                            color: '#bbf7d0',
                            fontSize: 9,
                            fontWeight: 700,
                            cursor: 'pointer',
                          }}
                        >
                          <Navigation size={10} /> {routingTo === s.id ? '…' : 'Route'}
                        </button>
                      </div>
                    );
                  })}

                  {activeList.length > 8 && (
                    <button
                      type="button"
                      onClick={() => setShowAllShelters((v) => !v)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: 4,
                        padding: '5px 8px',
                        borderRadius: 6,
                        border: '1px solid rgba(255,255,255,0.1)',
                        background: 'rgba(255,255,255,0.03)',
                        color: '#94a3b8',
                        fontSize: 9,
                        cursor: 'pointer',
                      }}
                    >
                      {showAllShelters ? <><ChevronUp size={11} /> Show top 8</> : <><ChevronDown size={11} /> Show all ({activeList.length})</>}
                    </button>
                  )}
                </div>
              )}
            </div>
          </>
        )}
      </div>

      {/* Pinned Footer */}
      {data && (
        <div
          style={{
            flexShrink: 0,
            padding: '10px 12px',
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            borderTop: '1px solid rgba(255,255,255,0.08)',
            background: 'rgba(10,12,26,0.92)',
            boxSizing: 'border-box',
            width: '100%',
          }}
        >
          {activeRoute && (
            <div
              style={{
                padding: '7px 9px',
                borderRadius: 8,
                background: 'rgba(34,197,94,0.09)',
                border: '1px solid rgba(34,197,94,0.32)',
                fontSize: 10,
                color: '#e2e8f0',
                minWidth: 0,
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                <div style={{ fontWeight: 700, whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis', minWidth: 0 }}>
                  Route → {activeRoute.shelter.name}
                </div>
                {activeRoute.route.steps.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setShowSteps((s) => !s)}
                    style={{ flexShrink: 0, fontSize: 9, color: '#86efac', background: 'transparent', border: 'none', cursor: 'pointer', padding: 0 }}
                  >
                    {showSteps ? 'Hide steps' : `${activeRoute.route.steps.length} steps`}
                  </button>
                )}
              </div>
              <div style={{ color: '#cbd5e1', marginTop: 2, fontVariantNumeric: 'tabular-nums' }}>
                {(activeRoute.route.distanceM / 1000).toFixed(2)} km · ~{Math.round(activeRoute.route.durationS / 60)} min ({activeRoute.route.mode}, {activeRoute.route.provider})
              </div>
              {activeRoute.route.warning && (
                <div style={{ fontSize: 9, color: '#fde68a', marginTop: 3, lineHeight: 1.4 }}>{activeRoute.route.warning}</div>
              )}
              {showSteps && activeRoute.route.steps.length > 0 && (
                <div className="cockpit-scroll" style={{ maxHeight: 110, overflowY: 'auto', marginTop: 5, paddingTop: 4, borderTop: '1px solid rgba(255,255,255,0.08)', display: 'flex', flexDirection: 'column', gap: 3 }}>
                  {activeRoute.route.steps.slice(0, 15).map((st, i) => (
                    <div key={i} style={{ fontSize: 9, color: '#cbd5e1' }}>
                      {i + 1}. {st.instruction} <span style={{ color: '#94a3b8' }}>({st.distanceM} m)</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          <button
            type="button"
            onClick={exportSurvivorPacket}
            style={{
              width: '100%',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              gap: 6,
              padding: '8px 12px',
              borderRadius: 8,
              border: '1px solid rgba(56,189,248,0.45)',
              background: 'rgba(56,189,248,0.18)',
              color: '#bae6fd',
              fontWeight: 700,
              fontSize: 11,
              cursor: 'pointer',
              boxSizing: 'border-box',
            }}
          >
            <FileDown size={13} /> Export Offline Survivor Packet (PDF)
          </button>
        </div>
      )}
    </Panel>
  );
}
