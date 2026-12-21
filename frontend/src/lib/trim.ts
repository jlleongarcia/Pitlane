/** Pure helpers behind the trim timeline (components/VideoTrimmer.tsx):
 * time formatting/parsing, the speed-plot downsampling, and the lap
 * auto-crop range. Kept out of the component so they can be tested without
 * a DOM. */
import type { LapRow, TelemetryPoint } from '../types'

/** The shortest selection the handles allow. */
export const MIN_TRIM_S = 0.5

/** Footage kept either side of a lap when trimming to it: enough run-up to
 * see the car cross the line, not so much that the clip drags. */
export const LAP_TRIM_MARGIN_S = 3

export function formatTime(sec: number): string {
  const m = Math.floor(sec / 60)
  const s = (sec % 60).toFixed(1)
  return `${m}:${s.padStart(4, '0')}`
}

/** Parses the "M:SS.s" shown in the manual entry fields back into seconds.
 * Also accepts a plain seconds value, since that's what people type when the
 * clip is under a minute. Returns null for anything unparseable. */
export function parseTime(value: string): number | null {
  const trimmed = value.trim()
  if (!trimmed) return null
  const parts = trimmed.split(':')
  if (parts.length > 2) return null
  const nums = parts.map(Number)
  if (nums.some((n) => !Number.isFinite(n) || n < 0)) return null
  return parts.length === 2 ? nums[0] * 60 + nums[1] : nums[0]
}

/** The trim range for one lap: its start/finish crossings, widened by
 * `margin` on both sides and clipped to the video. */
export function lapTrimRange(lap: LapRow, duration: number, margin = LAP_TRIM_MARGIN_S): { start: number; end: number } {
  return { start: Math.max(0, lap.start_time - margin), end: Math.min(duration, lap.end_time + margin) }
}

/** Which lap, if any, the current trim is the auto-crop of. Derived rather
 * than stored, so any manual adjustment deselects the lap by itself. */
export function matchingLap(laps: LapRow[], trimStart: number, trimEnd: number, duration: number): number | null {
  const EPSILON_S = 0.05
  for (const lap of laps) {
    const range = lapTrimRange(lap, duration)
    if (Math.abs(range.start - trimStart) < EPSILON_S && Math.abs(range.end - trimEnd) < EPSILON_S) return lap.lap
  }
  return null
}

/** Telemetry is resampled to 30 fps, so a 30-minute session is ~54k points --
 * far more than a timeline a few hundred pixels wide can show. Keeps each
 * bucket's slowest and fastest sample (in time order), so braking points and
 * top speeds survive instead of being averaged or skipped over. */
export function downsampleSpeed(points: TelemetryPoint[], maxPoints: number): { time: number; speed: number }[] {
  if (points.length <= maxPoints) return points.map((p) => ({ time: p.time, speed: p.speed }))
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

/** Speed of the sample nearest `time` (points are time-ordered). */
export function speedAt(points: TelemetryPoint[], time: number): number | null {
  if (points.length === 0) return null
  let lo = 0
  let hi = points.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (points[mid].time < time) lo = mid + 1
    else hi = mid
  }
  if (lo > 0 && Math.abs(points[lo - 1].time - time) <= Math.abs(points[lo].time - time)) lo--
  return points[lo].speed
}

/** Evenly spaced, human-friendly tick times for a timeline of `duration`
 * seconds: the smallest step that keeps it to about `maxTicks` labels. */
export function timelineTicks(duration: number, maxTicks = 8): number[] {
  const STEPS = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200]
  const step = STEPS.find((s) => duration / s <= maxTicks) ?? Math.ceil(duration / maxTicks)
  const ticks: number[] = []
  for (let t = 0; t <= duration; t += step) ticks.push(t)
  return ticks
}
