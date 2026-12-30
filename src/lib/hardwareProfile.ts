/**
 * Adaptive rendering hardware profile for CesiumJS.
 *
 * Balances visual clarity against unified RAM and integrated GPU fill-rate on
 * constrained laptops (notably Apple M1 8 GB / 7-core GPU Retina Macs, where
 * full HiDPI doubles pixel dimensions = 4x fill-rate cost and default 512 MB
 * 3D Tiles caches crowd unified memory).
 */

export type QualityMode = 'auto' | 'performance' | 'high';

export interface HardwareProfile {
  mode: QualityMode;
  tier: 'constrained' | 'balanced' | 'high';
  isConstrained: boolean;
  /** Cap for Cesium viewer.resolutionScale (<= 1 avoids 4x Retina fill rate). */
  resolutionScale: number;
  /** Passed to viewer.useBrowserRecommendedResolution. */
  useBrowserRecommendedResolution: boolean;
  /** Globe imagery/terrain tile cache entry count (Cesium default: 100). */
  globeTileCacheSize: number;
  /** Globe terrain SSE threshold (Cesium default: 2). */
  globeMaximumScreenSpaceError: number;
  /** 3D Tiles memory budget in bytes (Cesium default: 512 MB). */
  tilesetCacheBytes: number;
  /** 3D Tiles temporary overflow budget in bytes (Cesium default: 512 MB). */
  tilesetMaxOverflowBytes: number;
  /** 3D Tiles SSE threshold. */
  tilesetMaximumScreenSpaceError: number;
  deviceMemoryGb: number | null;
  hardwareConcurrency: number | null;
  devicePixelRatio: number;
}

const STORAGE_KEY = 'terranoetis.qualityMode';
const MB = 1024 * 1024;

export interface HardwareSignals {
  deviceMemoryGb: number | null;
  hardwareConcurrency: number | null;
  devicePixelRatio: number;
  qualityMode: QualityMode;
}

export function resolveQualityMode(raw?: string | null): QualityMode {
  if (raw === 'performance' || raw === 'high' || raw === 'auto') return raw;
  return 'auto';
}

export function computeHardwareProfile(signals: HardwareSignals): HardwareProfile {
  const { deviceMemoryGb, hardwareConcurrency, devicePixelRatio, qualityMode } = signals;

  let tier: HardwareProfile['tier'] = 'balanced';

  if (qualityMode === 'performance') {
    tier = 'constrained';
  } else if (qualityMode === 'high') {
    tier = 'high';
  } else {
    // Auto-detect constrained devices across Chromium (deviceMemory available)
    // and Safari/WKWebView (deviceMemory undefined; use core count + HiDPI hint).
    const lowRam = deviceMemoryGb !== null && deviceMemoryGb <= 8;
    const lowCoreOrSafariRetina =
      (hardwareConcurrency !== null && hardwareConcurrency <= 8 && devicePixelRatio >= 2) ||
      (deviceMemoryGb === null && hardwareConcurrency !== null && hardwareConcurrency <= 8);

    if (lowRam || lowCoreOrSafariRetina) {
      tier = 'constrained';
    } else if (
      deviceMemoryGb !== null &&
      deviceMemoryGb >= 16 &&
      (hardwareConcurrency === null || hardwareConcurrency >= 10)
    ) {
      tier = 'high';
    }
  }

  if (tier === 'constrained') {
    return {
      mode: qualityMode,
      tier,
      isConstrained: true,
      resolutionScale: 1.0,
      useBrowserRecommendedResolution: true,
      globeTileCacheSize: 60,
      globeMaximumScreenSpaceError: 2.5,
      tilesetCacheBytes: 128 * MB,
      tilesetMaxOverflowBytes: 64 * MB,
      tilesetMaximumScreenSpaceError: 20,
      deviceMemoryGb,
      hardwareConcurrency,
      devicePixelRatio,
    };
  }

  if (tier === 'high') {
    return {
      mode: qualityMode,
      tier,
      isConstrained: false,
      resolutionScale: Math.min(devicePixelRatio || 1, 1.5),
      useBrowserRecommendedResolution: false,
      globeTileCacheSize: 100,
      globeMaximumScreenSpaceError: 2,
      tilesetCacheBytes: 384 * MB,
      tilesetMaxOverflowBytes: 192 * MB,
      tilesetMaximumScreenSpaceError: 12,
      deviceMemoryGb,
      hardwareConcurrency,
      devicePixelRatio,
    };
  }

  return {
    mode: qualityMode,
    tier,
    isConstrained: false,
    resolutionScale: Math.min(devicePixelRatio || 1, 1.25),
    useBrowserRecommendedResolution: true,
    globeTileCacheSize: 80,
    globeMaximumScreenSpaceError: 2,
    tilesetCacheBytes: 256 * MB,
    tilesetMaxOverflowBytes: 128 * MB,
    tilesetMaximumScreenSpaceError: 16,
    deviceMemoryGb,
    hardwareConcurrency,
    devicePixelRatio,
  };
}

let cachedProfile: HardwareProfile | null = null;

export function getHardwareProfile(forceRefresh = false): HardwareProfile {
  if (cachedProfile && !forceRefresh) return cachedProfile;

  if (typeof window === 'undefined' || typeof navigator === 'undefined') {
    return computeHardwareProfile({
      deviceMemoryGb: null,
      hardwareConcurrency: null,
      devicePixelRatio: 1,
      qualityMode: 'auto',
    });
  }

  let storedMode: string | null = null;
  try {
    storedMode = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    storedMode = null;
  }

  const nav = navigator as Navigator & { deviceMemory?: number };
  const deviceMemoryGb =
    typeof nav.deviceMemory === 'number' && Number.isFinite(nav.deviceMemory)
      ? nav.deviceMemory
      : null;
  const hardwareConcurrency =
    typeof navigator.hardwareConcurrency === 'number' && Number.isFinite(navigator.hardwareConcurrency)
      ? navigator.hardwareConcurrency
      : null;
  const devicePixelRatio =
    typeof window.devicePixelRatio === 'number' && Number.isFinite(window.devicePixelRatio)
      ? window.devicePixelRatio
      : 1;

  cachedProfile = computeHardwareProfile({
    deviceMemoryGb,
    hardwareConcurrency,
    devicePixelRatio,
    qualityMode: resolveQualityMode(storedMode),
  });
  return cachedProfile;
}

export function setQualityMode(mode: QualityMode): HardwareProfile {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(STORAGE_KEY, mode);
    }
  } catch {
    // ignore storage errors
  }
  return getHardwareProfile(true);
}
