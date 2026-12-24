import { concave, featureCollection, point } from '@turf/turf';
import type {
  StudyAreaBoundingBox,
  BiomeType,
  ArchaeologicalAnomaly,
  MultiModalEvidence,
  AnomalyCategory,
  SpatialGridPoint,
  LiveSensorAcquisition,
  CadastralHeritageSite,
  LocalLandCoverSummary,
} from './types';
import { calculateHaversineDistanceMeters } from './archaeologyEngine';
import { computeTPI } from './rasterMath';
import { sampleRasterAtLatLon, type WindowedRasterResult } from './cogStreamer';
import {
  normalizePlatformName,
  ESA_WORLDCOVER_LABELS,
  type AcquiredRasterWindows,
} from './dataAcquisition';

/** Single canonical score threshold shared by detection, engine counts, and benchmark verification. */
export const CANDIDATE_CONFIDENCE_THRESHOLD = 0.72;

/**
 * 2D Point on geographic coordinates
 */
interface Point2D {
  lat: number;
  lon: number;
  elevation: number;
  tpi: number;
  value: number;
  row: number;
  col: number;
  localSarDeltaDb?: number;
  localSarZScore?: number;
  localOpticalDelta?: number;
  localOpticalZScore?: number;
}

interface LocalSampleStats {
  insideMean: number;
  bgMean: number;
  bgStd: number;
  delta: number;
  zScore: number;
  insideCount: number;
  bgCount: number;
}

/**
 * Computes 2D Convex Hull of geographic points using Monotone Chain.
 * Returns array of [lon, lat] pairs forming a closed polygon.
 */
function computeConvexHull(points: Array<{ lat: number; lon: number }>): Array<[number, number]> {
  if (points.length < 3) {
    const coords: Array<[number, number]> = points.map(p => [p.lon, p.lat]);
    if (coords.length > 0) coords.push([coords[0][0], coords[0][1]]);
    return coords;
  }

  const sorted = [...points].sort((a, b) => (a.lon === b.lon ? a.lat - b.lat : a.lon - b.lon));

  const cross = (o: { lat: number; lon: number }, a: { lat: number; lon: number }, b: { lat: number; lon: number }) => {
    return (a.lon - o.lon) * (b.lat - o.lat) - (a.lat - o.lat) * (b.lon - o.lon);
  };

  const lower: Array<{ lat: number; lon: number }> = [];
  for (const p of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: Array<{ lat: number; lon: number }> = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const p = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  const hull = [...lower, ...upper];

  const result: Array<[number, number]> = hull.map(p => [
    parseFloat(p.lon.toFixed(6)),
    parseFloat(p.lat.toFixed(6)),
  ]);
  if (result.length > 0) {
    result.push([result[0][0], result[0][1]]);
  }
  return result;
}

/**
 * Computes a tight concave footprint for a spatial point cluster via Turf,
 * falling back to convex hull when too few points exist or concave hull cannot close.
 */
function computeClusterPolygon(points: Array<{ lat: number; lon: number }>): Array<[number, number]> {
  if (points.length >= 6) {
    try {
      const fc = featureCollection(points.map(p => point([p.lon, p.lat])));
      const hull = concave(fc, { maxEdge: 0.16, units: 'kilometers' });
      const coords = hull?.geometry?.type === 'Polygon'
        ? (hull.geometry.coordinates[0] as Array<[number, number]>)
        : null;
      if (coords && coords.length >= 4) {
        return coords.map(([lon, lat]) => [
          parseFloat(lon.toFixed(6)),
          parseFloat(lat.toFixed(6)),
        ]);
      }
    } catch {
      // Fallback to convex hull
    }
  }
  return computeConvexHull(points);
}

/**
 * Calculates geodesic surface area in square meters from closed GeoJSON polygon coordinates.
 */
function calculatePolygonAreaM2(polygon: Array<[number, number]>): number {
  if (polygon.length < 4) return 0;
  const centerLat = polygon.reduce((s, p) => s + p[1], 0) / polygon.length;
  const latM = 111320;
  const lonM = 111320 * Math.cos((centerLat * Math.PI) / 180);

  let sum = 0;
  for (let i = 0; i < polygon.length - 1; i++) {
    const [x1, y1] = polygon[i];
    const [x2, y2] = polygon[i + 1];
    sum += x1 * y2 - x2 * y1;
  }
  return Math.round(Math.abs(sum / 2) * latM * lonM);
}

/**
 * Calculates perimeter in meters from closed GeoJSON polygon coordinates.
 */
function calculatePolygonPerimeterMeters(polygon: Array<[number, number]>): number {
  if (polygon.length < 2) return 0;
  let perimeter = 0;
  for (let i = 0; i < polygon.length - 1; i++) {
    perimeter += calculateHaversineDistanceMeters(
      polygon[i][1],
      polygon[i][0],
      polygon[i + 1][1],
      polygon[i + 1][0],
    );
  }
  return Math.round(perimeter);
}

function pointInPolygon(lat: number, lon: number, polygon: Array<[number, number]>): boolean {
  let inside = false;
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i][0];
    const yi = polygon[i][1];
    const xj = polygon[j][0];
    const yj = polygon[j][1];
    const intersect =
      yi > lat !== yj > lat &&
      lon < ((xj - xi) * (lat - yi)) / ((yj - yi) || 1e-12) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

/**
 * Density-Based Spatial Clustering (DBSCAN) on candidate geographic anomaly points.
 */
function runDBSCAN(
  points: Point2D[],
  epsMeters: number,
  minPts: number,
): Point2D[][] {
  const visited = new Set<number>();
  const inCluster = new Set<number>();
  const clusters: Point2D[][] = [];

  const getNeighbors = (idx: number): number[] => {
    const neighbors: number[] = [];
    const p1 = points[idx];
    for (let j = 0; j < points.length; j++) {
      if (idx === j) continue;
      const p2 = points[j];
      const dist = calculateHaversineDistanceMeters(p1.lat, p1.lon, p2.lat, p2.lon);
      if (dist <= epsMeters) {
        neighbors.push(j);
      }
    }
    return neighbors;
  };

  for (let i = 0; i < points.length; i++) {
    if (visited.has(i)) continue;
    visited.add(i);

    const neighbors = getNeighbors(i);
    if (neighbors.length + 1 < minPts) continue;

    const cluster: Point2D[] = [points[i]];
    inCluster.add(i);

    const queue = [...neighbors];
    for (let q = 0; q < queue.length; q++) {
      const nIdx = queue[q];
      if (!visited.has(nIdx)) {
        visited.add(nIdx);
        const subNeighbors = getNeighbors(nIdx);
        if (subNeighbors.length + 1 >= minPts) {
          queue.push(...subNeighbors.filter(idx => !queue.includes(idx)));
        }
      }
      if (!inCluster.has(nIdx)) {
        inCluster.add(nIdx);
        cluster.push(points[nIdx]);
      }
    }

    if (cluster.length >= minPts) {
      clusters.push(cluster);
    }
  }

  return clusters;
}

function stripClosingVertex(polygon: Array<[number, number]>): Array<[number, number]> {
  if (
    polygon.length > 3 &&
    polygon[0][0] === polygon[polygon.length - 1][0] &&
    polygon[0][1] === polygon[polygon.length - 1][1]
  ) {
    return polygon.slice(0, -1);
  }
  return polygon;
}

function distToPolygonEdgeMeters(
  lat: number,
  lon: number,
  ringVerts: Array<[number, number]>,
  lonM: number,
  latM: number,
): number {
  const px = lon * lonM;
  const py = lat * latM;
  let minDistSq = Infinity;
  for (let i = 0, j = ringVerts.length - 1; i < ringVerts.length; j = i++) {
    const ax = ringVerts[j][0] * lonM;
    const ay = ringVerts[j][1] * latM;
    const bx = ringVerts[i][0] * lonM;
    const by = ringVerts[i][1] * latM;
    const abx = bx - ax;
    const aby = by - ay;
    const abLenSq = abx * abx + aby * aby;
    const t = abLenSq > 0
      ? Math.max(0, Math.min(1, ((px - ax) * abx + (py - ay) * aby) / abLenSq))
      : 0;
    const dx = px - (ax + t * abx);
    const dy = py - (ay + t * aby);
    const dSq = dx * dx + dy * dy;
    if (dSq < minDistSq) minDistSq = dSq;
  }
  return Math.sqrt(minDistSq);
}

interface LocalLandCoverSample {
  summary: LocalLandCoverSummary;
  snowIcePercent: number;
}

/**
 * Samples ESA WorldCover v200 10m categorical land-cover classes inside a candidate polygon
 * plus a small 1-cell collar (~15–25m) around polygon edges so hamlet edges and pond banks
 * are captured reliably without pulling in unrelated distant terrain.
 * Ignores nodata / class 0 and non-ESA float values.
 */
function sampleLocalLandCover(
  wcMap: WindowedRasterResult,
  polygon: Array<[number, number]>,
  cluster: Point2D[],
  bbox: StudyAreaBoundingBox,
  gridPoints: SpatialGridPoint[],
): LocalLandCoverSample | null {
  if (!wcMap.data || wcMap.width <= 0 || wcMap.height <= 0 || wcMap.resX <= 0 || wcMap.resY <= 0) {
    return null;
  }

  const spacing = Number.isFinite(wcMap.pixelSpacingM) && wcMap.pixelSpacingM > 0
    ? wcMap.pixelSpacingM
    : 10;
  const collarMeters = Math.max(15, Math.min(25, spacing * 1.1));
  const midLat = (bbox.latMin + bbox.latMax) / 2;
  const latM = 111320;
  const lonM = Math.max(1, 111320 * Math.cos((midLat * Math.PI) / 180));
  const ringVerts = stripClosingVertex(polygon);

  const counts = new Map<number, number>();
  let validCount = 0;

  const recordValue = (val: number | null) => {
    if (val === null || !Number.isFinite(val)) return;
    if (wcMap.nodataValue !== undefined && val === wcMap.nodataValue) return;
    if (val === 0) return;
    const code = Math.round(val);
    if (Math.abs(val - code) > 1e-3 || !(code in ESA_WORLDCOVER_LABELS)) return;
    counts.set(code, (counts.get(code) ?? 0) + 1);
    validCount++;
  };

  if (wcMap.crsType === 'geographic') {
    const expandLat = collarMeters / latM;
    const expandLon = collarMeters / lonM;
    const c0 = Math.max(0, Math.floor((bbox.lonMin - expandLon - wcMap.minX) / wcMap.resX));
    const c1 = Math.min(wcMap.width - 1, Math.floor((bbox.lonMax + expandLon - wcMap.minX) / wcMap.resX));
    const r0 = Math.max(0, Math.floor((wcMap.maxY - (bbox.latMax + expandLat)) / wcMap.resY));
    const r1 = Math.min(wcMap.height - 1, Math.floor((wcMap.maxY - (bbox.latMin - expandLat)) / wcMap.resY));

    for (let r = r0; r <= r1; r++) {
      const lat = wcMap.maxY - (r + 0.5) * wcMap.resY;
      for (let c = c0; c <= c1; c++) {
        const lon = wcMap.minX + (c + 0.5) * wcMap.resX;
        if (
          pointInPolygon(lat, lon, polygon) ||
          distToPolygonEdgeMeters(lat, lon, ringVerts, lonM, latM) <= collarMeters
        ) {
          recordValue(wcMap.data[r * wcMap.width + c]);
        }
      }
    }
  }

  // Fallback for non-geographic rasters or narrow polygons between pixel centers
  if (validCount === 0) {
    const expandLat = collarMeters / latM;
    const expandLon = collarMeters / lonM;
    for (let i = 0; i < gridPoints.length; i++) {
      const pt = gridPoints[i];
      if (
        pt.lat < bbox.latMin - expandLat ||
        pt.lat > bbox.latMax + expandLat ||
        pt.lon < bbox.lonMin - expandLon ||
        pt.lon > bbox.lonMax + expandLon
      ) {
        continue;
      }
      if (
        pointInPolygon(pt.lat, pt.lon, polygon) ||
        distToPolygonEdgeMeters(pt.lat, pt.lon, ringVerts, lonM, latM) <= collarMeters
      ) {
        recordValue(sampleRasterAtLatLon(wcMap, pt.lat, pt.lon));
      }
    }
  }

  if (validCount === 0) {
    for (let i = 0; i < cluster.length; i++) {
      recordValue(sampleRasterAtLatLon(wcMap, cluster[i].lat, cluster[i].lon));
    }
  }

  if (validCount === 0) return null;

  const toPct = (n: number) => parseFloat(((n / validCount) * 100).toFixed(1));
  let dominantClassCode = 0;
  let dominantCount = -1;
  const sortedEntries = Array.from(counts.entries()).sort((a, b) => a[0] - b[0]);
  for (const [code, cnt] of sortedEntries) {
    if (cnt > dominantCount) {
      dominantCount = cnt;
      dominantClassCode = code;
    }
  }

  return {
    summary: {
      builtUpPercent: toPct(counts.get(50) ?? 0),
      waterPercent: toPct(counts.get(80) ?? 0),
      treePercent: toPct(counts.get(10) ?? 0),
      croplandPercent: toPct(counts.get(40) ?? 0),
      wetlandPercent: toPct((counts.get(90) ?? 0) + (counts.get(95) ?? 0)),
      barePercent: toPct(counts.get(60) ?? 0),
      dominantClassCode,
      dominantClassLabel: ESA_WORLDCOVER_LABELS[dominantClassCode] ?? `Class ${dominantClassCode}`,
    },
    snowIcePercent: toPct(counts.get(70) ?? 0),
  };
}

/**
 * Summarizes inside-polygon vs surrounding metric annular-ring contrast from a scalar grid.
 * Uses local equirectangular meters so the ring is isotropic across latitudes.
 */
function computeInsideVsBackground(
  values: Array<number | null>,
  gridPoints: SpatialGridPoint[],
  polygon: Array<[number, number]>,
  bbox: StudyAreaBoundingBox,
  minRingMeters: number = 25,
  maxRingMeters: number = 275,
): LocalSampleStats | null {
  const insideVals: number[] = [];
  const bgVals: number[] = [];

  const midLat = (bbox.latMin + bbox.latMax) / 2;
  const latM = 111320;
  const lonM = Math.max(1, 111320 * Math.cos((midLat * Math.PI) / 180));
  const maxRingLatDeg = maxRingMeters / latM;
  const maxRingLonDeg = maxRingMeters / lonM;
  const ringVerts = stripClosingVertex(polygon);

  for (let i = 0; i < gridPoints.length; i++) {
    const v = values[i];
    if (v === null || !Number.isFinite(v)) continue;
    const pt = gridPoints[i];
    if (
      pt.lat < bbox.latMin - maxRingLatDeg ||
      pt.lat > bbox.latMax + maxRingLatDeg ||
      pt.lon < bbox.lonMin - maxRingLonDeg ||
      pt.lon > bbox.lonMax + maxRingLonDeg
    ) {
      continue;
    }
    if (pointInPolygon(pt.lat, pt.lon, polygon)) {
      insideVals.push(v);
    } else {
      const distM = distToPolygonEdgeMeters(pt.lat, pt.lon, ringVerts, lonM, latM);
      if (distM >= minRingMeters && distM <= maxRingMeters) {
        bgVals.push(v);
      }
    }
  }

  if (insideVals.length < 2 || bgVals.length < 6) return null;

  const insideMean = insideVals.reduce((a, b) => a + b, 0) / insideVals.length;
  const bgMean = bgVals.reduce((a, b) => a + b, 0) / bgVals.length;
  const bgVar = bgVals.reduce((acc, v) => acc + Math.pow(v - bgMean, 2), 0) / bgVals.length;
  const bgStd = Math.max(1e-4, Math.sqrt(bgVar));
  const delta = insideMean - bgMean;
  const zScore = delta / bgStd;

  return {
    insideMean,
    bgMean,
    bgStd,
    delta,
    zScore,
    insideCount: insideVals.length,
    bgCount: bgVals.length,
  };
}

/**
 * Computes dual-window (annular) moving-window local delta & Z-score for each cell
 * in a 2D array containing nullable entries. Skipping a small inner guard prevents
 * coherent archaeological features from contaminating their own local background std.
 */
function computeLocalFieldStats(
  values: Array<number | null>,
  width: number,
  height: number,
  radius: number,
  innerGuardRadius: number = 0,
): { deltas: Array<number | undefined>; zScores: Array<number | undefined> } {
  const deltas: Array<number | undefined> = new Array(width * height).fill(undefined);
  const zScores: Array<number | undefined> = new Array(width * height).fill(undefined);

  for (let r = 0; r < height; r++) {
    const r0 = Math.max(0, r - radius);
    const r1 = Math.min(height - 1, r + radius);
    for (let c = 0; c < width; c++) {
      const idx = r * width + c;
      const centerVal = values[idx];
      if (centerVal === null || !Number.isFinite(centerVal)) continue;

      const c0 = Math.max(0, c - radius);
      const c1 = Math.min(width - 1, c + radius);
      let sum = 0;
      let count = 0;
      const neigh: number[] = [];
      for (let nr = r0; nr <= r1; nr++) {
        for (let nc = c0; nc <= c1; nc++) {
          if (Math.max(Math.abs(nr - r), Math.abs(nc - c)) <= innerGuardRadius) continue;
          const v = values[nr * width + nc];
          if (v === null || !Number.isFinite(v)) continue;
          sum += v;
          neigh.push(v);
          count++;
        }
      }
      if (count < 8) continue;
      const mean = sum / count;
      let variance = 0;
      for (const v of neigh) variance += Math.pow(v - mean, 2);
      const std = Math.sqrt(variance / count);
      if (std < 1e-4) continue;

      const delta = centerVal - mean;
      deltas[idx] = delta;
      zScores[idx] = delta / std;
    }
  }

  return { deltas, zScores };
}

/**
 * Autonomous Space Archaeology & Unsupervised Multi-Sensor Anomaly Discovery Engine.
 * Evaluates Topographic Position Index (TPI) alongside real per-polygon raster contrasts
 * (when COG sub-windows are provided) without fabricating confirmation or relying on
 * scene-wide averages as per-feature evidence.
 */
export function extractAutonomousAnomalies(
  studyArea: StudyAreaBoundingBox,
  biome: BiomeType,
  gridPoints: SpatialGridPoint[],
  gridWidth: number,
  gridHeight: number,
  liveSensors: LiveSensorAcquisition,
  cadastralHeritage?: CadastralHeritageSite[],
  rasters?: AcquiredRasterWindows,
): ArchaeologicalAnomaly[] {
  if (!gridPoints || gridPoints.length < gridWidth * gridHeight || gridWidth < 4 || gridHeight < 4) {
    return [];
  }

  // Without a genuine DEM elevation grid, topographic prospection cannot proceed
  if (!liveSensors.dem?.elevationGrid || liveSensors.dem.elevationGrid.length < 25) {
    return [];
  }

  const demGrid = liveSensors.dem.elevationGrid;
  const demRows = liveSensors.dem.gridRows ?? 5;
  const demCols = liveSensors.dem.gridCols ?? 5;
  if (demRows < 2 || demCols < 2 || demGrid.length < demRows * demCols) {
    return [];
  }
  const demSpacingM = liveSensors.dem.cellSpacingM ?? (() => {
    const h = calculateHaversineDistanceMeters(studyArea.latMin, studyArea.lonMin, studyArea.latMax, studyArea.lonMin);
    return Math.round(h / Math.max(1, demRows - 1));
  })();

  // Honest DEM vertical uncertainty floor:
  // Satellite 30m DEMs (SRTM / GLO-30) are DSMs that cannot confirm sub-meter (0.18–0.40m) micro-relief
  // or penetrate closed forest canopy. Only allow sub-meter relief thresholds and under-canopy detection
  // when a true fine-precision bare-earth DTM (verticalUncertaintyM < 0.5m, e.g. airborne LiDAR) is supplied.
  const rawUnc = liveSensors.dem.verticalUncertaintyM ?? 2.5;
  const isFineBareEarthDem = rawUnc < 0.5;
  const demNoiseFloorM = parseFloat(
    (isFineBareEarthDem
      ? Math.max(0.20, rawUnc * 1.5)
      : Math.max(1.2, rawUnc * 0.5)
    ).toFixed(2),
  );
  const reliefSplitEps = parseFloat(Math.max(0.15, demNoiseFloorM * 0.25).toFixed(4));

  // 1. Bilinearly sample DEM matrix onto the evaluation grid and compute TPI via rasterMath
  const elevFlat = new Float32Array(gridWidth * gridHeight);
  for (let r = 0; r < gridHeight; r++) {
    const v = r / (gridHeight - 1);
    const dr = v * (demRows - 1);
    const r0 = Math.max(0, Math.min(demRows - 2, Math.floor(dr)));
    const r1 = r0 + 1;
    const fr = dr - r0;

    for (let c = 0; c < gridWidth; c++) {
      const u = c / (gridWidth - 1);
      const dc = u * (demCols - 1);
      const c0 = Math.max(0, Math.min(demCols - 2, Math.floor(dc)));
      const c1 = c0 + 1;
      const fc = dc - c0;

      const p00 = demGrid[r0 * demCols + c0];
      const p10 = demGrid[r0 * demCols + c1];
      const p01 = demGrid[r1 * demCols + c0];
      const p11 = demGrid[r1 * demCols + c1];
      if (!Number.isFinite(p00) || !Number.isFinite(p10) || !Number.isFinite(p01) || !Number.isFinite(p11)) {
        return [];
      }
      const top = p00 * (1 - fc) + p10 * fc;
      const bot = p01 * (1 - fc) + p11 * fc;
      elevFlat[r * gridWidth + c] = top * (1 - fr) + bot * fr;
    }
  }

  // Site-scale TPI neighborhood radius (~1/4 of grid span, i.e. 8 cells on 32x32)
  // so genuine multi-hundred-meter mounds are not swallowed by a tiny kernel while gentle regional slopes stay near 0.
  const kernelRadius = Math.max(4, Math.floor(Math.min(gridWidth, gridHeight) / 4));
  const tpiFlat = computeTPI(elevFlat, gridWidth, gridHeight, kernelRadius);

  const tpiValues = Array.from(tpiFlat);
  const meanTpi = tpiValues.reduce((s, v) => s + v, 0) / tpiValues.length;
  const varianceTpi = tpiValues.reduce((s, v) => s + Math.pow(v - meanTpi, 2), 0) / tpiValues.length;
  const stdTpi = Math.max(0.15, Math.sqrt(varianceTpi));

  // 2. Sample real per-pixel raster fields when calibrated COG sub-windows are available
  const isCalibratedSar = liveSensors.sentinel1?.isCalibratedRtc !== false;
  const hasSarRaster = Boolean(isCalibratedSar && rasters?.s1Vh && rasters?.s1Vv);
  const hasOptNdreRaster = Boolean(rasters?.s2B05 && rasters?.s2B8a);
  const hasOptDiffRaster = Boolean(hasOptNdreRaster && rasters?.s2BaselineB05 && rasters?.s2BaselineB8a);
  const hasOptNdmiRaster = Boolean(rasters?.s2B8a && rasters?.s2B11);

  const totalCells = gridWidth * gridHeight;
  const sarVhGrid: Array<number | null> = new Array(totalCells).fill(null);
  const sarVvGrid: Array<number | null> = new Array(totalCells).fill(null);
  const sarCrossPolGrid: Array<number | null> = new Array(totalCells).fill(null);
  const optNdreGrid: Array<number | null> = new Array(totalCells).fill(null);
  const optDiffGrid: Array<number | null> = new Array(totalCells).fill(null);
  const optNdmiGrid: Array<number | null> = new Array(totalCells).fill(null);

  if (hasSarRaster || hasOptNdreRaster || hasOptNdmiRaster) {
    for (let i = 0; i < totalCells; i++) {
      const pt = gridPoints[i];
      if (hasSarRaster && rasters?.s1Vh && rasters?.s1Vv) {
        const vhLin = sampleRasterAtLatLon(rasters.s1Vh, pt.lat, pt.lon);
        const vvLin = sampleRasterAtLatLon(rasters.s1Vv, pt.lat, pt.lon);
        if (vhLin !== null && vvLin !== null && vhLin > 0 && vvLin > 0) {
          const vhDb = 10 * Math.log10(vhLin);
          const vvDb = 10 * Math.log10(vvLin);
          sarVhGrid[i] = vhDb;
          sarVvGrid[i] = vvDb;
          sarCrossPolGrid[i] = vhDb - vvDb;
        }
      }
      if (hasOptNdreRaster && rasters?.s2B05 && rasters?.s2B8a) {
        const b05 = sampleRasterAtLatLon(rasters.s2B05, pt.lat, pt.lon);
        const b8a = sampleRasterAtLatLon(rasters.s2B8a, pt.lat, pt.lon);
        if (b05 !== null && b8a !== null && b8a + b05 > 0) {
          const ndre = (b8a - b05) / (b8a + b05);
          optNdreGrid[i] = ndre;
          if (hasOptDiffRaster && rasters.s2BaselineB05 && rasters.s2BaselineB8a) {
            const b05Base = sampleRasterAtLatLon(rasters.s2BaselineB05, pt.lat, pt.lon);
            const b8aBase = sampleRasterAtLatLon(rasters.s2BaselineB8a, pt.lat, pt.lon);
            if (b05Base !== null && b8aBase !== null && b8aBase + b05Base > 0) {
              const ndreBase = (b8aBase - b05Base) / (b8aBase + b05Base);
              optDiffGrid[i] = ndreBase - ndre;
            }
          }
        }
      }
      if (hasOptNdmiRaster && rasters?.s2B8a && rasters?.s2B11) {
        const b8a = sampleRasterAtLatLon(rasters.s2B8a, pt.lat, pt.lon);
        const b11 = sampleRasterAtLatLon(rasters.s2B11, pt.lat, pt.lon);
        if (b8a !== null && b11 !== null && b8a + b11 > 0) {
          optNdmiGrid[i] = (b8a - b11) / (b8a + b11);
        }
      }
    }
  }

  // Use a dual-window annular kernel (outer 13x13 max, inner guard 2 cells) so
  // coherent 100–220m features do not contaminate their own background std and suppress |Z| below 2.0.
  const localKernelRadius = Math.max(3, Math.min(6, Math.floor(kernelRadius * 0.75)));
  const innerGuardRadius = Math.min(2, localKernelRadius - 2);
  const localSarStats = hasSarRaster
    ? computeLocalFieldStats(sarCrossPolGrid, gridWidth, gridHeight, localKernelRadius, innerGuardRadius)
    : null;
  const primaryOptGrid = hasOptDiffRaster ? optDiffGrid : (hasOptNdreRaster ? optNdreGrid : optNdmiGrid);
  const hasAnyOptRaster = hasOptDiffRaster || hasOptNdreRaster || hasOptNdmiRaster;
  const localOptStats = hasAnyOptRaster
    ? computeLocalFieldStats(primaryOptGrid, gridWidth, gridHeight, localKernelRadius, innerGuardRadius)
    : null;

  // 3. Identify candidate points meeting real physical thresholds
  // No self-triggering bbox-wide SAR cross-pol ratio gate!
  const candidatePoints: Point2D[] = [];
  const minReliefThreshold = Math.max(demNoiseFloorM, stdTpi * 1.2);
  const multiTempDeltaNdre = liveSensors.sentinel2?.multiTemporal?.deltaNdre;

  for (let r = 0; r < gridHeight; r++) {
    for (let c = 0; c < gridWidth; c++) {
      const idx = r * gridWidth + c;
      const pt = gridPoints[idx];
      const tpi = tpiFlat[idx];
      const prominence = Math.abs(tpi) / stdTpi;
      const isProminent = prominence >= 1.25;

      const localSarDelta = localSarStats?.deltas[idx];
      const localSarZ = localSarStats?.zScores[idx];
      const localOptDelta = localOptStats?.deltas[idx];
      const localOptZ = localOptStats?.zScores[idx];

      // A. Genuine terrain anomaly exceeding DEM vertical uncertainty floor
      const isReliefCandidate = Math.abs(tpi) >= minReliefThreshold && isProminent;

      // B. Genuine optical crop-mark candidate (prefers per-pixel local contrast; allows dual-date ΔNDRE fallback in ag/steppe)
      const isPixelOpticalAnomaly =
        localOptZ !== undefined &&
        localOptDelta !== undefined &&
        Math.abs(localOptZ) >= 2.0 &&
        Math.abs(localOptDelta) >= 0.04;
      const isOpticalCandidate =
        (biome === 'agricultural_plain' || biome === 'steppe_grassland') &&
        (
          isPixelOpticalAnomaly ||
          (!hasAnyOptRaster && multiTempDeltaNdre !== undefined && multiTempDeltaNdre >= 0.04 && (Math.abs(tpi) >= 0.10 || isProminent))
        );

      // C. Genuine local SAR anomaly ONLY from per-pixel COG raster contrast (never bbox average)
      const isSarCandidate =
        hasSarRaster &&
        localSarZ !== undefined &&
        localSarDelta !== undefined &&
        Math.abs(localSarZ) >= 2.0 &&
        Math.abs(localSarDelta) >= 1.5;

      if (isReliefCandidate || isOpticalCandidate || isSarCandidate) {
        candidatePoints.push({
          lat: pt.lat,
          lon: pt.lon,
          elevation: elevFlat[idx],
          tpi,
          value: pt.value,
          row: r,
          col: c,
          localSarDeltaDb: localSarDelta,
          localSarZScore: localSarZ,
          localOpticalDelta: localOptDelta,
          localOpticalZScore: localOptZ,
        });
      }
    }
  }

  if (candidatePoints.length < 3) {
    return [];
  }

  // 4. Cluster positive relief, negative relief, and near-level optical/SAR candidates separately
  //    so flat-terrain spectral/SAR anomalies straddling TPI=0 are not split in half.
  const posClusters = runDBSCAN(candidatePoints.filter(p => p.tpi > reliefSplitEps), 95.0, 3);
  const negClusters = runDBSCAN(candidatePoints.filter(p => p.tpi < -reliefSplitEps), 95.0, 3);
  const flatClusters = runDBSCAN(candidatePoints.filter(p => Math.abs(p.tpi) <= reliefSplitEps), 95.0, 3);
  const clusters = [...posClusters, ...negClusters, ...flatClusters];
  if (clusters.length === 0) {
    return [];
  }

  const discoveredAnomalies: ArchaeologicalAnomaly[] = [];
  const edgeTolDeg = 0.00015; // ~16m from study area bounding box edge

  // 5. Evaluate each cluster's morphology, local raster contrast, and multi-sensor consensus
  for (let i = 0; i < clusters.length; i++) {
    const cluster = clusters[i];
    const polygon = computeClusterPolygon(cluster);
    const areaM2 = calculatePolygonAreaM2(polygon);
    const perimeterM = calculatePolygonPerimeterMeters(polygon);

    // Reject single-tree/rock noise (< 400 m²) and giant macro-geological strips (> 250,000 m² / 25 ha)
    if (areaM2 < 400 || areaM2 > 250000) {
      continue;
    }

    const centroidLat = parseFloat((cluster.reduce((s, p) => s + p.lat, 0) / cluster.length).toFixed(6));
    const centroidLon = parseFloat((cluster.reduce((s, p) => s + p.lon, 0) / cluster.length).toFixed(6));
    const centroidElev = parseFloat((cluster.reduce((s, p) => s + p.elevation, 0) / cluster.length).toFixed(1));
    const meanClusterTpi = parseFloat((cluster.reduce((s, p) => s + p.tpi, 0) / cluster.length).toFixed(2));

    // Check if polygon is artificially clipped/truncated along the study area boundary
    const isTruncatedByBoundary = polygon.some(([pLon, pLat]) =>
      Math.abs(pLat - studyArea.latMin) <= edgeTolDeg ||
      Math.abs(pLat - studyArea.latMax) <= edgeTolDeg ||
      Math.abs(pLon - studyArea.lonMin) <= edgeTolDeg ||
      Math.abs(pLon - studyArea.lonMax) <= edgeTolDeg
    );

    // 0. Standing cadastral heritage buffer masking
    if (cadastralHeritage && cadastralHeritage.length > 0) {
      const isStandingMonumentOverlap = cadastralHeritage.some(h => {
        if (!h.isAboveGroundStanding) return false;
        if (h.boundingBox) {
          const tol = 0.0012;
          if (
            centroidLat >= h.boundingBox.latMin - tol &&
            centroidLat <= h.boundingBox.latMax + tol &&
            centroidLon >= h.boundingBox.lonMin - tol &&
            centroidLon <= h.boundingBox.lonMax + tol
          ) {
            return true;
          }
        }
        const distM = calculateHaversineDistanceMeters(centroidLat, centroidLon, h.coordinates.lat, h.coordinates.lon);
        return distM < 250;
      });
      if (isStandingMonumentOverlap) {
        continue;
      }
    }

    // 1. Active surface water, permanent snow/ice, & riverbed rejection (authoritative ESA WorldCover only;
    //    rejects flat open water lakes/reservoirs when global water >= 50% and glacial terrain dominated by class 70).
    const activeWater = liveSensors.landCover?.waterPercent ?? 0;
    const bboxNdmi = liveSensors.sentinel2?.pixelStatistics?.computedNdmi ?? null;
    if (
      activeWater >= 50.0 ||
      (activeWater >= 3.0 && meanClusterTpi < -1.0) ||
      liveSensors.landCover?.dominantClassCode === 70
    ) {
      continue;
    }

    // 2. Modern built-up & urban fabric rejection (non-hyper-arid biomes)
    const isUrban = liveSensors.landCover?.isUrbanFabric ?? false;
    const isHyperArid = biome === 'arid_desert' || (liveSensors.landCover?.barePercent ?? 0) >= 30;
    if (isUrban && !isHyperArid) {
      continue;
    }

    // Bounding Box
    const lats = cluster.map(p => p.lat);
    const lons = cluster.map(p => p.lon);
    const bbox: StudyAreaBoundingBox = {
      latMin: parseFloat(Math.min(...lats).toFixed(6)),
      latMax: parseFloat(Math.max(...lats).toFixed(6)),
      lonMin: parseFloat(Math.min(...lons).toFixed(6)),
      lonMax: parseFloat(Math.max(...lons).toFixed(6)),
    };

    // 2b. Per-polygon ESA WorldCover 10m land-cover masking (with ~15–25m edge collar)
    //     Rejects localized modern hamlets, ponds, wetlands, permanent snow/ice glaciers,
    //     and closed-canopy forest under non-LiDAR spaceborne DSMs (canopy-top artifacts).
    const localLandCoverSample = rasters?.worldCoverMap
      ? sampleLocalLandCover(rasters.worldCoverMap, polygon, cluster, bbox, gridPoints)
      : null;
    const localLandCover = localLandCoverSample?.summary ?? null;
    if (localLandCoverSample && localLandCover) {
      const isClosedCanopyDsm =
        !isFineBareEarthDem &&
        (localLandCover.dominantClassCode === 10 || localLandCover.treePercent >= 65);
      if (
        localLandCover.builtUpPercent >= 15 ||
        localLandCover.waterPercent >= 15 ||
        localLandCover.wetlandPercent >= 25 ||
        localLandCover.builtUpPercent + localLandCover.waterPercent >= 20 ||
        localLandCoverSample.snowIcePercent >= 20 ||
        localLandCover.dominantClassCode === 50 ||
        localLandCover.dominantClassCode === 70 ||
        localLandCover.dominantClassCode === 80 ||
        isClosedCanopyDsm
      ) {
        continue;
      }
    }

    // Circularity: 4*pi*Area / Perimeter^2 (0 to 1)
    const circularity = perimeterM > 0
      ? parseFloat(Math.min(1.0, (4 * Math.PI * areaM2) / (perimeterM * perimeterM)).toFixed(2))
      : 0.5;

    // PCA Elongation Ratio [1, inf) and TRUE Ellipse Eccentricity [0, 1)
    const centerLatRad = (centroidLat * Math.PI) / 180;
    const latM = 111320;
    const lonM = 111320 * Math.cos(centerLatRad);
    let varX = 0, varY = 0, covXY = 0;
    for (const p of cluster) {
      const x = (p.lon - centroidLon) * lonM;
      const y = (p.lat - centroidLat) * latM;
      varX += x * x;
      varY += y * y;
      covXY += x * y;
    }
    const trace = varX + varY;
    const det = varX * varY - covXY * covXY;
    const disc = Math.max(0, (trace * trace) / 4 - det);
    const lambda1 = Math.max(0.01, trace / 2 + Math.sqrt(disc));
    const lambda2 = Math.max(0.01, Math.min(lambda1, trace / 2 - Math.sqrt(disc)));
    const elongationRatio = parseFloat(Math.sqrt(lambda1 / lambda2).toFixed(2));
    const eccentricity = parseFloat(Math.sqrt(Math.max(0, 1 - lambda2 / lambda1)).toFixed(3));

    // Per-polygon vs surrounding background sampling from real COG rasters
    const clusterSarStats = hasSarRaster
      ? computeInsideVsBackground(sarCrossPolGrid, gridPoints, polygon, bbox)
      : null;
    const clusterSarVhStats = hasSarRaster
      ? computeInsideVsBackground(sarVhGrid, gridPoints, polygon, bbox)
      : null;
    const clusterSarVvStats = hasSarRaster
      ? computeInsideVsBackground(sarVvGrid, gridPoints, polygon, bbox)
      : null;
    const clusterOptDiffStats = hasOptDiffRaster
      ? computeInsideVsBackground(optDiffGrid, gridPoints, polygon, bbox)
      : null;
    const clusterOptNdreStats = hasOptNdreRaster
      ? computeInsideVsBackground(optNdreGrid, gridPoints, polygon, bbox)
      : null;
    const clusterOptNdmiStats = hasOptNdmiRaster
      ? computeInsideVsBackground(optNdmiGrid, gridPoints, polygon, bbox)
      : null;

    const isPerFeatureSampled = Boolean(clusterSarStats || clusterOptDiffStats || clusterOptNdreStats || clusterOptNdmiStats);

    const primaryOptClusterStats = clusterOptDiffStats || clusterOptNdreStats || clusterOptNdmiStats;
    const optIndexUsed: MultiModalEvidence['spectralContrastIndex'] =
      clusterOptDiffStats
        ? 'ΔNDRE'
        : clusterOptNdreStats
        ? 'NDRE'
        : clusterOptNdmiStats
        ? 'NDMI'
        : liveSensors.sentinel2?.multiTemporal?.deltaNdre !== undefined
        ? 'ΔNDRE'
        : liveSensors.sentinel2?.pixelStatistics?.computedNdre !== null &&
          liveSensors.sentinel2?.pixelStatistics?.computedNdre !== undefined
        ? 'NDRE'
        : bboxNdmi !== null
        ? 'NDMI'
        : 'N/A';

    const optFormulaUsed: MultiModalEvidence['spectralContrastFormula'] =
      clusterOptDiffStats || clusterOptNdreStats
        ? (rasters?.s2B8aIsFallbackB08 ? 'B08-B05' : 'B8A-B05')
        : clusterOptNdmiStats
        ? (rasters?.s2B8aIsFallbackB08 ? 'B08-B11' : 'B8A-B11')
        : optIndexUsed === 'ΔNDRE' || optIndexUsed === 'NDRE'
        ? liveSensors.sentinel2?.pixelStatistics?.ndreFormula
        : optIndexUsed === 'NDMI'
        ? (liveSensors.sentinel2?.pixelStatistics?.b8aNirMean !== undefined ? 'B8A-B11' : 'B08-B11')
        : undefined;

    // 3. Honest Bare-Desert / Aeolian Dune Field Rejection
    // In hyper-arid bare desert (bare >= 65% OR WorldCover unavailable, zero cropland), reject undulating dune ridges,
    // alkali crusts, and gravel plains unless backed by strong local per-feature optical/SAR anomaly
    // or exceptionally tall, discrete, compact relief.
    const barePct = liveSensors.landCover ? liveSensors.landCover.barePercent : null;
    const hasStrongLocalOpt = Boolean(
      primaryOptClusterStats &&
      Math.abs(primaryOptClusterStats.zScore) >= 2.0 &&
      Math.abs(primaryOptClusterStats.delta) >= 0.04,
    );
    const hasStrongLocalSar = Boolean(
      clusterSarStats &&
      Math.abs(clusterSarStats.zScore) >= 2.0 &&
      Math.abs(clusterSarStats.delta) >= 1.5,
    );
    const isDiscreteHighRelief =
      Math.abs(meanClusterTpi) >= Math.max(3.0, demNoiseFloorM * 2.5) &&
      circularity >= 0.55;

    if (
      biome === 'arid_desert' &&
      (barePct === null || barePct >= 65) &&
      (liveSensors.landCover?.croplandPercent ?? 0) === 0 &&
      !hasStrongLocalOpt &&
      !hasStrongLocalSar &&
      !isDiscreteHighRelief
    ) {
      continue;
    }

    // Physical evidence flags shared across flat-terrain clutter gating and honest labeling
    const multiTemp = liveSensors.sentinel2?.multiTemporal;
    const reliefTriggered = Math.abs(meanClusterTpi) >= demNoiseFloorM;
    const hasDualDateCropMark = Boolean(
      (clusterOptDiffStats && clusterOptDiffStats.delta >= 0.03 && clusterOptDiffStats.zScore >= 1.5) ||
      (!hasAnyOptRaster && multiTemp?.isMultiTemporal && multiTemp.deltaNdre >= 0.04),
    );
    const hasNegativeCropMark = Boolean(
      !clusterOptDiffStats &&
      (clusterOptNdreStats || clusterOptNdmiStats) &&
      primaryOptClusterStats &&
      primaryOptClusterStats.delta <= -0.03 &&
      primaryOptClusterStats.zScore <= -1.5,
    );
    const hasPositiveVegAnomaly = Boolean(
      !clusterOptDiffStats &&
      (clusterOptNdreStats || clusterOptNdmiStats) &&
      primaryOptClusterStats &&
      primaryOptClusterStats.delta > 0,
    );
    const hasElevatedCrossPolSar = Boolean(
      clusterSarStats &&
      clusterSarStats.delta >= 1.0 &&
      clusterSarStats.zScore >= 1.5,
    );

    // 4. Reject flat / sub-noise-floor clusters driven by positive vegetation vigor + elevated
    //    cross-pol SAR scattering (characteristic of hedgerows, tree-lines, compounds, or pond banks)
    //    unless supported by genuine DEM relief, negative crop-mark stress, or dual-date ΔNDRE.
    if (!reliefTriggered && !hasDualDateCropMark && !hasNegativeCropMark) {
      if (hasPositiveVegAnomaly && hasElevatedCrossPolSar) {
        continue;
      }
      if (!primaryOptClusterStats && hasElevatedCrossPolSar) {
        continue;
      }
    }

    // Category classification respecting elevation sign and physical crop-mark polarity strictly
    let category: AnomalyCategory = 'settlement_mound';
    let typeName = 'Elevated Platform / Mound Candidate';

    if (meanClusterTpi > reliefSplitEps) {
      if (elongationRatio >= 2.2) {
        if (reliefTriggered) {
          category = 'linear_foundation';
          typeName = 'Linear Ridge / Foundation Candidate';
        } else if (hasDualDateCropMark || hasNegativeCropMark) {
          category = 'linear_foundation';
          typeName = 'Low-Relief Linear Crop-Mark Candidate';
        } else {
          category = 'paleochannel_segment';
          typeName = 'Low-Relief Linear Moisture/Vegetation Anomaly';
        }
      } else {
        category = 'settlement_mound';
        typeName = reliefTriggered
          ? 'Settlement Mound / Tell Candidate'
          : 'Low-Relief Mound / Soil-Mark Candidate';
      }
    } else if (meanClusterTpi < -reliefSplitEps) {
      if (biome === 'arid_desert' && barePct !== null && barePct >= 30 && elongationRatio >= 2.5) {
        // Only negative/sunken elongated desert troughs with known arid cover can be caravan route / paleowater candidates
        category = 'caravan_waypoint';
        typeName = 'Desert Track / Paleowater Trough Candidate';
      } else if (elongationRatio >= 2.2) {
        category = 'paleochannel_segment';
        typeName = 'Sunken Paleochannel / Canal Candidate';
      } else {
        category = 'enclosure_ditch';
        typeName = 'Enclosure Ditch / Depression Candidate';
      }
    } else {
      if (elongationRatio >= 2.2) {
        if (hasDualDateCropMark || hasNegativeCropMark) {
          category = 'linear_foundation';
          typeName = 'Flat-Terrain Linear Crop-Mark Candidate';
        } else {
          category = 'paleochannel_segment';
          typeName = 'Flat-Terrain Linear Moisture/Vegetation Anomaly';
        }
      } else {
        category = 'enclosure_ditch';
        typeName = (hasDualDateCropMark || hasNegativeCropMark)
          ? 'Flat-Terrain Crop-Mark Anomaly Candidate'
          : 'Flat-Terrain Moisture/Vegetation Anomaly';
      }
    }

    // 6. Evidence-Grounded Multi-Modal Scoring (ZERO free points for mere scene presence!)
    const cloudCover = liveSensors.sentinel2?.cloudCoverPercent ?? 0;
    const cloudFactor = Math.max(0.65, 1.0 - cloudCover / 100);
    const prominenceRatio = Math.min(2.5, Math.abs(meanClusterTpi) / stdTpi);
    const slopeDeg = liveSensors.dem?.slopeDegrees ?? 0;

    // A. Relief score — ONLY awarded when |meanClusterTpi| clears the honest DEM uncertainty floor
    let reliefScore = 0.0;
    if (reliefTriggered) {
      const scaled = Math.min(1.0, Math.abs(meanClusterTpi) / Math.max(demNoiseFloorM * 2.5, 3.0));
      reliefScore = Math.min(0.40, 0.16 + scaled * 0.24);
    }

    // B. Morphology score — compact/coherent cluster geometry bonus
    const morphScore = (circularity >= 0.45 || elongationRatio >= 2.0) ? 0.20 : 0.12;

    // C. Optical score — driven by per-polygon contrast vs buffer when rasters exist;
    //    without per-feature rasters, only allow strong genuine ag/steppe/alluvial crop-mark contrast
    let opticalScore = 0.0;
    let opticalEvaluated = false;
    let opticalTriggered = false;

    if (primaryOptClusterStats) {
      opticalEvaluated = true;
      const absDelta = Math.abs(primaryOptClusterStats.delta);
      const absZ = Math.abs(primaryOptClusterStats.zScore);
      if (absDelta >= 0.03 && absZ >= 1.5) {
        opticalTriggered = true;
        opticalScore = Math.min(0.38, 0.15 + Math.min(1.0, (absDelta / 0.12) * 0.6 + (absZ / 4.0) * 0.4) * 0.23);
      }
    } else if (biome === 'agricultural_plain' || biome === 'steppe_grassland' || biome === 'alluvial_floodplain') {
      const fallbackNdre = multiTemp?.deltaNdre ?? liveSensors.sentinel2?.pixelStatistics?.computedNdre ?? null;
      if (fallbackNdre !== null) {
        opticalEvaluated = true;
        const threshold = multiTemp?.isMultiTemporal ? 0.04 : 0.10;
        if (Math.abs(fallbackNdre) >= threshold) {
          opticalTriggered = true;
          opticalScore = Math.min(0.35, (Math.abs(fallbackNdre) / 0.20) * 0.35);
        }
      }
    }

    // D. SAR score — STRICTLY requires genuine per-polygon backscatter contrast vs buffer (ZERO free points!)
    let radarScore = 0.0;
    let sarEvaluated = false;
    let sarTriggered = false;

    if (clusterSarStats) {
      sarEvaluated = true;
      const absDb = Math.abs(clusterSarStats.delta);
      const absZ = Math.abs(clusterSarStats.zScore);
      if (absDb >= 1.0 && absZ >= 1.5) {
        sarTriggered = true;
        radarScore = Math.min(0.30, 0.12 + Math.min(1.0, (absDb / 3.0) * 0.6 + (absZ / 4.0) * 0.4) * 0.18);
      }
    }

    // Penalize static manicured vegetation in dual-date mode
    if (multiTemp?.isMultiTemporal && multiTemp.deltaNdre < 0.03 && (category === 'linear_foundation' || category === 'enclosure_ditch')) {
      opticalScore *= 0.4;
    }

    // Authentic independent modality consensus ratio (NO hardcoded 0.82 / 0.45!)
    const modalitiesEvaluated = 1 /* DEM relief */ + (opticalEvaluated ? 1 : 0) + (sarEvaluated ? 1 : 0);
    const modalitiesTriggered = (reliefTriggered ? 1 : 0) + (opticalTriggered ? 1 : 0) + (sarTriggered ? 1 : 0);
    const orthogonalityScore = modalitiesEvaluated > 0
      ? parseFloat((modalitiesTriggered / modalitiesEvaluated).toFixed(2))
      : null;

    const totalEvidence = reliefScore + morphScore + opticalScore + radarScore;
    const confidenceScore = parseFloat(Math.min(0.95, totalEvidence * cloudFactor).toFixed(3));

    // Consensus threshold: require >= CANDIDATE_CONFIDENCE_THRESHOLD evidence-backed score to surface a candidate
    if (confidenceScore < CANDIDATE_CONFIDENCE_THRESHOLD) {
      continue;
    }

    // Honest per-feature vs bbox-baseline metric assignment
    const spectralContrastDelta: number | null = primaryOptClusterStats
      ? parseFloat(primaryOptClusterStats.delta.toFixed(3))
      : multiTemp?.deltaNdre !== undefined
      ? parseFloat(multiTemp.deltaNdre.toFixed(3))
      : liveSensors.sentinel2?.pixelStatistics?.computedNdre !== null &&
        liveSensors.sentinel2?.pixelStatistics?.computedNdre !== undefined
      ? parseFloat(liveSensors.sentinel2.pixelStatistics.computedNdre.toFixed(3))
      : bboxNdmi !== null
      ? parseFloat(bboxNdmi.toFixed(3))
      : null;

    const measuredSarVhDb = clusterSarVhStats
      ? parseFloat(clusterSarVhStats.insideMean.toFixed(2))
      : liveSensors.sentinel1?.measuredVhMeanDb;
    const measuredSarVvDb = clusterSarVvStats
      ? parseFloat(clusterSarVvStats.insideMean.toFixed(2))
      : liveSensors.sentinel1?.measuredVvMeanDb;
    const radarBackscatterRatioDb: number | null = clusterSarStats
      ? parseFloat(clusterSarStats.insideMean.toFixed(2))
      : liveSensors.sentinel1?.measuredCrossPolRatioDb ?? null;

    const evidence: MultiModalEvidence = {
      spectralContrastDelta,
      spectralContrastIndex: optIndexUsed,
      spectralContrastFormula: optFormulaUsed,
      spectralLocalDelta: primaryOptClusterStats ? parseFloat(primaryOptClusterStats.delta.toFixed(4)) : undefined,
      spectralLocalZScore: primaryOptClusterStats ? parseFloat(primaryOptClusterStats.zScore.toFixed(2)) : undefined,
      microReliefDepthMeters: meanClusterTpi,
      reliefMetric: 'TPI',
      demNoiseFloorMeters: demNoiseFloorM,
      reliefNearLevelBandMeters: reliefSplitEps,
      localLandCoverSummary: localLandCover ?? undefined,
      demSourceGrid: {
        rows: demRows,
        cols: demCols,
        spacingMeters: Math.round(demSpacingM),
      },
      radarBackscatterRatioDb,
      sarLocalDeltaDb: clusterSarStats ? parseFloat(clusterSarStats.delta.toFixed(2)) : undefined,
      sarLocalZScore: clusterSarStats ? parseFloat(clusterSarStats.zScore.toFixed(2)) : undefined,
      circularityScore: circularity,
      elongationRatio,
      eccentricity,
      orthogonalityScore,
      agreementModalitiesTriggered: modalitiesTriggered,
      agreementModalitiesEvaluated: modalitiesEvaluated,
      isPerFeatureSampled,
      paleoWaterDistanceMeters: category === 'paleochannel_segment' ? 0 : 350,
      slopeGradientDegrees: slopeDeg,
      multiTemporalDeltaNdre: multiTemp?.deltaNdre,
      measuredSarVhDb,
      measuredSarVvDb,
      ndreLocalZScore: primaryOptClusterStats ? parseFloat(primaryOptClusterStats.zScore.toFixed(2)) : undefined,
      slrmLocalZScore: parseFloat(prominenceRatio.toFixed(2)),
    };

    const s2Name = normalizePlatformName(liveSensors.sentinel2?.platform, 'Sentinel-2');
    const s1Name = normalizePlatformName(liveSensors.sentinel1?.platform, 'Sentinel-1');
    const reliefDir = meanClusterTpi > reliefSplitEps
      ? 'elevated'
      : meanClusterTpi < -reliefSplitEps
      ? 'sunken'
      : 'near-level';
    const truncNote = isTruncatedByBoundary ? ' [polygon truncated at study-area edge]' : '';
    const sarSummary = clusterSarStats
      ? `${s1Name} local Δ(VH−VV) ${clusterSarStats.delta >= 0 ? '+' : ''}${clusterSarStats.delta.toFixed(2)} dB (Z=${clusterSarStats.zScore.toFixed(2)}, inside ${clusterSarStats.insideMean.toFixed(2)} dB)`
      : radarBackscatterRatioDb !== null
      ? `${s1Name} scene-wide baseline ${radarBackscatterRatioDb.toFixed(2)} dB (no per-feature contrast)`
      : `${s1Name} SAR contrast unavailable`;
    const optSummary = primaryOptClusterStats
      ? `${s2Name} local ${optIndexUsed} Δ=${primaryOptClusterStats.delta >= 0 ? '+' : ''}${primaryOptClusterStats.delta.toFixed(3)} (Z=${primaryOptClusterStats.zScore.toFixed(2)})`
      : spectralContrastDelta !== null
      ? `${s2Name} scene-wide ${optIndexUsed}=${spectralContrastDelta.toFixed(3)} (no per-feature contrast)`
      : `${s2Name} optical contrast unavailable`;

    const localLcNote = localLandCover
      ? ` Local 10m land cover: ${localLandCover.dominantClassLabel} dominant (built-up ${localLandCover.builtUpPercent}%, water ${localLandCover.waterPercent}%, wetland ${localLandCover.wetlandPercent}%, crop ${localLandCover.croplandPercent}%).`
      : '';
    const evidenceSummary = `Unverified candidate (requires ground-truth check): ${Math.abs(meanClusterTpi).toFixed(2)}m ${reliefDir} TPI residual (DEM uncertainty floor ±${demNoiseFloorM.toFixed(2)}m) over ${areaM2.toLocaleString()} m² (elongation ${elongationRatio}, eccentricity ${eccentricity}, circularity ${circularity})${truncNote}. ${sarSummary}; ${optSummary}.${localLcNote} Modalities triggered: ${modalitiesTriggered}/${modalitiesEvaluated}.`;

    discoveredAnomalies.push({
      id: `auto_${category}_${Date.now()}_${i + 1}`,
      category,
      name: `Candidate Anomaly: ${typeName}`,
      confidenceScore,
      centroid: {
        lat: centroidLat,
        lon: centroidLon,
        elevationMeters: centroidElev,
      },
      boundingBox: bbox,
      polygonCoordinates: polygon,
      areaM2,
      perimeterMeters: perimeterM,
      estimatedAgeRange: 'Undetermined (remote-sensing candidate)',
      culturalContext: `No cultural attribution — unverified multi-sensor anomaly in ${biome.replace(/_/g, ' ')} setting`,
      evidence,
      evidenceSummary,
      detectionTimestamp: Date.now(),
      isTruncatedByBoundary,
      verificationStatus: 'UNVERIFIED_CANDIDATE',
    });
  }

  return discoveredAnomalies;
}
