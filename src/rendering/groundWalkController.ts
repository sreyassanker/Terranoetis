/**
 * 3D Ground Walk & Tactical Vehicle Simulator for Cesium.
 *
 * Implements interactive 60 FPS ground exploration:
 * 1. Tactical Ground Vehicle (Rover / Humvee) with 3D model, realistic driving physics,
 *    and third-person chase / first-person cockpit camera views.
 * 2. Human-scale pedestrian walking mode with eye-level perspective and sprint.
 * 3. Low-altitude survey drone view with 360° gimbal tilt.
 * 4. Automatic 3D building streaming and terrain height clamping.
 */

import * as Cesium from 'cesium';
import { sanitizeGlsl } from '../components/kaggle/gpu/cesiumRuntime';
import {
  getTeslaRoadsterGltf,
  WHEEL_PIVOT_FL,
  WHEEL_PIVOT_FR,
  WHEEL_PIVOT_RL,
  WHEEL_PIVOT_RR,
} from './roadsterModel';
import { RoadsterAudioEngine } from './roadsterAudio';
import { hideOsmBuildings, removeOsmBuildings } from './osmBuildings';

export type GroundExplorerMode = 'drive' | 'walk' | 'drone';
export type CameraViewPerspective = 'chase' | 'cockpit';

export interface GroundWalkState {
  lat: number;
  lon: number;
  heading: number; // degrees (0 = N, 90 = E)
  pitch: number;   // degrees (-90 looking down, 0 level horizon)
  speed: number;   // km/h
  mode: GroundExplorerMode;
  perspective: CameraViewPerspective;
  isMoving: boolean;
  copvPressurePsi?: number;   // 0 to 10,000 PSI (SpaceX air pressure)
  flightAltitudeM?: number;   // height above terrain in meters
  isFlying?: boolean;         // SpaceX cold-gas thruster flight active
  isAirborne?: boolean;       // Ballistic free flight / cliff jump active
  isLudicrous?: boolean;      // Ludicrous+ 400+ km/h boost
  autoTurntable?: boolean;    // 360° showcase studio spin active
  targaOpen?: boolean;        // Targa open-air convertible mode
  isAudioMuted?: boolean;     // Sound engine mute state
  steerAngleDeg?: number;     // Dynamic steering yoke angle in degrees (-30 to +30)
  throttlePct?: number;       // 0 to 100% accelerator pedal depression
  brakePct?: number;          // 0 to 100% brake pedal depression
  headlightsOn?: boolean;     // Functional headlights & projector beams active
  odometerKm?: number;        // Authentic Tesla Roadster cumulative odometer reading
  isRaining?: boolean;        // Rain active (triggers automatic wiper)
  rainMode?: 'auto' | 'rain' | 'clear'; // Rain simulation / sensor mode
  wiperActive?: boolean;      // Automatic windshield wiper currently sweeping
  wiperCycleProgress?: number;// 0.0 to 1.0 (for realistic windshield wiper clearing sweep)
}

export type GroundWalkCallback = (state: GroundWalkState) => void;

type RoverModelWithNodes = Cesium.Model & {
  getNode?: (name: string) => { show: boolean } | undefined;
};

export class GroundWalkController {
  private viewer: Cesium.Viewer | null = null;
  private active = false;
  private onUpdate: GroundWalkCallback | null = null;

  // Position & Orientation
  private lat = 0;
  private lon = 0;
  private heading = 0; // radians (0 = North, PI/2 = East)
  private pitch = 0;   // radians
  private currentGroundHeight = 0;
  private mode: GroundExplorerMode = 'drive';
  private perspective: CameraViewPerspective = 'chase';

  // 3D Vehicle Dynamics, Ballistic Free Jump, Landing & Slope Gravity
  private carAltitudeM = 0;              // Absolute ellipsoidal/terrain altitude in meters
  private isAirborne = false;             // Vehicle detached into ballistic free flight / jump
  private lateralVelocityMps = 0;         // Sideways drift / downhill slide velocity (m/s)
  private airbornePitch = 0;              // Aerodynamic pitch angle during free flight
  private airborneRoll = 0;               // Aerodynamic roll angle during free flight
  private suspensionCompressionM = 0;     // Damped suspension impact compression (m)

  // 3D Vehicle Model Primitive
  private roverModel: Cesium.Model | null = null;
  private modelLoadPromise: Promise<void> | null = null;

  // Wheel Scene-Graph Nodes for real-time 60 FPS spinning & steering
  private wheelNodeFL: Cesium.ModelNode | null = null;
  private wheelNodeFR: Cesium.ModelNode | null = null;
  private wheelNodeRL: Cesium.ModelNode | null = null;
  private wheelNodeRR: Cesium.ModelNode | null = null;
  private thrusterNode: Cesium.ModelNode | null = null;
  private verticalThrusterNode: Cesium.ModelNode | null = null;
  private horizontalThrusterNode: Cesium.ModelNode | null = null;
  private yokeNode: Cesium.ModelNode | null = null;
  private initialYokeMatrix: Cesium.Matrix4 | null = null;
  private wheelRollAngle = 0;
  private currentSteerAngle = 0;
  private currentSuspensionTravelY = 0; // Dynamic multi-link suspension droop & impact travel

  // Supersonic cold-gas vapor condensation particle system
  private thrusterParticleSystem: Cesium.ParticleSystem | null = null;
  private static cachedVaporTexture: string | null = null;

  // Vehicle Physics & Dynamics
  private velocityMps = 0; // forward speed in m/s
  private steeringInput = 0; // -1 (left) to +1 (right)
  private throttleInput = 0; // -1 (reverse) to +1 (forward)
  private keysHeld: Record<string, boolean> = {};
  private lastFrameTime = 0;
  private removePreRenderListener: (() => void) | null = null;
  private removeMouseListeners: (() => void) | null = null;
  private removeKeyListeners: (() => void) | null = null;

  // SpaceX Thruster Package & Flight Simulation (COPV 10,000 PSI)
  private copvPressurePsi = 10000;
  private flightAltitudeM = 0;
  private verticalVelocityMps = 0;
  private isFlying = false;
  private manualFlyInput = false;
  private manualLudicrousInput = false;
  private get isLudicrous(): boolean {
    return this.manualLudicrousInput || !!this.keysHeld['ShiftLeft'] || !!this.keysHeld['ShiftRight'];
  }

  // Vehicle Headlights, Taillights & Odometer
  private headlightsOn = false; // Default OFF
  private odometerKm = 12480.0;
  private hoverCushionEntity: Cesium.Entity | null = null;
  private thrusterGlowEntity: Cesium.Entity | null = null;
  private brakeLightNode: Cesium.ModelNode | null = null;
  private headlightBeamEntity: Cesium.Entity | null = null;
  private headlightStripNode: Cesium.ModelNode | null = null;
  private headlight001Node: Cesium.ModelNode | null = null;
  private headlight002Node: Cesium.ModelNode | null = null;
  private headlight14Node: Cesium.ModelNode | null = null;
  private headlightLeds: Cesium.ModelNode[] = [];
  private taillightLeds: Cesium.ModelNode[] = [];
  private static cachedHeadlightTexture: string | null = null;
  private manualThrottleInput = 0;
  private manualSteerInput = 0;
  private autoTurntable = false;
  private targaOpen = false;
  private wasFlying = false;
  private audioEngine: RoadsterAudioEngine | null = null;

  // Windshield Wiper & Automatic Rain Simulation
  private wiperNode: Cesium.ModelNode | null = null;
  private initialWiperMatrix: Cesium.Matrix4 | null = null;
  private currentWiperAngle = 0;
  private wiperCycleTime = 0;
  private isRaining = false;
  private rainMode: 'auto' | 'rain' | 'clear' = 'auto';
  private rainStage: Cesium.PostProcessStage | null = null;
  private rainParticleSystem: Cesium.ParticleSystem | null = null;
  private static cachedRainTexture: string | null = null;
  private lastWeatherCheckTime = 0;
  private rainShaderTime = 0;

  // Multi-point terrain slope conformance & anti-submersion tracking
  private currentSlopePitch = 0;
  private currentSlopeRoll = 0;

  // Mouse orbit and look tracking
  private isMouseDown = false;
  private lastMouseX = 0;
  private lastMouseY = 0;
  private mouseYawOffset = 0;
  private mousePitchOffset = 0;
  private orbitDistanceMultiplier = 1.0;
  private yawFlingVelocity = 0;

  // Cached camera controller states to restore on exit
  private prevRotateState = true;
  private prevZoomState = true;
  private prevTiltState = true;
  private prevLookState = true;

  // Scratch objects for zero GC pressure
  private readonly scratchCarto = new Cesium.Cartographic();
  private readonly scratchPos = new Cesium.Cartesian3();

  constructor() {}

  get isActive(): boolean {
    return this.active;
  }

  get currentMode(): GroundExplorerMode {
    return this.mode;
  }

  get currentPerspective(): CameraViewPerspective {
    return this.perspective;
  }

  /**
   * Start 3D Ground Exploration mode at coordinates.
   */
  start(
    viewer: Cesium.Viewer,
    initialLat: number,
    initialLon: number,
    initialHeadingDeg = 0,
    callback?: GroundWalkCallback,
    initialMode: GroundExplorerMode = 'drive',
  ): void {
    if (this.active) this.stop(0);
    this.viewer = viewer;
    this.active = true;
    this.onUpdate = callback ?? null;
    this.mode = initialMode;
    this.perspective = initialMode === 'drive' ? 'chase' : 'cockpit';
    this.velocityMps = 0;
    this.mouseYawOffset = 0;
    this.mousePitchOffset = 0;
    this.orbitDistanceMultiplier = 1.0;
    this.copvPressurePsi = 10000;
    this.flightAltitudeM = 0;
    this.verticalVelocityMps = 0;
    this.isFlying = false;
    this.carAltitudeM = 0;
    this.isAirborne = false;
    this.lateralVelocityMps = 0;
    this.airbornePitch = 0;
    this.airborneRoll = 0;
    this.suspensionCompressionM = 0;
    this.manualFlyInput = false;
    this.manualLudicrousInput = false;
    this.manualThrottleInput = 0;
    this.manualSteerInput = 0;
    this.autoTurntable = false;
    this.mouseYawOffset = 0;
    this.mousePitchOffset = 0;
    this.yawFlingVelocity = 0;

    this.lat = initialLat;
    this.lon = initialLon;
    this.heading = Cesium.Math.toRadians(initialHeadingDeg);
    this.pitch = Cesium.Math.toRadians(-8); // slight forward glance

    // 1. Save and disable Cesium default camera interaction
    const ctrl = viewer.scene.screenSpaceCameraController;
    this.prevRotateState = ctrl.enableRotate;
    this.prevZoomState = ctrl.enableZoom;
    this.prevTiltState = ctrl.enableTilt;
    this.prevLookState = ctrl.enableLook;

    ctrl.enableRotate = false;
    ctrl.enableZoom = false;
    ctrl.enableTilt = false;
    ctrl.enableLook = false;

    // 3. Sample ground elevation & slope conformity
    if (this.mode === 'drive') {
      const sample = this.sampleTerrainMultiPoint(this.lat, this.lon, this.heading, 0, 0);
      this.currentSlopePitch = sample.targetPitch;
      this.currentSlopeRoll = sample.targetRoll;
      this.currentGroundHeight = sample.maxRequiredCenter;
      this.carAltitudeM = this.currentGroundHeight;
      this.airbornePitch = this.currentSlopePitch;
      this.airborneRoll = this.currentSlopeRoll;
    } else {
      this.currentGroundHeight = this.sampleGroundHeight(this.lat, this.lon);
      this.carAltitudeM = this.currentGroundHeight;
    }

    // 4. Spawn 3D Vehicle Model if in drive mode
    if (this.mode === 'drive') {
      this.spawnVehicleModel();
      this.audioEngine = new RoadsterAudioEngine();
      this.audioEngine.start();
    }

    // 5. Position camera
    this.applyCameraTransform();

    // 6. Attach input handlers
    this.attachListeners();
    this.lastFrameTime = performance.now();

    // 7. 60 FPS physics & render loop
    const onPreRender = () => this.updateFrame();
    viewer.scene.preRender.addEventListener(onPreRender);
    this.removePreRenderListener = () => {
      if (!viewer.isDestroyed()) {
        viewer.scene.preRender.removeEventListener(onPreRender);
      }
    };
  }

  /**
   * Stop exploration and restore standard globe interaction.
   */
  stop(revertAltitude = 380): void {
    if (!this.active) return;
    this.active = false;

    if (this.removePreRenderListener) {
      this.removePreRenderListener();
      this.removePreRenderListener = null;
    }

    if (this.removeKeyListeners) {
      this.removeKeyListeners();
      this.removeKeyListeners = null;
    }

    if (this.removeMouseListeners) {
      this.removeMouseListeners();
      this.removeMouseListeners = null;
    }

    this.keysHeld = {};
    this.removeVehicleModel();
    if (this.audioEngine) {
      this.audioEngine.stop();
      this.audioEngine = null;
    }
    hideOsmBuildings();
    if (this.viewer && !this.viewer.isDestroyed()) {
      removeOsmBuildings(this.viewer);
    }

    if (this.viewer && !this.viewer.isDestroyed()) {
      const ctrl = this.viewer.scene.screenSpaceCameraController;
      ctrl.enableRotate = this.prevRotateState;
      ctrl.enableZoom = this.prevZoomState;
      ctrl.enableTilt = this.prevTiltState;
      ctrl.enableLook = this.prevLookState;

      const cam = this.viewer.scene.camera as unknown as { frustum?: { near: number; fov?: number } } | undefined;
      if (cam?.frustum) {
        cam.frustum.fov = Cesium.Math.toRadians(60);
        cam.frustum.near = 0.1;
      }

      if (revertAltitude > 0) {
        this.viewer.camera.flyTo({
          destination: Cesium.Cartesian3.fromDegrees(this.lon, this.lat, revertAltitude),
          orientation: {
            heading: this.heading,
            pitch: Cesium.Math.toRadians(-38),
            roll: 0,
          },
          duration: 1.4,
          easingFunction: Cesium.EasingFunction.QUADRATIC_IN_OUT,
        });
      }
    }

    this.viewer = null;
    this.onUpdate = null;
  }

  setMode(mode: GroundExplorerMode): void {
    this.mode = mode;
    if (mode === 'drive') {
      this.perspective = 'chase';
      this.spawnVehicleModel();
      if (!this.audioEngine) {
        this.audioEngine = new RoadsterAudioEngine();
        this.audioEngine.start();
      }
    } else {
      this.perspective = 'cockpit';
      this.removeVehicleModel();
      if (this.audioEngine) {
        this.audioEngine.stop();
        this.audioEngine = null;
      }
    }
    this.applyCameraTransform();
  }

  togglePerspective(): CameraViewPerspective {
    if (this.mode === 'drive') {
      this.perspective = this.perspective === 'chase' ? 'cockpit' : 'chase';
      if (this.perspective === 'cockpit') {
        this.mouseYawOffset = 0;
        this.mousePitchOffset = 0;
        this.yawFlingVelocity = 0;
        if (!this.targaOpen) {
          this.stopRainEffect();
        }
      }
      if (this.roverModel) {
        this.roverModel.show = true; // In cockpit view, dashboard, steering yoke & hood remain visible!
        this.updateRoofVisibility();
      }
      this.applyCameraTransform();
      this.emitUpdate();
    }
    return this.perspective;
  }

  setPerspective(p: CameraViewPerspective): void {
    if (this.mode === 'drive') {
      this.perspective = p;
      if (this.perspective === 'cockpit') {
        this.mouseYawOffset = 0;
        this.mousePitchOffset = 0;
        this.yawFlingVelocity = 0;
        if (!this.targaOpen) {
          this.stopRainEffect();
        }
      }
      if (this.roverModel) {
        this.roverModel.show = true;
        this.updateRoofVisibility();
      }
      this.applyCameraTransform();
      this.emitUpdate();
    }
  }

  private emitUpdate(): void {
    if (this.onUpdate) {
      this.onUpdate({
        lat: this.lat,
        lon: this.lon,
        heading: Math.round(Cesium.Math.toDegrees(this.heading)) % 360,
        pitch: Math.round(Cesium.Math.toDegrees(this.pitch)),
        speed: Math.round(Math.abs(this.velocityMps) * 3.6),
        mode: this.mode,
        perspective: this.perspective,
        isMoving: Math.abs(this.velocityMps) > 0.1,
        copvPressurePsi: Math.round(this.copvPressurePsi),
        flightAltitudeM: Math.round(this.flightAltitudeM * 10) / 10,
        isFlying: this.isFlying,
        isLudicrous: this.manualLudicrousInput || !!this.keysHeld['ShiftLeft'] || !!this.keysHeld['ShiftRight'],
        autoTurntable: this.autoTurntable,
        targaOpen: this.targaOpen,
        isAudioMuted: this.audioEngine?.muted ?? false,
        steerAngleDeg: Math.round((this.currentSteerAngle * 180) / Math.PI),
        throttlePct: Math.round(Math.max(0, this.throttleInput) * 100),
        brakePct: Math.round(this.throttleInput < 0 ? Math.abs(this.throttleInput) * 100 : (this.keysHeld['KeyS'] || this.keysHeld['ArrowDown'] ? 100 : 0)),
        headlightsOn: this.headlightsOn,
        odometerKm: Math.round(this.odometerKm * 10) / 10,
        isAirborne: this.isAirborne,
        isRaining: this.isRaining,
        rainMode: this.rainMode,
        wiperActive: this.isRaining || this.currentWiperAngle > 0.01,
        wiperCycleProgress: Math.min(1.0, this.currentWiperAngle / 1.25),
      });
    }
  }

  teleport(lat: number, lon: number, headingDeg?: number): void {
    this.lat = lat;
    this.lon = lon;
    this.velocityMps = 0;
    this.lateralVelocityMps = 0;
    this.verticalVelocityMps = 0;
    this.isAirborne = false;
    this.suspensionCompressionM = 0;
    if (typeof headingDeg === 'number') {
      this.heading = Cesium.Math.toRadians(headingDeg);
    }
    if (this.viewer && !this.viewer.isDestroyed()) {
      if (this.mode === 'drive') {
        const sample = this.sampleTerrainMultiPoint(this.lat, this.lon, this.heading, 0, 0);
        this.currentSlopePitch = sample.targetPitch;
        this.currentSlopeRoll = sample.targetRoll;
        this.currentGroundHeight = sample.maxRequiredCenter;
        this.carAltitudeM = this.currentGroundHeight;
        this.airbornePitch = this.currentSlopePitch;
        this.airborneRoll = this.currentSlopeRoll;
      } else {
        this.scratchCarto.latitude = Cesium.Math.toRadians(this.lat);
        this.scratchCarto.longitude = Cesium.Math.toRadians(this.lon);
        const h = this.viewer.scene.globe.getHeight(this.scratchCarto);
        if (typeof h === 'number' && !Number.isNaN(h)) this.currentGroundHeight = h;
        this.carAltitudeM = this.currentGroundHeight;
      }
      this.updateVehicleModelMatrix();
      this.applyCameraTransform();
    }
  }

  private sampleGroundHeight(lat: number, lon: number): number {
    if (!this.viewer || this.viewer.isDestroyed()) return this.currentGroundHeight;
    this.scratchCarto.latitude = Cesium.Math.toRadians(lat);
    this.scratchCarto.longitude = Cesium.Math.toRadians(lon);

    const gh = this.viewer.scene?.globe?.getHeight(this.scratchCarto);
    if (typeof gh === 'number' && Number.isFinite(gh) && gh >= -500 && gh <= 9000) {
      return Math.max(0, gh);
    }

    if (typeof this.viewer.scene?.sampleHeight === 'function') {
      try {
        const exclude = this.roverModel ? [this.roverModel] : undefined;
        const sh = this.viewer.scene.sampleHeight(this.scratchCarto, exclude);
        if (typeof sh === 'number' && Number.isFinite(sh) && sh >= -500 && sh <= 9000) {
          return Math.max(0, sh);
        }
      } catch { /* sampleHeight requires loaded depth tiles */ }
    }

    return this.currentGroundHeight;
  }

  /**
   * Continuous 3D Multi-Point Terrain Elevation & Hull Anti-Submersion Engine:
   * Evaluates 14 structural contact locations across the 3D vehicle envelope:
   * Nose tip, front splitter tips, wheel contact patches, rocker sills, and rear diffusers.
   * Uses true 3D rotation quaternions so that regardless of pitch, roll, or steep mountain terrain,
   * every single hull edge, tire, and bumper is mathematically guaranteed to stay above the ground.
   */
  private sampleTerrainMultiPoint(
    lat: number,
    lon: number,
    headingRad: number,
    pitchRad?: number,
    rollRad?: number
  ): { targetPitch: number; targetRoll: number; maxRequiredCenter: number; centerH: number } {
    const radLat = Cesium.Math.toRadians(lat);
    const mPerDegLat = 111132.954;
    const mPerDegLon = 111132.954 * Math.max(0.1, Math.cos(radLat));

    // Decoupled vehicle orientation for attitude-aware hull projection:
    // Vehicle frame: +Y = Forward (Nose), +X = Right, +Z = Up
    const effPitch = typeof pitchRad === 'number' ? pitchRad : 0;
    const effRoll = typeof rollRad === 'number' ? rollRad : 0;

    const qHdg = Cesium.Quaternion.fromAxisAngle(Cesium.Cartesian3.UNIT_Z, -headingRad, new Cesium.Quaternion());
    const qPitch = Cesium.Quaternion.fromAxisAngle(Cesium.Cartesian3.UNIT_X, effPitch, new Cesium.Quaternion());
    const qRoll = Cesium.Quaternion.fromAxisAngle(Cesium.Cartesian3.UNIT_Y, -effRoll, new Cesium.Quaternion());
    let qAtt = Cesium.Quaternion.multiply(qHdg, qPitch, new Cesium.Quaternion());
    qAtt = Cesium.Quaternion.multiply(qAtt, qRoll, qAtt);
    const rotM = Cesium.Matrix3.fromQuaternion(qAtt, new Cesium.Matrix3());

    // 14 Critical Contact Envelope Points in Vehicle Frame (+Y Forward, +X Right, +Z Up):
    // Calibrated to 1.5x root scale (4.51m length x 1.97m width):
    // Tire contact patch lowest point is at z = -0.058m relative to model origin:
    const contactPoints = [
      { x: 0, y: 0, z: -0.01 },               // 0: Center Undertray
      { x: -0.80, y: 1.44, z: -0.058 },      // 1: Front Left Tire Contact Patch
      { x: 0.80, y: 1.44, z: -0.058 },       // 2: Front Right Tire Contact Patch
      { x: -0.88, y: -1.43, z: -0.058 },     // 3: Rear Left Tire Contact Patch
      { x: 0.88, y: -1.43, z: -0.058 },      // 4: Rear Right Tire Contact Patch
      { x: 0, y: 2.35, z: 0.04 },             // 5: Front Bumper Center
      { x: -0.85, y: 2.25, z: 0.03 },        // 6: Front Left Splitter Corner
      { x: 0.85, y: 2.25, z: 0.03 },         // 7: Front Right Splitter Corner
      { x: 0, y: 2.40, z: 0.05 },             // 8: Front Shark Nose Leading Edge
      { x: -0.92, y: 0.0, z: -0.01 },        // 9: Left Rocker Sill
      { x: 0.92, y: 0.0, z: -0.01 },         // 10: Right Rocker Sill
      { x: 0, y: -2.30, z: 0.03 },           // 11: Rear Diffuser Center
      { x: -0.90, y: -2.25, z: 0.03 },       // 12: Rear Left Diffuser Corner
      { x: 0.90, y: -2.25, z: 0.03 },        // 13: Rear Right Diffuser Corner
    ];

    const elevations: number[] = [];
    const relUps: number[] = [];

    for (let i = 0; i < contactPoints.length; i++) {
      const pt = contactPoints[i];
      const vLocal = new Cesium.Cartesian3(pt.x, pt.y, pt.z);
      const vENU = Cesium.Matrix3.multiplyByVector(rotM, vLocal, new Cesium.Cartesian3());

      const sLat = lat + vENU.y / mPerDegLat;
      const sLon = lon + vENU.x / mPerDegLon;
      const h = this.sampleGroundHeight(sLat, sLon);
      elevations.push(h);
      relUps.push(vENU.z);
    }

    const centerH = elevations[0];

    // Compute slope pitch across wheelbase (points 1,2 vs 3,4) + front nose ridge (point 5,8)
    const hFrontWheels = (elevations[1] + elevations[2]) * 0.5;
    const hRearWheels = (elevations[3] + elevations[4]) * 0.5;
    const hWheelbasePitch = Math.atan2(hFrontWheels - hRearWheels, 2.87);

    // If terrain rises sharply under the nose overhang, pitch up to follow mountain contour
    const hNoseMax = Math.max(elevations[5], elevations[8]);
    const hNosePitch = Math.atan2(hNoseMax - hRearWheels, 3.83);
    const targetPitch = Math.max(hWheelbasePitch, hNosePitch);

    // Compute slope roll across track width (left wheels vs right wheels)
    const hLeft = (elevations[1] + elevations[3]) * 0.5;
    const hRight = (elevations[2] + elevations[4]) * 0.5;
    const targetRoll = Math.atan2(hRight - hLeft, 1.60);

    // Strict Hull Clearance Floor:
    // For every contact point: Z_center + relUp >= h_terrain + margin
    // => Z_center >= h_terrain - relUp + margin
    const antiSubmersionMargin = 0.012;
    let maxRequiredCenter = centerH + 0.058;

    for (let i = 0; i < contactPoints.length; i++) {
      const h = elevations[i];
      const relUp = relUps[i];
      const reqCenter = h - relUp + antiSubmersionMargin;
      if (reqCenter > maxRequiredCenter) {
        maxRequiredCenter = reqCenter;
      }
    }

    return { targetPitch, targetRoll, maxRequiredCenter, centerH };
  }

  private spawnVehicleModel(): void {
    if (!this.viewer || this.viewer.isDestroyed() || this.roverModel) return;

    const v = this.viewer;
    this.modelLoadPromise = Cesium.Model.fromGltfAsync({
      url: getTeslaRoadsterGltf({
        targaOpen: this.targaOpen,
        showThrusterPlumes: false, // Always load clean car glTF; thrusters use volumetric GPU particles
      }),
      id: 'terranoetis_rover_vehicle',
      scale: 1.0,
      shadows: Cesium.ShadowMode.DISABLED,
    }).then((model) => {
      if (!this.active || v.isDestroyed()) {
        try { model.destroy(); } catch { /* ignore */ }
        return;
      }
      v.scene.primitives.add(model);
      this.roverModel = model;
      model.show = true;

      const grabWheelNodes = () => {
        if (!this.active || model.isDestroyed()) return;
        try {
          this.wheelNodeFL = model.getNode('wheel_fl') ?? null;
          this.wheelNodeFR = model.getNode('wheel_fr') ?? null;
          this.wheelNodeRL = model.getNode('wheel_rl') ?? null;
          this.wheelNodeRR = model.getNode('wheel_rr') ?? null;
          this.thrusterNode = model.getNode('spacex_thruster_plumes') ?? null;
          this.verticalThrusterNode = model.getNode('spacex_vertical_thrusters') ?? null;
          this.horizontalThrusterNode = model.getNode('spacex_horizontal_thrusters') ?? null;
          this.brakeLightNode = model.getNode('brake_lights_strip') ?? null;
          this.yokeNode = model.getNode('cockpit_steering_yoke') ?? null;
          if (this.yokeNode) {
            this.initialYokeMatrix = Cesium.Matrix4.clone(this.yokeNode.matrix);
          }
          this.wiperNode = model.getNode('windshield_wiper') ?? null;
          if (this.wiperNode) {
            this.initialWiperMatrix = Cesium.Matrix4.clone(this.wiperNode.matrix);
          }
          // Solid geometric cone meshes are permanently disabled to prevent unrealistic white shapes
          if (this.thrusterNode) {
            this.thrusterNode.show = false;
          }
          if (this.verticalThrusterNode) {
            this.verticalThrusterNode.show = false;
          }
          if (this.horizontalThrusterNode) {
            this.horizontalThrusterNode.show = false;
          }
          if (this.brakeLightNode) {
            // When stopped or braking, show intense brake light
            this.brakeLightNode.show = Math.abs(this.velocityMps) < 0.25;
          }
          this.headlightStripNode = model.getNode('head light strip_13') ?? null;
          this.headlight001Node = model.getNode('head light.001_15') ?? null;
          this.headlight002Node = model.getNode('head light.002_16') ?? null;
          this.headlight14Node = model.getNode('head light_14') ?? null;
          this.headlightLeds = [
            model.getNode('Object_37'),
            model.getNode('Object_40'),
            model.getNode('Object_43'),
            model.getNode('Object_46'),
          ].filter(Boolean) as Cesium.ModelNode[];

          this.taillightLeds = [
            model.getNode('Object_28'),
            model.getNode('Object_30'),
          ].filter(Boolean) as Cesium.ModelNode[];

          this.updateLightingNodes();
          this.updateRoofVisibility();
        } catch { /* degrade gracefully */ }
      };

      if (model.ready) grabWheelNodes();
      else if ((model as unknown as { readyEvent?: Cesium.Event }).readyEvent) {
        (model as unknown as { readyEvent: Cesium.Event }).readyEvent.addEventListener(grabWheelNodes);
      }

      this.updateVehicleModelMatrix();
      this.updateWheelTransforms(0.016);
      v.scene.requestRender();
    }).catch((err) => {
      console.warn('[GroundExplorer] Rover 3D model load failed:', err);
    });
  }

  private reloadVehicleModel(): void {
    if (this.mode !== 'drive' || !this.viewer || this.viewer.isDestroyed()) return;
    this.removeVehicleModel();
    this.spawnVehicleModel();
  }

  private removeVehicleModel(): void {
    this.wheelNodeFL = null;
    this.wheelNodeFR = null;
    this.wheelNodeRL = null;
    this.wheelNodeRR = null;
    this.thrusterNode = null;
    this.verticalThrusterNode = null;
    this.horizontalThrusterNode = null;
    this.brakeLightNode = null;
    this.headlightStripNode = null;
    this.headlight001Node = null;
    this.headlight002Node = null;
    this.headlight14Node = null;
    this.headlightLeds = [];
    this.taillightLeds = [];
    this.yokeNode = null;
    this.initialYokeMatrix = null;
    this.wiperNode = null;
    this.initialWiperMatrix = null;
    this.stopRainEffect();
    if (this.hoverCushionEntity && this.viewer && !this.viewer.isDestroyed()) {
      try {
        this.viewer.entities.remove(this.hoverCushionEntity);
      } catch { /* ignore */ }
      this.hoverCushionEntity = null;
    }
    if (this.thrusterGlowEntity && this.viewer && !this.viewer.isDestroyed()) {
      try {
        this.viewer.entities.remove(this.thrusterGlowEntity);
      } catch { /* ignore */ }
      this.thrusterGlowEntity = null;
    }
    if (this.headlightBeamEntity && this.viewer && !this.viewer.isDestroyed()) {
      try {
        this.viewer.entities.remove(this.headlightBeamEntity);
      } catch { /* ignore */ }
      this.headlightBeamEntity = null;
    }
    if (this.thrusterParticleSystem && this.viewer && !this.viewer.isDestroyed()) {
      try {
        this.viewer.scene.primitives.remove(this.thrusterParticleSystem);
      } catch { /* ignore */ }
      this.thrusterParticleSystem = null;
    }
    if (this.roverModel && this.viewer && !this.viewer.isDestroyed()) {
      try {
        this.viewer.scene.primitives.remove(this.roverModel);
        this.roverModel.destroy();
      } catch { /* ignore */ }
      this.roverModel = null;
    }
  }

  private updateWheelTransforms(dt: number): void {
    if (this.mode !== 'drive') return;

    // Linear distance travelled drives wheel roll angle (radius = 0.3645m, Michelin 28.7" tire)
    // When flying or airborne in jump, wheels idle smoothly rather than spinning on phantom pavement
    const wheelRadius = 0.3645;
    const rollDistance = (this.isFlying || this.isAirborne) ? (this.velocityMps * dt * 0.15) : this.velocityMps * dt;
    this.wheelRollAngle += rollDistance / wheelRadius;

    // Accumulate authentic odometer reading in kilometers
    this.odometerKm += Math.abs(rollDistance) / 1000;

    // Smooth steering angle interpolation
    // Target steer angle: 0.46 rad (~26.4 degrees)
    const targetSteer = this.steeringInput * 0.46;
    this.currentSteerAngle = this.currentSteerAngle * 0.82 + targetSteer * 0.18;

    // Wheel axle is along X! Rolling spins around X, steering turns around local Y!
    const rollRot = Cesium.Matrix3.fromRotationX(this.wheelRollAngle);
    // Left turn turns wheels to the Left (+X in glTF space); Right turn turns wheels to the Right (-X)
    const steerRot = Cesium.Matrix3.fromRotationY(-this.currentSteerAngle);
    const frontRot = Cesium.Matrix3.multiply(steerRot, rollRot, new Cesium.Matrix3());

    // Authentic suspension articulation & in-air droop:
    // In mid-air (isAirborne / isFlying), suspension unloads under gravity and wheels extend downward (~6.5cm droop).
    // On touchdown or heavy slope impact, suspension compresses upward.
    const targetSuspensionTravelY = (this.isAirborne || this.isFlying)
      ? -0.065 // 6.5cm droop in mid-air
      : Math.min(0.08, this.suspensionCompressionM * 0.4);
    this.currentSuspensionTravelY += (targetSuspensionTravelY - this.currentSuspensionTravelY) * Math.min(1.0, dt * 14.0);
    const suspY = this.currentSuspensionTravelY;

    // Front Left Wheel (Steer about Y + Roll about X + Suspension travel along Y)
    if (this.wheelNodeFL) {
      this.wheelNodeFL.matrix = Cesium.Matrix4.fromRotationTranslation(
        frontRot,
        new Cesium.Cartesian3(WHEEL_PIVOT_FL[0], WHEEL_PIVOT_FL[1] + suspY, WHEEL_PIVOT_FL[2])
      );
    }

    // Front Right Wheel (Steer about Y + Roll about X + Suspension travel along Y)
    if (this.wheelNodeFR) {
      this.wheelNodeFR.matrix = Cesium.Matrix4.fromRotationTranslation(
        frontRot,
        new Cesium.Cartesian3(WHEEL_PIVOT_FR[0], WHEEL_PIVOT_FR[1] + suspY, WHEEL_PIVOT_FR[2])
      );
    }

    // Rear Left Wheel (Roll about X + Suspension travel along Y)
    if (this.wheelNodeRL) {
      this.wheelNodeRL.matrix = Cesium.Matrix4.fromRotationTranslation(
        rollRot,
        new Cesium.Cartesian3(WHEEL_PIVOT_RL[0], WHEEL_PIVOT_RL[1] + suspY, WHEEL_PIVOT_RL[2])
      );
    }

    // Rear Right Wheel (Roll about X + Suspension travel along Y)
    if (this.wheelNodeRR) {
      this.wheelNodeRR.matrix = Cesium.Matrix4.fromRotationTranslation(
        rollRot,
        new Cesium.Cartesian3(WHEEL_PIVOT_RR[0], WHEEL_PIVOT_RR[1] + suspY, WHEEL_PIVOT_RR[2])
      );
    }

    // Cockpit 3D Steer-by-Wire Steering Yoke:
    // Pure in-place rotation around the steering spindle axis (local [0, 1, 0]):
    if (this.yokeNode && this.initialYokeMatrix) {
      // Steer input turns yoke clockwise / anticlockwise around its local Y spindle axis
      const yokeSteerAngle = -this.currentSteerAngle * 2.2;
      const axis = new Cesium.Cartesian3(0, 1, 0); // local spindle axis
      const qRot = Cesium.Quaternion.fromAxisAngle(axis, yokeSteerAngle, new Cesium.Quaternion());
      const rotM3 = Cesium.Matrix3.fromQuaternion(qRot, new Cesium.Matrix3());
      const mRot = Cesium.Matrix4.fromRotationTranslation(rotM3, Cesium.Cartesian3.ZERO, new Cesium.Matrix4());

      this.yokeNode.matrix = Cesium.Matrix4.multiply(
        this.initialYokeMatrix,
        mRot,
        new Cesium.Matrix4()
      );
    }

    // 60 FPS SpaceX Cold-Gas Thruster System:
    // Solid 3D polygon plume meshes are permanently disabled (show = false) to eliminate unrealistic white geometric cones.
    if (this.verticalThrusterNode) this.verticalThrusterNode.show = false;
    if (this.horizontalThrusterNode) this.horizontalThrusterNode.show = false;
    if (this.thrusterNode) this.thrusterNode.show = false;

    // True volumetric supersonic cold-gas condensation vapor particle system (active ONLY during explicit flight)
    this.updateThrusterParticles();

    // Dynamic High-Intensity Brake Stop Lights (Active when braking, decelerating, or stopping)
    if (this.brakeLightNode) {
      const isBraking = (this.throttleInput < 0 && this.velocityMps > 0.1) ||
        (this.keysHeld['KeyS'] || this.keysHeld['ArrowDown']) ||
        (Math.abs(this.velocityMps) < 0.25 && this.throttleInput === 0);
      this.brakeLightNode.show = isBraking;
    }

    // 60 FPS Windshield Wiper Animation (Automatic Rain Actuation)
    if (this.rainMode === 'rain') {
      this.isRaining = true;
    } else if (this.rainMode === 'clear') {
      this.isRaining = false;
    } else {
      // Auto mode: check live weather precipitation periodically
      const now = Date.now();
      if (now - this.lastWeatherCheckTime > 20000) {
        this.lastWeatherCheckTime = now;
        this.checkLiveWeatherRain();
      }
    }

    this.updateRainEffect(dt);

    if (this.wiperNode && this.initialWiperMatrix) {
      if (this.isRaining) {
        // Continuous sweep cycle: ~1.05s period (approx 57 strokes/min)
        this.wiperCycleTime += dt * 3.8;
        const cycle = (Math.sin(this.wiperCycleTime) + 1) * 0.5;
        const eased = cycle * cycle * (3 - 2 * cycle);
        this.currentWiperAngle = eased * 1.25; // 0 to ~72 degrees across windshield glass
      } else if (this.currentWiperAngle > 0.01) {
        // Smooth return to parked cowl position
        this.currentWiperAngle = Math.max(0, this.currentWiperAngle - dt * 2.2);
        this.wiperCycleTime = 0;
      }

      // Rotate around windshield glass normal axis [0.12, 0.92, 0.36]
      const axis = new Cesium.Cartesian3(0.12, 0.92, 0.36);
      const qRot = Cesium.Quaternion.fromAxisAngle(axis, this.currentWiperAngle, new Cesium.Quaternion());
      const rotM3 = Cesium.Matrix3.fromQuaternion(qRot, new Cesium.Matrix3());
      const mRot = Cesium.Matrix4.fromRotationTranslation(rotM3, Cesium.Cartesian3.ZERO, new Cesium.Matrix4());
      this.wiperNode.matrix = Cesium.Matrix4.multiply(
        this.initialWiperMatrix,
        mRot,
        new Cesium.Matrix4()
      );
    }
  }

  private async checkLiveWeatherRain(): Promise<void> {
    try {
      const url = `https://api.open-meteo.com/v1/forecast?latitude=${this.lat.toFixed(4)}&longitude=${this.lon.toFixed(4)}&current=precipitation,weather_code`;
      const res = await fetch(url, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) return;
      const data = await res.json();
      const precip = Number(data?.current?.precipitation ?? 0);
      const code = Number(data?.current?.weather_code ?? 0);
      const rainCodes = [51, 53, 55, 61, 63, 65, 80, 81, 82, 95, 96, 99];
      const raining = precip > 0.05 || rainCodes.includes(code);
      if (this.rainMode === 'auto' && this.isRaining !== raining) {
        this.isRaining = raining;
        this.emitUpdate();
      }
    } catch {
      // degrade gracefully
    }
  }

  private getOrCreateRainDropTexture(): string {
    if (GroundWalkController.cachedRainTexture) {
      return GroundWalkController.cachedRainTexture;
    }
    try {
      if (typeof document !== 'undefined') {
        const canvas = document.createElement('canvas');
        canvas.width = 16;
        canvas.height = 48;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          const grad = ctx.createLinearGradient(8, 0, 8, 48);
          grad.addColorStop(0.0, 'rgba(180, 220, 255, 0.0)');
          grad.addColorStop(0.3, 'rgba(210, 235, 255, 0.45)');
          grad.addColorStop(0.7, 'rgba(230, 245, 255, 0.75)');
          grad.addColorStop(1.0, 'rgba(240, 250, 255, 0.85)');
          ctx.fillStyle = grad;
          ctx.fillRect(6, 2, 4, 44);
          GroundWalkController.cachedRainTexture = canvas.toDataURL('image/png');
          return GroundWalkController.cachedRainTexture;
        }
      }
    } catch { /* degrade gracefully */ }
    return '';
  }

  private updateRainEffect(dt: number): void {
    if (!this.viewer || this.viewer.isDestroyed()) return;
    if (this.isRaining) {
      this.rainShaderTime += dt;

      // 1. True 3D Volumetric Rain Particle System falling on car body and pavement
      if (this.roverModel) {
        if (!this.rainParticleSystem) {
          const texture = this.getOrCreateRainDropTexture();
          const rotX = Cesium.Matrix3.fromRotationX(Math.PI);
          const trans = new Cesium.Cartesian3(0, 0, 4.8);
          const emitterM = Cesium.Matrix4.fromRotationTranslation(rotX, trans, new Cesium.Matrix4());

          this.rainParticleSystem = this.viewer.scene.primitives.add(
            new Cesium.ParticleSystem({
              image: texture,
              startColor: new Cesium.Color(0.82, 0.92, 1.0, 0.55),
              endColor: new Cesium.Color(0.82, 0.92, 1.0, 0.18),
              startScale: 0.8,
              endScale: 1.1,
              minimumParticleLife: 0.18,
              maximumParticleLife: 0.25,
              minimumSpeed: 20.0,
              maximumSpeed: 26.0,
              imageSize: new Cesium.Cartesian2(4, 28),
              emissionRate: 240.0,
              emitter: new Cesium.BoxEmitter(new Cesium.Cartesian3(8.0, 8.0, 1.0)),
              lifetime: 1000000.0,
              modelMatrix: this.roverModel.modelMatrix,
              emitterModelMatrix: emitterM,
              show: true,
            })
          );
        } else {
          this.rainParticleSystem.modelMatrix = this.roverModel.modelMatrix;
          this.rainParticleSystem.show = true;
        }
      }

      // 2. Atmospheric screen-space rain streaks (active in chase/exterior view)
      if (this.perspective === 'cockpit' && !this.targaOpen) {
        if (this.rainStage) {
          try {
            this.viewer.scene.postProcessStages.remove(this.rainStage);
          } catch { /* ignore */ }
          this.rainStage = null;
        }
        return;
      }

      if (!this.rainStage) {
        try {
          const frag = `
            uniform sampler2D colorTexture;
            uniform float time;
            in vec2 v_textureCoordinates;

            float hash(vec2 p) {
              return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
            }

            void main(void) {
              vec2 uv = v_textureCoordinates;
              vec3 col = texture(colorTexture, uv).rgb;

              // Primary angled falling rain streaks
              vec2 rainCoord = uv * vec2(140.0, 12.0) + vec2(time * 3.8, time * 22.0);
              float cell = hash(floor(rainCoord));
              float streak = smoothstep(0.965, 1.0, cell) * fract(rainCoord.y);

              // Fine mist spray
              vec2 fineCoord = uv * vec2(280.0, 18.0) + vec2(time * 5.2, time * 32.0);
              float cell2 = hash(floor(fineCoord));
              float streak2 = smoothstep(0.978, 1.0, cell2) * fract(fineCoord.y);

              col = mix(col, col * vec3(0.88, 0.92, 0.98), 0.20);
              col += vec3(0.72, 0.82, 0.95) * (streak * 0.38 + streak2 * 0.24);

              out_FragColor = vec4(col, 1.0);
            }
          `;
          this.rainStage = new Cesium.PostProcessStage({
            fragmentShader: sanitizeGlsl(frag),
            uniforms: {
              time: 0.0,
            },
          });
          this.viewer.scene.postProcessStages.add(this.rainStage);
        } catch { /* degrade gracefully */ }
      } else {
        try {
          this.rainStage.uniforms.time = this.rainShaderTime;
        } catch { /* uniform guard */ }
      }
    } else {
      this.stopRainEffect();
    }
  }

  private stopRainEffect(): void {
    if (this.rainStage && this.viewer && !this.viewer.isDestroyed()) {
      try {
        this.viewer.scene.postProcessStages.remove(this.rainStage);
      } catch { /* ignore */ }
    }
    this.rainStage = null;
    if (this.rainParticleSystem && this.viewer && !this.viewer.isDestroyed()) {
      try {
        this.viewer.scene.primitives.remove(this.rainParticleSystem);
      } catch { /* ignore */ }
    }
    this.rainParticleSystem = null;
  }

  private isDaylight(): boolean {
    if (!this.viewer || this.viewer.isDestroyed()) return true;
    try {
      const currentTime = this.viewer.clock?.currentTime ?? Cesium.JulianDate.now();
      const posCartesian = Cesium.Cartesian3.fromDegrees(this.lon, this.lat, Math.max(0, this.currentGroundHeight));
      const up = Cesium.Ellipsoid.WGS84.geodeticSurfaceNormal(posCartesian, new Cesium.Cartesian3());

      const sunPosInertial = Cesium.Simon1994PlanetaryPositions.computeSunPositionInEarthInertialFrame(currentTime);
      if (sunPosInertial) {
        const icrfToFixed = Cesium.Transforms.computeIcrfToFixedMatrix(currentTime, new Cesium.Matrix3());
        const sunPosFixed = icrfToFixed
          ? Cesium.Matrix3.multiplyByVector(icrfToFixed, sunPosInertial, new Cesium.Cartesian3())
          : sunPosInertial;
        Cesium.Cartesian3.normalize(sunPosFixed, sunPosFixed);
        const cosZenith = Cesium.Cartesian3.dot(up, sunPosFixed);
        // Sun elevation: > 0.05 (~3 degrees above horizon) means daytime/daylight
        return cosZenith > 0.05;
      }
    } catch {
      // Fallback: estimate based on local solar time from UTC and longitude
      const now = new Date();
      const utcHour = now.getUTCHours() + now.getUTCMinutes() / 60;
      const localSolarHour = ((utcHour + this.lon / 15) % 24 + 24) % 24;
      return localSolarHour >= 6.5 && localSolarHour <= 18.0;
    }
    return true;
  }

  private getOrCreateHeadlightTexture(): string {
    if (GroundWalkController.cachedHeadlightTexture) {
      return GroundWalkController.cachedHeadlightTexture;
    }
    try {
      if (typeof document !== 'undefined') {
        const canvas = document.createElement('canvas');
        canvas.width = 256;
        canvas.height = 256;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          // Soft radial falloff for realistic automotive road projector beam
          const grad = ctx.createRadialGradient(128, 128, 6, 128, 128, 122);
          grad.addColorStop(0.0, 'rgba(255, 253, 240, 0.45)');
          grad.addColorStop(0.2, 'rgba(255, 250, 230, 0.32)');
          grad.addColorStop(0.55, 'rgba(240, 245, 255, 0.18)');
          grad.addColorStop(0.85, 'rgba(220, 235, 255, 0.06)');
          grad.addColorStop(1.0, 'rgba(200, 220, 255, 0.0)');
          ctx.fillStyle = grad;
          ctx.fillRect(0, 0, 256, 256);
          GroundWalkController.cachedHeadlightTexture = canvas.toDataURL('image/png');
          return GroundWalkController.cachedHeadlightTexture;
        }
      }
    } catch { /* degrade gracefully */ }
    return '';
  }

  private updateLightingNodes(): void {
    if (!this.roverModel || this.roverModel.isDestroyed()) return;

    // Headlight LED strips in car model: physically illuminated when light switch is ON
    const showHeadlights = this.headlightsOn;
    if (this.headlightLeds.length > 0) {
      for (const node of this.headlightLeds) {
        node.show = showHeadlights;
      }
    } else {
      if (this.headlightStripNode) this.headlightStripNode.show = showHeadlights;
      if (this.headlight001Node) this.headlight001Node.show = showHeadlights;
      if (this.headlight002Node) this.headlight002Node.show = showHeadlights;
      if (this.headlight14Node) this.headlight14Node.show = showHeadlights;
    }

    // Rear continuous taillight strip: illuminated when light switch is ON
    const showTaillights = this.headlightsOn;
    for (const node of this.taillightLeds) {
      node.show = showTaillights;
    }

    // High-mount intense brake light strip: illuminates when braking or stationary
    if (this.brakeLightNode) {
      const isBraking = (this.throttleInput < -0.05 && Math.abs(this.velocityMps) > 0.5) ||
                        (this.keysHeld['KeyS'] || this.keysHeld['ArrowDown']) ||
                        Math.abs(this.velocityMps) < 0.25;
      this.brakeLightNode.show = isBraking;
    }
  }

  private updateFlightGroundEffects(): void {
    // Clean up any residual ground overlay entities to ensure zero curved sheets in the sky
    if (this.headlightBeamEntity && this.viewer && !this.viewer.isDestroyed()) {
      try { this.viewer.entities.remove(this.headlightBeamEntity); } catch { /* ignore */ }
      this.headlightBeamEntity = null;
    }
    if (this.hoverCushionEntity && this.viewer && !this.viewer.isDestroyed()) {
      try { this.viewer.entities.remove(this.hoverCushionEntity); } catch { /* ignore */ }
      this.hoverCushionEntity = null;
    }
    if (this.thrusterGlowEntity && this.viewer && !this.viewer.isDestroyed()) {
      try { this.viewer.entities.remove(this.thrusterGlowEntity); } catch { /* ignore */ }
      this.thrusterGlowEntity = null;
    }
  }

  private getOrCreateVaporTexture(): string {
    if (GroundWalkController.cachedVaporTexture) {
      return GroundWalkController.cachedVaporTexture;
    }
    try {
      if (typeof document !== 'undefined') {
        const canvas = document.createElement('canvas');
        canvas.width = 64;
        canvas.height = 64;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          // Soft supersonic condensation vapor puff with Gaussian edge dissipation
          const grad = ctx.createRadialGradient(32, 32, 2, 32, 32, 30);
          grad.addColorStop(0.0, 'rgba(235, 248, 255, 0.70)');
          grad.addColorStop(0.25, 'rgba(215, 240, 255, 0.38)');
          grad.addColorStop(0.60, 'rgba(195, 225, 255, 0.12)');
          grad.addColorStop(1.0, 'rgba(180, 215, 255, 0.0)');
          ctx.fillStyle = grad;
          ctx.fillRect(0, 0, 64, 64);
          GroundWalkController.cachedVaporTexture = canvas.toDataURL('image/png');
          return GroundWalkController.cachedVaporTexture;
        }
      }
    } catch { /* degrade gracefully */ }
    return '';
  }

  private updateThrusterParticles(): void {
    if (!this.viewer || this.viewer.isDestroyed() || !this.roverModel) {
      if (this.thrusterParticleSystem) this.thrusterParticleSystem.show = false;
      return;
    }

    // Volumetric particle vapor only fires when user explicitly activates SpaceX cold-gas flight (Space)
    const shouldEmit = this.isFlying && this.copvPressurePsi > 50;
    if (!shouldEmit) {
      if (this.thrusterParticleSystem) this.thrusterParticleSystem.show = false;
      return;
    }

    if (!this.thrusterParticleSystem) {
      const texture = this.getOrCreateVaporTexture();
      const rotX = Cesium.Matrix3.fromRotationX(Math.PI);
      const trans = new Cesium.Cartesian3(0, 0, -0.22); // downward blast from underbody floor
      const emitterM = Cesium.Matrix4.fromRotationTranslation(rotX, trans, new Cesium.Matrix4());

      this.thrusterParticleSystem = this.viewer.scene.primitives.add(
        new Cesium.ParticleSystem({
          image: texture,
          startColor: new Cesium.Color(0.85, 0.95, 1.0, 0.30),
          endColor: new Cesium.Color(1.0, 1.0, 1.0, 0.0),
          startScale: 0.6,
          endScale: 3.2,
          minimumParticleLife: 0.10,
          maximumParticleLife: 0.24,
          minimumSpeed: 22.0,
          maximumSpeed: 44.0,
          imageSize: new Cesium.Cartesian2(24, 24),
          emissionRate: 85.0,
          emitter: new Cesium.ConeEmitter(Cesium.Math.toRadians(14.0)),
          lifetime: 1000000.0,
          modelMatrix: this.roverModel.modelMatrix,
          emitterModelMatrix: emitterM,
          show: true,
        })
      );
    } else {
      this.thrusterParticleSystem.modelMatrix = this.roverModel.modelMatrix;
      this.thrusterParticleSystem.show = true;
    }
  }

  private updateVehicleModelMatrix(): void {
    if (!this.roverModel || this.roverModel.isDestroyed()) return;

    // Hover breathing during cold-gas thruster hover
    const hoverBreathing = (this.isFlying && this.flightAltitudeM > 0.15)
      ? Math.sin(performance.now() * 0.011) * 0.022
      : 0;
    const finalAlt = this.isFlying
      ? Math.max(0, this.currentGroundHeight + this.flightAltitudeM + hoverBreathing)
      : Math.max(0, this.carAltitudeM - this.suspensionCompressionM);
    const pos = Cesium.Cartesian3.fromDegrees(this.lon, this.lat, finalAlt);

    // Orientation: Heading angle around local Z (Up) axis, plus slope pitch/roll or airborne trajectory attitude
    let finalPitch: number;
    let finalRoll: number;

    if (this.isAirborne) {
      const rcsPitch = Cesium.Math.toRadians(Math.max(-5.0, Math.min(4.0, this.throttleInput > 0 ? -4.0 : this.throttleInput < 0 ? 3.5 : 0.0)));
      const rcsRoll = Cesium.Math.toRadians(Math.max(-10.0, Math.min(10.0, this.steeringInput * 8.0)));
      finalPitch = -(this.airbornePitch + rcsPitch);
      finalRoll = this.airborneRoll + rcsRoll;
    } else {
      const throttlePitch = this.throttleInput > 0 ? -0.025 : this.throttleInput < 0 ? 0.035 : 0;
      const steerRoll = this.steeringInput * -0.015;
      finalPitch = -this.currentSlopePitch + throttlePitch;
      finalRoll = this.currentSlopeRoll + steerRoll;
    }

    // Model is aligned so front headlights point precisely along this.heading:
    // GlTF asset in ENU requires +PI/2 rotation so that headlights and front splitter face precisely along this.heading (0° North, 90° East).
    const modelHeading = this.heading + Math.PI * 0.5;
    const hpr = new Cesium.HeadingPitchRoll(modelHeading, finalPitch, finalRoll);
    const qRot = Cesium.Quaternion.fromHeadingPitchRoll(hpr, new Cesium.Quaternion());

    const rotM = Cesium.Matrix4.fromTranslationQuaternionRotationScale(
      Cesium.Cartesian3.ZERO,
      qRot,
      new Cesium.Cartesian3(1, 1, 1),
      new Cesium.Matrix4()
    );

    const enuFixed = Cesium.Transforms.eastNorthUpToFixedFrame(pos, Cesium.Ellipsoid.WGS84, new Cesium.Matrix4());
    this.roverModel.modelMatrix = Cesium.Matrix4.multiply(enuFixed, rotM, new Cesium.Matrix4());
    this.updateLightingNodes();
  }

  private attachListeners(): void {
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement)?.tagName?.toLowerCase();
      if (tag === 'input' || tag === 'textarea' || (e.target as HTMLElement)?.isContentEditable) return;
      this.keysHeld[e.code] = true;
      if (e.code === 'KeyV' || e.code === 'KeyC') {
        this.togglePerspective();
      }
      if (e.code === 'KeyF') {
        this.toggleFlight();
      }
      if (e.code === 'KeyR') {
        this.toggleTurntable();
      }
      if (e.code === 'KeyU') {
        this.toggleAudioMute();
      }
      if (e.code === 'KeyT') {
        this.toggleTargaRoof();
      }
      if (e.code === 'KeyL') {
        this.toggleHeadlights();
      }
      if (e.code === 'KeyP') {
        this.toggleRain();
      }
    };

    const onKeyUp = (e: KeyboardEvent) => {
      this.keysHeld[e.code] = false;
    };

    if (typeof window !== 'undefined') {
      window.addEventListener('keydown', onKeyDown);
      window.addEventListener('keyup', onKeyUp);
      this.removeKeyListeners = () => {
        window.removeEventListener('keydown', onKeyDown);
        window.removeEventListener('keyup', onKeyUp);
      };
    }

    const canvas = this.viewer?.scene.canvas;
    if (!canvas) return;

    const onPointerDown = (e: PointerEvent) => {
      if (e.button === 0 || e.button === 2) {
        this.isMouseDown = true;
        this.lastMouseX = e.clientX;
        this.lastMouseY = e.clientY;
        try { canvas.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
      }
    };

    const onPointerMove = (e: PointerEvent) => {
      if (!this.isMouseDown) return;
      const dx = e.clientX - this.lastMouseX;
      const dy = e.clientY - this.lastMouseY;
      this.lastMouseX = e.clientX;
      this.lastMouseY = e.clientY;

      const sensitivity = 0.0055;
      this.mouseYawOffset += dx * sensitivity;
      this.yawFlingVelocity = dx * sensitivity * 14.0;
      this.mousePitchOffset = Math.max(-0.65, Math.min(0.85, this.mousePitchOffset - dy * sensitivity));
      this.applyCameraTransform();
    };

    const onPointerUp = (e: PointerEvent) => {
      this.isMouseDown = false;
      try { canvas.releasePointerCapture?.(e.pointerId); } catch { /* ignore */ }
    };

    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (this.perspective === 'cockpit') {
        // Cockpit interior: trackpad scroll / wheel looks around inside the cabin!
        this.mouseYawOffset += e.deltaX * 0.0035;
        this.mousePitchOffset = Math.max(-0.60, Math.min(0.60, this.mousePitchOffset - e.deltaY * 0.0035));
        this.applyCameraTransform();
        return;
      }

      // Chase / Exterior view: Simultaneous horizontal orbit & vertical zoom!
      if (e.deltaX !== 0) {
        // Two-finger horizontal swipe: ROTATE / ORBIT 360° around car with flick momentum
        const d = e.deltaX * 0.0042;
        this.mouseYawOffset += d;
        this.yawFlingVelocity += d * 12.0;
      }
      if (e.deltaY !== 0) {
        // Vertical two-finger swipe / wheel: ZOOM in & out smoothly
        const zoomFactor = Math.exp(e.deltaY * 0.0012);
        this.orbitDistanceMultiplier = Math.max(0.35, Math.min(3.5, this.orbitDistanceMultiplier * zoomFactor));
      }
      this.applyCameraTransform();
    };

    // Safari/macOS trackpad two-finger TWIST (GestureEvent) = orbit, pinch = zoom
    const hasGesture = typeof window !== 'undefined' && typeof (window as unknown as { GestureEvent?: unknown }).GestureEvent !== 'undefined';
    let gRot = 0, gScale = 1;
    const onGStart = (ev: Event) => {
      const g = ev as unknown as { rotation: number; scale: number };
      gRot = g.rotation || 0;
      gScale = g.scale || 1;
    };
    const onGChange = (ev: Event) => {
      ev.preventDefault();
      const g = ev as unknown as { rotation: number; scale: number };
      if (g.rotation !== undefined && g.rotation !== gRot) {
        const d = (g.rotation - gRot) * (Math.PI / 180);
        this.mouseYawOffset += d;
        this.yawFlingVelocity += d * 10.0;
        gRot = g.rotation;
      }
      if (g.scale && g.scale !== gScale) {
        const sc = g.scale / gScale;
        this.orbitDistanceMultiplier = Math.max(0.35, Math.min(3.5, this.orbitDistanceMultiplier / (sc || 1)));
        gScale = g.scale;
      }
      this.applyCameraTransform();
    };
    const onGEnd = () => { gRot = 0; gScale = 1; };

    const onDblClick = () => {
      this.mouseYawOffset = 0;
      this.mousePitchOffset = 0;
      this.orbitDistanceMultiplier = 1.0;
      this.yawFlingVelocity = 0;
      this.applyCameraTransform();
    };

    const onContextMenu = (e: MouseEvent) => {
      e.preventDefault();
    };

    canvas.addEventListener('pointerdown', onPointerDown);
    canvas.addEventListener('pointermove', onPointerMove);
    canvas.addEventListener('pointerup', onPointerUp);
    canvas.addEventListener('pointercancel', onPointerUp);
    if (typeof window !== 'undefined') {
      window.addEventListener('pointerup', onPointerUp);
    }
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('dblclick', onDblClick);
    canvas.addEventListener('contextmenu', onContextMenu);

    if (hasGesture) {
      canvas.addEventListener('gesturestart', onGStart as EventListener);
      canvas.addEventListener('gesturechange', onGChange as EventListener, { passive: false });
      canvas.addEventListener('gestureend', onGEnd);
    }

    this.removeMouseListeners = () => {
      canvas.removeEventListener('pointerdown', onPointerDown);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerup', onPointerUp);
      canvas.removeEventListener('pointercancel', onPointerUp);
      if (typeof window !== 'undefined') {
        window.removeEventListener('pointerup', onPointerUp);
      }
      canvas.removeEventListener('wheel', onWheel);
      canvas.removeEventListener('dblclick', onDblClick);
      canvas.removeEventListener('contextmenu', onContextMenu);
      if (hasGesture) {
        canvas.removeEventListener('gesturestart', onGStart as EventListener);
        canvas.removeEventListener('gesturechange', onGChange as EventListener);
        canvas.removeEventListener('gestureend', onGEnd);
      }
    };
  }

  private updateFrame(): void {
    if (!this.active || !this.viewer || this.viewer.isDestroyed()) return;

    const now = performance.now();
    const dt = Math.min(0.08, (now - this.lastFrameTime) / 1000);
    this.lastFrameTime = now;

    // ── Input gathering ──
    let fwd = this.manualThrottleInput;
    let turn = this.manualSteerInput;

    if (this.keysHeld['KeyW'] || this.keysHeld['ArrowUp']) fwd += 1;
    if (this.keysHeld['KeyS'] || this.keysHeld['ArrowDown']) fwd -= 1;
    if (this.keysHeld['KeyA'] || this.keysHeld['ArrowLeft']) turn -= 1;
    if (this.keysHeld['KeyD'] || this.keysHeld['ArrowRight']) turn += 1;
    if (this.keysHeld['KeyQ']) turn -= 1;
    if (this.keysHeld['KeyE']) turn += 1;

    this.steeringInput = turn;
    this.throttleInput = fwd;

    const sprint = !!(this.keysHeld['ShiftLeft'] || this.keysHeld['ShiftRight'] || this.manualLudicrousInput);
    const spaceHeld = !!(this.keysHeld['Space'] || this.manualFlyInput);

    // Continuous 360° studio showcase turntable spin
    if (this.autoTurntable) {
      this.mouseYawOffset += dt * 0.45;
    }

    if (this.mode === 'drive') {
      // 1. Terrain Multi-Point Elevation & Slope Sampling
      const estPitch = this.isAirborne ? this.airbornePitch : this.currentSlopePitch;
      const estRoll = this.isAirborne ? this.airborneRoll : this.currentSlopeRoll;
      const sample = this.sampleTerrainMultiPoint(this.lat, this.lon, this.heading, estPitch, estRoll);

      if (!this.isAirborne) {
        const filterK = Math.min(1.0, dt * 14.0);
        this.currentSlopePitch += (sample.targetPitch - this.currentSlopePitch) * filterK;
        this.currentSlopeRoll += (sample.targetRoll - this.currentSlopeRoll) * filterK;
      } else {
        this.currentSlopePitch = sample.targetPitch;
        this.currentSlopeRoll = sample.targetRoll;
      }
      this.currentGroundHeight = sample.maxRequiredCenter;
      const hContact = this.currentGroundHeight;

      if ((this.carAltitudeM <= 0.01 && hContact > 0.05) || (!this.isAirborne && !this.isFlying && Math.abs(hContact - this.carAltitudeM) > 10.0)) {
        this.carAltitudeM = hContact;
      }

      // 2. Dynamic Steering (Airborne Aerodynamic/RCS vs Ground Tire Grip)
      if (turn !== 0 && (Math.abs(this.velocityMps) > 0.1 || Math.abs(this.lateralVelocityMps) > 0.1 || this.isAirborne || this.isFlying)) {
        if (this.isAirborne && !this.isFlying) {
          // Subtle in-air yaw authority from aerodynamic stabilizer fins
          this.heading += turn * 1.1 * dt;
        } else {
          const speedKmh = Math.hypot(this.velocityMps, this.lateralVelocityMps) * 3.6;
          const turnSpeedFactor = Math.max(0.20, 1.0 - (speedKmh / 360.0) * 0.70);
          const steerDir = this.velocityMps >= 0 ? turn : -turn; // invert in reverse
          this.heading += steerDir * 2.2 * turnSpeedFactor * dt;
        }
      }

      // 3. Longitudinal Acceleration & Slope Gravity Dynamics
      const maxForwardMps = sprint ? 112.0 : 38.0;
      const maxReverseMps = 12.0;                 // ~43 km/h
      const accel = sprint ? 34.0 : 18.0;         // m/s² instant electric torque
      const brakeDrag = 32.0;                     // m/s² carbon-ceramic Brembo braking

      const sinP = Math.sin(this.currentSlopePitch);
      const slopeGravityAccel = -9.80665 * sinP; // - uphill resistance, + downhill acceleration

      const totalSlopeRad = Math.acos(Math.max(-1, Math.min(1, Math.cos(this.currentSlopePitch) * Math.cos(this.currentSlopeRoll))));
      const totalSlopeDeg = Cesium.Math.toDegrees(totalSlopeRad);

      if (!this.isAirborne && !this.isFlying) {
        // Grounded driving physics
        if (fwd > 0) {
          this.velocityMps = Math.min(maxForwardMps, this.velocityMps + (accel + slopeGravityAccel) * dt);
        } else if (fwd < 0) {
          if (this.velocityMps > 0.5) {
            // Braking
            this.velocityMps = Math.max(0, this.velocityMps - (brakeDrag - slopeGravityAccel) * dt);
          } else {
            // Reverse
            this.velocityMps = Math.max(-maxReverseMps, this.velocityMps - (accel * 0.6 - slopeGravityAccel) * dt);
          }
        } else {
          // Coasting / neutral: gravity rolls car downhill if unbraked!
          const rollingResistance = 4.0;
          if (Math.abs(this.velocityMps) < 0.1 && Math.abs(slopeGravityAccel) <= rollingResistance) {
            this.velocityMps = 0;
          } else {
            const resist = this.velocityMps > 0 ? -rollingResistance : (this.velocityMps < 0 ? rollingResistance : 0);
            this.velocityMps += (slopeGravityAccel + resist) * dt;
          }
        }

        // Steep Mountain Slope Slide Mechanics (Coulomb Friction Failure on Slopes > 38°)
        // On steep cliffs (>38°), static tire friction (μs ≈ 0.85) fails, causing downhill sliding along fall line
        if (totalSlopeDeg > 38.0) {
          const excessSlip = 9.80665 * (Math.sin(totalSlopeRad) - 0.52 * Math.cos(totalSlopeRad));
          const denom = Math.max(0.1, Math.sin(totalSlopeRad));
          const slipFwd = -excessSlip * (Math.sin(this.currentSlopePitch) / denom);
          const slipLat = excessSlip * (Math.sin(this.currentSlopeRoll) / denom);
          this.velocityMps += slipFwd * dt;
          this.lateralVelocityMps += slipLat * dt;
          this.lateralVelocityMps *= Math.max(0, 1.0 - 3.5 * dt);
        } else {
          this.lateralVelocityMps *= Math.max(0, 1.0 - 12.0 * dt);
        }
      }

      // 4. Vertical Flight / Airborne Jump / Liftoff & Landing Dynamics
      if (spaceHeld && this.copvPressurePsi > 750) {
        // ── SpaceX Cold-Gas Thrusters Fired ──
        this.isFlying = true;
        this.isAirborne = true;
        const burnRate = 320 + Math.max(0, fwd) * 120;
        this.copvPressurePsi = Math.max(0, this.copvPressurePsi - burnRate * dt);

        const thrustAuthority = Math.max(0.20, Math.min(1.0, this.copvPressurePsi / 6000));
        const targetHoverAlt = 1.65 * thrustAuthority;
        const currAltAboveGround = Math.max(0, this.carAltitudeM - hContact);
        const altDiff = targetHoverAlt - currAltAboveGround;
        const liftForce = Math.max(-8.0, Math.min(26.0, altDiff * 8.5 + 9.80665 - this.verticalVelocityMps * 2.2));
        this.verticalVelocityMps += (liftForce - 9.80665) * dt;
        this.verticalVelocityMps *= 0.95;
        this.carAltitudeM += this.verticalVelocityMps * dt;
        if (this.carAltitudeM < hContact) {
          this.carAltitudeM = hContact;
          this.verticalVelocityMps = Math.max(0, this.verticalVelocityMps);
        }
        this.flightAltitudeM = Math.max(0, this.carAltitudeM - hContact);

        if (fwd > 0) {
          this.velocityMps = Math.min(115.0, this.velocityMps + 44.0 * thrustAuthority * dt);
        }
      } else {
        // Not firing thrusters
        this.isFlying = false;

        if (this.isAirborne) {
          // ── Free Ballistic Projectile Flight (Cliff Jump & Air Dynamics) ──
          this.verticalVelocityMps -= 9.80665 * dt;
          this.verticalVelocityMps = Math.max(-80.0, this.verticalVelocityMps);
          this.carAltitudeM += this.verticalVelocityMps * dt;

          // Atmospheric drag on horizontal speeds
          this.velocityMps *= Math.max(0, 1.0 - 0.06 * dt);
          this.lateralVelocityMps *= Math.max(0, 1.0 - 0.08 * dt);

          // Aerodynamic pitch alignment toward 3D flight trajectory vector
          const trajectoryPitch = Math.atan2(this.verticalVelocityMps, Math.max(8.0, Math.abs(this.velocityMps)));
          this.airbornePitch += (trajectoryPitch - this.airbornePitch) * Math.min(1.0, 3.2 * dt);
          this.airborneRoll *= Math.max(0, 1.0 - 2.5 * dt);

          // Touchdown detection & landing absorption
          if (this.carAltitudeM <= hContact) {
            const vImpact = -this.verticalVelocityMps;
            if (vImpact > 6.0) {
              // High velocity impact: suspension absorption + small rebound
              this.suspensionCompressionM = Math.min(0.25, vImpact * 0.022);
              this.verticalVelocityMps = vImpact * 0.15;
              this.carAltitudeM = hContact + 0.03;
            } else {
              // Smooth / soft landing
              this.suspensionCompressionM = Math.min(0.18, Math.max(0.0, vImpact * 0.015));
              this.verticalVelocityMps = 0;
              this.isAirborne = false;
              this.carAltitudeM = hContact;
              this.currentSlopePitch = this.airbornePitch;
              this.currentSlopeRoll = this.airborneRoll;
            }
          }
          this.flightAltitudeM = Math.max(0, this.carAltitudeM - hContact);
        } else {
          // ── Grounded State: Detachment / Cliff Jump Check ──
          if (this.copvPressurePsi < 10000) {
            this.copvPressurePsi = Math.min(10000, this.copvPressurePsi + 350 * dt);
          }
          this.suspensionCompressionM = Math.max(0, this.suspensionCompressionM - dt * 2.5);

          const groundVertVel = this.velocityMps * Math.sin(this.currentSlopePitch);
          const predZ = this.carAltitudeM + groundVertVel * dt - 0.5 * 9.80665 * dt * dt;

          if (hContact < predZ - 0.08) {
            // Ground falls away faster than gravity freefall -> DETACH into free jump!
            this.isAirborne = true;
            this.verticalVelocityMps = groundVertVel;
            this.airbornePitch = this.currentSlopePitch;
            this.airborneRoll = this.currentSlopeRoll;
            this.flightAltitudeM = Math.max(0, this.carAltitudeM - hContact);
          } else {
            this.carAltitudeM = hContact;
            this.verticalVelocityMps = groundVertVel;
            this.flightAltitudeM = 0;
          }
        }
      }

      // Impenetrable anti-submersion floor guarantee
      if (this.carAltitudeM < hContact) {
        this.carAltitudeM = hContact;
      }
    } else if (this.mode === 'walk') {
      const walkSpeed = sprint ? 4.5 : 1.6;
      this.velocityMps = fwd * walkSpeed;
      if (turn !== 0) {
        this.heading += turn * 2.2 * dt;
      }
      const sampledGround = this.sampleGroundHeight(this.lat, this.lon);
      this.currentGroundHeight = sampledGround;
      this.carAltitudeM = sampledGround;
    } else {
      const droneSpeed = sprint ? 22.0 : 10.0;
      this.velocityMps = fwd * droneSpeed;
      if (turn !== 0) {
        this.heading += turn * 1.6 * dt;
      }
      const sampledGround = this.sampleGroundHeight(this.lat, this.lon);
      this.currentGroundHeight = sampledGround;
      this.carAltitudeM = sampledGround;
    }

    // Keep heading in [0, 2PI)
    this.heading = (this.heading % (Math.PI * 2) + Math.PI * 2) % (Math.PI * 2);

    // ── Position Displacement along East-North ──
    const isMoving = Math.abs(this.velocityMps) > 0.04 || Math.abs(this.lateralVelocityMps) > 0.04 || this.isAirborne || this.isFlying;
    if (isMoving) {
      const stepFwd = this.velocityMps * dt;
      const stepLat = this.lateralVelocityMps * dt;
      // Heading 0 = North, Heading PI/2 = East
      const dNorth = stepFwd * Math.cos(this.heading) - stepLat * Math.sin(this.heading);
      const dEast = stepFwd * Math.sin(this.heading) + stepLat * Math.cos(this.heading);

      const radLat = Cesium.Math.toRadians(this.lat);
      const mPerDegLat = 111132.954;
      const mPerDegLon = 111132.954 * Math.cos(radLat);

      this.lat += dNorth / mPerDegLat;
      this.lon += dEast / mPerDegLon;
    }

    // When actively driving at speed and user is NOT holding the mouse and NOT in turntable,
    // gently guide the camera back behind the vehicle (auto-align)
    if (this.mode === 'drive' && isMoving && !this.isMouseDown && !this.autoTurntable && Math.abs(this.velocityMps) > 3.0) {
      const returnRate = Math.min(1.8, Math.abs(this.velocityMps) / 14.0);
      this.mouseYawOffset *= Math.max(0, 1.0 - returnRate * dt);
      this.mousePitchOffset *= Math.max(0, 1.0 - returnRate * dt);
    }

    // Update 3D Vehicle model matrix, dynamic wheels, flight ground effects, and camera
    this.updateVehicleModelMatrix();
    this.updateWheelTransforms(dt);
    this.updateFlightGroundEffects();
    this.applyCameraTransform();

    if (this.mode === 'drive') {
      if (this.thrusterNode) {
        this.thrusterNode.show = false;
      }
      this.wasFlying = this.isFlying;
      if (this.audioEngine) {
        this.audioEngine.update({
          speedKmh: Math.abs(this.velocityMps) * 3.6,
          throttle: this.throttleInput,
          isFlying: this.isFlying,
          isLudicrous: sprint,
          isBraking: (this.throttleInput < -0.1 && this.velocityMps > 1.0) || this.manualThrottleInput < -0.1,
          copvPressurePsi: this.copvPressurePsi,
          perspective: this.perspective,
          targaOpen: this.targaOpen,
          onGround: !this.isAirborne && this.flightAltitudeM < 0.3,
        });
      }
    }

    if (this.onUpdate) {
      this.onUpdate({
        lat: this.lat,
        lon: this.lon,
        heading: Math.round(Cesium.Math.toDegrees(this.heading)) % 360,
        pitch: Math.round(Cesium.Math.toDegrees(this.pitch)),
        speed: Math.round(Math.abs(this.velocityMps) * 3.6),
        mode: this.mode,
        perspective: this.perspective,
        isMoving,
        copvPressurePsi: Math.round(this.copvPressurePsi),
        flightAltitudeM: Math.round(this.flightAltitudeM * 10) / 10,
        isFlying: this.isFlying,
        isAirborne: this.isAirborne,
        isLudicrous: sprint,
        autoTurntable: this.autoTurntable,
        targaOpen: this.targaOpen,
        isAudioMuted: this.audioEngine?.muted ?? false,
        steerAngleDeg: Math.round((this.currentSteerAngle * 180) / Math.PI),
        throttlePct: Math.round(Math.max(0, this.throttleInput) * 100),
        brakePct: Math.round(this.throttleInput < 0 ? Math.abs(this.throttleInput) * 100 : (this.keysHeld['KeyS'] || this.keysHeld['ArrowDown'] ? 100 : 0)),
        headlightsOn: this.headlightsOn,
        odometerKm: Math.round(this.odometerKm * 10) / 10,
        isRaining: this.isRaining,
        rainMode: this.rainMode,
        wiperActive: this.isRaining || this.currentWiperAngle > 0.01,
        wiperCycleProgress: Math.min(1.0, this.currentWiperAngle / 1.25),
      });
    }
  }

  private applyCameraTransform(): void {
    if (!this.viewer || this.viewer.isDestroyed()) return;

    const baseAlt = Math.max(0, this.carAltitudeM);
    let camPos: Cesium.Cartesian3;
    let camHeading = this.heading + this.mouseYawOffset;
    let camPitch = this.pitch + this.mousePitchOffset;

    if (this.mode === 'drive') {
      if (this.perspective === 'chase') {
        const cam = this.viewer?.scene?.camera as unknown as { frustum?: { near: number; fov?: number } } | undefined;
        if (cam?.frustum) {
          cam.frustum.near = 0.2;
          cam.frustum.fov = Cesium.Math.toRadians(55); // Reset from cockpit wide-angle to cinematic 55°
        }

        // ── Third-Person Low-Slung Supercar Spherical Orbit & Chase Camera ──
        // The camera orbits around the Tesla Roadster in a true 3D spherical coordinate system!
        // Dragging the mouse freely pivots the camera 360° horizontally & vertically around the car,
        // while the mouse wheel smoothly zooms in to inspect details or out for wide situational awareness.
        const speedFactor = Math.min(1.0, Math.abs(this.velocityMps) / 80.0);
        const followDist = (4.3 + speedFactor * 1.8) * this.orbitDistanceMultiplier;

        // Base elevation angle above vehicle center (~11° looking down at car)
        const baseElevation = 0.19;
        const elevation = Math.max(-0.35, Math.min(1.25, baseElevation + this.mousePitchOffset));

        const horizDist = followDist * Math.cos(elevation);
        const vertDist = followDist * Math.sin(elevation);

        // Orbit angle in horizontal East-North plane:
        // Heading 0 = North, Math.PI = South (directly behind car tail when mouseYawOffset = 0)
        const orbitAngle = this.heading + Math.PI + this.mouseYawOffset;

        const radLat = Cesium.Math.toRadians(this.lat);
        const mPerDegLat = 111132.954;
        const mPerDegLon = 111132.954 * Math.cos(radLat);

        const dNorth = Math.cos(orbitAngle) * horizDist;
        const dEast = Math.sin(orbitAngle) * horizDist;

        // Vehicle center target height (~0.58m above car chassis center)
        const targetHeight = baseAlt + 0.58;
        const camLon = this.lon + dEast / mPerDegLon;
        const camLat = this.lat + dNorth / mPerDegLat;
        const camTerrainH = this.sampleGroundHeight(camLat, camLon);
        const camHeight = Math.max(camTerrainH + 0.65, targetHeight + vertDist);

        camPos = Cesium.Cartesian3.fromDegrees(
          camLon,
          camLat,
          camHeight
        );

        // Camera looks directly FROM the camera TO the vehicle center:
        camHeading = (this.heading + this.mouseYawOffset) % (Math.PI * 2);
        if (camHeading < 0) camHeading += Math.PI * 2;

        // Pitch angle looking down at the vehicle center
        camPitch = -elevation;
      } else {
        // ── First-Person Driver Cockpit View ──
        // Positioned comfortably in driver bucket seat looking forward over the steer-by-wire yoke, OLED cluster, and hood
        const cam = this.viewer?.scene?.camera as unknown as { frustum?: { near: number; fov?: number } } | undefined;
        if (cam?.frustum) {
          cam.frustum.near = 0.05;
          cam.frustum.fov = Cesium.Math.toRadians(62);
        }

        // Driver eye line: seated upright looking over the steering yoke onto the road
        // Steering yoke is at X = -0.40m, Y = 0.76m, Z = -0.70m in scaled model space
        const driverForwardOffset = 0.15; // Behind the steering column
        const driverLateralOffset = 0.38; // Centered with driver steering column
        const activePitch = this.isAirborne ? this.airbornePitch : this.currentSlopePitch;
        // Height 0.96m places eyes ~20cm above steering yoke (0.76m), looking forward through windshield
        const camHeight = baseAlt + 0.96 + driverForwardOffset * Math.sin(activePitch);

        const radLat = Cesium.Math.toRadians(this.lat);
        const mPerDegLat = 111132.954;
        const mPerDegLon = 111132.954 * Math.cos(radLat);

        // Transform local (forward, left) offset into East-North coordinates
        const dEast = driverForwardOffset * Math.sin(this.heading) - driverLateralOffset * Math.cos(this.heading);
        const dNorth = driverForwardOffset * Math.cos(this.heading) + driverLateralOffset * Math.sin(this.heading);

        camPos = Cesium.Cartesian3.fromDegrees(this.lon + dEast / mPerDegLon, this.lat + dNorth / mPerDegLat, camHeight);
        camHeading = (this.heading + this.mouseYawOffset) % (Math.PI * 2);
        if (camHeading < 0) camHeading += Math.PI * 2;
        // Pitch ~8.5° down towards road, pitched along with vehicle slope pitch
        camPitch = Math.max(-0.6, Math.min(0.6, Cesium.Math.toRadians(-8.5) + activePitch + this.mousePitchOffset));
      }
    } else if (this.mode === 'walk') {
      // ── Human Eye-Level Walking Perspective ──
      const eyeAlt = baseAlt + 1.72;
      camPos = Cesium.Cartesian3.fromDegrees(this.lon, this.lat, eyeAlt);
      camPitch = Cesium.Math.toRadians(-2) + this.mousePitchOffset;
    } else {
      // ── Reconnaissance UAV / Drone Survey ──
      const droneAlt = baseAlt + 24.0;
      camPos = Cesium.Cartesian3.fromDegrees(this.lon, this.lat, droneAlt);
      camPitch = Cesium.Math.toRadians(-28) + this.mousePitchOffset;
    }

    this.viewer.camera.setView({
      destination: camPos,
      orientation: {
        heading: camHeading,
        pitch: camPitch,
        roll: 0,
      },
    });

    this.viewer.scene.requestRender();
  }

  // ══════════════════════════════════════════════════════════════════════════
  // ON-SCREEN TOUCH & INTERACTIVE ACTION CONTROLS
  // ══════════════════════════════════════════════════════════════════════════

  setManualFly(active: boolean): void {
    this.manualFlyInput = active;
    if (active && this.copvPressurePsi > 40) {
      this.isFlying = true;
    }
    this.emitUpdate();
  }

  toggleFlight(): boolean {
    this.manualFlyInput = !this.manualFlyInput;
    if (this.manualFlyInput && this.copvPressurePsi > 40) {
      this.isFlying = true;
    }
    this.emitUpdate();
    return this.manualFlyInput;
  }

  setManualLudicrous(active: boolean): void {
    this.manualLudicrousInput = active;
  }

  setManualThrottle(fwd: number): void {
    this.manualThrottleInput = fwd;
  }

  setManualSteer(turn: number): void {
    this.manualSteerInput = turn;
  }

  toggleTurntable(): boolean {
    this.autoTurntable = !this.autoTurntable;
    this.emitUpdate();
    return this.autoTurntable;
  }

  resetOrbitCamera(): void {
    this.mouseYawOffset = 0;
    this.mousePitchOffset = 0;
    this.orbitDistanceMultiplier = 1.0;
    this.autoTurntable = false;
    this.applyCameraTransform();
  }

  toggleAudioMute(): boolean {
    if (!this.audioEngine) {
      this.audioEngine = new RoadsterAudioEngine();
      this.audioEngine.start();
    }
    const muted = this.audioEngine.toggleMute();
    this.emitUpdate();
    return muted;
  }

  isAudioMuted(): boolean {
    return this.audioEngine?.muted ?? false;
  }

  private updateRoofVisibility(): void {
    if (!this.roverModel) return;
    const isCockpit = this.perspective === 'cockpit';
    const roofNodeNames = [
      'back windows_7',
      'back window_8',
      'front windows_6',
      'Object_18',
      'Object_19',
      'Object_21',
      'Object_22',
      'Object_24',
      'Object_25',
    ];
    for (const name of roofNodeNames) {
      try {
        const node = (this.roverModel as RoverModelWithNodes | null)?.getNode?.(name);
        if (node) {
          node.show = !this.targaOpen && !isCockpit;
        }
      } catch { /* degrade gracefully */ }
    }
    try {
      const roofPanel = (this.roverModel as RoverModelWithNodes | null)?.getNode?.('targa_roof_panel');
      if (roofPanel) {
        roofPanel.show = !this.targaOpen && !isCockpit;
      }
    } catch { /* degrade gracefully */ }
  }

  toggleTargaRoof(): boolean {
    this.targaOpen = !this.targaOpen;
    this.updateRoofVisibility();
    if (this.perspective === 'cockpit') {
      if (!this.targaOpen) this.stopRainEffect();
      else if (this.isRaining) this.updateRainEffect(0.016);
    }
    this.emitUpdate();
    return this.targaOpen;
  }

  isTargaRoofOpen(): boolean {
    return this.targaOpen;
  }

  toggleHeadlights(): boolean {
    this.headlightsOn = !this.headlightsOn;
    this.updateLightingNodes();
    this.updateFlightGroundEffects();
    this.emitUpdate();
    return this.headlightsOn;
  }

  setHeadlights(on: boolean): void {
    this.headlightsOn = on;
    this.updateLightingNodes();
    this.updateFlightGroundEffects();
    this.emitUpdate();
  }

  getHeadlights(): boolean {
    return this.headlightsOn;
  }

  getOdometerKm(): number {
    return Math.round(this.odometerKm * 10) / 10;
  }

  toggleRain(): 'auto' | 'rain' | 'clear' {
    if (this.rainMode === 'auto') {
      this.rainMode = 'rain';
      this.isRaining = true;
    } else if (this.rainMode === 'rain') {
      this.rainMode = 'clear';
      this.isRaining = false;
    } else {
      this.rainMode = 'auto';
      this.checkLiveWeatherRain();
    }
    this.emitUpdate();
    return this.rainMode;
  }

  setRainMode(mode: 'auto' | 'rain' | 'clear'): void {
    this.rainMode = mode;
    if (mode === 'rain') this.isRaining = true;
    else if (mode === 'clear') this.isRaining = false;
    else this.checkLiveWeatherRain();
    this.emitUpdate();
  }

  getRainMode(): 'auto' | 'rain' | 'clear' {
    return this.rainMode;
  }

  getIsRaining(): boolean {
    return this.isRaining;
  }
}

if (typeof window !== 'undefined') {
  (window as Window & { GroundWalkController?: typeof GroundWalkController }).GroundWalkController = GroundWalkController;
}
