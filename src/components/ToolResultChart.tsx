import React from 'react';
import {
  AreaChart, Area, BarChart, Bar, ScatterChart, Scatter,
  XAxis, YAxis, CartesianGrid, Tooltip, ResponsiveContainer,
} from 'recharts';
import { CHART_COLORS, mergeSeries, type ToolSeries } from './chartShared';
import { formatSciCompact } from '../lib/formatSci';

interface Props {
  vizType: string;
  series?: ToolSeries[];
  unit?: string;
  color?: string;
  /** Optional value→color ramp (same stops as the heatmap). When supplied,
   *  histogram bars are colored per-bin by their value (matches the globe). */
  colorStops?: Array<{ stop: number; r: number; g: number; b: number }>;
}

const DEFAULT_COLOR_STOPS = [
  { stop: 0.0, r: 20, g: 40, b: 180 },
  { stop: 0.25, r: 30, g: 120, b: 220 },
  { stop: 0.5, r: 50, g: 200, b: 100 },
  { stop: 0.75, r: 220, g: 200, b: 50 },
  { stop: 1.0, r: 200, g: 30, b: 30 },
];

/** Interpolate a value in [vmin, vmax] through a color-stop ramp → CSS color.
 *  Defaults to the map's native thermal/spectral gradient (blue→green→yellow→red). */
function colorForValue(v: number, vmin: number, vmax: number, stops?: Array<{ stop: number; r: number; g: number; b: number }>): string {
  const actualStops = stops && stops.length > 0 ? stops : DEFAULT_COLOR_STOPS;
  const t = vmax > vmin ? Math.max(0, Math.min(1, (v - vmin) / (vmax - vmin))) : 0;
  for (let i = 0; i < actualStops.length - 1; i++) {
    const c0 = actualStops[i], c1 = actualStops[i + 1];
    if (t >= c0.stop && t <= c1.stop) {
      const seg = (c1.stop - c0.stop) === 0 ? 0 : (t - c0.stop) / (c1.stop - c0.stop);
      const r = Math.round(c0.r + (c1.r - c0.r) * seg);
      const g = Math.round(c0.g + (c1.g - c0.g) * seg);
      const b = Math.round(c0.b + (c1.b - c0.b) * seg);
      return `rgb(${r},${g},${b})`;
    }
  }
  const last = actualStops[actualStops.length - 1];
  return `rgb(${last.r},${last.g},${last.b})`;
}

/** Custom Y-axis title: rotated text pinned flush against the axis line (no
 *  extra gap). Anchored near the bottom of the axis, lifted slightly up. */
function AxisYLabel({ viewBox, children, fill }: {
  viewBox?: { x: number; y: number; width: number; height: number };
  children?: React.ReactNode; fill?: string;
}) {
  const vb = viewBox ?? { x: 0, y: 0, width: 0, height: 0 };
  const cx = vb.x + 6;
  const cy = vb.y + vb.height - 60;
  return (
    <text x={cx} y={cy} transform={`rotate(-90 ${cx} ${cy})`} textAnchor="middle" fill={fill ?? 'var(--text-secondary)'} fontSize={10}>
      {children}
    </text>
  );
}

const tooltipStyle = {
  background: 'rgba(15,23,42,0.95)',
  border: '1px solid var(--subtle-border)',
  fontSize: 10,
  borderRadius: 6,
};

const tooltipFormatter = (value: unknown, name: unknown) => {
  const v = typeof value === 'number' ? value.toFixed(2) : String(value ?? '');
  return [v, String(name ?? '')] as [string, string];
};

export function ToolResultChart({ vizType, series, unit, color, colorStops }: Props) {
  if (!series || series.length === 0) {
    return <div style={{ fontSize: 10, color: '#f59e0b', padding: 4 }}>No chart data — no genuine series available.</div>;
  }
  const baseColor = color || '#60a5fa';
  const wrapper: React.CSSProperties = { width: '100%', minWidth: 280 };
  const { data, keys } = mergeSeries(series);
  const title = `${series.map(s => s.label).join(' / ')}${unit ? ` (${unit})` : ''}`;
  if (data.length === 0) {
    return <div style={{ fontSize: 10, color: '#f59e0b', padding: 4 }}>Chart data empty.</div>;
  }

  // Axis label text (scientifically correct per vizType, from the governing papers)
  const yLabelFor = (viz: string) => {
    if (viz === 'distribution') return unit ? `Density (${unit})` : 'Density'; // covers probability f(x) AND size N(D) densities
    if (viz === 'histogram') return 'Frequency / Count';
    if (viz === 'spectrum') return unit ? `Spectral Density (${unit})` : 'Spectral Density';
    return unit ? `Value (${unit})` : 'Value';
  };
  const yLabel = yLabelFor(vizType);
  const labelStyle = { fontSize: 10, fill: 'var(--text-secondary)' };
  const titleStyle: React.CSSProperties = { fontSize: 9, color: 'var(--text-secondary)', marginBottom: 2, fontFamily: 'JetBrains Mono, monospace' };

  // Clean numeric tick values: avoid full float precision ("0.37275937…"),
  // huge integers ("3000000000000000000") and cramped exponential ticks.
  const fmtTick = (v: unknown): string => {
    return typeof v === 'number' ? formatSciCompact(v) : String(v ?? '');
  };
  const tickProps = { fontSize: 10, fill: 'var(--text-dim)' };

  const axisLabel = (viz: string) => {
    switch (viz) {
      case 'profile': return 'Depth / Height';
      case 'spectrum': return 'Frequency / Wavelength';
      case 'distribution': return 'Value';
      case 'bar': return 'Category';
      case 'histogram': return 'Bin';
      case 'scatter': return 'X variable';
      default: return 'Time / Index';
    }
  };
  const xLabel = series[0]?.xLabel ?? axisLabel(vizType);

  // Measure the widest Y-tick label (formatSciCompact can emit long "1×10⁻²⁰⁰"
  // strings) so the Y axis reserves enough width for the tick labels AND the
  // rotated title, keeping them 0.3 cm (~11 px) apart instead of overlapping.
  const estTextW = (s: string, px: number): number => {
    let w = 0;
    for (const ch of s) {
      const cp = ch.codePointAt(0) ?? 0;
      if (cp >= 0x2070 && cp <= 0x209F) w += px * 0.34;
      else if (cp === 0x00D7 || cp === 0x00B7) w += px * 0.5;
      else w += px * 0.58;
    }
    return w;
  };
  const yAxisTickW = Math.max(12, ...series.flatMap(s => (s?.points || []).map(p => estTextW(formatSciCompact(p?.y ?? 0), 10))));
  const Y_AXIS_WIDTH = Math.min(80, Math.ceil(yAxisTickW + 26)); // tick width + title half-height + 0.3 cm gap

  switch (vizType) {
    case 'timeseries':
    case 'profile':
    case 'spectrum':
    case 'distribution': {
      const yAll = series.flatMap(s => (s?.points || []).map(p => p?.y));
      const yFin = yAll.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const yPos = yFin.filter(v => v > 0);
      const hasNeg = yFin.some(v => v < 0);
      const useLogY = !hasNeg && yPos.length > 1
        && Math.log10(Math.max(...yPos)) - Math.log10(Math.min(...yPos)) > 3;
      const yLogMin = useLogY ? Math.log10(Math.min(...yPos)) : 0;
      const yLogMax = useLogY ? Math.log10(Math.max(...yPos)) : 0;
      const yLinMin = yFin.length > 0 ? Math.min(0, ...yFin) : 0;
      const yLogDomain = useLogY
        ? [Math.pow(10, yLogMin), Math.pow(10, yLogMax + 0.2)] as [number, number]
        : [yLinMin, 'auto'] as [number, 'auto'];
      // Log10 X axis when a series opts in (log-spaced x, e.g. the Thiem
      // radial-distance sweep). Requires strictly positive x values.
      const xAll = series.flatMap(s => (s?.points || []).map(p => p?.x)).filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
      const useLogX = series.some(s => s.logX) && xAll.length > 0 && xAll.every(v => v > 0);
      const xLogDomain = useLogX
        ? [Math.min(...xAll), Math.max(...xAll)] as [number, number]
        : undefined;
      return (
        <div style={wrapper}>
        <div style={titleStyle}>{title}</div>
        <ResponsiveContainer width="100%" height={200}>
          <AreaChart data={data} margin={{ top: 8, right: 12, bottom: 18, left: 8 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.05)" />
            <XAxis type={useLogX ? 'number' : undefined} dataKey="x" scale={useLogX ? 'log' : undefined} domain={xLogDomain} allowDataOverflow label={{ value: xLabel, position: 'bottom', offset: -2, ...labelStyle }} tick={{ ...tickProps }} tickFormatter={fmtTick} />
            <YAxis width={Y_AXIS_WIDTH} domain={yLogDomain} scale={useLogY ? 'log' : 'linear'} allowDataOverflow label={<AxisYLabel>{yLabel}</AxisYLabel>} tick={{ ...tickProps }} tickFormatter={fmtTick} />
            <Tooltip contentStyle={tooltipStyle} formatter={tooltipFormatter} />
            {keys.map((k, i) => (
              <Area key={k} type="monotone" dataKey={k} stroke={series[i]?.color || CHART_COLORS[i % CHART_COLORS.length]} fill={series[i]?.color || CHART_COLORS[i % CHART_COLORS.length]} fillOpacity={0.25} strokeWidth={2} isAnimationActive={false} name={series[i]?.label || `Series ${i}`} />
            ))}
          </AreaChart>
        </ResponsiveContainer>
        </div>
      );
    }

    case 'bar':
    case 'histogram': {
      const barKeys = keys;
      const effectiveStops = colorStops && colorStops.length > 0 ? colorStops : DEFAULT_COLOR_STOPS;
      const useBinColors = vizType === 'histogram';
      // Histogram: value range for per-bin color mapping (matches the heatmap).
      const histX = data.map(d => Number(d.x)).filter(Number.isFinite);
      const histMin = histX.length ? Math.min(...histX) : 0;
      const histMax = histX.length ? Math.max(...histX) : 1;
      return (
        <div style={wrapper}>
        <div style={titleStyle}>{title}</div>
        <ResponsiveContainer width="100%" height={200}>
          <BarChart data={data} margin={{ top: 8, right: 12, bottom: 18, left: 8 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.05)" />
            <XAxis dataKey="x" label={{ value: xLabel, position: 'bottom', offset: -2, ...labelStyle }} tick={{ ...tickProps }} tickFormatter={fmtTick} />
            <YAxis width={Y_AXIS_WIDTH} label={<AxisYLabel>{yLabel}</AxisYLabel>} tick={{ ...tickProps }} tickFormatter={fmtTick} />
            <Tooltip contentStyle={tooltipStyle} formatter={tooltipFormatter} />
            {barKeys.map((k, i) => (
              <Bar
                key={k}
                dataKey={k}
                radius={[3, 3, 0, 0]}
                isAnimationActive={false}
                name={series[i].label}
                shape={(barProps: { x?: number; y?: number; width?: number; height?: number; payload?: { x?: number | string } }) => {
                  const { x, y, width, height, payload } = barProps;
                  if (!width || !height || height <= 0 || width <= 0) return null;
                  const val = Number(payload?.x ?? 0);
                  const fill = useBinColors
                    ? colorForValue(val, histMin, histMax, effectiveStops)
                    : (series[i].color || '#10b981');
                  return (
                    <rect
                      x={x}
                      y={y}
                      width={width}
                      height={height}
                      fill={fill}
                      rx={2}
                      ry={2}
                    />
                  );
                }}
              />
            ))}
          </BarChart>
        </ResponsiveContainer>
        </div>
      );
    }

    case 'scatter':
      return (
        <div style={wrapper}>
        <div style={titleStyle}>{title}</div>
        <ResponsiveContainer width="100%" height={200}>
          <ScatterChart margin={{ top: 8, right: 12, bottom: 18, left: 8 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.05)" />
            <XAxis type="number" dataKey="x" name="x" label={{ value: xLabel, position: 'bottom', offset: -2, ...labelStyle }} tick={{ ...tickProps }} tickFormatter={fmtTick} />
            <YAxis width={Y_AXIS_WIDTH} type="number" dataKey="y" name="y" label={<AxisYLabel>{yLabel}</AxisYLabel>} tick={{ ...tickProps }} tickFormatter={fmtTick} />
            <Tooltip contentStyle={tooltipStyle} formatter={tooltipFormatter} />
            {keys.map((k, i) => (
              <Scatter key={k} data={series[i].points.map(p => ({ x: p.x, y: p.y }))} fill={series[i].color || CHART_COLORS[i % CHART_COLORS.length]} isAnimationActive={false} name={series[i].label} />
            ))}
          </ScatterChart>
        </ResponsiveContainer>
        </div>
      );

    default: {
      const lastY = series[0].points[series[0].points.length - 1]?.y ?? 0;
      const barData = [{ x: 'value', y: lastY }];
      return (
        <div style={wrapper}>
        <div style={titleStyle}>{title}</div>
        <ResponsiveContainer width="100%" height={200}>
          <BarChart data={barData} margin={{ top: 8, right: 12, bottom: 18, left: 8 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="rgba(255,255,255,0.05)" />
            <XAxis dataKey="x" label={{ value: xLabel, position: 'bottom', offset: -2, ...labelStyle }} tick={{ ...tickProps }} tickFormatter={fmtTick} />
            <YAxis width={Y_AXIS_WIDTH} label={<AxisYLabel>{yLabel}</AxisYLabel>} tick={{ ...tickProps }} tickFormatter={fmtTick} />
            <Tooltip contentStyle={tooltipStyle} formatter={tooltipFormatter} />
            <Bar dataKey="y" fill={series[0].color || baseColor} radius={[3, 3, 0, 0]} />
          </BarChart>
        </ResponsiveContainer>
        </div>
      );
    }
  }
}
