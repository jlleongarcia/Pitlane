import { memo, useState } from 'react'
import { CartesianGrid, ComposedChart, Line, ResponsiveContainer, Scatter, Tooltip, XAxis, YAxis } from 'recharts'
import { compareLaps } from '../lib/laps/extrema'
import type { AnnotatedRow } from '../lib/laps/detection'
import type { LapComparison, LapRow } from '../types'

interface LapTableProps {
  telemetry: AnnotatedRow[]
  lapIndices: number[]
  laps: LapRow[]
  /** The lap the trim is currently cropped to, if any. */
  selectedLap: number | null
  onSelectLap: (lap: LapRow) => void
}

function fmt(sec: number): string {
  return `${sec.toFixed(2)}s`
}

export const LapTable = memo(function LapTable({ telemetry, lapIndices, laps, selectedLap, onSelectLap }: LapTableProps) {
  const [lapA, setLapA] = useState<number | null>(laps[0]?.lap ?? null)
  const [lapB, setLapB] = useState<number | null>(laps[1]?.lap ?? null)
  const [comparison, setComparison] = useState<LapComparison | null>(null)
  const [error, setError] = useState<string | null>(null)

  const bestLap = laps.reduce<LapRow | null>((best, l) => (!best || l.duration < best.duration ? l : best), null)

  const handleCompare = () => {
    if (lapA == null || lapB == null || lapA === lapB) return
    setError(null)
    try {
      setComparison(compareLaps(telemetry, laps, lapIndices, lapA, lapB))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  return (
    <div className="lap-table">
      <table>
        <thead>
          <tr>
            <th>Lap</th>
            <th>Duration</th>
            <th>Avg speed</th>
            <th>Max speed</th>
            <th aria-label="Trim" />
          </tr>
        </thead>
        <tbody>
          {laps.map((lap) => (
            <tr
              key={lap.lap}
              className={[bestLap?.lap === lap.lap && 'lap-table__best', selectedLap === lap.lap && 'lap-table__selected'].filter(Boolean).join(' ')}
            >
              <td>{lap.lap} {bestLap?.lap === lap.lap && '🔥'}</td>
              <td>{fmt(lap.duration)}</td>
              <td>{lap.avg_speed.toFixed(1)} km/h</td>
              <td>{lap.max_speed.toFixed(1)} km/h</td>
              <td>
                <button
                  type="button"
                  className={`lap-chip ${selectedLap === lap.lap ? 'lap-chip--active' : ''}`}
                  aria-pressed={selectedLap === lap.lap}
                  title="Trim the video to this lap, with 3 s either side"
                  onClick={() => onSelectLap(lap)}
                >
                  {selectedLap === lap.lap ? '✓ Trimmed' : 'Trim'}
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      {laps.length >= 2 && (
        <div className="lap-compare">
          <div className="lap-compare__controls">
            <select value={lapA ?? ''} onChange={(e) => setLapA(Number(e.target.value))}>
              {laps.map((l) => (
                <option key={l.lap} value={l.lap}>Lap {l.lap}</option>
              ))}
            </select>
            <span>vs</span>
            <select value={lapB ?? ''} onChange={(e) => setLapB(Number(e.target.value))}>
              {laps.map((l) => (
                <option key={l.lap} value={l.lap}>Lap {l.lap}</option>
              ))}
            </select>
            <button onClick={handleCompare} disabled={lapA === lapB}>
              Compare
            </button>
          </div>
          {error && <p className="error-text">{error}</p>}

          {comparison && (
            <ResponsiveContainer width="100%" height={260}>
              <ComposedChart margin={{ top: 8, right: 16, bottom: 0, left: 0 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#2a2a3a" />
                <XAxis dataKey="rel_time" type="number" tickFormatter={(t: number) => `${t.toFixed(0)}s`} stroke="#888" fontSize={11} />
                <YAxis dataKey="speed" stroke="#888" fontSize={11} unit=" km/h" width={60} />
                <Tooltip contentStyle={{ background: '#161622', border: '1px solid #333', fontSize: 12 }} />
                <Line data={comparison.series_a} dataKey="speed" name={`Lap ${comparison.lap_a} (${fmt(comparison.duration_a)})`} stroke="#4dd2ff" dot={false} strokeWidth={2} isAnimationActive={false} />
                <Line data={comparison.series_b} dataKey="speed" name={`Lap ${comparison.lap_b} (${fmt(comparison.duration_b)})`} stroke="#ff0055" dot={false} strokeWidth={2} isAnimationActive={false} />
                <Scatter data={comparison.maxima_a.map(([t, s]) => ({ rel_time: t, speed: s }))} fill="#4dd2ff" shape="triangle" />
                <Scatter data={comparison.minima_a.map(([t, s]) => ({ rel_time: t, speed: s }))} fill="#4dd2ff" shape="diamond" />
                <Scatter data={comparison.maxima_b.map(([t, s]) => ({ rel_time: t, speed: s }))} fill="#ff0055" shape="triangle" />
                <Scatter data={comparison.minima_b.map(([t, s]) => ({ rel_time: t, speed: s }))} fill="#ff0055" shape="diamond" />
              </ComposedChart>
            </ResponsiveContainer>
          )}
        </div>
      )}
    </div>
  )
})
