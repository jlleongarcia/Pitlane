import { describe, expect, it } from 'vitest'
import { downsampleSpeed, formatTime, lapTrimRange, matchingLap, parseTime, speedAt, timelineTicks } from './trim'
import type { LapRow, TelemetryPoint } from '../types'

const lap = (n: number, start: number, end: number): LapRow => ({
  lap: n,
  start_time: start,
  end_time: end,
  duration: end - start,
  avg_speed: 0,
  max_speed: 0,
})

const point = (time: number, speed: number): TelemetryPoint => ({ time, speed, lat: 0, lon: 0, lat_g: 0, lon_g: 0 })

describe('lapTrimRange', () => {
  it('widens the lap by 3 s on both sides', () => {
    expect(lapTrimRange(lap(2, 60, 125), 600)).toEqual({ start: 57, end: 128 })
  })

  it('clips the margin to the video', () => {
    expect(lapTrimRange(lap(1, 1, 598), 600)).toEqual({ start: 0, end: 600 })
  })
})

describe('matchingLap', () => {
  const laps = [lap(1, 10, 70), lap(2, 70, 131)]

  it("recognises a trim that is a lap's auto-crop", () => {
    expect(matchingLap(laps, 67, 134, 600)).toBe(2)
  })

  it('deselects once the trim is adjusted by hand', () => {
    expect(matchingLap(laps, 67, 140, 600)).toBeNull()
  })
})

describe('formatTime / parseTime', () => {
  it('round-trips the m:ss.s format', () => {
    expect(formatTime(83.4)).toBe('1:23.4')
    expect(parseTime('1:23.4')).toBeCloseTo(83.4)
  })

  it('accepts plain seconds and rejects garbage', () => {
    expect(parseTime('42.5')).toBe(42.5)
    expect(parseTime('abc')).toBeNull()
    expect(parseTime('1:2:3')).toBeNull()
  })
})

describe('downsampleSpeed', () => {
  it('keeps every bucket peak, so a one-sample top speed survives', () => {
    const points = Array.from({ length: 10_000 }, (_, i) => point(i / 30, i === 4321 ? 199 : 50))
    const out = downsampleSpeed(points, 500)
    expect(out.length).toBeLessThanOrEqual(500)
    expect(Math.max(...out.map((p) => p.speed))).toBe(199)
    // still time-ordered, so it draws as one line
    expect(out.every((p, i) => i === 0 || p.time >= out[i - 1].time)).toBe(true)
  })
})

describe('speedAt', () => {
  it('returns the nearest sample', () => {
    const points = [point(0, 10), point(1, 20), point(2, 30)]
    expect(speedAt(points, 1.4)).toBe(20)
    expect(speedAt(points, 1.6)).toBe(30)
    expect(speedAt(points, 99)).toBe(30)
  })
})

describe('timelineTicks', () => {
  it('picks a friendly step for the duration', () => {
    expect(timelineTicks(600)).toEqual([0, 120, 240, 360, 480, 600])
    expect(timelineTicks(20)).toEqual([0, 5, 10, 15, 20])
  })
})
