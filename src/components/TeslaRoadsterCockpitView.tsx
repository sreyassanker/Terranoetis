import React, { useState } from 'react';
import {
  Rocket,
  Zap,
  Compass,
  Camera,
  Volume2,
  VolumeX,
  Sun,
  ArrowLeft,
  ArrowRight,
  ArrowUp,
  ArrowDown,
  Lightbulb,
  CloudRain,
  Smartphone,
} from 'lucide-react';

export interface TeslaRoadsterCockpitViewProps {
  speedKmh: number;
  headingDeg: number;
  pitchDeg: number;
  copvPressurePsi: number;
  flightAltitudeM: number;
  isFlying: boolean;
  isLudicrous: boolean;
  isAudioMuted: boolean;
  targaOpen: boolean;
  steerAngleDeg: number;
  throttlePct: number;
  brakePct: number;
  headlightsOn?: boolean;
  odometerKm?: number;
  isRaining?: boolean;
  wiperCycleProgress?: number;
  onTogglePerspective: () => void;
  onToggleFly: (active: boolean) => void;
  onToggleLudicrous: () => void;
  onToggleSound: () => void;
  onToggleTarga: () => void;
  onToggleHeadlights?: () => void;
  onToggleRain?: () => void;
  onResetCamera: () => void;
  onManualThrottle?: (fwd: number) => void;
  onManualSteer?: (turn: number) => void;
}

interface RainDrop {
  x: number;
  y: number;
  r: number;
  alpha: number;
  speed: number;
  length: number;
}

function TeslaWindshieldRainLayer({
  isRaining,
  speedKmh,
  wiperCycleProgress = 0,
}: {
  isRaining: boolean;
  speedKmh: number;
  wiperCycleProgress?: number;
}) {
  const canvasRef = React.useRef<HTMLCanvasElement | null>(null);
  const dropsRef = React.useRef<RainDrop[]>([]);
  const lastTimeRef = React.useRef<number>(performance.now());
  const prevWiperAngleRef = React.useRef<number>(-0.10);

  React.useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    let animId: number;

    const resize = () => {
      canvas.width = window.innerWidth;
      canvas.height = window.innerHeight;
    };
    resize();
    window.addEventListener('resize', resize);

    const render = (time: number) => {
      const dt = Math.min(0.08, (time - lastTimeRef.current) / 1000);
      lastTimeRef.current = time;

      const w = canvas.width;
      const h = canvas.height;

      ctx.clearRect(0, 0, w, h);

      // Wiper pivot geometry: base of cowl on passenger/center side
      const pivotX = w * 0.72;
      const pivotY = h * 1.06;
      const bladeLen = Math.hypot(w, h) * 0.76;

      // Wiper angle: 0 progress = parked cowl (-0.10 rad / ~6°), 1.0 progress = full sweep (-1.46 rad / ~84°)
      const parkedAngle = -0.10;
      const sweptAngle = -1.46;
      const wiperAngle = parkedAngle + (sweptAngle - parkedAngle) * wiperCycleProgress;

      const minAngle = Math.min(prevWiperAngleRef.current, wiperAngle);
      const maxAngle = Math.max(prevWiperAngleRef.current, wiperAngle);
      prevWiperAngleRef.current = wiperAngle;

      // 1. Spawn new raindrops if raining
      if (isRaining) {
        const spawnCount = Math.floor(dt * 65);
        for (let i = 0; i < spawnCount; i++) {
          dropsRef.current.push({
            x: Math.random() * w,
            y: Math.random() * (h * 0.85),
            r: 1.2 + Math.random() * 2.6,
            alpha: 0.35 + Math.random() * 0.50,
            speed: 5 + Math.random() * 12 + (speedKmh / 100) * 22,
            length: 2 + Math.random() * 4,
          });
        }
      }

      // Limit max droplets for smooth 60 FPS
      if (dropsRef.current.length > 350) {
        dropsRef.current.splice(0, dropsRef.current.length - 350);
      }

      // 2. Wiper clearing & droplet update
      const activeDrops: RainDrop[] = [];
      const isWiping = isRaining || wiperCycleProgress > 0.02;

      for (const drop of dropsRef.current) {
        // Slowly glide down / back
        drop.y += drop.speed * dt;
        drop.x += (Math.random() - 0.5) * 0.5;

        // If not raining, fade out
        if (!isRaining) {
          drop.alpha -= dt * 0.8;
          if (drop.alpha <= 0) continue;
        }

        // Check if droplet falls inside current wiper sweep sector
        if (isWiping) {
          const dx = drop.x - pivotX;
          const dy = drop.y - pivotY;
          const dist = Math.hypot(dx, dy);
          const dropAngle = Math.atan2(dy, dx);

          // Wiper blade sweep clears droplets within radial range and active sweep angle band
          if (dist > 80 && dist < bladeLen) {
            const angleTolerance = 0.12;
            if (dropAngle >= minAngle - angleTolerance && dropAngle <= maxAngle + angleTolerance) {
              // Wiped away by squeegee blade!
              continue;
            }
          }
        }

        if (drop.y < h + 10 && drop.alpha > 0.05) {
          activeDrops.push(drop);

          // Draw realistic bead on hydrophobic glass
          ctx.save();
          // Drop shadow
          ctx.beginPath();
          ctx.arc(drop.x + 1, drop.y + 1, drop.r, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(0, 5, 15, ${drop.alpha * 0.35})`;
          ctx.fill();

          // Refraction body
          ctx.beginPath();
          ctx.arc(drop.x, drop.y, drop.r, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(215, 235, 255, ${drop.alpha * 0.45})`;
          ctx.fill();

          // Specular gleam highlight
          ctx.beginPath();
          ctx.arc(drop.x - drop.r * 0.35, drop.y - drop.r * 0.35, drop.r * 0.35, 0, Math.PI * 2);
          ctx.fillStyle = `rgba(255, 255, 255, ${drop.alpha * 0.95})`;
          ctx.fill();
          ctx.restore();
        }
      }
      dropsRef.current = activeDrops;

      // 3. Draw 2D Windshield Wiper Blade overlay in Cockpit
      if (isWiping) {
        const tipX = pivotX + Math.cos(wiperAngle) * bladeLen;
        const tipY = pivotY + Math.sin(wiperAngle) * bladeLen;

        const bladeStartX = pivotX + Math.cos(wiperAngle) * (bladeLen * 0.30);
        const bladeStartY = pivotY + Math.sin(wiperAngle) * (bladeLen * 0.30);

        ctx.save();
        // Wiper Arm (Cowl to Blade Clip)
        ctx.beginPath();
        ctx.moveTo(pivotX, pivotY);
        ctx.lineTo(bladeStartX, bladeStartY);
        ctx.lineWidth = 6;
        ctx.strokeStyle = 'rgba(20, 24, 30, 0.92)';
        ctx.lineCap = 'round';
        ctx.stroke();

        // Arm highlight
        ctx.beginPath();
        ctx.moveTo(pivotX, pivotY);
        ctx.lineTo(bladeStartX, bladeStartY);
        ctx.lineWidth = 1.5;
        ctx.strokeStyle = 'rgba(120, 130, 145, 0.45)';
        ctx.stroke();

        // Rubber Squeegee & Aerodynamic Blade Spine
        ctx.beginPath();
        ctx.moveTo(bladeStartX, bladeStartY);
        ctx.lineTo(tipX, tipY);
        ctx.lineWidth = 4.5;
        ctx.strokeStyle = 'rgba(10, 12, 16, 0.96)';
        ctx.lineCap = 'round';
        ctx.stroke();

        // Rubber blade edge water bead reflection line
        ctx.beginPath();
        ctx.moveTo(bladeStartX, bladeStartY);
        ctx.lineTo(tipX, tipY);
        ctx.lineWidth = 1.0;
        ctx.strokeStyle = 'rgba(230, 245, 255, 0.65)';
        ctx.stroke();

        // Wiper Arm Spindle Pivot Cap
        ctx.beginPath();
        ctx.arc(pivotX, pivotY, 9, 0, Math.PI * 2);
        ctx.fillStyle = 'rgba(15, 18, 22, 0.95)';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = 'rgba(80, 90, 105, 0.5)';
        ctx.stroke();
        ctx.restore();
      }

      animId = requestAnimationFrame(render);
    };

    animId = requestAnimationFrame(render);

    return () => {
      cancelAnimationFrame(animId);
      window.removeEventListener('resize', resize);
    };
  }, [isRaining, speedKmh, wiperCycleProgress]);

  return (
    <canvas
      ref={canvasRef}
      style={{
        position: 'absolute',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 15,
        width: '100%',
        height: '100%',
      }}
    />
  );
}

export function TeslaRoadsterCockpitView({
  speedKmh,
  headingDeg,
  pitchDeg: _pitchDeg,
  copvPressurePsi,
  flightAltitudeM: _flightAltitudeM,
  isFlying,
  isLudicrous,
  isAudioMuted,
  targaOpen,
  steerAngleDeg,
  throttlePct,
  brakePct,
  headlightsOn = false,
  odometerKm = 12480.0,
  isRaining = false,
  wiperCycleProgress = 0,
  onTogglePerspective,
  onToggleFly,
  onToggleLudicrous,
  onToggleSound,
  onToggleTarga,
  onToggleHeadlights,
  onToggleRain,
  onResetCamera: _onResetCamera,
  onManualThrottle,
  onManualSteer,
}: TeslaRoadsterCockpitViewProps) {
  // Compass direction
  const cardinalDirs = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];
  const cardinalIdx = Math.round(((headingDeg % 360) + 360) % 360 / 45) % 8;
  const compassLabel = cardinalDirs[cardinalIdx];

  // Power output in kW: acceleration draws power (+kW in cyan/green), braking regenerates (-kW in amber)
  const motorPowerKw = brakePct > 5
    ? -Math.round(brakePct * 1.5)
    : throttlePct > 0
    ? Math.round(throttlePct * (isLudicrous ? 9.5 : 5.8) + (speedKmh / 400) * 120)
    : 0;

  // Active gear
  const gear = speedKmh === 0 && throttlePct === 0 ? 'P' : throttlePct < 0 ? 'R' : 'D';

  const [showTouchControls, setShowTouchControls] = useState(false);

  return (
    <div
      style={{
        position: 'fixed',
        inset: 0,
        pointerEvents: 'none',
        zIndex: 550,
        overflow: 'hidden',
        userSelect: 'none',
        fontFamily: "-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
      }}
    >
      {/* ══════════════════════════════════════════════════════════════════════
          ULTRA-REALISTIC RAIN & WINDSHIELD WIPER SIMULATION LAYER
          Procedural water droplets, droplet sliding, and animated wiper clearing sweep!
          ══════════════════════════════════════════════════════════════════════ */}
      <TeslaWindshieldRainLayer
        isRaining={isRaining}
        speedKmh={speedKmh}
        wiperCycleProgress={wiperCycleProgress}
      />
      {/* ══════════════════════════════════════════════════════════════════════
          1. SLIM LOW-PROFILE HYPERCAR STATUS RIBBON
          Docked at bottom-center leaving true 3D carbon A-pillars, windshield,
          and steering yoke 100% visible and unobstructed!
          ══════════════════════════════════════════════════════════════════════ */}
      <div
        style={{
          position: 'absolute',
          bottom: 8,
          left: '50%',
          transform: 'translateX(-50%)',
          width: 780,
          maxWidth: 'calc(100vw - 320px)',
          height: 38,
          background: 'rgba(8, 12, 20, 0.94)',
          borderRadius: 8,
          border: '1.5px solid var(--subtle-border)',
          boxShadow: '0 12px 36px rgba(0, 0, 0, 0.88), inset 0 1px 0 rgba(255, 255, 255, 0.18)',
          padding: '0 12px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 10,
          pointerEvents: 'auto',
          backdropFilter: 'blur(20px)',
          zIndex: 50,
        }}
      >
        {/* Left: Tesla Badge, Speedometer & Odometer */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none">
            <path d="M12 2C7.5 2 3.5 3.5 1 5.5L3 8C5 6.5 8.5 5.5 12 5.5C15.5 5.5 19 6.5 21 8L23 5.5C20.5 3.5 16.5 2 12 2Z" fill="#ef4444" />
            <path d="M12 7V22H14V9.5C16.5 9.8 19 10.8 20.5 12.2L22 10C20 8.2 16.5 7.2 12 7Z" fill="#ef4444" />
            <path d="M12 9.5V22H10V9.5C7.5 9.8 5 10.8 3.5 12.2L2 10C4 8.2 7.5 7.2 12 7V9.5Z" fill="#ef4444" />
          </svg>
          <div style={{ display: 'flex', alignItems: 'baseline', gap: 3 }}>
            <span
              style={{
                fontSize: 20,
                fontWeight: 900,
                fontFamily: 'monospace',
                color: isFlying ? '#38bdf8' : isLudicrous ? '#fb923c' : '#ffffff',
                lineHeight: 1,
              }}
            >
              {speedKmh}
            </span>
            <span style={{ fontSize: 9, fontWeight: 700, color: 'var(--text-secondary)' }}>KM/H</span>
          </div>
          <span style={{ color: 'rgba(255,255,255,0.15)', fontSize: 12 }}>|</span>
          <span style={{ fontSize: 10, fontFamily: 'monospace', fontWeight: 700, color: 'var(--text)' }}>
            {odometerKm.toFixed(1)} <span style={{ fontSize: 8, color: 'var(--text-dim)' }}>KM</span>
          </span>
        </div>

        {/* Center: Gears, Drive Mode, Battery & Compass */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexShrink: 0 }}>
          {/* PRND */}
          <div style={{ display: 'flex', alignItems: 'center', gap: 3, background: 'var(--input-bg)', padding: '2px 5px', borderRadius: 4 }}>
            {(['P', 'R', 'N', 'D'] as const).map((g) => (
              <span
                key={g}
                style={{
                  fontFamily: 'monospace',
                  fontWeight: 900,
                  fontSize: 10,
                  padding: '1px 3px',
                  borderRadius: 2,
                  color: gear === g ? (g === 'R' ? '#f43f5e' : '#38bdf8') : 'var(--text-dim)',
                  background: gear === g ? (g === 'R' ? 'rgba(244, 63, 94, 0.25)' : 'rgba(56, 189, 248, 0.25)') : 'transparent',
                }}
              >
                {g}
              </span>
            ))}
          </div>

          {/* Mode Pill */}
          <span
            style={{
              background: isFlying ? 'rgba(56, 189, 248, 0.2)' : isLudicrous ? 'rgba(249, 115, 22, 0.2)' : 'rgba(239, 68, 68, 0.15)',
              color: isFlying ? '#38bdf8' : isLudicrous ? '#fb923c' : '#f87171',
              border: `1px solid ${isFlying ? '#38bdf8' : isLudicrous ? '#fb923c' : 'rgba(239, 68, 68, 0.3)'}`,
              padding: '1px 5px',
              borderRadius: 3,
              fontWeight: 800,
              fontSize: 8,
              letterSpacing: '0.04em',
            }}
          >
            {isFlying ? 'HOVER' : isLudicrous ? 'LUDICROUS+' : 'AWD'}
          </span>

          {/* Battery */}
          <span style={{ fontSize: 9, fontFamily: 'monospace', color: '#34d399', fontWeight: 700 }}>
            98% · 980KM
          </span>

          {/* Compass */}
          <span style={{ color: '#38bdf8', fontFamily: 'monospace', fontWeight: 700, fontSize: 9, display: 'flex', alignItems: 'center', gap: 2 }}>
            <Compass size={10} />
            {compassLabel} {Math.round(((headingDeg % 360) + 360) % 360)}°
          </span>
        </div>

        {/* Right: Quick Controls & Exit Cockpit */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, flexShrink: 0 }}>
          {/* Headlights Toggle */}
          <button
            onClick={() => onToggleHeadlights?.()}
            title="Toggle Headlights [L]"
            style={{
              background: headlightsOn ? 'rgba(56, 189, 248, 0.25)' : 'rgba(255,255,255,0.06)',
              border: `1px solid ${headlightsOn ? '#38bdf8' : 'rgba(255,255,255,0.12)'}`,
              borderRadius: 5,
              padding: '3px 6px',
              color: headlightsOn ? '#38bdf8' : 'var(--text-secondary)',
              fontSize: 8.5,
              fontWeight: 700,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 2,
            }}
          >
            <Lightbulb size={10} /> {headlightsOn ? 'ON' : 'OFF'}
          </button>

          {/* Targa Roof Toggle */}
          <button
            onClick={() => onToggleTarga()}
            title="Toggle Targa Convertible Roof [T]"
            style={{
              background: targaOpen ? 'rgba(245, 158, 11, 0.25)' : 'rgba(255,255,255,0.06)',
              border: `1px solid ${targaOpen ? '#f59e0b' : 'rgba(255,255,255,0.12)'}`,
              borderRadius: 5,
              padding: '3px 6px',
              color: targaOpen ? '#fbbf24' : 'var(--text-secondary)',
              fontSize: 8.5,
              fontWeight: 700,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 2,
            }}
          >
            <Sun size={10} /> {targaOpen ? 'TARGA' : 'COUPE'}
          </button>

          {/* Rain & Wiper Toggle */}
          <button
            onClick={() => onToggleRain?.()}
            title="Toggle Rain & Automatic Windshield Wiper [P]"
            style={{
              background: isRaining ? 'rgba(56, 189, 248, 0.25)' : 'rgba(255,255,255,0.06)',
              border: `1px solid ${isRaining ? '#38bdf8' : 'rgba(255,255,255,0.12)'}`,
              borderRadius: 5,
              padding: '3px 6px',
              color: isRaining ? '#38bdf8' : 'var(--text-secondary)',
              fontSize: 8.5,
              fontWeight: 700,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 2,
            }}
          >
            <CloudRain size={10} /> {isRaining ? 'RAIN' : 'CLEAR'}
          </button>

          {/* Boost Toggle */}
          <button
            onClick={() => onToggleLudicrous()}
            title="Ludicrous+ Boost [Shift]"
            style={{
              background: isLudicrous ? 'rgba(249, 115, 22, 0.25)' : 'rgba(255,255,255,0.06)',
              border: `1px solid ${isLudicrous ? '#fb923c' : 'rgba(255,255,255,0.12)'}`,
              borderRadius: 5,
              padding: '3px 6px',
              color: isLudicrous ? '#fb923c' : 'var(--text-secondary)',
              fontSize: 8.5,
              fontWeight: 700,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 2,
            }}
          >
            <Zap size={10} /> BOOST
          </button>

          {/* Audio Toggle */}
          <button
            onClick={() => onToggleSound()}
            title="Sound Mute [U]"
            style={{
              background: !isAudioMuted ? 'rgba(16, 185, 129, 0.2)' : 'rgba(255,255,255,0.06)',
              border: `1px solid ${!isAudioMuted ? '#10b981' : 'rgba(255,255,255,0.12)'}`,
              borderRadius: 5,
              padding: '3px 6px',
              color: !isAudioMuted ? '#10b981' : 'var(--text-secondary)',
              fontSize: 8.5,
              fontWeight: 700,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 2,
            }}
          >
            {!isAudioMuted ? <Volume2 size={10} /> : <VolumeX size={10} />}
          </button>

          {/* Touch Controls Toggle */}
          <button
            onClick={() => setShowTouchControls(v => !v)}
            title={showTouchControls ? "Hide Touch Pedals" : "Show On-Screen Touch Pedals"}
            style={{
              background: showTouchControls ? 'rgba(56, 189, 248, 0.25)' : 'rgba(255,255,255,0.06)',
              border: `1px solid ${showTouchControls ? '#38bdf8' : 'rgba(255,255,255,0.12)'}`,
              borderRadius: 5,
              padding: '3px 6px',
              color: showTouchControls ? '#38bdf8' : 'var(--text-secondary)',
              fontSize: 8.5,
              fontWeight: 700,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 2,
            }}
          >
            <Smartphone size={10} /> {showTouchControls ? 'TOUCH' : 'KEYS'}
          </button>

          {/* Exit Cockpit */}
          <button
            onClick={() => onTogglePerspective()}
            title="Switch to Exterior 3rd-Person Chase View [C/V]"
            style={{
              background: 'rgba(239, 68, 68, 0.25)',
              border: '1px solid rgba(239, 68, 68, 0.4)',
              borderRadius: 5,
              padding: '3px 7px',
              color: '#f87171',
              fontSize: 8.5,
              fontWeight: 800,
              cursor: 'pointer',
              display: 'flex',
              alignItems: 'center',
              gap: 3,
            }}
          >
            <Camera size={10} /> EXIT
          </button>
        </div>
      </div>

      {/* ══════════════════════════════════════════════════════════════════════
          2. OPTIONAL ON-SCREEN TOUCH PEDALS & STEER OVERLAY (Hidden on desktop)
          ══════════════════════════════════════════════════════════════════════ */}
      {showTouchControls && (
        <>
          <div
            style={{
              position: 'absolute',
              bottom: 8,
              left: 14,
              display: 'flex',
              gap: 6,
              pointerEvents: 'auto',
              zIndex: 20,
            }}
          >
            <button
              onMouseDown={(e) => { e.preventDefault(); onManualSteer?.(-1); }}
              onMouseUp={(e) => { e.preventDefault(); onManualSteer?.(0); }}
              onTouchStart={(e) => { e.preventDefault(); onManualSteer?.(-1); }}
              onTouchEnd={(e) => { e.preventDefault(); onManualSteer?.(0); }}
              title="Turn Wheels Left [A / Left Arrow]"
              style={{
                background: steerAngleDeg < -5 ? 'rgba(239, 68, 68, 0.35)' : 'rgba(15, 23, 42, 0.85)',
                border: `1.5px solid ${steerAngleDeg < -5 ? '#ef4444' : 'rgba(255, 255, 255, 0.2)'}`,
                color: '#fff',
                borderRadius: 8,
                padding: '7px 12px',
                fontSize: 10,
                fontWeight: 700,
                cursor: 'pointer',
                backdropFilter: 'blur(12px)',
                display: 'flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <ArrowLeft size={12} /> STEER LEFT
            </button>

            <button
              onMouseDown={(e) => { e.preventDefault(); onManualSteer?.(1); }}
              onMouseUp={(e) => { e.preventDefault(); onManualSteer?.(0); }}
              onTouchStart={(e) => { e.preventDefault(); onManualSteer?.(1); }}
              onTouchEnd={(e) => { e.preventDefault(); onManualSteer?.(0); }}
              title="Turn Wheels Right [D / Right Arrow]"
              style={{
                background: steerAngleDeg > 5 ? 'rgba(239, 68, 68, 0.35)' : 'rgba(15, 23, 42, 0.85)',
                border: `1.5px solid ${steerAngleDeg > 5 ? '#ef4444' : 'rgba(255, 255, 255, 0.2)'}`,
                color: '#fff',
                borderRadius: 8,
                padding: '7px 12px',
                fontSize: 10,
                fontWeight: 700,
                cursor: 'pointer',
                backdropFilter: 'blur(12px)',
                display: 'flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              STEER RIGHT <ArrowRight size={12} />
            </button>
          </div>

          <div
            style={{
              position: 'absolute',
              bottom: 8,
              right: 14,
              display: 'flex',
              gap: 6,
              pointerEvents: 'auto',
              zIndex: 20,
            }}
          >
            <button
              onMouseDown={(e) => { e.preventDefault(); onManualThrottle?.(-1); }}
              onMouseUp={(e) => { e.preventDefault(); onManualThrottle?.(0); }}
              onTouchStart={(e) => { e.preventDefault(); onManualThrottle?.(-1); }}
              onTouchEnd={(e) => { e.preventDefault(); onManualThrottle?.(0); }}
              title="Brembo Regenerative Brakes & Reverse [S / Down Arrow]"
              style={{
                background: brakePct > 10 ? 'rgba(239, 68, 68, 0.45)' : 'rgba(15, 23, 42, 0.85)',
                border: `1.5px solid ${brakePct > 10 ? '#ef4444' : 'rgba(239, 68, 68, 0.3)'}`,
                borderRadius: 8,
                padding: '7px 12px',
                cursor: 'pointer',
                backdropFilter: 'blur(12px)',
                display: 'flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <span style={{ fontSize: 10, fontWeight: 700, color: brakePct > 10 ? '#fca5a5' : '#f87171' }}>
                <ArrowDown size={11} style={{ display: 'inline', marginRight: 2 }} />
                BRAKE {brakePct > 0 ? `${Math.round(brakePct)}%` : ''}
              </span>
            </button>

            <button
              onMouseDown={(e) => { e.preventDefault(); onManualThrottle?.(1); }}
              onMouseUp={(e) => { e.preventDefault(); onManualThrottle?.(0); }}
              onTouchStart={(e) => { e.preventDefault(); onManualThrottle?.(1); }}
              onTouchEnd={(e) => { e.preventDefault(); onManualThrottle?.(0); }}
              title="Tri-Motor Throttle [W / Up Arrow]"
              style={{
                background: throttlePct > 10 ? 'rgba(16, 185, 129, 0.45)' : 'rgba(15, 23, 42, 0.85)',
                border: `1.5px solid ${throttlePct > 10 ? '#10b981' : 'rgba(16, 185, 129, 0.3)'}`,
                borderRadius: 8,
                padding: '7px 12px',
                cursor: 'pointer',
                backdropFilter: 'blur(12px)',
                display: 'flex',
                alignItems: 'center',
                gap: 4,
              }}
            >
              <span style={{ fontSize: 10, fontWeight: 700, color: throttlePct > 10 ? '#6ee7b7' : '#34d399' }}>
                <ArrowUp size={11} style={{ display: 'inline', marginRight: 2 }} />
                THROTTLE {throttlePct > 0 ? `${Math.round(throttlePct)}%` : ''}
              </span>
            </button>
          </div>
        </>
      )}
    </div>
  );
}
