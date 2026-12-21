/** Main-thread facade for renderWorker.ts -- spawns the worker, ships it
 * the job, and adapts its postMessage protocol back to a normal
 * Promise + progress-callback shape for React components to consume. */
import type { OutputContainer } from '../env'
import type { AnnotatedRow } from '../laps/detection'
import type { RenderWorkerRequest, RenderWorkerResponse } from '../../workers/renderWorker'
import type { RenderStage } from './pipeline'
import type { RenderConfig } from './renderConfig'

export interface RunRenderOptions {
  videoFile: File
  trimStart: number
  trimEnd: number
  config: Omit<RenderConfig, 'widthPx' | 'heightPx'>
  annotatedRows: AnnotatedRow[]
  fileHandle?: FileSystemFileHandle
  outputContainer?: OutputContainer
  onProgress?: (fraction: number) => void
  onStage?: (stage: RenderStage) => void
  /** Aborting terminates the worker outright and rejects with an AbortError.
   * A save-to-disk stream is never closed in that case, so the browser
   * discards what was written rather than committing a truncated file. */
  signal?: AbortSignal
}

export function runRender(options: RunRenderOptions): Promise<Blob | null> {
  const { onProgress, onStage, signal, ...request } = options
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Render canceled', 'AbortError'))
      return
    }
    const worker = new Worker(new URL('../../workers/renderWorker.ts', import.meta.url), { type: 'module' })

    const settle = (finish: () => void) => {
      signal?.removeEventListener('abort', onAbort)
      worker.terminate()
      finish()
    }
    const onAbort = () => settle(() => reject(new DOMException('Render canceled', 'AbortError')))
    signal?.addEventListener('abort', onAbort, { once: true })

    worker.onmessage = (event: MessageEvent<RenderWorkerResponse>) => {
      const message = event.data
      if (message.type === 'progress') {
        onProgress?.(message.progress)
      } else if (message.type === 'stage') {
        onStage?.(message.stage)
      } else if (message.type === 'done') {
        settle(() => resolve(message.blob))
      } else {
        settle(() => reject(new Error(message.message)))
      }
    }
    worker.onerror = (event) => {
      // A worker that fails to load at all (bad chunk, CSP) reports an empty
      // message, which used to surface as a bare "Failed: ".
      settle(() => reject(new Error(event.message || 'The render worker failed to start -- try reloading the page.')))
    }
    worker.postMessage(request satisfies RenderWorkerRequest)
  })
}
