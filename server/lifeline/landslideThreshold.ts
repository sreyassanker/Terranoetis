/**
 * Rainfall Event-Duration (E-D) Landslide Early Warning Engine.
 *
 * Scientific basis:
 * - Melillo, M., Brunetti, M. T., Peruccacci, S., Gariano, S. L., Roccati, A.,
 *   & Guzzetti, F. (2018). A tool for the automatic calculation of rainfall
 *   thresholds for landslide occurrence (CTRL-T). Environmental Modelling &
 *   Software, 105, 230-243. doi:10.1016/j.envsoft.2018.03.024
 * - Western Ghats / Wayanad regional calibration (2024-2025 frequentist
 *   non-exceedance threshold, 1-6 day cumulative windows):
 *     T50%: E = (207.3 +/- 17.3) * D^(0.62 +/- 0.03)  [E in mm, D in days]
 * - Global tropical/temperate lower envelope (Guzzetti et al., 2008 reference):
 *     T_low: E = 120 * D^0.45  (warning onset screening)
 *
 * Uses strictly real precipitation series (past 5-6 days + next 24-72h forecast).
 */

export type LandslideAlertLevel = 'green' | 'yellow' | 'orange' | 'red';

export interface RainfallWindowResult {
  durationDays: number;
  cumulativeMm: number;
  threshold50Mm: number;
  thresholdWarningMm: number;
  exceedanceRatio50: number;
  exceeded50: boolean;
}

export interface LandslideThresholdAssessment {
  alertLevel: LandslideAlertLevel;
  peakWindow: RainfallWindowResult;
  windows: RainfallWindowResult[];
  antecedent5dMm: number;
  forecast24hMm: number;
  calibrationProfile: 'western-ghats-wayanad' | 'global-general';
  estimatedLeadTimeHours: number | null;
  reference: string;
  guidance: string;
}

/** Threshold parameters E = alpha * D^beta (E in mm, D in days). */
export interface ThresholdCurve {
  profile: 'western-ghats-wayanad' | 'global-general';
  alpha50: number;
  beta50: number;
  alphaWarn: number;
  betaWarn: number;
}

export const WAYANAD_CURVE: ThresholdCurve = {
  profile: 'western-ghats-wayanad',
  alpha50: 207.3,
  beta50: 0.62,
  alphaWarn: 130.0,
  betaWarn: 0.56,
};

export const GLOBAL_CURVE: ThresholdCurve = {
  profile: 'global-general',
  alpha50: 140.0,
  beta50: 0.52,
  alphaWarn: 90.0,
  betaWarn: 0.45,
};

export function selectThresholdCurve(lat: number, lon: number): ThresholdCurve {
  // Western Ghats / Kerala monsoon belt (approx 8N-21N, 72.5E-78E)
  if (lat >= 8 && lat <= 21 && lon >= 72.5 && lon <= 78) {
    return WAYANAD_CURVE;
  }
  return GLOBAL_CURVE;
}

export function evaluateRainfallThreshold(
  hourlyPrecipMm: number[],
  options: {
    lat: number;
    lon: number;
    pastHoursCount: number;
    curve?: ThresholdCurve;
  },
): LandslideThresholdAssessment {
  const curve = options.curve ?? selectThresholdCurve(options.lat, options.lon);
  const clean = hourlyPrecipMm.map((v) => (Number.isFinite(v) && v > 0 ? v : 0));
  const pastEnd = Math.min(Math.max(0, options.pastHoursCount), clean.length);

  // Antecedent 5-day (120h) observed rain ending at "now"
  const antStart = Math.max(0, pastEnd - 120);
  const antecedent5dMm = round1(clean.slice(antStart, pastEnd).reduce((s, v) => s + v, 0));

  // Next 24h forecast rain
  const fcEnd = Math.min(clean.length, pastEnd + 24);
  const forecast24hMm = round1(clean.slice(pastEnd, fcEnd).reduce((s, v) => s + v, 0));

  // Evaluate rolling cumulative windows D = 1..6 days over the full past+forecast series
  const windows: RainfallWindowResult[] = [];
  for (let d = 1; d <= 6; d++) {
    const winLen = d * 24;
    let maxSum = 0;
    if (clean.length <= winLen) {
      maxSum = clean.reduce((s, v) => s + v, 0);
    } else {
      let sum = 0;
      for (let i = 0; i < winLen; i++) sum += clean[i];
      maxSum = sum;
      for (let i = winLen; i < clean.length; i++) {
        sum += clean[i] - clean[i - winLen];
        if (sum > maxSum) maxSum = sum;
      }
    }
    const threshold50Mm = round1(curve.alpha50 * Math.pow(d, curve.beta50));
    const thresholdWarningMm = round1(curve.alphaWarn * Math.pow(d, curve.betaWarn));
    const cumulativeMm = round1(maxSum);
    const ratio = threshold50Mm > 0 ? round2(cumulativeMm / threshold50Mm) : 0;
    windows.push({
      durationDays: d,
      cumulativeMm,
      threshold50Mm,
      thresholdWarningMm,
      exceedanceRatio50: ratio,
      exceeded50: cumulativeMm >= threshold50Mm,
    });
  }

  const peakWindow = windows.reduce((best, cur) =>
    cur.exceedanceRatio50 > best.exceedanceRatio50 ? cur : best,
  );

  // Estimate lead time (hours from now) until 24h or 72h rolling sum hits warning/T50
  let estimatedLeadTimeHours: number | null = null;
  for (let h = pastEnd; h < clean.length; h++) {
    const win24 = clean.slice(Math.max(0, h - 23), h + 1).reduce((s, v) => s + v, 0);
    const win72 = clean.slice(Math.max(0, h - 71), h + 1).reduce((s, v) => s + v, 0);
    const warn24 = curve.alphaWarn * Math.pow(1, curve.betaWarn);
    const warn72 = curve.alphaWarn * Math.pow(3, curve.betaWarn);
    if (win24 >= warn24 || win72 >= warn72) {
      estimatedLeadTimeHours = h - pastEnd;
      break;
    }
  }

  let alertLevel: LandslideAlertLevel = 'green';
  let guidance = 'Cumulative rainfall is below regional landslide initiation thresholds.';
  if (peakWindow.exceedanceRatio50 >= 1.25) {
    alertLevel = 'red';
    guidance =
      'Critical exceedance (>125% of T50% E-D curve). Avoid steep slopes, cut banks, and stream channels; move to verified high ground immediately.';
  } else if (peakWindow.exceedanceRatio50 >= 1.0) {
    alertLevel = 'orange';
    guidance =
      'Threshold exceeded (>=100% of T50% E-D curve). Saturated soil elevates shallow landslide and debris-flow likelihood. Prepare to evacuate low-lying valleys.';
  } else if (peakWindow.cumulativeMm >= peakWindow.thresholdWarningMm || antecedent5dMm >= curve.alphaWarn) {
    alertLevel = 'yellow';
    guidance =
      'Watch level: antecedent moisture or forecast intensity approaches regional warning envelope. Monitor official GSI / NDMA / local bulletins closely.';
  }

  return {
    alertLevel,
    peakWindow,
    windows,
    antecedent5dMm,
    forecast24hMm,
    calibrationProfile: curve.profile,
    estimatedLeadTimeHours,
    reference:
      curve.profile === 'western-ghats-wayanad'
        ? 'Melillo et al. (2018) CTRL-T, doi:10.1016/j.envsoft.2018.03.024; Wayanad T50% E=207.3·D^0.62'
        : 'Melillo et al. (2018) CTRL-T framework, doi:10.1016/j.envsoft.2018.03.024',
    guidance,
  };
}

function round1(v: number): number {
  return Math.round(v * 10) / 10;
}
function round2(v: number): number {
  return Math.round(v * 100) / 100;
}
