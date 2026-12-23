/**
 * Hydrodynamic Flood Passability Classifier (Pedestrians & Vehicles).
 *
 * Scientific basis:
 * - Arrighi, C., Oumeraci, H., & Castelli, F. (2017). Hydrodynamics of
 *   pedestrians' instability in floodwaters. Hydrology and Earth System Sciences
 *   (HESS), 21, 515-531. doi:10.5194/hess-21-515-2017
 *
 * Uses depth (h, m), depth-averaged velocity (v, m/s), Froude number
 * Fr = v / sqrt(g * h), and depth-velocity product D = h * v (m^2/s) to
 * translate hydrodynamic simulation grids into actionable road passability.
 */

export type PassabilityStatus =
  | 'passable'
  | 'walk-caution'
  | 'pedestrian-unsafe'
  | 'vehicle-unsafe';

export interface PassabilityResult {
  depthM: number;
  velocityMps: number;
  froudeNumber: number;
  depthVelocityProduct: number;
  pedestrianSafe: boolean;
  vehicleSafe: boolean;
  status: PassabilityStatus;
  guidance: string;
  reference: string;
}

const GRAVITY = 9.80665;
const REFERENCE = 'Arrighi et al. (2017), HESS, doi:10.5194/hess-21-515-2017';

export function classifyFloodPassability(depthM: number, velocityMps: number): PassabilityResult {
  const h = Number.isFinite(depthM) && depthM > 0 ? depthM : 0;
  const v = Number.isFinite(velocityMps) && velocityMps > 0 ? velocityMps : 0;

  if (h < 0.05) {
    return {
      depthM: round3(h),
      velocityMps: round3(v),
      froudeNumber: 0,
      depthVelocityProduct: 0,
      pedestrianSafe: true,
      vehicleSafe: true,
      status: 'passable',
      guidance: 'Surface dry or negligible sheet flow (<5 cm).',
      reference: REFERENCE,
    };
  }

  const froude = v / Math.sqrt(GRAVITY * h);
  const hv = h * v;

  // Conservative stability thresholds aligned with Arrighi et al. (2017)
  // sliding/toppling envelopes for adult pedestrians and standard passenger cars:
  // - Passenger vehicles: unsafe when h >= 0.30 m or hv >= 0.45 m^2/s (buoyancy/drag).
  // - Adult pedestrians: unsafe when h >= 0.50 m or hv >= 0.50 m^2/s or (h >= 0.25 && Fr >= 0.8).
  // - Caution band: h >= 0.15 m or hv >= 0.20 m^2/s.
  const vehicleUnsafe = h >= 0.30 || hv >= 0.45 || (h >= 0.20 && v >= 2.0);
  const pedestrianUnsafe = h >= 0.50 || hv >= 0.50 || (h >= 0.25 && froude >= 0.8);
  const walkCaution = h >= 0.15 || hv >= 0.20 || froude >= 0.5;

  let status: PassabilityStatus = 'passable';
  let guidance = 'Shallow low-energy water; passable with standard caution.';

  if (pedestrianUnsafe && vehicleUnsafe) {
    status = 'vehicle-unsafe';
    guidance =
      'Critical hazard: impassable for both pedestrians and standard vehicles. Risk of sweeping, stalling, or toppling.';
  } else if (vehicleUnsafe) {
    status = 'vehicle-unsafe';
    guidance =
      'Impassable for passenger vehicles (buoyancy/engine stall risk). Pedestrians must avoid fast currents and submerged drops.';
  } else if (pedestrianUnsafe) {
    status = 'pedestrian-unsafe';
    guidance =
      'High slip/toppling hazard for pedestrians (especially children and elderly). Reroute to higher ground.';
  } else if (walkCaution) {
    status = 'walk-caution';
    guidance =
      'Ankle-to-mid-shin or brisk flow. Proceed slowly only if necessary; prefer alternate elevated route.';
  }

  return {
    depthM: round3(h),
    velocityMps: round3(v),
    froudeNumber: round3(froude),
    depthVelocityProduct: round3(hv),
    pedestrianSafe: !pedestrianUnsafe,
    vehicleSafe: !vehicleUnsafe,
    status,
    guidance,
    reference: REFERENCE,
  };
}

function round3(n: number): number {
  return Math.round(n * 1000) / 1000;
}
