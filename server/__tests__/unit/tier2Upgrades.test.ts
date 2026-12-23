import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { simplifyAirspaces, findLocalAirspacesAsset, readLocalAirspaces } from '../../routes/airspaces';
import { isFnoEndpointConfigured, runFnoPrediction } from '../../sandboxV2/fnoSurrogate';
import { resolveIdleUnloadMs } from '../../localAiManager';
import type { SimulationEngine } from '../../sandboxV2/simulationEngine';

describe('airspaces route helpers', () => {
  it('rounds Polygon coordinates to 3 decimals and drops tiny features', () => {
    const out = simplifyAirspaces([
      {
        type: 'Feature',
        geometry: {
          type: 'Polygon',
          coordinates: [[[10.12345, 20.98765], [10.22345, 20.98765], [10.22345, 21.08765], [10.12345, 20.98765]]],
        },
        properties: { name: 'BIG' },
      },
      {
        type: 'Feature',
        geometry: {
          type: 'Polygon',
          coordinates: [[[10.0, 20.0], [10.001, 20.0], [10.001, 20.001], [10.0, 20.0]]],
        },
        properties: { name: 'TINY' },
      },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].properties.name).toBe('BIG');
    expect(out[0].geometry.coordinates[0][0]).toEqual([10.123, 20.988]);
  });

  it('finds and round-trips server/data/combined_airspaces.geojson.gz', () => {
    const serverDir = path.resolve(import.meta.dirname, '../..');
    const asset = findLocalAirspacesAsset(serverDir);
    expect(asset).not.toBeNull();
    expect(asset?.gzipped).toBe(true);
    const fc = readLocalAirspaces(serverDir);
    expect(fc?.type).toBe('FeatureCollection');
    expect(fc?.features.length).toBeGreaterThan(3000);
  });
});

describe('fnoSurrogate honest fallback', () => {
  const prevEndpoint = process.env.FNO_ONNX_ENDPOINT;

  afterEach(() => {
    if (prevEndpoint === undefined) delete process.env.FNO_ONNX_ENDPOINT;
    else process.env.FNO_ONNX_ENDPOINT = prevEndpoint;
  });

  it('reports surrogate unavailable and falls back to wrf-lite when no endpoint is configured', async () => {
    delete process.env.FNO_ONNX_ENDPOINT;
    expect(isFnoEndpointConfigured()).toBe(false);

    const mockEngine = {
      runSimulation: async () => ({
        id: 'sim-1',
        status: 'complete',
        durationMs: 5,
        logs: [],
        result: {
          temperature: [[[20]]],
          precipitation: [[1]],
          wind: [[[[3]], [[4]]]],
        },
      }),
    } as unknown as SimulationEngine;

    const pred = await runFnoPrediction(mockEngine, { lat: 10, lon: 77, leadDays: 2 });
    expect(pred.source).toBe('wrf-lite');
    expect(pred.surrogateAvailable).toBe(false);
    expect(pred.output.temperature).toEqual([[20]]);
    expect(pred.output.precipitation).toEqual([[1]]);
    expect(pred.output.windSpeed).toEqual([[3]]);
  });
});

describe('localAiManager idle auto-unload', () => {
  const prevIdle = process.env.LLAMA_IDLE_TIMEOUT_MS;

  afterEach(() => {
    if (prevIdle === undefined) delete process.env.LLAMA_IDLE_TIMEOUT_MS;
    else process.env.LLAMA_IDLE_TIMEOUT_MS = prevIdle;
  });

  it('scales idle unload timeout by RAM tier and honors env override', () => {
    delete process.env.LLAMA_IDLE_TIMEOUT_MS;
    expect(resolveIdleUnloadMs({ ramTotalGb: 8.0 })).toBe(5 * 60 * 1000);
    expect(resolveIdleUnloadMs({ ramTotalGb: 16.0 })).toBe(15 * 60 * 1000);
    expect(resolveIdleUnloadMs({ ramTotalGb: 32.0 })).toBe(30 * 60 * 1000);

    process.env.LLAMA_IDLE_TIMEOUT_MS = '0';
    expect(resolveIdleUnloadMs({ ramTotalGb: 8.0 })).toBe(0);
  });
});

describe('kaggle flood-sim metadata', () => {
  it('does not request GPU accelerator for pure-NumPy flood kernel', () => {
    const metaPath = path.resolve(import.meta.dirname, '../../../kaggle-kernels/flood-sim/kernel-metadata.json');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    expect(meta.enable_gpu).toBe(false);
  });
});
