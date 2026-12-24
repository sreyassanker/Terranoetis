import { describe, it, expect } from 'vitest';
import {
  globalArchaeologyEngine,
  calculateHaversineDistanceMeters,
} from '../../archaeology/archaeologyEngine';
import { inferBiomeFromCoordinates } from '../../archaeology/biomeInference';
import { PEER_REVIEWED_REFERENCE_SITES } from '../../archaeology/referenceSites';
import {
  runPeerReviewedValidationBenchmark,
  calculateBboxIoU,
  NEGATIVE_CONTROL_SITES,
} from '../../archaeology/validationBenchmark';

import {
  CANDIDATE_CONFIDENCE_THRESHOLD,
  extractAutonomousAnomalies,
} from '../../archaeology/autonomousDetection';
import {
  extractUtmZoneFromGeoKeys,
  sampleRasterAtLatLon,
  type WindowedRasterResult,
} from '../../archaeology/cogStreamer';
import {
  computeBandIndicesFromStats,
  doesBoundsCoverBbox,
  normalizePlatformName,
} from '../../archaeology/dataAcquisition';

describe('Space Archaeology & Validation Engine', () => {
  it('has 5 peer-reviewed reference sites with valid coordinates and citations', () => {
    expect(PEER_REVIEWED_REFERENCE_SITES.length).toBe(5);

    for (const site of PEER_REVIEWED_REFERENCE_SITES) {
      expect(site.id).toBeTruthy();
      expect(site.name).toBeTruthy();
      expect(site.referenceCoordinates.lat).toBeGreaterThanOrEqual(-90);
      expect(site.referenceCoordinates.lat).toBeLessThanOrEqual(90);
      expect(site.referenceCoordinates.lon).toBeGreaterThanOrEqual(-180);
      expect(site.referenceCoordinates.lon).toBeLessThanOrEqual(180);

      // Verify study area bounding box correctly contains the reference point
      expect(site.referenceBoundingBox.latMin).toBeLessThan(site.referenceBoundingBox.latMax);
      expect(site.referenceBoundingBox.lonMin).toBeLessThan(site.referenceBoundingBox.lonMax);
      expect(site.referenceCoordinates.lat).toBeGreaterThanOrEqual(site.referenceBoundingBox.latMin);
      expect(site.referenceCoordinates.lat).toBeLessThanOrEqual(site.referenceBoundingBox.latMax);
      expect(site.referenceCoordinates.lon).toBeGreaterThanOrEqual(site.referenceBoundingBox.lonMin);
      expect(site.referenceCoordinates.lon).toBeLessThanOrEqual(site.referenceBoundingBox.lonMax);

      // Verify scholarly citation
      expect(site.citation.authors).toBeTruthy();
      expect(site.citation.journal).toBeTruthy();
      expect(site.citation.volumeOrDoi).toBeTruthy();
      expect(site.documentedSurveyBounds.length).toBeGreaterThanOrEqual(4);
    }
  });

  it('calculates geodesic haversine distance accurately', () => {
    // Distance between London (51.5074, -0.1278) and Paris (48.8566, 2.3522) is ~343-344 km
    const dist = calculateHaversineDistanceMeters(51.5074, -0.1278, 48.8566, 2.3522);
    expect(dist).toBeGreaterThan(340000);
    expect(dist).toBeLessThan(346000);

    // Distance to self is 0
    expect(calculateHaversineDistanceMeters(30.0, 31.0, 30.0, 31.0)).toBe(0);
  });

  it('calculates spatial IoU correctly', () => {
    const boxA = { latMin: 10, latMax: 20, lonMin: 10, lonMax: 20 };
    const boxB = { latMin: 10, latMax: 20, lonMin: 10, lonMax: 20 };
    expect(calculateBboxIoU(boxA, boxB)).toBe(1.0);

    const boxC = { latMin: 30, latMax: 40, lonMin: 30, lonMax: 40 };
    expect(calculateBboxIoU(boxA, boxC)).toBe(0.0);
  });

  it('accurately infers biomes geographically across global coordinates', () => {
    // Eastfort, Kerala, India (8.48, 76.95) must NOT be arid desert
    expect(inferBiomeFromCoordinates(8.4829, 76.9516)).toBe('tropical_coastal');

    // Giza, Egypt (29.97, 31.13)
    expect(inferBiomeFromCoordinates(29.9744, 31.1378)).toBe('arid_desert');

    // Tanis Nile Delta (30.97, 31.88)
    expect(inferBiomeFromCoordinates(30.9767, 31.8803)).toBe('alluvial_floodplain');

    // Silchester, UK (51.35, -1.08)
    expect(inferBiomeFromCoordinates(51.3564, -1.0828)).toBe('agricultural_plain');

    // Upano Valley, Amazon (-2.13, -78.10)
    expect(inferBiomeFromCoordinates(-2.1317, -78.1053)).toBe('jungle_canopy');

    // Ubar, Rub al Khali (18.25, 53.64)
    expect(inferBiomeFromCoordinates(18.2550, 53.6489)).toBe('arid_desert');
  });

  it('never fabricates anomalies in arbitrary locations like Eastfort, Kerala', async () => {
    // Study area bounding box for Eastfort, Kerala as shown in user screenshot
    const eastfortBbox = {
      latMin: 8.4767,
      latMax: 8.4877,
      lonMin: 76.9415,
      lonMax: 76.9519,
    };

    const scan = await globalArchaeologyEngine.scanStudyArea(eastfortBbox);

    // Biome must be geographically inferred
    expect(scan.biome).toBe('tropical_coastal');

    // MUST NOT fabricate anomalies
    expect(scan.anomalies.length).toBe(0);
    expect(scan.status).toBe('NO_ANOMALY_DETECTED');
    expect(scan.highConfidenceCount).toBe(0);
    expect(scan.statusMessage).toContain('No archaeological anomalies detected');

    // Must have queried real live telemetry
    expect(scan.liveSensors).toBeDefined();
    if (scan.liveSensors.dem) {
      expect(scan.liveSensors.dem.dataset).toMatch(/Copernicus|GLO-30|SRTM/i);
      expect(scan.liveSensors.dem.meanElevationM).toBeGreaterThanOrEqual(0);
    }
  }, 45000);

  it('executes the full peer-reviewed validation benchmark using real satellite feeds and achieves verifiable accuracy', async () => {
    const report = await runPeerReviewedValidationBenchmark();

    expect(report.totalSitesEvaluated).toBe(5);
    expect(report.trueNegatives).toBeGreaterThanOrEqual(1);
    expect(report.falsePositives).toBe(0);
    expect(report.specificity).toBe(1.0);
    expect(report.benchmarkAccuracyPercentage).toBeGreaterThanOrEqual(50.0);
    expect(report.scientificIntegrityCheck.minimumAccuracyMet).toBe(true);
    expect(report.scientificIntegrityCheck.noSyntheticFallbacks).toBe(true);
    expect(report.scientificIntegrityCheck.groundTruthIndependent).toBe(true);
    expect(report.scientificIntegrityCheck.dataSources).toContain('Planetary Computer STAC');

    // Check each of the results individually for authentic evidence citations and coordinates
    for (const res of report.results) {
      expect(res.documentedCoordinates).toBeDefined();
      expect(res.evidenceCitation).toBeTruthy();
    }
  }, 240000);

  it('generates a real spatial evaluation grid derived directly from SRTM elevation without synthetic sine waves', async () => {
    const scan = await globalArchaeologyEngine.scanStudyArea({
      latMin: 29.9680,
      latMax: 29.9820,
      lonMin: 31.1300,
      lonMax: 31.1480,
    });

    expect(scan.spatialGrid).toBeDefined();
    // Dynamic physical resolution grid (~25m pixel spacing, >= 1,024 points)
    expect(scan.spatialGrid!.points.length).toBeGreaterThanOrEqual(1024);
    expect(scan.spatialGrid!.gridWidth).toBeGreaterThanOrEqual(32);
    expect(scan.spatialGrid!.gridHeight).toBeGreaterThanOrEqual(32);
    for (const pt of scan.spatialGrid!.points) {
      expect(Number.isFinite(pt.value)).toBe(true);
      expect(pt.value).toBeGreaterThanOrEqual(0.0);
      expect(pt.value).toBeLessThanOrEqual(1.0);
      expect(Number.isFinite(pt.confidence)).toBe(true);
      expect(pt.confidence).toBeGreaterThanOrEqual(0.1);
    }
    // Live DEM must have sampled real elevation points
    expect(scan.liveSensors.dem).toBeDefined();
    expect(scan.liveSensors.dem!.pointsSampled).toBeGreaterThanOrEqual(9);
    expect(scan.liveSensors.dem!.meanElevationM).toBeGreaterThanOrEqual(0);
  });

  it('autonomously detects uncataloged archaeological tell mound features with dynamic multi-modal confidence', () => {
    const gridCols = 32;
    const gridRows = 32;
    const studyArea = {
      latMin: 35.1000,
      latMax: 35.1200,
      lonMin: 42.1000,
      lonMax: 42.1200,
    };

    const gridPoints: any[] = [];
    for (let r = 0; r < gridRows; r++) {
      const lat = studyArea.latMin + (r / 31) * 0.02;
      for (let c = 0; c < gridCols; c++) {
        const lon = studyArea.lonMin + (c / 31) * 0.02;
        gridPoints.push({
          lat,
          lon,
          value: 0.1,
          confidence: 0.95,
          opticalDelta: 0.02,
          radarDb: -16.0,
          slopeDegrees: 1.5,
        });
      }
    }

    // 5x5 DEM grid with a pronounced 4.5m tell mound in center
    const demGrid = [
      120.0, 120.1, 120.0, 119.9, 120.0,
      120.1, 121.0, 122.5, 121.2, 120.1,
      120.0, 122.2, 124.5, 122.4, 120.0,
      119.9, 121.1, 122.6, 121.0, 119.9,
      120.0, 120.0, 120.1, 120.0, 120.0,
    ];

    const liveSensors: any = {
      dem: {
        dataset: 'SRTM GL1 30m',
        minElevationM: 119.9,
        maxElevationM: 124.5,
        meanElevationM: 120.8,
        elevationStdDevM: 1.1,
        slopeDegrees: 2.5,
        elevationGrid: demGrid,
        gridRows: 5,
        gridCols: 5,
      },
      sentinel2: {
        platform: 'Sentinel-2B',
        cloudCoverPercent: 2.0,
        pixelStatistics: {
          computedNdre: 0.18, // Significant crop mark contrast
        },
      },
      sentinel1: {
        platform: 'Sentinel-1A',
        polarizations: ['VV', 'VH'],
      },
      soil: {
        clayPercent: 42,
        sandPercent: 30,
      },
    };

    const discoveries = extractAutonomousAnomalies(
      studyArea,
      'steppe_grassland',
      gridPoints,
      gridCols,
      gridRows,
      liveSensors
    );

    expect(discoveries.length).toBeGreaterThanOrEqual(1);
    const tell = discoveries[0];
    expect(tell.name).toContain('Candidate Anomaly');
    expect(tell.verificationStatus).toBe('UNVERIFIED_CANDIDATE');
    expect(tell.confidenceScore).toBeGreaterThanOrEqual(0.72);
    expect(tell.confidenceScore).toBeLessThanOrEqual(0.95);
    expect(tell.areaM2).toBeGreaterThanOrEqual(500);
    expect(tell.polygonCoordinates.length).toBeGreaterThanOrEqual(4);
    expect(tell.evidence.microReliefDepthMeters).toBeGreaterThan(0.5);
    expect(tell.evidence.eccentricity).toBeGreaterThanOrEqual(0);
    expect(tell.evidence.eccentricity).toBeLessThan(1);
    expect(tell.evidence.elongationRatio).toBeGreaterThanOrEqual(1);
    expect(tell.centroid.lat).toBeCloseTo(35.11, 1);
    expect(tell.centroid.lon).toBeCloseTo(42.11, 1);
  });

  it('rejects bare-desert sand sheets with ±0.2–0.4m undulating relief and scene-wide SAR -7.66 dB (Al-Khurayiyah negative control)', () => {
    const gridCols = 32;
    const gridRows = 32;
    const studyArea = {
      latMin: 23.8555,
      latMax: 23.8719,
      lonMin: 45.7045,
      lonMax: 45.7229,
    };

    const gridPoints: any[] = [];
    for (let r = 0; r < gridRows; r++) {
      const lat = studyArea.latMin + (r / (gridRows - 1)) * (studyArea.latMax - studyArea.latMin);
      for (let c = 0; c < gridCols; c++) {
        const lon = studyArea.lonMin + (c / (gridCols - 1)) * (studyArea.lonMax - studyArea.lonMin);
        gridPoints.push({
          lat,
          lon,
          value: 0.1,
          confidence: 0.98,
          opticalDelta: -0.07,
          radarDb: -7.7,
          slopeDegrees: 0.8,
        });
      }
    }

    // 9x9 SRTM-like integer-meter gentle desert slope/ripples (~0.2–0.4m local residuals)
    const demGrid: number[] = [];
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        demGrid.push(661 - Math.floor(c / 2) + ((r + c) % 3 === 0 ? 1 : 0));
      }
    }

    const liveSensors: any = {
      dem: {
        dataset: 'SRTM 30m 10×10 API Sample (Open-Meteo — 1m integer)',
        minElevationM: 657,
        maxElevationM: 662,
        meanElevationM: 659.2,
        elevationStdDevM: 1.4,
        slopeDegrees: 0.8,
        elevationGrid: demGrid,
        gridRows: 9,
        gridCols: 9,
        verticalUncertaintyM: 2.5,
        isNativeResolution: false,
      },
      sentinel2: {
        platform: 'Sentinel-2B',
        cloudCoverPercent: 0.0,
        pixelStatistics: {
          computedNdre: -0.01,
          computedNdmi: -0.07,
        },
      },
      sentinel1: {
        platform: 'Sentinel-1C',
        polarizations: ['VV', 'VH'],
        measuredVhMeanDb: -25.49,
        measuredVvMeanDb: -17.83,
        measuredCrossPolRatioDb: -7.66,
      },
      landCover: {
        dataset: 'ESA WorldCover 10m Global v200',
        builtUpPercent: 0,
        croplandPercent: 0,
        treeCoverPercent: 0,
        grasslandPercent: 0,
        waterPercent: 0,
        barePercent: 100,
        dominantClassCode: 60,
        dominantClassLabel: 'Bare / sparse vegetation',
        isUrbanFabric: false,
      },
    };

    const discoveries = extractAutonomousAnomalies(
      studyArea,
      'arid_desert',
      gridPoints,
      gridCols,
      gridRows,
      liveSensors,
    );

    expect(discoveries.length).toBe(0);
  });

  it('never classifies elevated desert ridges as sunken caravan_waypoint troughs and reports authentic modality agreement', () => {
    const gridCols = 32;
    const gridRows = 32;
    const studyArea = {
      latMin: 23.8555,
      latMax: 23.8719,
      lonMin: 45.7045,
      lonMax: 45.7229,
    };

    const gridPoints: any[] = [];
    for (let r = 0; r < gridRows; r++) {
      const lat = studyArea.latMin + (r / (gridRows - 1)) * (studyArea.latMax - studyArea.latMin);
      for (let c = 0; c < gridCols; c++) {
        const lon = studyArea.lonMin + (c / (gridCols - 1)) * (studyArea.lonMax - studyArea.lonMin);
        gridPoints.push({
          lat,
          lon,
          value: 0.1,
          confidence: 0.98,
          opticalDelta: 0.0,
          radarDb: -7.7,
          slopeDegrees: 1.5,
        });
      }
    }

    // Elevated narrow E-W ridge (+5m) in a desert grid with bare < 65%
    const demGrid: number[] = [];
    for (let r = 0; r < 9; r++) {
      for (let c = 0; c < 9; c++) {
        demGrid.push(r === 4 && c >= 2 && c <= 6 ? 665 : 660);
      }
    }

    const liveSensors: any = {
      dem: {
        dataset: 'Copernicus DEM GLO-30 (30m Floating-Point COG)',
        minElevationM: 660,
        maxElevationM: 665,
        meanElevationM: 660.3,
        elevationStdDevM: 1.2,
        slopeDegrees: 2.0,
        elevationGrid: demGrid,
        gridRows: 9,
        gridCols: 9,
        verticalUncertaintyM: 2.0,
        isNativeResolution: true,
      },
      sentinel1: {
        platform: 'Sentinel-1C',
        polarizations: ['VV', 'VH'],
        measuredVhMeanDb: -25.49,
        measuredVvMeanDb: -17.83,
        measuredCrossPolRatioDb: -7.66,
      },
      landCover: {
        dataset: 'ESA WorldCover 10m Global v200',
        builtUpPercent: 0,
        croplandPercent: 10,
        treeCoverPercent: 0,
        grasslandPercent: 30,
        waterPercent: 0,
        barePercent: 60,
        dominantClassCode: 60,
        dominantClassLabel: 'Bare / sparse vegetation',
        isUrbanFabric: false,
      },
    };

    const discoveries = extractAutonomousAnomalies(
      studyArea,
      'arid_desert',
      gridPoints,
      gridCols,
      gridRows,
      liveSensors,
    );

    // Without per-feature SAR/optical rasters, desert relief alone cannot clear 0.72 with free SAR points
    expect(discoveries.every(d => d.category !== 'caravan_waypoint')).toBe(true);
    expect(discoveries.every(d => d.evidence.isPerFeatureSampled === false)).toBe(true);
  });

  it('accurately catalogs documented standing monuments (Taj Mahal) in Tier 1 Cadastral Heritage while suppressing false subterranean flags', async () => {
    const tajBbox = {
      latMin: 27.165,
      latMax: 27.178,
      lonMin: 78.038,
      lonMax: 78.055,
    };

    const scan = await globalArchaeologyEngine.scanStudyArea(tajBbox);

    // Tier 1: Cadastral standing heritage cataloging
    expect(scan.status).toBe('STANDING_HERITAGE_VERIFIED');
    expect(scan.cadastralHeritage).toBeDefined();
    expect(scan.cadastralHeritage!.length).toBeGreaterThanOrEqual(1);
    expect(scan.cadastralHeritage![0].name).toContain('Taj Mahal');
    expect(scan.cadastralHeritage![0].isAboveGroundStanding).toBe(true);
    expect(scan.statusMessage).toContain('Taj Mahal');

    // Tier 2: Subterranean prospection on surrounding floodplain MUST NOT declare false positive subterranean discoveries
    expect(scan.anomalies.length).toBe(0);
    expect(scan.highConfidenceCount).toBe(0);

    // Landcover should detect urban fabric
    if (scan.liveSensors.landCover) {
      expect(scan.liveSensors.landCover.isUrbanFabric).toBe(true);
      expect(scan.liveSensors.landCover.builtUpPercent).toBeGreaterThanOrEqual(20);
    }
  }, 45000);

  it('executes dual-date multi-temporal differential prospection (summer vs spring) with contrast amplification', async () => {
    const silchesterBbox = {
      lonMin: -1.105,
      latMin: 51.350,
      lonMax: -1.075,
      latMax: 51.365,
    };

    const scan = await globalArchaeologyEngine.scanStudyArea(silchesterBbox, 'agricultural_plain', {
      seasonWindow: 'multi_temporal_diff',
    });

    expect(scan.status).toBe('ANOMALY_CANDIDATE');
    expect(scan.anomalies.length).toBeGreaterThanOrEqual(1);

    const s2 = scan.liveSensors.sentinel2;
    expect(s2).toBeDefined();
    expect(s2?.multiTemporal).toBeDefined();
    if (s2?.multiTemporal) {
      expect(s2.multiTemporal.isMultiTemporal).toBe(true);
      expect(s2.multiTemporal.stressDate).toBeTruthy();
      expect(s2.multiTemporal.baselineDate).toBeTruthy();
      expect(s2.multiTemporal.daysSeparation).toBeGreaterThanOrEqual(30);
      expect(s2.multiTemporal.deltaNdre).toBeGreaterThan(0.01);
      expect(s2.multiTemporal.contrastAmplificationRatio).toBeGreaterThanOrEqual(1.0);
    }
  }, 60000);

  it('normalizes platform identifiers, extracts UTM zones from GeoKeys, and samples windowed rasters safely', () => {
    expect(normalizePlatformName('sentinel-1c', 'Sentinel-1')).toBe('Sentinel-1C');
    expect(normalizePlatformName('sentinel-2b', 'Sentinel-2')).toBe('Sentinel-2B');
    expect(normalizePlatformName('LANDSAT_8', 'Landsat')).toBe('Landsat-8');
    expect(normalizePlatformName(undefined, 'Fallback')).toBe('Fallback');

    expect(extractUtmZoneFromGeoKeys({ ProjectedCSTypeGeoKey: 32630 })).toBe(30);
    expect(extractUtmZoneFromGeoKeys({ ProjectedCSTypeGeoKey: 32717 })).toBe(17);
    expect(extractUtmZoneFromGeoKeys({ GeographicTypeGeoKey: 4326 })).toBeUndefined();
    expect(extractUtmZoneFromGeoKeys(null)).toBeUndefined();

    const geoRaster: WindowedRasterResult = {
      data: new Float32Array([10, -9999, 25, Number.NaN]),
      width: 2,
      height: 2,
      pixelSpacingM: 30,
      crsType: 'geographic',
      minX: 10.0,
      maxY: 20.0,
      resX: 1.0,
      resY: 1.0,
      nodataValue: -9999,
    };
    expect(sampleRasterAtLatLon(geoRaster, 19.5, 10.5)).toBe(10);
    expect(sampleRasterAtLatLon(geoRaster, 19.5, 11.5)).toBeNull(); // nodata
    expect(sampleRasterAtLatLon(geoRaster, 18.5, 10.5)).toBe(25);
    expect(sampleRasterAtLatLon(geoRaster, 18.5, 11.5)).toBeNull(); // NaN
    expect(sampleRasterAtLatLon(geoRaster, 25.0, 10.5)).toBeNull(); // out of bounds
  });

  it('computes TiTiler band indices consistently using B8A, ignores masked B04=0 valid_pixels, and checks DEM coverage', () => {
    const stats = computeBandIndicesFromStats({
      B04_b1: { valid_pixels: 0 },
      B05_b1: { mean: 1000, std: 50, valid_pixels: 400 },
      B08_b1: { mean: 2000, std: 80, valid_pixels: 400 },
      B8A_b1: { mean: 3000, std: 90, valid_pixels: 400 },
      B11_b1: { mean: 1000, std: 40, valid_pixels: 400 },
    });
    expect(stats).not.toBeNull();
    expect(stats!.validPixels).toBe(400);
    expect(stats!.ndreFormula).toBe('B8A-B05');
    expect(stats!.computedNdre).toBeCloseTo((3000 - 1000) / (3000 + 1000), 6);
    // NDMI matches per-pixel COG sampling (prefers B8A over B08)
    expect(stats!.computedNdmi).toBeCloseTo((3000 - 1000) / (3000 + 1000), 6);
    expect(stats!.computedNdvi).toBeNull();

    const fallbackStats = computeBandIndicesFromStats({
      B05_b1: { mean: 1000, valid_pixels: 100 },
      B08_b1: { mean: 2000, valid_pixels: 100 },
    });
    expect(fallbackStats!.ndreFormula).toBe('B08-B05');
    expect(fallbackStats!.computedNdre).toBeCloseTo(1 / 3, 6);

    expect(computeBandIndicesFromStats({ B04_b1: { valid_pixels: 0 } })).toBeNull();

    const bbox = { latMin: 29.9, latMax: 30.1, lonMin: 31.1, lonMax: 31.2 };
    expect(doesBoundsCoverBbox({ latMin: 29.89, latMax: 30.11, lonMin: 31.09, lonMax: 31.21 }, bbox)).toBe(true);
    // Partial tile ending at 30.0° must NOT be stretched across 29.9°–30.1°
    expect(doesBoundsCoverBbox({ latMin: 29.9, latMax: 30.0, lonMin: 31.1, lonMax: 31.2 }, bbox)).toBe(false);
  });

  it('samples per-polygon COG rasters on flat terrain without splitting at TPI=0, ignores uncalibrated GRD, and rejects malformed DEM grids', () => {
    expect(CANDIDATE_CONFIDENCE_THRESHOLD).toBe(0.72);

    const gridCols = 32;
    const gridRows = 32;
    const studyArea = {
      latMin: 51.350,
      latMax: 51.360,
      lonMin: -1.090,
      lonMax: -1.075,
    };
    const gridPoints: any[] = [];
    for (let r = 0; r < gridRows; r++) {
      const lat = studyArea.latMin + (r / (gridRows - 1)) * (studyArea.latMax - studyArea.latMin);
      for (let c = 0; c < gridCols; c++) {
        const lon = studyArea.lonMin + (c / (gridCols - 1)) * (studyArea.lonMax - studyArea.lonMin);
        gridPoints.push({
          lat,
          lon,
          value: 0.1,
          confidence: 0.98,
          opticalDelta: null,
          radarDb: null,
          slopeDegrees: 0.2,
        });
      }
    }

    // Build 32x32 geographic rasters with a coherent central flat-terrain anomaly patch
    const resY = (studyArea.latMax - studyArea.latMin) / gridRows;
    const resX = (studyArea.lonMax - studyArea.lonMin) / gridCols;
    const b05 = new Float32Array(gridCols * gridRows);
    const b8a = new Float32Array(gridCols * gridRows);
    const vh = new Float32Array(gridCols * gridRows);
    const vv = new Float32Array(gridCols * gridRows);
    for (let r = 0; r < gridRows; r++) {
      for (let c = 0; c < gridCols; c++) {
        const idx = r * gridCols + c;
        const inPatch = r >= 13 && r <= 18 && c >= 13 && c <= 18;
        b05[idx] = inPatch ? 1800 : 1200;
        b8a[idx] = inPatch ? 2200 : 2800; // Strong NDRE dip inside patch
        vh[idx] = inPatch ? 0.12 : 0.02;   // Strong cross-pol jump inside patch
        vv[idx] = 0.20;
      }
    }
    const makeGeo = (data: Float32Array): WindowedRasterResult => ({
      data,
      width: gridCols,
      height: gridRows,
      pixelSpacingM: 30,
      crsType: 'geographic',
      minX: studyArea.lonMin,
      maxY: studyArea.latMax,
      resX,
      resY,
    });

    const flatDem = new Array(25).fill(100);
    const baseSensors: any = {
      dem: {
        dataset: 'Copernicus DEM GLO-30 (30m Floating-Point COG)',
        minElevationM: 100,
        maxElevationM: 100,
        meanElevationM: 100,
        elevationStdDevM: 0,
        slopeDegrees: 0.2,
        elevationGrid: flatDem,
        gridRows: 5,
        gridCols: 5,
        verticalUncertaintyM: 2.0,
        isNativeResolution: true,
      },
      sentinel2: { platform: 'Sentinel-2B', cloudCoverPercent: 1.0 },
      sentinel1: {
        platform: 'Sentinel-1A',
        polarizations: ['VV', 'VH'],
        collection: 'sentinel-1-rtc',
        isCalibratedRtc: true,
      },
    };

    const discoveries = extractAutonomousAnomalies(
      studyArea,
      'agricultural_plain',
      gridPoints,
      gridCols,
      gridRows,
      baseSensors,
      undefined,
      {
        s2B05: makeGeo(b05),
        s2B8a: makeGeo(b8a),
        s2B8aIsFallbackB08: false,
        s1Vh: makeGeo(vh),
        s1Vv: makeGeo(vv),
      },
    );
    expect(discoveries.length).toBeGreaterThanOrEqual(1);
    const feat = discoveries[0];
    expect(feat.evidence.isPerFeatureSampled).toBe(true);
    expect(feat.evidence.spectralContrastFormula).toBe('B8A-B05');
    expect(feat.evidence.spectralLocalDelta).toBeLessThan(-0.1);
    expect(feat.evidence.sarLocalDeltaDb).toBeGreaterThan(3.0);
    expect(feat.evidence.agreementModalitiesTriggered).toBe(2);
    expect(feat.evidence.agreementModalitiesEvaluated).toBe(3);
    expect(feat.evidence.orthogonalityScore).toBeCloseTo(0.67, 2);
    expect(feat.evidenceSummary).toContain('near-level');

    // Uncalibrated GRD must NOT convert DN values via 10*log10 into SAR power scores
    const grdDiscoveries = extractAutonomousAnomalies(
      studyArea,
      'agricultural_plain',
      gridPoints,
      gridCols,
      gridRows,
      {
        ...baseSensors,
        sentinel1: {
          ...baseSensors.sentinel1,
          collection: 'sentinel-1-grd',
          isCalibratedRtc: false,
        },
      },
      undefined,
      {
        s2B05: makeGeo(b05),
        s2B8a: makeGeo(b8a),
        s1Vh: makeGeo(vh),
        s1Vv: makeGeo(vv),
      },
    );
    expect(grdDiscoveries.length).toBe(0);

    // Mismatched DEM grid dimensions must return [] cleanly instead of producing NaNs
    const badDem = extractAutonomousAnomalies(
      studyArea,
      'agricultural_plain',
      gridPoints,
      gridCols,
      gridRows,
      {
        ...baseSensors,
        dem: { ...baseSensors.dem, gridRows: 10, gridCols: 10 },
      },
    );
    expect(badDem).toEqual([]);
  });

  it('rejects arid desert clusters conservatively when ESA WorldCover is unavailable (null)', () => {
    const gridCols = 32;
    const gridRows = 32;
    const studyArea = {
      latMin: 23.8555,
      latMax: 23.8719,
      lonMin: 45.7045,
      lonMax: 45.7229,
    };
    const gridPoints: any[] = [];
    for (let r = 0; r < gridRows; r++) {
      const lat = studyArea.latMin + (r / (gridRows - 1)) * (studyArea.latMax - studyArea.latMin);
      for (let c = 0; c < gridCols; c++) {
        const lon = studyArea.lonMin + (c / (gridCols - 1)) * (studyArea.lonMax - studyArea.lonMin);
        gridPoints.push({
          lat,
          lon,
          value: 0.1,
          confidence: 0.98,
          opticalDelta: null,
          radarDb: null,
          slopeDegrees: 1.0,
        });
      }
    }
    const demGrid: number[] = new Array(81).fill(660);
    // Low undulating ridge (~2m) without local optical/SAR contrast
    demGrid[4 * 9 + 3] = 662;
    demGrid[4 * 9 + 4] = 662;
    demGrid[4 * 9 + 5] = 662;

    const discoveries = extractAutonomousAnomalies(
      studyArea,
      'arid_desert',
      gridPoints,
      gridCols,
      gridRows,
      {
        dem: {
          dataset: 'Copernicus DEM GLO-30 (30m Floating-Point COG)',
          minElevationM: 660,
          maxElevationM: 662,
          meanElevationM: 660.1,
          elevationStdDevM: 0.4,
          slopeDegrees: 1.0,
          pointsSampled: 81,
          elevationGrid: demGrid,
          gridRows: 9,
          gridCols: 9,
          verticalUncertaintyM: 2.0,
          isNativeResolution: true,
        },
        sentinel2: null,
        sentinel1: null,
        landCover: null,
      },
    );
    expect(discoveries).toEqual([]);
  });

  it('has 7 diverse verified negative control sites within <= 25 km² and zero expected anomalies', () => {
    expect(NEGATIVE_CONTROL_SITES.length).toBeGreaterThanOrEqual(6);
    expect(NEGATIVE_CONTROL_SITES.length).toBe(7);

    const ids = new Set(NEGATIVE_CONTROL_SITES.map(s => s.id));
    expect(ids.has('eastfort_negative_control')).toBe(true);
    expect(ids.has('al_khurayiyah_desert_negative_control')).toBe(true);
    expect(ids.has('thurana_hamlet_pond_negative_control')).toBe(true);
    expect(ids.has('rub_al_khali_megadunes_negative_control')).toBe(true);
    expect(ids.has('crater_lake_open_water_negative_control')).toBe(true);
    expect(ids.has('reserva_ducke_forest_negative_control')).toBe(true);
    expect(ids.has('aletsch_alpine_glacier_negative_control')).toBe(true);

    for (const site of NEGATIVE_CONTROL_SITES) {
      const b = site.referenceBoundingBox;
      expect(b.latMin).toBeLessThan(b.latMax);
      expect(b.lonMin).toBeLessThan(b.lonMax);
      expect(site.referenceCoordinates.lat).toBeGreaterThanOrEqual(b.latMin);
      expect(site.referenceCoordinates.lat).toBeLessThanOrEqual(b.latMax);
      expect(site.referenceCoordinates.lon).toBeGreaterThanOrEqual(b.lonMin);
      expect(site.referenceCoordinates.lon).toBeLessThanOrEqual(b.lonMax);

      const latKm = (b.latMax - b.latMin) * 111.32;
      const lonKm = (b.lonMax - b.lonMin) * 111.32 * Math.cos(((b.latMin + b.latMax) / 2) * (Math.PI / 180));
      const areaKm2 = latKm * lonKm;
      expect(areaKm2).toBeGreaterThan(0.5);
      expect(areaKm2).toBeLessThanOrEqual(25);

      expect(site.expectedAnomalyCount).toBe(0);
      expect(site.citation.authors).toBeTruthy();
      expect(site.citation.journal).toBeTruthy();
      expect(site.citation.volumeOrDoi).toBeTruthy();
      expect(site.controlRationale).toBeTruthy();
    }
  });

  it('rejects a localized hamlet/pond patch inside a 95% cropland scene via per-polygon ESA WorldCover masking', () => {
    const studyArea = {
      latMin: 29.140,
      latMax: 29.156,
      lonMin: 76.120,
      lonMax: 76.138,
    };
    const gridCols = 64;
    const gridRows = 64;
    const gridPoints: any[] = [];
    for (let r = 0; r < gridRows; r++) {
      const lat = studyArea.latMin + (r / (gridRows - 1)) * (studyArea.latMax - studyArea.latMin);
      for (let c = 0; c < gridCols; c++) {
        const lon = studyArea.lonMin + (c / (gridCols - 1)) * (studyArea.lonMax - studyArea.lonMin);
        gridPoints.push({
          lat,
          lon,
          value: 0.1,
          confidence: 0.98,
          opticalDelta: null,
          radarDb: null,
          slopeDegrees: 0.2,
        });
      }
    }

    const resY = (studyArea.latMax - studyArea.latMin) / gridRows;
    const resX = (studyArea.lonMax - studyArea.lonMin) / gridCols;
    const makeGeo = (data: Float32Array, nodataValue?: number): WindowedRasterResult => ({
      data,
      width: gridCols,
      height: gridRows,
      pixelSpacingM: 28,
      crsType: 'geographic',
      minX: studyArea.lonMin,
      maxY: studyArea.latMax,
      resX,
      resY,
      nodataValue,
    });

    // Small elongated flat-terrain patch near the center (~3,142 m² polygon footprint, comparable to 2,339 m² hamlet)
    // Negative NDRE + elevated SAR cross-pol with tiny deterministic background texture so Z-scores are realistic.
    const inPatch = (r: number, c: number) => r >= 30 && r <= 31 && c >= 28 && c <= 32;
    const b05 = new Float32Array(gridCols * gridRows);
    const b8a = new Float32Array(gridCols * gridRows);
    const vh = new Float32Array(gridCols * gridRows);
    const vv = new Float32Array(gridCols * gridRows);
    for (let r = 0; r < gridRows; r++) {
      for (let c = 0; c < gridCols; c++) {
        const idx = r * gridCols + c;
        const hit = inPatch(r, c);
        const ripple = ((r * 7 + c * 13) % 5) - 2; // Deterministic -2..+2 sensor noise
        b05[idx] = (hit ? 1850 : 1200) - ripple * 30;
        b8a[idx] = (hit ? 2150 : 2800) + ripple * 40; // Negative NDRE crop-mark stress inside patch
        vh[idx] = (hit ? 0.11 : 0.02) * (1 + ripple * 0.04); // Elevated cross-pol scattering inside patch
        vv[idx] = 0.20;
      }
    }

    // Scene-wide WorldCover summary mimicking Thurana screenshot: 95% cropland, 3.5% built-up, 0% water
    const thuranaSensors: any = {
      dem: {
        dataset: 'SRTM 30m 10×10 API Sample',
        minElevationM: 219,
        maxElevationM: 219,
        meanElevationM: 219,
        elevationStdDevM: 0,
        slopeDegrees: 0.2,
        pointsSampled: 100,
        elevationGrid: new Array(100).fill(219),
        gridRows: 10,
        gridCols: 10,
        verticalUncertaintyM: 2.5,
        isNativeResolution: false,
      },
      sentinel2: { platform: 'Sentinel-2C', cloudCoverPercent: 2.0 },
      sentinel1: {
        platform: 'Sentinel-1A',
        polarizations: ['VV', 'VH'],
        collection: 'sentinel-1-rtc',
        isCalibratedRtc: true,
      },
      landCover: {
        dataset: 'ESA WorldCover 10m Global v200',
        builtUpPercent: 3.5,
        croplandPercent: 95.0,
        treeCoverPercent: 1.5,
        grasslandPercent: 0,
        waterPercent: 0,
        barePercent: 0,
        wetlandPercent: 0,
        dominantClassCode: 40,
        dominantClassLabel: 'Cropland',
        isUrbanFabric: false,
      },
    };

    const baseRasters = {
      s2B05: makeGeo(b05),
      s2B8a: makeGeo(b8a),
      s2B8aIsFallbackB08: false,
      s1Vh: makeGeo(vh),
      s1Vv: makeGeo(vv),
    };

    // Baseline check (without worldCoverMap): patch IS detected (proves test is non-vacuous)
    const unmasked = extractAutonomousAnomalies(
      studyArea,
      'alluvial_floodplain',
      gridPoints,
      gridCols,
      gridRows,
      thuranaSensors,
      undefined,
      baseRasters,
    );
    expect(unmasked.length).toBeGreaterThanOrEqual(1);
    expect(unmasked[0].areaM2).toBeGreaterThanOrEqual(1500);
    expect(unmasked[0].areaM2).toBeLessThanOrEqual(6000);
    expect(unmasked[0].evidence.localLandCoverSummary).toBeUndefined();
    expect(Math.abs(unmasked[0].evidence.sarLocalZScore!)).toBeLessThan(100);
    expect(Math.abs(unmasked[0].evidence.spectralLocalZScore!)).toBeLessThan(100);

    // Build 200x200 (~9m pixel) geographic uint8-like ESA WorldCover raster (>= 95% cropland)
    const makeWcMap = (
      fillPatchClass: (r: number, c: number, k: number) => number,
      expandDeg: number = 0,
    ): WindowedRasterResult => {
      const wcW = 200;
      const wcH = 200;
      const wcData = new Float32Array(wcW * wcH).fill(40); // Cropland baseline
      const wcResX = (studyArea.lonMax - studyArea.lonMin) / wcW;
      const wcResY = (studyArea.latMax - studyArea.latMin) / wcH;
      const b = unmasked[0].boundingBox;
      let patchCounter = 0;
      for (let r = 0; r < wcH; r++) {
        const lat = studyArea.latMax - (r + 0.5) * wcResY;
        for (let c = 0; c < wcW; c++) {
          const lon = studyArea.lonMin + (c + 0.5) * wcResX;
          if (
            lat >= b.latMin - expandDeg &&
            lat <= b.latMax + expandDeg &&
            lon >= b.lonMin - expandDeg &&
            lon <= b.lonMax + expandDeg
          ) {
            wcData[r * wcW + c] = fillPatchClass(r, c, patchCounter++);
          }
        }
      }
      return {
        data: wcData,
        width: wcW,
        height: wcH,
        pixelSpacingM: 9,
        crsType: 'geographic',
        minX: studyArea.lonMin,
        maxY: studyArea.latMax,
        resX: wcResX,
        resY: wcResY,
        nodataValue: 0,
      };
    };

    // Case A: local Built-up (50) >= 15% inside hamlet patch (rest cropland 40)
    const builtUpMasked = extractAutonomousAnomalies(
      studyArea, 'alluvial_floodplain', gridPoints, gridCols, gridRows, thuranaSensors, undefined,
      { ...baseRasters, worldCoverMap: makeWcMap((_r, _c, k) => (k % 2 === 0 ? 50 : 40)) },
    );
    expect(builtUpMasked).toEqual([]);

    // Case B: local Permanent Water (80) >= 15% inside pond patch (incl. ~15m collar dilution)
    const waterMasked = extractAutonomousAnomalies(
      studyArea, 'alluvial_floodplain', gridPoints, gridCols, gridRows, thuranaSensors, undefined,
      { ...baseRasters, worldCoverMap: makeWcMap((_r, _c, k) => (k % 2 === 0 ? 80 : 40), 0.00008) },
    );
    expect(waterMasked).toEqual([]);

    // Case C: combined Built-up (50) + Water (80) >= 20% inside hamlet+pond patch (each <15% alone isn't required; half-and-half hits >=20%)
    const combinedMasked = extractAutonomousAnomalies(
      studyArea, 'alluvial_floodplain', gridPoints, gridCols, gridRows, thuranaSensors, undefined,
      {
        ...baseRasters,
        worldCoverMap: makeWcMap((_r, _c, k) => {
          const mod = k % 4;
          if (mod === 0) return 50;
          if (mod === 1) return 80;
          return 40;
        }, 0.00008),
      },
    );
    expect(combinedMasked).toEqual([]);

    // Case D: local Wetland (90) >= 25%
    const wetlandMasked = extractAutonomousAnomalies(
      studyArea, 'alluvial_floodplain', gridPoints, gridCols, gridRows, thuranaSensors, undefined,
      { ...baseRasters, worldCoverMap: makeWcMap((_r, _c, k) => (k % 2 === 0 ? 90 : 40), 0.0001) },
    );
    expect(wetlandMasked).toEqual([]);

    // Case E: scene-level flat open water (>= 50% global water) must also reject flat clusters
    const flatOpenWater = extractAutonomousAnomalies(
      studyArea,
      'alluvial_floodplain',
      gridPoints,
      gridCols,
      gridRows,
      {
        ...thuranaSensors,
        landCover: { ...thuranaSensors.landCover, waterPercent: 100, croplandPercent: 0, builtUpPercent: 0, dominantClassCode: 80, dominantClassLabel: 'Permanent water bodies' },
      },
      undefined,
      baseRasters,
    );
    expect(flatOpenWater).toEqual([]);
  });

  it('rejects flat-terrain elongated positive-NDRE + high SAR cross-pol clusters and populates honest evidence fields on valid crop-marks', () => {
    const studyArea = {
      latMin: 29.140,
      latMax: 29.156,
      lonMin: 76.120,
      lonMax: 76.138,
    };
    const gridCols = 48;
    const gridRows = 48;
    const gridPoints: any[] = [];
    for (let r = 0; r < gridRows; r++) {
      const lat = studyArea.latMin + (r / (gridRows - 1)) * (studyArea.latMax - studyArea.latMin);
      for (let c = 0; c < gridCols; c++) {
        const lon = studyArea.lonMin + (c / (gridCols - 1)) * (studyArea.lonMax - studyArea.lonMin);
        gridPoints.push({
          lat,
          lon,
          value: 0.1,
          confidence: 0.98,
          opticalDelta: null,
          radarDb: null,
          slopeDegrees: 0.1,
        });
      }
    }

    const resY = (studyArea.latMax - studyArea.latMin) / gridRows;
    const resX = (studyArea.lonMax - studyArea.lonMin) / gridCols;
    const makeGeo = (data: Float32Array, nodataValue?: number): WindowedRasterResult => ({
      data,
      width: gridCols,
      height: gridRows,
      pixelSpacingM: 37,
      crsType: 'geographic',
      minX: studyArea.lonMin,
      maxY: studyArea.latMax,
      resX,
      resY,
      nodataValue,
    });

    // Elongated 3x9 flat-terrain strip (has strictly interior cells and PCA elongation >= 2.2)
    const inStrip = (r: number, c: number) => r >= 22 && r <= 24 && c >= 19 && c <= 27;

    const sensors: any = {
      dem: {
        dataset: 'SRTM 30m 10×10 API Sample',
        minElevationM: 219,
        maxElevationM: 219,
        meanElevationM: 219,
        elevationStdDevM: 0,
        slopeDegrees: 0.1,
        pointsSampled: 100,
        elevationGrid: new Array(100).fill(219),
        gridRows: 10,
        gridCols: 10,
        verticalUncertaintyM: 2.5, // demNoiseFloorM = 1.25, reliefNearLevelBandMeters = 0.3125
        isNativeResolution: false,
      },
      sentinel2: { platform: 'Sentinel-2C', cloudCoverPercent: 1.5 },
      sentinel1: {
        platform: 'Sentinel-1A',
        polarizations: ['VV', 'VH'],
        collection: 'sentinel-1-rtc',
        isCalibratedRtc: true,
      },
      landCover: {
        dataset: 'ESA WorldCover 10m Global v200',
        builtUpPercent: 0,
        croplandPercent: 100,
        treeCoverPercent: 0,
        grasslandPercent: 0,
        waterPercent: 0,
        barePercent: 0,
        wetlandPercent: 0,
        dominantClassCode: 40,
        dominantClassLabel: 'Cropland',
        isUrbanFabric: false,
      },
    };

    // 1. Hedgerow/compound mimic: flat elongated cluster with POSITIVE NDRE (~+0.066) + HIGH SAR cross-pol (~+4.87 dB)
    const b05Pos = new Float32Array(gridCols * gridRows);
    const b8aPos = new Float32Array(gridCols * gridRows);
    const vh = new Float32Array(gridCols * gridRows);
    const vv = new Float32Array(gridCols * gridRows);
    for (let r = 0; r < gridRows; r++) {
      for (let c = 0; c < gridCols; c++) {
        const idx = r * gridCols + c;
        const hit = inStrip(r, c);
        const ripple = ((r * 7 + c * 13) % 5) - 2; // Deterministic -2..+2 background texture
        b05Pos[idx] = 1400 + ripple * 10;
        b8aPos[idx] = (hit ? 2530 : 2200) + ripple * 15; // Positive NDRE ~+0.066 inside patch
        // Background VH/VV = 10*log10(0.03/0.20) = -8.24 dB; inside = 10*log10(0.092/0.20) = -3.37 dB (+4.87 dB delta)
        vh[idx] = (hit ? 0.092 : 0.03) * (1 + ripple * 0.04);
        vv[idx] = 0.20;
      }
    }
    const posFlatResult = extractAutonomousAnomalies(
      studyArea,
      'alluvial_floodplain',
      gridPoints,
      gridCols,
      gridRows,
      sensors,
      undefined,
      { s2B05: makeGeo(b05Pos), s2B8a: makeGeo(b8aPos), s2B8aIsFallbackB08: false, s1Vh: makeGeo(vh), s1Vv: makeGeo(vv) },
    );
    expect(posFlatResult.filter(d => d.category === 'linear_foundation')).toEqual([]);
    expect(posFlatResult).toEqual([]);

    // 2. Valid negative crop-mark buried-wall mimic WITH WorldCover raster (incl. nodata=0 pixels ignored)
    const b05Neg = new Float32Array(gridCols * gridRows);
    const b8aNeg = new Float32Array(gridCols * gridRows);
    for (let r = 0; r < gridRows; r++) {
      for (let c = 0; c < gridCols; c++) {
        const idx = r * gridCols + c;
        const hit = inStrip(r, c);
        const ripple = ((r * 7 + c * 13) % 5) - 2;
        b05Neg[idx] = (hit ? 1750 : 1200) + ripple * 10;
        b8aNeg[idx] = (hit ? 2150 : 2800) + ripple * 15; // Strong negative NDRE crop-mark stress
      }
    }
    const wcW = 120;
    const wcH = 120;
    const wcData = new Float32Array(wcW * wcH).fill(40); // Dominant cropland (40)
    // Sprinkle nodata=0 pixels (must be ignored) and a few class 10 tree pixels (<10% so not rejected)
    for (let r = 0; r < wcH; r++) {
      for (let c = 0; c < wcW; c++) {
        const idx = r * wcW + c;
        if ((r + c) % 17 === 0) wcData[idx] = 0;
        else if (c % 20 === 0) wcData[idx] = 10;
      }
    }
    const worldCoverMap: WindowedRasterResult = {
      data: wcData,
      width: wcW,
      height: wcH,
      pixelSpacingM: 15,
      crsType: 'geographic',
      minX: studyArea.lonMin,
      maxY: studyArea.latMax,
      resX: (studyArea.lonMax - studyArea.lonMin) / wcW,
      resY: (studyArea.latMax - studyArea.latMin) / wcH,
      nodataValue: 0,
    };

    const negFlatResult = extractAutonomousAnomalies(
      studyArea,
      'alluvial_floodplain',
      gridPoints,
      gridCols,
      gridRows,
      sensors,
      undefined,
      { s2B05: makeGeo(b05Neg), s2B8a: makeGeo(b8aNeg), s2B8aIsFallbackB08: false, s1Vh: makeGeo(vh), s1Vv: makeGeo(vv), worldCoverMap },
    );
    expect(negFlatResult.length).toBeGreaterThanOrEqual(1);
    const wall = negFlatResult[0];
    expect(wall.category).toBe('linear_foundation');
    expect(wall.evidence.elongationRatio).toBeGreaterThanOrEqual(2.2);
    expect(wall.evidence.sarLocalDeltaDb).toBeCloseTo(4.87, 0);
    expect(wall.evidence.spectralLocalDelta).toBeLessThan(-0.04);
    expect(wall.evidence.demNoiseFloorMeters).toBe(1.25);
    expect(wall.evidence.reliefNearLevelBandMeters).toBe(0.3125);
    expect(wall.evidence.microReliefDepthMeters).toBe(0);
    expect(wall.estimatedAgeRange).toBe('Undetermined (remote-sensing candidate)');
    expect(wall.culturalContext).toContain('No cultural attribution');
    expect(wall.evidence.localLandCoverSummary).toBeDefined();
    const lc = wall.evidence.localLandCoverSummary!;
    expect(lc.dominantClassCode).toBe(40);
    expect(lc.dominantClassLabel).toBe('Cropland');
    expect(lc.builtUpPercent).toBe(0);
    expect(lc.waterPercent).toBe(0);
    expect(lc.wetlandPercent).toBe(0);
    expect(lc.barePercent).toBe(0);
    expect(lc.croplandPercent).toBeGreaterThan(85);
    expect(lc.treePercent).toBeGreaterThan(0);
    expect(lc.croplandPercent + lc.treePercent).toBeCloseTo(100, 0);
  });

  it('rejects local/scene snow & ice (class 70) and closed-canopy forest (class 10) on spaceborne DSM, while allowing forest with fine LiDAR DTM', () => {
    const studyArea = {
      latMin: -2.970,
      latMax: -2.954,
      lonMin: -59.940,
      lonMax: -59.924,
    };
    const gridCols = 32;
    const gridRows = 32;
    const gridPoints: any[] = [];
    for (let r = 0; r < gridRows; r++) {
      const lat = studyArea.latMin + (r / (gridRows - 1)) * (studyArea.latMax - studyArea.latMin);
      for (let c = 0; c < gridCols; c++) {
        const lon = studyArea.lonMin + (c / (gridCols - 1)) * (studyArea.lonMax - studyArea.lonMin);
        gridPoints.push({
          lat,
          lon,
          value: 0.1,
          confidence: 0.98,
          opticalDelta: null,
          radarDb: null,
          slopeDegrees: 1.5,
        });
      }
    }

    // 9x9 DEM grid with a discrete 5m elevated mound in the center (~40,000 m², well below 250,000 m² cap)
    const demGrid = new Array(81).fill(100);
    demGrid[4 * 9 + 4] = 105;
    demGrid[3 * 9 + 4] = 102.5;
    demGrid[5 * 9 + 4] = 102.5;
    demGrid[4 * 9 + 3] = 102.5;
    demGrid[4 * 9 + 5] = 102.5;

    const resY = (studyArea.latMax - studyArea.latMin) / gridRows;
    const resX = (studyArea.lonMax - studyArea.lonMin) / gridCols;
    const vh = new Float32Array(gridCols * gridRows);
    const vv = new Float32Array(gridCols * gridRows);
    for (let r = 0; r < gridRows; r++) {
      for (let c = 0; c < gridCols; c++) {
        const idx = r * gridCols + c;
        const ripple = ((r * 5 + c * 11) % 5) - 2;
        const hit = r >= 14 && r <= 17 && c >= 14 && c <= 17;
        vh[idx] = (hit ? 0.10 : 0.03) * (1 + ripple * 0.04);
        vv[idx] = 0.20;
      }
    }
    const makeGeo = (data: Float32Array, width = gridCols, height = gridRows, spacing = 55, nodataValue?: number): WindowedRasterResult => ({
      data,
      width,
      height,
      pixelSpacingM: spacing,
      crsType: 'geographic',
      minX: studyArea.lonMin,
      maxY: studyArea.latMax,
      resX: (studyArea.lonMax - studyArea.lonMin) / width,
      resY: (studyArea.latMax - studyArea.latMin) / height,
      nodataValue,
    });

    const baseSensors = (verticalUncertaintyM: number, dominantClassCode = 60, dominantClassLabel = 'Bare / sparse vegetation'): any => ({
      dem: {
        dataset: verticalUncertaintyM < 0.5 ? 'Airborne LiDAR DTM' : 'Copernicus DEM GLO-30 (DSM)',
        minElevationM: 100,
        maxElevationM: 105,
        meanElevationM: 100.6,
        elevationStdDevM: 1.5,
        slopeDegrees: 2.0,
        pointsSampled: 81,
        elevationGrid: demGrid,
        gridRows: 9,
        gridCols: 9,
        verticalUncertaintyM,
        isNativeResolution: true,
      },
      sentinel2: { platform: 'Sentinel-2B', cloudCoverPercent: 1.0 },
      sentinel1: {
        platform: 'Sentinel-1A',
        polarizations: ['VV', 'VH'],
        collection: 'sentinel-1-rtc',
        isCalibratedRtc: true,
      },
      landCover: {
        dataset: 'ESA WorldCover 10m Global v200',
        builtUpPercent: 0,
        croplandPercent: 0,
        treeCoverPercent: dominantClassCode === 10 ? 100 : 0,
        grasslandPercent: 0,
        waterPercent: 0,
        barePercent: dominantClassCode === 60 ? 100 : 0,
        wetlandPercent: 0,
        dominantClassCode,
        dominantClassLabel,
        isUrbanFabric: false,
      },
    });

    const sarRasters = {
      s1Vh: makeGeo(vh, gridCols, gridRows, Math.round(resX * 111320)),
      s1Vv: makeGeo(vv, gridCols, gridRows, Math.round(resY * 111320)),
    };

    // Baseline check (unmasked DSM, bare cover): candidate IS detected (non-vacuous)
    const baseline = extractAutonomousAnomalies(
      studyArea,
      'jungle_canopy',
      gridPoints,
      gridCols,
      gridRows,
      baseSensors(2.0),
      undefined,
      sarRasters,
    );
    expect(baseline.length).toBeGreaterThanOrEqual(1);

    const makeWc = (classAt: (r: number, c: number, idx: number) => number): WindowedRasterResult => {
      const w = 128;
      const h = 128;
      const data = new Float32Array(w * h);
      for (let r = 0; r < h; r++) {
        for (let c = 0; c < w; c++) {
          const idx = r * w + c;
          data[idx] = classAt(r, c, idx);
        }
      }
      return makeGeo(data, w, h, 14, 0);
    };

    // 1. Local Snow & Ice (class 70) >= 20% rejected even when scene-wide dominant class is bare (60)
    const snowMaskedLocal = extractAutonomousAnomalies(
      studyArea, 'jungle_canopy', gridPoints, gridCols, gridRows, baseSensors(2.0, 60, 'Bare / sparse vegetation'), undefined,
      { ...sarRasters, worldCoverMap: makeWc((_r, _c, idx) => (idx % 4 === 0 ? 70 : 60)) }, // 25% snow/ice
    );
    expect(snowMaskedLocal).toEqual([]);

    // 2. Scene-wide Snow & Ice fallback (no worldCoverMap) rejected
    const snowMaskedScene = extractAutonomousAnomalies(
      studyArea, 'jungle_canopy', gridPoints, gridCols, gridRows, baseSensors(2.0, 70, 'Snow and ice'), undefined,
      sarRasters,
    );
    expect(snowMaskedScene).toEqual([]);

    // 3. Closed-canopy forest (100% class 10) on spaceborne DSM (verticalUncertaintyM=2.0 >= 0.5) rejected
    const canopyDsm100 = extractAutonomousAnomalies(
      studyArea, 'jungle_canopy', gridPoints, gridCols, gridRows, baseSensors(2.0, 10, 'Tree cover'), undefined,
      { ...sarRasters, worldCoverMap: makeWc(() => 10) },
    );
    expect(canopyDsm100).toEqual([]);

    // 4. Closed-canopy forest (>= 65% class 10, rest cropland 40) on spaceborne DSM rejected
    const canopyDsm70 = extractAutonomousAnomalies(
      studyArea, 'jungle_canopy', gridPoints, gridCols, gridRows, baseSensors(2.0, 40, 'Cropland'), undefined,
      { ...sarRasters, worldCoverMap: makeWc((_r, _c, idx) => (idx % 10 < 7 ? 10 : 40)) }, // 70% tree cover
    );
    expect(canopyDsm70).toEqual([]);

    // 5. Same 100% class 10 canopy WITH fine bare-earth LiDAR DTM (verticalUncertaintyM=0.25 < 0.5) is ALLOWED
    const canopyLidar = extractAutonomousAnomalies(
      studyArea, 'jungle_canopy', gridPoints, gridCols, gridRows, baseSensors(0.25, 10, 'Tree cover'), undefined,
      { ...sarRasters, worldCoverMap: makeWc(() => 10) },
    );
    expect(canopyLidar.length).toBeGreaterThanOrEqual(1);
    expect(canopyLidar[0].evidence.localLandCoverSummary).toBeDefined();
    expect(canopyLidar[0].evidence.localLandCoverSummary!.dominantClassCode).toBe(10);
    expect(canopyLidar[0].evidence.localLandCoverSummary!.treePercent).toBe(100);
  });
});
