import { useEffect, useRef, useState } from 'react'
import { RenderProgress, type RenderPhase } from '../components/RenderProgress'
import type { AnnotatedRow } from '../lib/laps/detection'
import { pickOutputContainer, type OutputContainer } from '../lib/env'
import { hasFileSystemAccess, pickSaveFile } from '../lib/output'
import type { RenderStage } from '../lib/render/pipeline'
import { hudConfigFor } from '../lib/render/renderConfig'
import { runRender } from '../lib/render/runRender'
import type { RenderStyle, WidgetSelection } from '../types'

interface RenderPageProps {
  videoFile: File
  trimStart: number
  trimEnd: number
  widgets: WidgetSelection
  style: RenderStyle
  annotatedRows: AnnotatedRow[]
  onBackToSettings: () => void
  onStartOver: () => void
}

function outputName(videoFile: File, container: OutputContainer): string {
  const base = videoFile.name.replace(/\.[^.]+$/, '')
  return `${base}_overlay.${container}`
}

export function RenderPage({ videoFile, trimStart, trimEnd, widgets, style, annotatedRows, onBackToSettings, onStartOver }: RenderPageProps) {
  const [phase, setPhase] = useState<RenderPhase>('idle')
  const [progress, setProgress] = useState(0)
  const [stage, setStage] = useState<RenderStage>('rendering')
  const [error, setError] = useState<string | null>(null)
  // null until probed: starting before then could name the file .mp4 on a
  // browser that can only encode WebM.
  const [container, setContainer] = useState<OutputContainer | null>(null)
  const [savedToDisk, setSavedToDisk] = useState(false)
  const [downloadUrl, setDownloadUrl] = useState<string | null>(null)
  const abortRef = useRef<AbortController | null>(null)

  // Probed on mount, not inside handleStart: opening the save-file picker
  // needs transient user activation, which an `await` in the click handler
  // would spend before the picker ever gets called.
  useEffect(() => {
    let cancelled = false
    pickOutputContainer().then((c) => {
      if (!cancelled) setContainer(c)
    })
    return () => {
      cancelled = true
    }
  }, [])

  // The buffered render can be gigabytes; hold it only while it's offered.
  useEffect(() => {
    if (!downloadUrl) return
    return () => URL.revokeObjectURL(downloadUrl)
  }, [downloadUrl])

  // Leaving this page (Start over / Back to settings) must stop the worker,
  // or it keeps decoding and encoding in the background with nothing to
  // receive the result.
  useEffect(() => () => abortRef.current?.abort(), [])

  const rendering = phase === 'rendering'
  const pct = Math.round(progress * 100)

  // A long render is usually left running in a background tab; the title is
  // the one place its progress is still visible from there.
  useEffect(() => {
    if (!rendering) return
    const previous = document.title
    document.title = `${pct}% · Rendering — PitLane`
    return () => {
      document.title = previous
    }
  }, [rendering, pct])

  // Closing or reloading the tab kills the render outright.
  useEffect(() => {
    if (!rendering) return
    const onBeforeUnload = (event: BeforeUnloadEvent) => event.preventDefault()
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => window.removeEventListener('beforeunload', onBeforeUnload)
  }, [rendering])

  const handleStart = async () => {
    if (!container) return
    setError(null)

    // The save-file picker needs a user gesture, so it's opened here, at
    // the very start of this click handler, rather than being deferred
    // until the render finishes -- see lib/output.ts.
    let fileHandle: FileSystemFileHandle | null = null
    if (hasFileSystemAccess()) {
      try {
        fileHandle = await pickSaveFile(outputName(videoFile, container), container)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
        setPhase('error')
        return
      }
      // Cancelling the picker means "not now", not "buffer the whole render
      // in memory instead".
      if (!fileHandle) return
    }

    const controller = new AbortController()
    abortRef.current = controller
    setPhase('rendering')
    setProgress(0)
    setStage('rendering')
    setSavedToDisk(false)
    setDownloadUrl(null)
    try {
      const blob = await runRender({
        videoFile,
        trimStart,
        trimEnd,
        config: hudConfigFor(widgets, style),
        annotatedRows,
        fileHandle: fileHandle ?? undefined,
        outputContainer: container,
        onProgress: setProgress,
        onStage: setStage,
        signal: controller.signal,
      })

      if (blob) {
        setDownloadUrl(URL.createObjectURL(blob))
      } else {
        setSavedToDisk(true)
      }
      setPhase('done')
    } catch (e) {
      if (controller.signal.aborted) {
        setPhase('idle')
        return
      }
      setError(e instanceof Error ? e.message : String(e))
      setPhase('error')
    } finally {
      if (abortRef.current === controller) abortRef.current = null
    }
  }

  return (
    <div className="page render-page">
      <h1>Rendering your video</h1>
      <p className="page__subtitle">Trimming, drawing the HUD, and compositing it onto your footage -- entirely in this browser tab. This can take a while for long clips.</p>

      {(phase === 'idle' || phase === 'error') && (
        <button className="primary-button" disabled={!container} onClick={handleStart}>
          {phase === 'error' ? 'Try again' : 'Start rendering'}
        </button>
      )}

      {phase !== 'idle' && <RenderProgress phase={phase} progress={progress} error={error} stage={stage} />}

      {phase === 'done' && (
        <>
          {savedToDisk ? (
            <p className="expiry-notice">Saved to the location you chose.</p>
          ) : (
            downloadUrl && (
              <a className="primary-button" href={downloadUrl} download={outputName(videoFile, container ?? 'mp4')}>
                Download video
              </a>
            )
          )}
        </>
      )}

      {rendering ? (
        <button className="secondary-button" onClick={() => abortRef.current?.abort()}>
          Cancel render
        </button>
      ) : (
        <>
          <button className="secondary-button" onClick={onBackToSettings}>
            Back to settings
          </button>
          <button className="secondary-button" onClick={onStartOver}>
            Start over
          </button>
        </>
      )}
    </div>
  )
}
