import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent, PointerEvent } from 'react'
import { formatLapTime } from '../lib/render/hudRenderer'
import { downsampleSpeed, formatTime, lapTrimRange, matchingLap, MIN_TRIM_S, parseTime, speedAt, timelineTicks } from '../lib/trim'
import type { LapRow, TelemetryPoint } from '../types'

interface VideoTrimmerProps {
  videoFile: File
  duration: number
  points: TelemetryPoint[]
  trimStart: number
  trimEnd: number
  laps: LapRow[]
  lapStartTime: number | null
  onChange: (start: number, end: number) => void
}

/** A <video> that can't handle the file's codec usually fires `error`, but
 * some builds instead stall forever at readyState 0 without firing anything.
 * Treat that silence as a failed preview too, rather than leaving the user
 * staring at a dead player wondering whether it's still loading. */
const PREVIEW_TIMEOUT_MS = 10_000

/** Plenty for a timeline under ~1000px wide; see downsampleSpeed. */
const MAX_PLOT_POINTS = 1500

type Handle = 'start' | 'end'

interface Range {
  start: number
  end: number
}

const pct = (t: number, duration: number) => `${(t / duration) * 100}%`

/** The speed curve the timeline is drawn on. Memoised on its own so neither
 * dragging a handle nor hovering re-renders it. Drawn in time/speed units
 * and stretched to the box, so its x axis is exactly the timeline's. */
const SpeedPlot = memo(function SpeedPlot({ points, duration }: { points: TelemetryPoint[]; duration: number }) {
  const { line, area, top, ceiling } = useMemo(() => {
    const data = downsampleSpeed(points, MAX_PLOT_POINTS)
    const top = data.reduce((m, p) => Math.max(m, p.speed), 0)
    const ceiling = Math.max(1, top) * 1.1
    if (data.length === 0) return { line: '', area: '', top, ceiling }
    const line = `M${data.map((p) => `${p.time.toFixed(3)},${(ceiling - p.speed).toFixed(2)}`).join('L')}`
    const area = `${line}L${data[data.length - 1].time},${ceiling}L${data[0].time},${ceiling}Z`
    return { line, area, top, ceiling }
  }, [points])

  return (
    <>
      <svg className="timeline__plot" viewBox={`0 0 ${duration} ${ceiling}`} preserveAspectRatio="none" aria-hidden="true">
        <path d={area} className="timeline__plot-area" />
        <path d={line} className="timeline__plot-line" vectorEffect="non-scaling-stroke" />
      </svg>
      <span className="timeline__ymax">max {Math.round(top)} km/h</span>
    </>
  )
})

/** Start/end entry. Uncontrolled and re-keyed on the value, so typing isn't
 * fought by re-renders, yet a drag or lap pick still shows up in it. */
function TimeField({ label, value, onCommit, onSetToPlayhead, align }: {
  label: string
  value: number
  onCommit: (seconds: number) => void
  onSetToPlayhead?: () => void
  align: Handle
}) {
  return (
    <div className={`trim-field trim-field--${align}`}>
      <span>{label} (m:ss)</span>
      <div className="trim-field__row">
        <input
          key={value}
          type="text"
          inputMode="decimal"
          aria-label={`${label} time`}
          defaultValue={formatTime(value)}
          onBlur={(e) => {
            const parsed = parseTime(e.currentTarget.value)
            // Reset the text either way: if the value is clamped back to the
            // current one, nothing re-keys the input to show that.
            e.currentTarget.value = formatTime(value)
            if (parsed != null) onCommit(parsed)
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter') e.currentTarget.blur()
          }}
        />
        {onSetToPlayhead && (
          <button type="button" onClick={onSetToPlayhead} title={`Set the ${label.toLowerCase()} to the video's current position`}>
            ⌖ Playhead
          </button>
        )}
      </div>
    </div>
  )
}

export function VideoTrimmer({ videoFile, duration, points, trimStart, trimEnd, laps, lapStartTime, onChange }: VideoTrimmerProps) {
  const videoRef = useRef<HTMLVideoElement>(null)
  const timelineRef = useRef<HTMLDivElement>(null)
  const playheadRef = useRef<HTMLDivElement>(null)
  const clockRef = useRef<HTMLSpanElement>(null)
  // The preview is judged by what the <video> element actually does, not by
  // probing WebCodecs -- the two don't always agree on codec support, and
  // gating on the wrong one would hide a preview that works fine.
  const [previewBroken, setPreviewBroken] = useState(false)

  // Created and revoked by the same effect, so every mount gets its own URL.
  // The previous useMemo + revoke-on-cleanup pair broke under StrictMode:
  // its simulated unmount revoked the memoised URL, the remount reused it,
  // and the <video> was left loading a dead blob: URL -- which surfaced as
  // "Preview unavailable" for files that play perfectly well.
  const [videoUrl, setVideoUrl] = useState<string | null>(null)
  useEffect(() => {
    const url = URL.createObjectURL(videoFile)
    setVideoUrl(url)
    return () => URL.revokeObjectURL(url)
  }, [videoFile])

  useEffect(() => {
    if (!videoUrl) return
    setPreviewBroken(false)
    const timer = setTimeout(() => {
      if (videoRef.current?.readyState === 0) setPreviewBroken(true)
    }, PREVIEW_TIMEOUT_MS)
    return () => clearTimeout(timer)
  }, [videoUrl])

  const hasPreview = videoUrl != null && !previewBroken

  // While a handle is dragged the range lives here and only reaches the
  // parent on release: committing on every pointer move re-rendered the whole
  // configure page (map, lap table, widgets) dozens of times a second.
  const [draft, setDraft] = useState<Range | null>(null)
  const draftRef = useRef<Range | null>(null)
  const draggingRef = useRef<Handle | null>(null)
  const scrubbingRef = useRef(false)
  const pendingSeekRef = useRef<number | null>(null)
  /** Where "Play selection" pauses. */
  const stopAtRef = useRef<number | null>(null)
  const [hover, setHover] = useState<number | null>(null)

  const start = draft?.start ?? trimStart
  const end = draft?.end ?? trimEnd
  const ticks = useMemo(() => timelineTicks(duration), [duration])
  const selectedLap = matchingLap(laps, trimStart, trimEnd, duration)
  const bestLap = laps.reduce<LapRow | null>((best, l) => (!best || l.duration < best.duration ? l : best), null)

  /** `precise: false` is for drags and scrubbing: a pointer moves far faster
   * than a decoder can seek, and queuing a seek per move is what left the old
   * preview trailing seconds behind the handle. Only the latest position is
   * kept while a seek is in flight, and where the browser has it, fastSeek
   * jumps to the nearest keyframe instead of decoding up to the exact frame. */
  const seek = useCallback(
    (t: number, precise = true) => {
      const video = videoRef.current
      if (!video || previewBroken) return
      if (!precise && video.seeking) {
        pendingSeekRef.current = t
        return
      }
      pendingSeekRef.current = null
      try {
        if (!precise && typeof video.fastSeek === 'function') video.fastSeek(t)
        else video.currentTime = t
      } catch {
        // Seeking an element that failed to load throws in some browsers.
      }
    },
    [previewBroken],
  )

  // Playhead and clock follow the video by writing to the DOM directly, once
  // per animation frame while playing -- `timeupdate` alone fires only ~4
  // times a second, and routing 60 updates a second through React state
  // would re-render the trimmer for nothing.
  useEffect(() => {
    const video = videoRef.current
    if (!video || !hasPreview) return
    let frame = 0
    const update = () => {
      const t = video.currentTime
      if (stopAtRef.current != null && t >= stopAtRef.current) {
        stopAtRef.current = null
        video.pause()
      }
      if (playheadRef.current) playheadRef.current.style.left = pct(Math.min(t, duration), duration)
      if (clockRef.current) clockRef.current.textContent = formatTime(t)
    }
    const loop = () => {
      update()
      frame = requestAnimationFrame(loop)
    }
    const onPlay = () => {
      cancelAnimationFrame(frame)
      loop()
    }
    const onPause = () => {
      cancelAnimationFrame(frame)
      stopAtRef.current = null
      update()
    }
    const onSeeked = () => {
      update()
      if (pendingSeekRef.current != null) seek(pendingSeekRef.current, false)
    }
    video.addEventListener('play', onPlay)
    video.addEventListener('pause', onPause)
    video.addEventListener('ended', onPause)
    video.addEventListener('seeked', onSeeked)
    video.addEventListener('loadedmetadata', update)
    update()
    return () => {
      cancelAnimationFrame(frame)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('pause', onPause)
      video.removeEventListener('ended', onPause)
      video.removeEventListener('seeked', onSeeked)
      video.removeEventListener('loadedmetadata', update)
    }
  }, [hasPreview, duration, seek])

  // Picking a lap (here or in the lap table) jumps the preview to its start.
  useEffect(() => {
    if (selectedLap != null) seek(trimStart)
  }, [selectedLap, trimStart, seek])

  const timeAt = (clientX: number): number => {
    const rect = timelineRef.current!.getBoundingClientRect()
    return Math.min(duration, Math.max(0, ((clientX - rect.left) / rect.width) * duration))
  }

  const moveHandle = (handle: Handle, t: number, range: Range): Range =>
    handle === 'start'
      ? { start: Math.max(0, Math.min(t, range.end - MIN_TRIM_S)), end: range.end }
      : { start: range.start, end: Math.min(duration, Math.max(t, range.start + MIN_TRIM_S)) }

  const commit = (handle: Handle, t: number) => {
    const next = moveHandle(handle, t, { start: trimStart, end: trimEnd })
    onChange(next.start, next.end)
    seek(handle === 'start' ? next.start : next.end)
  }

  // --- handle dragging ---

  const onHandlePointerDown = (handle: Handle) => (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    e.currentTarget.setPointerCapture(e.pointerId)
    draggingRef.current = handle
    draftRef.current = { start: trimStart, end: trimEnd }
    setDraft(draftRef.current)
    setHover(null)
  }

  const onHandlePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    const handle = draggingRef.current
    if (!handle || !draftRef.current) return
    const next = moveHandle(handle, timeAt(e.clientX), draftRef.current)
    draftRef.current = next
    setDraft(next)
    seek(handle === 'start' ? next.start : next.end, false)
  }

  const finishDrag = () => {
    const handle = draggingRef.current
    const range = draftRef.current
    draggingRef.current = null
    draftRef.current = null
    setDraft(null)
    if (!handle || !range) return
    onChange(range.start, range.end)
    seek(handle === 'start' ? range.start : range.end)
  }

  const onHandleKeyDown = (handle: Handle) => (e: KeyboardEvent<HTMLDivElement>) => {
    const current = handle === 'start' ? trimStart : trimEnd
    const step = e.shiftKey ? 1 : 0.1
    const target: Record<string, number> = {
      ArrowLeft: current - step,
      ArrowDown: current - step,
      ArrowRight: current + step,
      ArrowUp: current + step,
      PageDown: current - 10,
      PageUp: current + 10,
      Home: 0,
      End: duration,
    }
    if (!(e.key in target)) return
    e.preventDefault()
    commit(handle, target[e.key])
  }

  // --- scrubbing the playhead along the timeline ---

  const onTimelinePointerDown = (e: PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || !hasPreview) return
    e.currentTarget.setPointerCapture(e.pointerId)
    scrubbingRef.current = true
    seek(timeAt(e.clientX), false)
  }

  const onTimelinePointerMove = (e: PointerEvent<HTMLDivElement>) => {
    if (draggingRef.current) return
    const t = timeAt(e.clientX)
    setHover(t)
    if (scrubbingRef.current) seek(t, false)
  }

  const endScrub = (e: PointerEvent<HTMLDivElement>) => {
    if (!scrubbingRef.current) return
    scrubbingRef.current = false
    seek(timeAt(e.clientX))
  }

  const playSelection = () => {
    const video = videoRef.current
    if (!video) return
    seek(trimStart)
    stopAtRef.current = trimEnd
    video.play().catch(() => undefined)
  }

  const selectLap = (lap: LapRow) => {
    const range = lapTrimRange(lap, duration)
    onChange(range.start, range.end)
  }

  const hoverSpeed = hover != null ? speedAt(points, hover) : null

  return (
    <div className="video-trimmer">
      {previewBroken ? (
        <div className="video-trimmer__no-preview">
          <strong>Preview unavailable in this browser.</strong>
          <span>
            It can't play this file's video codec (commonly HEVC/H.265 from a GoPro). Trimming still works — use the
            speed graph below to find the section you want, and the time fields for exact values.
          </span>
        </div>
      ) : (
        videoUrl && (
          <video ref={videoRef} src={videoUrl} controls className="video-trimmer__player" onError={() => setPreviewBroken(true)} />
        )
      )}

      <div
        ref={timelineRef}
        className={`timeline ${hasPreview ? 'timeline--seekable' : ''}`}
        onPointerDown={onTimelinePointerDown}
        onPointerMove={onTimelinePointerMove}
        onPointerUp={endScrub}
        onPointerCancel={endScrub}
        onPointerLeave={() => setHover(null)}
      >
        <SpeedPlot points={points} duration={duration} />

        {laps.map((lap) => (
          <div key={lap.lap} className="timeline__lap" style={{ left: pct(lap.start_time, duration) }}>
            <span>L{lap.lap}</span>
          </div>
        ))}
        {laps.length === 0 && lapStartTime != null && (
          <div className="timeline__start-line" style={{ left: pct(lapStartTime, duration) }} />
        )}

        <div className="timeline__shade" style={{ left: 0, width: pct(start, duration) }} />
        <div className="timeline__shade" style={{ left: pct(end, duration), right: 0 }} />
        <div className="timeline__selection" style={{ left: pct(start, duration), width: pct(end - start, duration) }} />

        {hasPreview && <div ref={playheadRef} className="timeline__playhead" />}

        {hover != null && (
          <>
            <div className="timeline__hover" style={{ left: pct(hover, duration) }} />
            <div className="timeline__tooltip" style={{ left: `clamp(48px, ${pct(hover, duration)}, calc(100% - 48px))` }}>
              {formatTime(hover)}
              {hoverSpeed != null && ` · ${Math.round(hoverSpeed)} km/h`}
            </div>
          </>
        )}

        {(['start', 'end'] as const).map((handle) => {
          const value = handle === 'start' ? start : end
          return (
            <div
              key={handle}
              role="slider"
              tabIndex={0}
              aria-label={handle === 'start' ? 'Trim start' : 'Trim end'}
              aria-valuemin={0}
              aria-valuemax={duration}
              aria-valuenow={value}
              aria-valuetext={formatTime(value)}
              className={`timeline__handle ${draft ? 'timeline__handle--dragging' : ''}`}
              style={{ left: pct(value, duration) }}
              onPointerDown={onHandlePointerDown(handle)}
              onPointerMove={onHandlePointerMove}
              onPointerUp={finishDrag}
              onPointerCancel={finishDrag}
              onKeyDown={onHandleKeyDown(handle)}
            />
          )
        })}
      </div>

      <div className="timeline__ticks" aria-hidden="true">
        {ticks.map((t) => (
          <span key={t} style={{ left: pct(t, duration) }}>
            {formatTime(t).replace(/\.0$/, '')}
          </span>
        ))}
      </div>

      <div className="trim-controls">
        <TimeField
          label="Start"
          align="start"
          value={start}
          onCommit={(t) => commit('start', t)}
          onSetToPlayhead={hasPreview ? () => commit('start', videoRef.current?.currentTime ?? trimStart) : undefined}
        />
        <div className="trim-controls__summary">
          <div>
            <span className="trim-controls__duration">{formatTime(end - start)}</span> selected
          </div>
          {hasPreview && (
            <div className="trim-controls__clock">
              video at <span ref={clockRef}>0:00.0</span>
            </div>
          )}
        </div>
        <TimeField
          label="End"
          align="end"
          value={end}
          onCommit={(t) => commit('end', t)}
          onSetToPlayhead={hasPreview ? () => commit('end', videoRef.current?.currentTime ?? trimEnd) : undefined}
        />
      </div>

      <div className="trim-actions">
        {hasPreview && (
          <button type="button" onClick={playSelection}>
            ▶ Play selection
          </button>
        )}
        <button type="button" onClick={() => onChange(0, duration)} disabled={trimStart === 0 && trimEnd === duration}>
          Full video
        </button>
        {laps.length > 0 && <span className="trim-actions__label">Trim to a lap (±3 s):</span>}
        {laps.map((lap) => (
          <button
            key={lap.lap}
            type="button"
            className={`lap-chip ${selectedLap === lap.lap ? 'lap-chip--active' : ''}`}
            aria-pressed={selectedLap === lap.lap}
            onClick={() => selectLap(lap)}
          >
            Lap {lap.lap}
            {bestLap?.lap === lap.lap && ' 🔥'}
            <small>{formatLapTime(lap.duration)}</small>
          </button>
        ))}
      </div>
    </div>
  )
}
