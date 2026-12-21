import { describe, expect, it } from 'vitest'
import { HudRenderer } from './hudRenderer'
import { DEFAULT_RENDER_CONFIG } from './renderConfig'

describe('HudRenderer', () => {
  // ~1h50m of 30 fps telemetry, e.g. a joined endurance session. Computing
  // the minimap bounds with Math.min(...lons) threw a RangeError at this size
  // (V8's argument limit is ~120-150k, and lower on a worker's smaller stack).
  it('lays out a long recording without overflowing the call stack', () => {
    const rows = Array.from({ length: 200_000 }, (_, i) => ({
      time: i / 30,
      lat: 50 + Math.sin(i / 1000) * 0.01,
      lon: 19 + Math.cos(i / 1000) * 0.01,
      speed: 50,
      lat_g: 0,
      lon_g: 0,
      lap: 1,
      last_lap_s: 0,
      lap_elapsed_s: i / 30,
    }))
    expect(() => new HudRenderer(rows, DEFAULT_RENDER_CONFIG)).not.toThrow()
  })
})
