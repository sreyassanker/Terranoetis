/**
 * Physiological Heat-Survival Engine (Wet-Bulb & Uncompensable Stress Hours).
 *
 * Scientific basis:
 * - Stull, R. (2011). Wet-Bulb Temperature from Relative Humidity and Air
 *   Temperature. Journal of Applied Meteorology and Climatology, 50, 2267-2269.
 * - Vecellio, D. J., Kong, Q., Kenney, W. L., & Huber, M. (2023). Greatly
 *   enhanced risk to humans as a consequence of empirically determined lower
 *   moist heat stress tolerance. PNAS, 120(42), e2305427120.
 *   doi:10.1073/pnas.2305427120
 * - Vanos, J., Guzman-Echavarria, G., Baldwin, J. W., Bongers, C., Ebi, K. L.,
 *   & Jay, O. (2023). A physiological approach for assessing human survivability
 *   and liveability to heat in a changing climate. Nature Communications, 14, 7653.
 *   doi:10.1038/s41467-023-43121-5
 *
 * Key insight from both papers: uncompensable/dangerous heat stress occurs well
 * below the theoretical 35 C wet-bulb limit (roughly 30-31 C Tw for young healthy
 * adults and ~26-28 C Tw for older adults or high exertion), and elevated night Tw
 * prevents physiological recovery.
 */

export type HeatRiskLevel = 'low' | 'caution' | 'extreme-caution' | 'danger' | 'critical';

export interface HourlyHeatSample {
  timeIso: string;
  tempC: number;
  relativeHumidityPct: number;
  wetBulbC: number;
  isNight: boolean;
  riskYoungHealthy: boolean;
  riskOlderVulnerable: boolean;
}

export interface HeatSurvivalAssessment {
  riskLevel: HeatRiskLevel;
  maxWetBulbC: number;
  maxTempC: number;
  maxNightWetBulbC: number;
  uncompensableHoursYoung: number;
  uncompensableHoursOlder: number;
  dangerousNightHours: number;
  peakTimeIso: string | null;
  guidance: string;
  reference: string;
  hourlyPreview: HourlyHeatSample[];
}

/** Stull (2011) empirical wet-bulb approximation (accurate within ~0.3 C for RH 5-99%). */
export function computeWetBulbStull(tempC: number, relativeHumidityPct: number): number {
  const T = tempC;
  const RH = Math.min(99, Math.max(5, relativeHumidityPct));
  const tw =
    T * Math.atan(0.151977 * Math.pow(RH + 8.313659, 0.5)) +
    Math.atan(T + RH) -
    Math.atan(RH - 1.676331) +
    0.00391838 * Math.pow(RH, 1.5) * Math.atan(0.023101 * RH) -
    4.686035;
  return Math.round(tw * 10) / 10;
}

export function evaluateHeatSurvival(
  timesIso: string[],
  tempsC: number[],
  humiditiesPct: number[],
): HeatSurvivalAssessment {
  const count = Math.min(timesIso.length, tempsC.length, humiditiesPct.length, 48);
  let maxWetBulbC = -Infinity;
  let maxTempC = -Infinity;
  let maxNightWetBulbC = -Infinity;
  let uncompensableHoursYoung = 0;
  let uncompensableHoursOlder = 0;
  let dangerousNightHours = 0;
  let peakTimeIso: string | null = null;
  const hourlyPreview: HourlyHeatSample[] = [];

  for (let i = 0; i < count; i++) {
    const t = Number(tempsC[i]);
    const rh = Number(humiditiesPct[i]);
    if (!Number.isFinite(t) || !Number.isFinite(rh)) continue;

    const tw = computeWetBulbStull(t, rh);
    const iso = String(timesIso[i] || '');
    const hourMatch = iso.match(/T(\d{2}):/);
    const hour = hourMatch ? Number(hourMatch[1]) : 12;
    const isNight = hour >= 19 || hour < 6;

    // Empirical thresholds aligned with Vecellio (2023) & Vanos (2023):
    // Young healthy light-activity uncompensability begins near ~30.5 C Tw (or extreme dry heat >=46 C).
    // Older/vulnerable adults face critical limits near ~27 C Tw (or >=41 C dry heat).
    const riskYoungHealthy = tw >= 30.5 || t >= 46;
    const riskOlderVulnerable = tw >= 27.0 || t >= 41;

    if (riskYoungHealthy) uncompensableHoursYoung++;
    if (riskOlderVulnerable) uncompensableHoursOlder++;
    if (isNight && tw >= 25.0) dangerousNightHours++;

    if (tw > maxWetBulbC) {
      maxWetBulbC = tw;
      peakTimeIso = iso || null;
    }
    if (t > maxTempC) maxTempC = t;
    if (isNight && tw > maxNightWetBulbC) maxNightWetBulbC = tw;

    if (hourlyPreview.length < 24) {
      hourlyPreview.push({
        timeIso: iso,
        tempC: Math.round(t * 10) / 10,
        relativeHumidityPct: Math.round(rh),
        wetBulbC: tw,
        isNight,
        riskYoungHealthy,
        riskOlderVulnerable,
      });
    }
  }

  if (!Number.isFinite(maxWetBulbC)) maxWetBulbC = 0;
  if (!Number.isFinite(maxTempC)) maxTempC = 0;
  if (!Number.isFinite(maxNightWetBulbC)) maxNightWetBulbC = 0;

  let riskLevel: HeatRiskLevel = 'low';
  let guidance = 'Wet-bulb conditions remain within compensable thermoregulatory limits.';
  if (uncompensableHoursYoung >= 1 || maxWetBulbC >= 30.5) {
    riskLevel = 'critical';
    guidance =
      'Critical uncompensable heat stress possible even for healthy adults (below classic 35 C Tw limit). Move indoors to active cooling, hydrate continuously, halt outdoor exertion.';
  } else if (uncompensableHoursOlder >= 2 || maxWetBulbC >= 27.5) {
    riskLevel = 'danger';
    guidance =
      'Dangerous moist heat for older adults, children, and outdoor workers. Prioritize cooling shelters, shade, water access, and check vulnerable neighbors.';
  } else if (maxWetBulbC >= 25.0 || dangerousNightHours >= 4) {
    riskLevel = 'extreme-caution';
    guidance =
      'Sustained humid heat or poor overnight recovery (Tw >=25 C). Limit peak midday exertion and maintain hydration through evening.';
  } else if (maxWetBulbC >= 22.0) {
    riskLevel = 'caution';
    guidance = 'Moderate thermal load during warm hours; take shaded breaks if working outdoors.';
  }

  return {
    riskLevel,
    maxWetBulbC,
    maxTempC: Math.round(maxTempC * 10) / 10,
    maxNightWetBulbC,
    uncompensableHoursYoung,
    uncompensableHoursOlder,
    dangerousNightHours,
    peakTimeIso,
    guidance,
    reference:
      'Vecellio et al. (2023) PNAS doi:10.1073/pnas.2305427120; Vanos et al. (2023) Nat. Commun. doi:10.1038/s41467-023-43121-5',
    hourlyPreview,
  };
}
