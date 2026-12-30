import * as Cesium from 'cesium';
import { throttledRender } from '@/lib/throttledRender';

export interface ViewerInitResult {
  viewer: Cesium.Viewer;
  unlockInteraction: () => void;
  removeAutoRotateTick: () => void;
}

const IMAGERY: Record<string, { url: string; credit?: string }> = {
  earth: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Street_Map/MapServer/tile/{z}/{y}/{x}',
    credit: 'Esri',
  },
  satellite: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    credit: 'Esri',
  },
  terrain: {
    url: 'https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}',
    credit: 'Esri',
  },
};

const WORLD_IMAGERY_STYLES: Record<'earth' | 'satellite' | 'terrain', Cesium.IonWorldImageryStyle> = {
  earth: Cesium.IonWorldImageryStyle.ROAD,
  satellite: Cesium.IonWorldImageryStyle.AERIAL,
  terrain: Cesium.IonWorldImageryStyle.AERIAL_WITH_LABELS,
};

// Explicitly clear Cesium's internal default demo token so no unauthenticated Ion requests are ever fired,
// but retain any cached user-configured token so initial base imagery loads seamlessly without a 2-3s flicker.
const cachedToken = typeof window !== 'undefined' ? localStorage.getItem('terranoetis.cesiumToken.v1')?.trim() : '';
Cesium.Ion.defaultAccessToken = cachedToken || '';

function hasIonAccess(): boolean {
  const t = (Cesium.Ion.defaultAccessToken ?? '').trim();
  return Boolean(t);
}

function createFallbackProvider(type: string): Cesium.UrlTemplateImageryProvider {
  const def = IMAGERY[type] ?? IMAGERY.satellite;
  return new Cesium.UrlTemplateImageryProvider({
    url: def.url,
    credit: def.credit,
    maximumLevel: type === 'earth' ? 19 : 19,
  });
}

function createFallbackLayer(type: string): Cesium.ImageryLayer {
  return new Cesium.ImageryLayer(createFallbackProvider(type));
}

let removeTerrainErrorListener: (() => void) | null = null;
const imageryErrorCleanups = new WeakMap<Cesium.ImageryLayer, () => void>();

function disposeImageryErrorListener(layer: Cesium.ImageryLayer) {
  const fn = imageryErrorCleanups.get(layer);
  if (fn) {
    fn();
    imageryErrorCleanups.delete(layer);
  }
}

function swapLayerToFallback(viewer: Cesium.Viewer, failingLayer: Cesium.ImageryLayer, fallbackType: string) {
  if (viewer.isDestroyed()) return;
  const layers = viewer.scene.imageryLayers;
  if (!layers.contains(failingLayer)) return;
  const idx = layers.indexOf(failingLayer);
  const wasBase = baseLayers.has(failingLayer);
  const alpha = failingLayer.alpha;
  const brightness = failingLayer.brightness;
  const contrast = failingLayer.contrast;

  disposeImageryErrorListener(failingLayer);
  layers.remove(failingLayer, true);
  baseLayers.delete(failingLayer);

  const fallback = createFallbackLayer(fallbackType);
  fallback.alpha = alpha;
  fallback.brightness = brightness;
  fallback.contrast = contrast;
  layers.add(fallback, Math.max(0, idx));
  if (wasBase) baseLayers.add(fallback);
  throttledRender(viewer);
}

function attachIonFallback(
  viewer: Cesium.Viewer | null | undefined,
  promise: Promise<Cesium.ImageryProvider>,
  fallbackType: string,
  layerRef: { layer: Cesium.ImageryLayer | null },
  options?: { alpha?: number; brightness?: number; contrast?: number },
): Cesium.ImageryLayer {
  const guarded = promise
    .then(provider => {
      if (viewer && !viewer.isDestroyed()) {
        // Also guard against tile-level errors (e.g. 401/403/404 after provider metadata succeeded)
        let tileErrors = 0;
        const remove = provider.errorEvent?.addEventListener?.((err: unknown) => {
          tileErrors += 1;
          if (tileErrors >= 2 && layerRef.layer) {
            console.warn(`[Imagery] Cesium Ion "${fallbackType}" tile errors, swapping to Esri basemap:`, err);
            swapLayerToFallback(viewer, layerRef.layer, fallbackType);
          }
        });
        if (remove && layerRef.layer) {
          imageryErrorCleanups.set(layerRef.layer, remove);
        }
        throttledRender(viewer);
      }
      return provider;
    })
    .catch((err) => {
      console.warn(`[Imagery] Cesium Ion "${fallbackType}" provider failed, falling back to Esri basemap:`, err);
      const fallback = createFallbackProvider(fallbackType);
      // If the layer already exists in the viewer and we got an error, ensure a repaint.
      if (viewer && !viewer.isDestroyed()) {
        throttledRender(viewer);
      }
      return fallback;
    });

  const layer = Cesium.ImageryLayer.fromProviderAsync(guarded);
  if (options?.alpha !== undefined) layer.alpha = options.alpha;
  if (options?.brightness !== undefined) layer.brightness = options.brightness;
  if (options?.contrast !== undefined) layer.contrast = options.contrast;
  layerRef.layer = layer;
  return layer;
}

function createImageryLayer(type: string, viewer?: Cesium.Viewer | null): Cesium.ImageryLayer {
  const ref: { layer: Cesium.ImageryLayer | null } = { layer: null };
  if (type === 'night') {
    if (hasIonAccess()) {
      return attachIonFallback(
        viewer,
        Cesium.IonImageryProvider.fromAssetId(3812),
        'satellite',
        ref,
        { alpha: 0.96, brightness: 1.9, contrast: 1.1 },
      );
    }
    return createFallbackLayer('satellite');
  }

  // For 'terrain' (Hybrid), use reliable Esri World_Imagery directly so switching
  // to Hybrid never flashes/blacks out on restricted Ion AERIAL_WITH_LABELS tiles.
  if (type === 'terrain') {
    return createFallbackLayer('terrain');
  }

  if ((type === 'earth' || type === 'satellite') && hasIonAccess()) {
    return attachIonFallback(
      viewer,
      Cesium.createWorldImageryAsync({ style: WORLD_IMAGERY_STYLES[type] }),
      type,
      ref,
    );
  }

  return createFallbackLayer(type);
}

function fallbackToEllipsoid(viewer: Cesium.Viewer) {
  if (removeTerrainErrorListener) {
    removeTerrainErrorListener();
    removeTerrainErrorListener = null;
  }
  if (!viewer.isDestroyed()) {
    viewer.terrainProvider = new Cesium.EllipsoidTerrainProvider();
    if (viewer.scene?.globe) {
      // Avoid clipping/blacking out globe tiles and ground-clamped entities on flat ellipsoid
      viewer.scene.globe.depthTestAgainstTerrain = false;
    }
    throttledRender(viewer);
  }
}

export async function applyTerrainProvider(viewer: Cesium.Viewer, ionToken?: string) {
  const token = (ionToken || (Cesium.Ion.defaultAccessToken as string | undefined) || '').trim();
  if (token) {
    Cesium.Ion.defaultAccessToken = token;
    try {
      const provider = await Cesium.createWorldTerrainAsync({
        // Vertex normals / water mask are cosmetic (lighting + ocean depth) and
        // require premium Ion assets; the plain global terrain loads with any
        // valid Ion token, which is all we need for height sampling.
        requestVertexNormals: false,
        requestWaterMask: false,
      });
      if (!viewer.isDestroyed()) {
        if (removeTerrainErrorListener) {
          removeTerrainErrorListener();
          removeTerrainErrorListener = null;
        }
        // Guard against tile-level 404/network failures after layer.json resolves —
        // without this, Cesium renders a solid black globe with only the atmosphere rim.
        let terrainTileErrors = 0;
        removeTerrainErrorListener = provider.errorEvent.addEventListener((err: unknown) => {
          terrainTileErrors += 1;
          if (terrainTileErrors >= 2) {
            console.warn('[Terrain] Cesium World Terrain tile fetch failed, reverting to flat ellipsoid:', err);
            fallbackToEllipsoid(viewer);
          }
        });
        viewer.terrainProvider = provider;
        if (viewer.scene?.globe) {
          // Keep depthTestAgainstTerrain off unless terrain tiles are actually loading
          // cleanly with normals; avoids blacking out the globe under HDR + lighting.
          viewer.scene.globe.depthTestAgainstTerrain = false;
        }
        throttledRender(viewer);
      }
      return true;
    } catch {
      console.warn('[Terrain] Cesium World Terrain failed to load. Using flat ellipsoid. Scenario shapes will use ground-clamped heights.');
    }
  } else {
    console.warn('[Terrain] No Cesium Ion token configured in API Vault. Terrain is flat ellipsoid. Set the token in API Vault for real terrain and ocean detection.');
  }

  fallbackToEllipsoid(viewer);
  return false;
}


export function addBaseImagery(viewer: Cesium.Viewer, type: string, replace = false) {
  const layers = viewer.scene.imageryLayers;
  if (replace) {
    for (const l of baseLayers) {
      disposeImageryErrorListener(l);
      if (layers.contains(l)) layers.remove(l, true);
    }
    baseLayers.clear();
  }
  const layer = createImageryLayer(type, viewer);
  // Base map must always be at the very bottom (index 0)
  layers.add(layer, 0);
  baseLayers.add(layer);
  throttledRender(viewer);
  return layer;
}

/** Remove every tracked base imagery layer (used to give photoreal exclusivity). */
export function removeBaseImagery(viewer: Cesium.Viewer) {
  const layers = viewer.scene.imageryLayers;
  for (const l of [...baseLayers]) {
    disposeImageryErrorListener(l);
    if (layers.contains(l)) layers.remove(l, true);
  }
  baseLayers.clear();
}

/**
 * Exclusive single-select base map: drop every current base layer and add a
 * single new one at the bottom. Prevents the four imagery modes from stacking
 * on top of each other.
 */
export function replaceBaseImagery(viewer: Cesium.Viewer, type: string) {
  removeBaseImagery(viewer);
  const layer = createImageryLayer(type, viewer);
  viewer.scene.imageryLayers.add(layer, 0);
  baseLayers.add(layer);
  throttledRender(viewer);
  return layer;
}

let baseLayers: Set<Cesium.ImageryLayer> = new Set();
let crossfadeToken = 0;

export function crossfadeImagery(viewer: Cesium.Viewer, type: string, durationMs = 500) {
  const layers = viewer.scene.imageryLayers;
  const token = ++crossfadeToken;

  const next = createImageryLayer(type, viewer);
  // Insert the new base map right above any previous base (index 1) so it
  // sits below data overlays and crossfades over the old base.
  layers.add(next, 1);
  next.alpha = 0;
  baseLayers.add(next);

  const start = performance.now();
  const fade = () => {
    if (token !== crossfadeToken) return; // superseded by a newer switch
    const t = Math.min(1, (performance.now() - start) / durationMs);
    next.alpha = t;
    if (t < 1) {
      requestAnimationFrame(fade);
    } else {
      next.alpha = 1;
      // Drop every previous base layer. Removing ALL tracked bases (not just
      // one captured at call time) guarantees rapid chip switching never
      // orphans an intermediate base layer behind the new one.
      for (const l of [...baseLayers]) {
        if (l !== next && layers.contains(l)) layers.remove(l, true);
      }
      baseLayers = new Set([next]);
    }
    throttledRender(viewer);
  };
  requestAnimationFrame(fade);
}
