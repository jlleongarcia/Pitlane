import { memo, useMemo } from 'react'
import { CartesianGrid, Line, LineChart, ReferenceArea, ReferenceLine, ResponsiveContainer, Tooltip, XAxis, YAxis } from 'recharts'
import type { LapRow, TelemetryPoint } from '../types'

interface TelemetryChartProps {
  points: TelemetryPoint[]
  trimStart?: number
  trimEnd?: number
  laps?: LapRow[]
  lapStartTime?: number | null
}

/** Telemetry is resampled to 30 fps, so a 30-minute session is ~54k points --
 * far more SVG than a few hundred pixels of chart can show, re-rendered on
 * every tick of the trim slider. */
const MAX_CHART_POINTS = 2000

/** Keeps each bucket's slowest and fastest sample (in time order), so braking
 * points and top speeds survive the downsampling instead of being averaged
 * or skipped over. */
function downsampleForChart(points: TelemetryPoint[], maxPoints: number): { time: number; speed: number }[] {
  if (points.length <= maxPoints) return points
  const buckets = Math.floor(maxPoints / 2)
  const size = points.length / buckets
  const out: { time: number; speed: number }[] = []
  for (let b = 0; b < buckets; b++) {
    const start = Math.floor(b * size)
    const end = Math.min(points.length, Math.floor((b + 1) * size))
    let lo = start
    let hi = start
    for (let i = start + 1; i < end; i++) {
      if (points[i].speed < points[lo].speed) lo = i
      if (points[i].speed > points[hi].speed) hi = i
    }
    for (const i of lo === hi ? [lo] : lo < hi ? [lo, hi] : [hi, lo]) out.push({ time: points[i].time, speed: points[i].speed })
  }
  return out
}

function formatClock(sec: number): string {
  const m = Math.floor(sec / 60)
  const s = Math.floor(sec % 60)
  return `${m}:${String(s).padStart(2, '0')}`
}

export const TelemetryChart = memo(function TelemetryChart({ points, trimStart, trimEnd, laps, lapStartTime }: TelemetryChartProps) {
  const data = useMemo(() => downsampleForChart(points, MAX_CHART_POINTS), [points])

  return (
    <ResponsiveContainer width="100%" height={220}>
      <LineChart data={data} margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
        <CartesianGrid strokeDasharray="3 3" stroke="#2a2a3a" />
        {/* A numeric axis, not the default category one: on a category axis
            the trim highlight and lap lines only draw when given an exact
            sample timestamp, which slider values and interpolated lap
            crossings almost never are. */}
        <XAxis dataKey="time" type="number" domain={['dataMin', 'dataMax']} tickFormatter={formatClock} stroke="#888" fontSize={11} />
        <YAxis stroke="#888" fontSize={11} unit=" km/h" width={60} />
        <Tooltip
          contentStyle={{ background: '#161622', border: '1px solid #333', fontSize: 12 }}
          labelFormatter={(t) => `t=${Number(t).toFixed(1)}s`}
          formatter={(v) => [`${Number(v).toFixed(1)} km/h`, 'speed']}
        />
        {trimStart !== undefined && trimEnd !== undefined && (
          <ReferenceArea x1={trimStart} x2={trimEnd} fill="#00ff9f" fillOpacity={0.08} />
        )}
        {lapStartTime != null && <ReferenceLine x={lapStartTime} stroke="#ffe14d" strokeDasharray="4 4" label={{ value: 'start', fill: '#ffe14d', fontSize: 10 }} />}
        {laps?.map((lap) => (
          <ReferenceLine key={lap.lap} x={lap.end_time} stroke="#4dd2ff" strokeOpacity={0.4} />
        ))}
        <Line type="linear" dataKey="speed" stroke="#00ff9f" dot={false} strokeWidth={1.5} isAnimationActive={false} />
      </LineChart>
    </ResponsiveContainer>
  )
})
