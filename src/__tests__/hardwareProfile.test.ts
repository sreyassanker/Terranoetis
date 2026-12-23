import { describe, it, expect } from 'vitest';
import { computeHardwareProfile, resolveQualityMode } from '@/lib/hardwareProfile';

describe('hardwareProfile', () => {
  it('selects constrained profile on 8 GB Apple M1 Retina (Chromium)', () => {
    const p = computeHardwareProfile({
      deviceMemoryGb: 8,
      hardwareConcurrency: 8,
      devicePixelRatio: 2,
      qualityMode: 'auto',
    });
    expect(p.tier).toBe('constrained');
    expect(p.isConstrained).toBe(true);
    expect(p.resolutionScale).toBe(1.0);
    expect(p.useBrowserRecommendedResolution).toBe(true);
    expect(p.globeTileCacheSize).toBe(60);
    expect(p.tilesetCacheBytes).toBe(128 * 1024 * 1024);
  });

  it('selects constrained profile on Safari/WKWebView when deviceMemory is unavailable', () => {
    const p = computeHardwareProfile({
      deviceMemoryGb: null,
      hardwareConcurrency: 8,
      devicePixelRatio: 2,
      qualityMode: 'auto',
    });
    expect(p.tier).toBe('constrained');
    expect(p.resolutionScale).toBe(1.0);
  });

  it('selects high profile on 32 GB workstation with >= 10 cores', () => {
    const p = computeHardwareProfile({
      deviceMemoryGb: 32,
      hardwareConcurrency: 12,
      devicePixelRatio: 2,
      qualityMode: 'auto',
    });
    expect(p.tier).toBe('high');
    expect(p.isConstrained).toBe(false);
    expect(p.tilesetCacheBytes).toBe(384 * 1024 * 1024);
  });

  it('honors explicit performance and high overrides', () => {
    const perf = computeHardwareProfile({
      deviceMemoryGb: 32,
      hardwareConcurrency: 16,
      devicePixelRatio: 2,
      qualityMode: resolveQualityMode('performance'),
    });
    expect(perf.tier).toBe('constrained');

    const high = computeHardwareProfile({
      deviceMemoryGb: 8,
      hardwareConcurrency: 8,
      devicePixelRatio: 2,
      qualityMode: resolveQualityMode('high'),
    });
    expect(high.tier).toBe('high');
    expect(resolveQualityMode('invalid')).toBe('auto');
  });
});
