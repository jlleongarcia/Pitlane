import { describe, expect, it } from 'vitest'
import { DEFAULT_RENDER_CONFIG, hudConfigFor } from './renderConfig'

const WIDGETS = { speedo: true, lapInfo: true, gg: true, minimap: true }

describe('hudConfigFor', () => {
  it('passes valid style values through unchanged', () => {
    const config = hudConfigFor(WIDGETS, { theme: 'cyberpunk', max_expected_speed_kmh: 120, limit_g: 2 })
    expect(config.maxExpectedSpeedKmh).toBe(120)
    expect(config.limitG).toBe(2)
  })

  // A cleared number input reads as 0 (Number('')), which used to reach the
  // HUD and divide by zero in the speedo's needle angle.
  it('falls back to the defaults for a cleared or non-numeric field', () => {
    for (const bad of [0, NaN, -5, Infinity]) {
      const config = hudConfigFor(WIDGETS, { theme: 'cyberpunk', max_expected_speed_kmh: bad, limit_g: bad })
      expect(config.maxExpectedSpeedKmh).toBe(DEFAULT_RENDER_CONFIG.maxExpectedSpeedKmh)
      expect(config.limitG).toBe(DEFAULT_RENDER_CONFIG.limitG)
    }
  })

  it('clamps out-of-range values into the range the form allows', () => {
    const config = hudConfigFor(WIDGETS, { theme: 'cyberpunk', max_expected_speed_kmh: 5, limit_g: 50 })
    expect(config.maxExpectedSpeedKmh).toBe(20)
    expect(config.limitG).toBe(5)
  })
})
