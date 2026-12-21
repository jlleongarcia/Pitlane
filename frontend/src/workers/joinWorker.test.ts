/**
 * The join itself is tested in lib/mp4/join.test.ts. What's left for the
 * worker is the message protocol: progress forwarded, the joined Blob handed
 * back as a named File, and failures reported rather than thrown.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { JoinWorkerRequest, JoinWorkerResponse } from './joinWorker'

const joinVideos = vi.fn()
vi.mock('../lib/mp4/join', () => ({ joinVideos: (...args: unknown[]) => joinVideos(...args) }))

const parts = [
  { name: 'GH010001.MP4', size: 2_000_000_000 } as File,
  { name: 'GH020001.MP4', size: 2_000_000_000 } as File,
]

/** Drives the worker's message handler and resolves with what it posts back. */
async function run(request: JoinWorkerRequest = { parts }): Promise<JoinWorkerResponse[]> {
  const posted: JoinWorkerResponse[] = []
  vi.stubGlobal('postMessage', (message: JoinWorkerResponse) => posted.push(message))
  const self = globalThis as unknown as { onmessage: (e: MessageEvent<JoinWorkerRequest>) => Promise<void> }
  await self.onmessage({ data: request } as MessageEvent<JoinWorkerRequest>)
  return posted
}

beforeEach(async () => {
  vi.resetModules()
  joinVideos.mockReset()
  joinVideos.mockResolvedValue({ blob: new Blob(['joined']), partStarts: [0, 12.5] })
  vi.stubGlobal('postMessage', () => undefined)
  await import('./joinWorker')
})

describe('joinWorker', () => {
  it('hands back the joined recording as a File named after the first part', async () => {
    const posted = await run()

    expect(joinVideos).toHaveBeenCalledWith(parts, { onProgress: expect.any(Function) })
    const done = posted[0] as Extract<JoinWorkerResponse, { type: 'done' }>
    expect(done.type).toBe('done')
    // The rest of the app shows the user this name for the joined recording.
    expect(done.joined.file.name).toBe('GH010001.MP4')
    expect(done.joined.file.type).toBe('video/mp4')
    expect(await done.joined.file.text()).toBe('joined')
    // partStarts has to survive the postMessage hop: the telemetry read
    // needs it to place each part's samples on the joined timeline.
    expect(done.joined.partStarts).toEqual([0, 12.5])
  })

  it('never touches browser storage', async () => {
    // The old join streamed a full copy into OPFS, which is capped by the
    // origin's quota -- an 11 GB recording didn't fit. Nothing should be
    // written anywhere now.
    const getDirectory = vi.fn()
    const estimate = vi.fn()
    vi.stubGlobal('navigator', { storage: { getDirectory, estimate } })

    await run()

    expect(getDirectory).not.toHaveBeenCalled()
    expect(estimate).not.toHaveBeenCalled()
  })

  it('forwards progress as it arrives, then the joined video', async () => {
    joinVideos.mockImplementation(async (_parts: File[], { onProgress }: { onProgress: (f: number) => void }) => {
      onProgress(0.5)
      onProgress(1)
      return { blob: new Blob(['joined']), partStarts: [0, 12.5] }
    })

    const posted = await run()

    expect(posted.map((m) => m.type)).toEqual(['progress', 'progress', 'done'])
    expect(posted.slice(0, 2)).toEqual([
      { type: 'progress', progress: 0.5 },
      { type: 'progress', progress: 1 },
    ])
  })

  it('reports a failed join as an error message rather than an unhandled rejection', async () => {
    joinVideos.mockRejectedValue(new Error("'GH020001.MP4' doesn't match the first part's format"))

    const posted = await run()

    expect(posted).toEqual([{ type: 'error', message: "'GH020001.MP4' doesn't match the first part's format" }])
  })
})
