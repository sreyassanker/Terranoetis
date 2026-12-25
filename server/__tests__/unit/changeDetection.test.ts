import { describe, it, expect } from 'vitest';
import {
  classifyChange,
  validateChangeInput,
  bboxAreaKm2,
  ChangeCompareError,
} from '../../changeDetection/compare';
import { encodeRgbPng } from '../../changeDetection/png';
import { decodeBandPng } from '../../changeDetection/compare';

const W = 2;
const H = 2;

function scene(red: number[], nir: number[], green: number[]) {
  return {
    red: Float32Array.from(red),
    green: Float32Array.from(green),
    blue: Float32Array.from(red.map(v => v / 2)),
    nir: Float32Array.from(nir),
  };
}

describe('change detection classification', () => {
  it('flags a strong NDVI drop as loss and a strong rise as gain', () => {
    // pixel 0: dense vegetation before -> bare after (loss)
    // pixel 1: bare before -> dense vegetation after (gain)
    // pixel 2: stable vegetation
    // pixel 3: stable bare
    const before = scene([800, 4000, 800, 4000], [4000, 800, 4000, 800], [800, 800, 800, 800]);
    const after = scene([4000, 800, 800, 4000], [800, 4000, 4000, 800], [800, 800, 800, 800]);
    const { metrics, diffRgb } = classifyChange(before, after, W, H, 4);
    expect(metrics.counts.loss).toBe(1);
    expect(metrics.counts.gain).toBe(1);
    expect(metrics.counts.stable).toBe(2);
    expect(metrics.counts.invalid).toBe(0);
    expect(metrics.ndviLossPercent).toBe(25);
    expect(metrics.ndviGainPercent).toBe(25);
    expect(metrics.changedAreaKm2).toBe(2);
    expect(metrics.deltaNdvi).not.toBeNull();
    // Loss pixel is red, gain pixel is green in the diff image.
    expect([diffRgb[0], diffRgb[1], diffRgb[2]]).toEqual([239, 68, 68]);
    expect([diffRgb[3], diffRgb[4], diffRgb[5]]).toEqual([34, 197, 94]);
  });

  it('flags new water when NDWI crosses above zero', () => {
    // Before: land (green low, nir high). After: water (green high, nir low).
    const before = scene([800, 800, 800, 800], [4000, 4000, 4000, 4000], [800, 800, 800, 800]);
    const after = scene([800, 800, 800, 800], [600, 600, 600, 600], [3500, 3500, 3500, 3500]);
    const { metrics } = classifyChange(before, after, W, H, 4);
    expect(metrics.counts.newWater).toBe(4);
    expect(metrics.newWaterPercent).toBe(100);
  });

  it('marks pixels with missing data as invalid, not stable', () => {
    const before = scene([800, 800, 800, 800], [4000, 4000, 4000, 4000], [800, 800, 800, 800]);
    const after = scene([NaN, 800, NaN, 800], [NaN, 4000, NaN, 4000], [NaN, 800, NaN, 800]);
    const { metrics } = classifyChange(before, after, W, H, 4);
    expect(metrics.counts.invalid).toBe(2);
    expect(metrics.counts.stable).toBe(2);
    expect(metrics.validPixelPercent).toBe(50);
    expect(metrics.changedAreaKm2).toBe(0);
  });
});

describe('change detection input validation', () => {
  const base = {
    bbox: { latMin: 37.7, latMax: 37.8, lonMin: -122.5, lonMax: -122.4 },
    beforeStart: '2025-01-01',
    beforeEnd: '2025-02-01',
    afterStart: '2025-06-01',
    afterEnd: '2025-07-01',
  };

  it('accepts a valid request', () => {
    expect(() => validateChangeInput(base)).not.toThrow();
  });

  it('rejects overlapping date ranges', () => {
    expect(() => validateChangeInput({ ...base, beforeEnd: '2025-06-15' })).toThrow(ChangeCompareError);
  });

  it('rejects an inverted bbox', () => {
    expect(() => validateChangeInput({ ...base, bbox: { ...base.bbox, latMin: 38 } })).toThrow(/latMin/);
  });

  it('rejects a study area larger than the limit', () => {
    expect(() => validateChangeInput({ ...base, bbox: { latMin: 30, latMax: 45, lonMin: -130, lonMax: -110 } })).toThrow(/too large/);
  });

  it('rejects a bad date format', () => {
    expect(() => validateChangeInput({ ...base, afterStart: '06/01/2025' })).toThrow(/YYYY-MM-DD/);
  });
});

describe('bbox area', () => {
  it('gives a plausible area for a 0.1 degree box near 38 N', () => {
    const area = bboxAreaKm2({ latMin: 37.7, latMax: 37.8, lonMin: -122.5, lonMax: -122.4 });
    // ~11.1 km tall, ~8.7 km wide => ~97 km²
    expect(area).toBeGreaterThan(90);
    expect(area).toBeLessThan(105);
  });
});

describe('PNG encoder and band decoder', () => {
  it('decodes grayscale band PNG back to scaled reflectance and marks black as no data', () => {
    const rgb = new Uint8Array([255, 255, 255, 0, 0, 0, 128, 128, 128, 128, 128, 128]);
    const png = encodeRgbPng(2, 2, rgb);
    const values = decodeBandPng(png, 2, 2);
    expect(values[0]).toBeCloseTo(6000, 3);
    expect(Number.isNaN(values[1])).toBe(true);
    expect(values[2]).toBeCloseTo((128 / 255) * 6000, 1);
  });

  it('writes a valid PNG signature and IHDR dimensions', () => {
    const rgb = new Uint8Array(2 * 2 * 3).fill(255);
    const png = encodeRgbPng(2, 2, rgb);
    expect(Array.from(png.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(png.subarray(12, 16).toString('ascii')).toBe('IHDR');
    expect(png.readUInt32BE(16)).toBe(2);
    expect(png.readUInt32BE(20)).toBe(2);
    expect(png.subarray(png.length - 8, png.length - 4).toString('ascii')).toBe('IEND');
  });
});
