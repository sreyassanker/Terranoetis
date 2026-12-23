import { SimulationEngine } from './simulationEngine';
import { logger } from '../observability/logger';
import { runWrfSimulation } from './wrfLite';

export interface FnoInputs {
  lat: number;
  lon: number;
  leadDays: number;
  terrain?: number[][];
}

export interface FnoOutputs {
  temperature: number[][];
  precipitation: number[][];
  windSpeed: number[][];
  confidence: number;
}

export interface FnoPrediction {
  output: FnoOutputs;
  source: 'fno-surrogate' | 'wrf-lite';
  surrogateAvailable: boolean;
  latencyMs: number;
}

const CONFIDENCE_THRESHOLD = 0.7;

/**
 * Returns true only when an external FNO inference endpoint is configured via
 * FNO_ONNX_ENDPOINT. Local ONNX runtime/weights are intentionally not bundled
 * to keep memory and disk footprint minimal.
 */
export function isFnoEndpointConfigured(): boolean {
  return Boolean(process.env.FNO_ONNX_ENDPOINT?.trim());
}

async function callRemoteFnoEndpoint(inputs: FnoInputs): Promise<FnoOutputs | null> {
  const endpoint = process.env.FNO_ONNX_ENDPOINT?.trim();
  if (!endpoint) return null;

  const resp = await fetch(endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(inputs),
    signal: AbortSignal.timeout(15000),
  });
  if (!resp.ok) {
    throw new Error(`Remote FNO endpoint returned HTTP ${resp.status}`);
  }
  const data = (await resp.json()) as Partial<FnoOutputs>;
  if (
    !Array.isArray(data.temperature) ||
    !Array.isArray(data.precipitation) ||
    !Array.isArray(data.windSpeed) ||
    typeof data.confidence !== 'number'
  ) {
    throw new Error('Remote FNO endpoint returned an invalid payload');
  }
  return {
    temperature: data.temperature,
    precipitation: data.precipitation,
    windSpeed: data.windSpeed,
    confidence: data.confidence,
  };
}

export async function runFnoPrediction(
  engine: SimulationEngine,
  inputs: FnoInputs,
): Promise<FnoPrediction> {
  const start = Date.now();
  validateFnoInputs(inputs);

  const surrogateAvailable = isFnoEndpointConfigured();

  if (surrogateAvailable) {
    try {
      const remoteOutput = await callRemoteFnoEndpoint(inputs);
      if (remoteOutput) {
        const latencyMs = Date.now() - start;
        logger.info({ confidence: remoteOutput.confidence, latency: latencyMs }, 'Remote FNO surrogate prediction');
        return { output: remoteOutput, source: 'fno-surrogate', surrogateAvailable: true, latencyMs };
      }
    } catch (e) {
      logger.warn({ err: (e as Error).message }, 'Remote FNO endpoint failed, falling back to WRF-lite');
    }
  } else {
    logger.debug('FNO_ONNX_ENDPOINT not configured; using WRF-lite fallback');
  }

  const wrfResult = await runWrfSimulation(engine, {
    duration: inputs.leadDays * 24,
    ...(inputs.terrain ? { terrain: inputs.terrain } : {}),
  });

  const latencyMs = Date.now() - start;

  if (wrfResult.status === 'complete' && wrfResult.result) {
    const wrfOut = wrfResult.result as Record<string, unknown>;
    const precip = (wrfOut.precipitation as number[][]) || [];
    const wind = (wrfOut.wind as number[][][]) || [];
    const temp = (wrfOut.temperature as number[][][]) || [];

    const lastTemp = temp[temp.length - 1] || [];
    const lastWind = wind[wind.length - 1] || [];

    if (lastTemp.length === 0 || lastWind.length === 0 || precip.length === 0) {
      throw new Error('FNO fallback WRF-lite returned empty data');
    }

    const avgWindSpeed: number[][] = ((lastWind as unknown as [number[][], number[][]])[0]).map((row: number[]) =>
      row.map(Math.abs),
    );

    return {
      output: {
        temperature: lastTemp,
        precipitation: precip,
        windSpeed: avgWindSpeed,
        confidence: 0.65,
      },
      source: 'wrf-lite',
      surrogateAvailable,
      latencyMs,
    };
  }

  throw new Error('Both remote FNO surrogate and WRF-lite fallback failed');
}

function validateFnoInputs(inputs: FnoInputs): void {
  if (inputs.lat < -90 || inputs.lat > 90) {
    throw new Error('lat must be -90 to 90');
  }
  if (inputs.lon < -180 || inputs.lon > 180) {
    throw new Error('lon must be -180 to 180');
  }
  if (inputs.leadDays < 1 || inputs.leadDays > 10) {
    throw new Error('leadDays must be 1-10');
  }
}

export function shouldUseSurrogate(confidence: number): boolean {
  return confidence >= CONFIDENCE_THRESHOLD;
}

export async function getFastPrediction(
  engine: SimulationEngine,
  lat: number,
  lon: number,
  leadDays: number,
): Promise<FnoPrediction> {
  const start = Date.now();
  const result = await runFnoPrediction(engine, { lat, lon, leadDays });

  if (result.source === 'fno-surrogate' && !shouldUseSurrogate(result.output.confidence)) {
    logger.info({ confidence: result.output.confidence }, 'FNO confidence too low, re-running with WRF-lite');
    const wrfResult = await runWrfSimulation(engine, {
      duration: leadDays * 24,
    });

    if (wrfResult.status === 'complete' && wrfResult.result) {
      const wrfOut = wrfResult.result as Record<string, unknown>;
      return {
        output: {
          temperature: (wrfOut.temperature as number[][][])?.slice(-1)[0] || result.output.temperature,
          precipitation: (wrfOut.precipitation as number[][]) || result.output.precipitation,
          windSpeed:
            (((wrfOut.wind as number[][][])?.slice(-1)[0] || []) as unknown as number[][][])[0]?.map((row: number[]) =>
              row.map(Math.abs),
            ) || [],
          confidence: 0.65,
        },
        source: 'wrf-lite',
        surrogateAvailable: result.surrogateAvailable,
        latencyMs: Date.now() - start,
      };
    }
  }

  return result;
}
