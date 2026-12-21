import { useCallback, useRef, useState } from 'react'
import { LapTable } from '../components/LapTable'
import { MapPreview } from '../components/MapPreview'
import { VideoTrimmer } from '../components/VideoTrimmer'
import { WidgetPicker } from '../components/WidgetPicker'
import { detectLaps, type AnnotatedRow } from '../lib/laps/detection'
import { lapTrimRange, matchingLap } from '../lib/trim'
import type { LapRow, RenderStyle, TelemetryPoint, WidgetSelection } from '../types'

export interface StartMarker {
  lat: number
  lon: number
  /** Timestamp of the telemetry sample the marker was snapped to. */
  time: number
}

export interface LapDetection {
  laps: LapRow[]
  lapIndices: number[]
  annotatedRows: AnnotatedRow[]
}

/** Everything the user chose on this page -- handed back in when they return
 * from the render page, so tweaking one setting doesn't mean redoing them all. */
export interface ConfigureSettings {
  trimStart: number
  trimEnd: number
  widgets: WidgetSelection
  style: RenderStyle
  startMarker: StartMarker | null
  detection: LapDetection | null
}

interface ConfigurePageProps {
  videoFile: File
  duration: number
  telemetry: TelemetryPoint[]
  hasAccel: boolean
  initialSettings?: ConfigureSettings
  onRender: (settings: ConfigureSettings, annotatedRows: AnnotatedRow[]) => void
}

const DEFAULT_WIDGETS: WidgetSelection = { speedo: true, lapInfo: true, gg: true, minimap: true }
const DEFAULT_STYLE: RenderStyle = { theme: 'cyberpunk', max_expected_speed_kmh: 85, limit_g: 1.5 }
const NO_LAPS: LapRow[] = []

// Speedo max defaults to the video's own recorded top speed rather than a
// fixed value -- a fixed 85 km/h gauge either clips a faster car's needle
// pinned at max or wastes most of the dial on a slow go-kart lap. The
// margin leaves headroom above the peak sample instead of topping out
// exactly at it, and rounding keeps the gauge's tick labels tidy.
const SPEEDO_SAFETY_MARGIN = 1.06
const SPEEDO_ROUNDING_STEP_KMH = 5
const SPEEDO_MIN_KMH = 20

function computeSpeedoMax(points: TelemetryPoint[]): number {
  const topSpeed = points.reduce((max, p) => Math.max(max, p.speed), 0)
  const withMargin = topSpeed * SPEEDO_SAFETY_MARGIN
  return Math.max(SPEEDO_MIN_KMH, Math.ceil(withMargin / SPEEDO_ROUNDING_STEP_KMH) * SPEEDO_ROUNDING_STEP_KMH)
}

/** Matches app.render.coordinator._prepare_claimed_job's fallback for a
 * video that never had lap detection run on it: flat zeros, not an error --
 * lap widgets are opt-in, not a hard requirement to render at all. */
function withoutLapAnnotation(points: TelemetryPoint[]): AnnotatedRow[] {
  return points.map((p) => ({ ...p, lap: 0, last_lap_s: 0, lap_elapsed_s: 0 }))
}

/** The telemetry sample nearest a clicked map point. The marker snaps to it
 * so lap detection's 15 m start/finish zone is centred on the actual driven
 * line -- a click a few metres off the track would otherwise find no laps.
 * Longitude is scaled by cos(latitude) so "nearest" holds away from the
 * equator too. */
function nearestSample(points: TelemetryPoint[], lat: number, lon: number): TelemetryPoint | null {
  const lonScale = Math.cos((lat * Math.PI) / 180)
  let best: TelemetryPoint | null = null
  let bestDist = Infinity
  for (const p of points) {
    const d = (p.lat - lat) ** 2 + ((p.lon - lon) * lonScale) ** 2
    if (d < bestDist) {
      bestDist = d
      best = p
    }
  }
  return best
}

export function ConfigurePage({ videoFile, duration, telemetry, hasAccel, initialSettings, onRender }: ConfigurePageProps) {
  const [trimStart, setTrimStart] = useState(initialSettings?.trimStart ?? 0)
  const [trimEnd, setTrimEnd] = useState(initialSettings?.trimEnd ?? duration)
  const [startMarker, setStartMarker] = useState<StartMarker | null>(initialSettings?.startMarker ?? null)
  const [detection, setDetection] = useState<LapDetection | null>(initialSettings?.detection ?? null)
  // G-G starts off without accelerometer data: the checkbox can't be ticked
  // then, and a hidden `true` here used to render a G-G dial stuck at zero.
  const [widgets, setWidgets] = useState<WidgetSelection>(initialSettings?.widgets ?? { ...DEFAULT_WIDGETS, gg: hasAccel })
  const [style, setStyle] = useState<RenderStyle>(
    () => initialSettings?.style ?? { ...DEFAULT_STYLE, max_expected_speed_kmh: computeSpeedoMax(telemetry) },
  )
  const [error, setError] = useState<string | null>(null)
  const trimSectionRef = useRef<HTMLElement>(null)

  const laps = detection?.laps ?? NO_LAPS
  const selectedLap = matchingLap(laps, trimStart, trimEnd, duration)

  const handleTrimChange = useCallback((start: number, end: number) => {
    setTrimStart(start)
    setTrimEnd(end)
  }, [])

  // From the lap table, which sits below the trimmer: bring the trimmer into
  // view so the new selection (and the preview jumping to it) is visible.
  const handleSelectLap = useCallback(
    (lap: LapRow) => {
      const range = lapTrimRange(lap, duration)
      handleTrimChange(range.start, range.end)
      trimSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
    },
    [duration, handleTrimChange],
  )

  const handlePickStart = useCallback(
    (lat: number, lon: number) => {
      const nearest = nearestSample(telemetry, lat, lon)
      if (!nearest) return
      setStartMarker({ lat: nearest.lat, lon: nearest.lon, time: nearest.time })
      // Laps found from the previous marker no longer describe this one.
      setDetection(null)
      setError(null)
    },
    [telemetry],
  )

  const handleToggleLapInfo = (checked: boolean) => {
    setWidgets((w) => ({ ...w, lapInfo: checked }))
    if (!checked) {
      // Riding somewhere that isn't a track/circuit -- drop any start/finish
      // line and lap results so the render falls back to unannotated rows.
      setStartMarker(null)
      setDetection(null)
    }
  }

  const handleDetectLaps = () => {
    if (!startMarker) return
    setError(null)
    try {
      const result = detectLaps(telemetry, startMarker.lat, startMarker.lon)
      setDetection({ laps: result.lapTable, lapIndices: result.lapIndices, annotatedRows: result.annotatedDf })
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
    }
  }

  const handleRender = () => {
    const settings: ConfigureSettings = {
      trimStart,
      trimEnd,
      widgets: { ...widgets, gg: widgets.gg && hasAccel },
      style,
      startMarker,
      detection,
    }
    const annotatedRows = widgets.lapInfo && detection ? detection.annotatedRows : withoutLapAnnotation(telemetry)
    onRender(settings, annotatedRows)
  }

  return (
    <div className="page configure-page">
      <h1>{videoFile.name}</h1>

      <section ref={trimSectionRef}>
        <h2>1. Trim the footage</h2>
        <VideoTrimmer
          videoFile={videoFile}
          duration={duration}
          points={telemetry}
          trimStart={trimStart}
          trimEnd={trimEnd}
          laps={laps}
          lapStartTime={startMarker?.time ?? null}
          onChange={handleTrimChange}
        />
      </section>

      <section>
        <h2>2. Lap timing (optional)</h2>
        <label className="lap-info-toggle">
          <input type="checkbox" checked={widgets.lapInfo} onChange={(e) => handleToggleLapInfo(e.target.checked)} />
          <span>This is a track/circuit session -- show a lap counter and lap timer</span>
        </label>
        {widgets.lapInfo && (
          <div className="configure-page__map-row">
            <MapPreview points={telemetry} startMarker={startMarker} onPickStart={handlePickStart} />
            <div className="lap-detect">
              <p>{startMarker ? `Start/finish line: t=${startMarker.time.toFixed(1)}s` : 'Click a point on the map to mark the start/finish line.'}</p>
              <button disabled={!startMarker} onClick={handleDetectLaps}>
                Detect laps
              </button>
              {detection && detection.laps.length === 0 && (
                <p className="lap-detect__empty">
                  No complete laps found. The track has to pass within 15 m of the start/finish point at least twice, at
                  least 30 s apart -- try a point on a section you drove every lap.
                </p>
              )}
              {detection && detection.laps.length > 0 && (
                <LapTable
                  telemetry={detection.annotatedRows}
                  lapIndices={detection.lapIndices}
                  laps={detection.laps}
                  selectedLap={selectedLap}
                  onSelectLap={handleSelectLap}
                />
              )}
            </div>
          </div>
        )}
      </section>

      <section>
        <h2>3. Choose your telemetry widgets</h2>
        <WidgetPicker widgets={widgets} onWidgetsChange={setWidgets} style={style} onStyleChange={setStyle} hasAccel={hasAccel} />
      </section>

      {error && <p className="error-text">{error}</p>}

      <button className="primary-button" onClick={handleRender}>
        Render video
      </button>
    </div>
  )
}
