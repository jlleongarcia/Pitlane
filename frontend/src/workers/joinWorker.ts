/** Hosts the part-join (see lib/mp4/join.ts) off the main thread. The join
 * no longer touches the media -- it reads each part's index and returns a
 * Blob that references the parts' own bytes -- so it's quick, but merging
 * the sample tables of a long recording is still a synchronous walk over
 * hundreds of thousands of entries, and the progress bar the user is
 * watching shouldn't freeze for it.
 *
 * The joined Blob costs nothing to post back: structured cloning a Blob
 * passes a reference to the same underlying data, not a copy of it. */
import { joinVideos } from '../lib/mp4/join'

export interface JoinWorkerRequest {
  parts: File[]
}

/** A joined recording as the rest of the app consumes it: an ordinary File. */
export interface JoinedRecording {
  file: File
  /** Where each input part begins in the joined timeline, in seconds. */
  partStarts: number[]
}

export type JoinWorkerResponse =
  | { type: 'progress'; progress: number }
  | { type: 'done'; joined: JoinedRecording }
  | { type: 'error'; message: string }

self.onmessage = async (event: MessageEvent<JoinWorkerRequest>) => {
  const { parts } = event.data
  try {
    const { blob, partStarts } = await joinVideos(parts, {
      onProgress: (progress) => {
        const message: JoinWorkerResponse = { type: 'progress', progress }
        self.postMessage(message)
      },
    })
    // Named after the first part, since the rest of the app shows the user
    // this name for the joined recording. Wrapping a Blob in a File doesn't
    // copy it either.
    const file = new File([blob], parts[0]?.name ?? 'joined.mp4', { type: 'video/mp4' })
    const message: JoinWorkerResponse = { type: 'done', joined: { file, partStarts } }
    self.postMessage(message)
  } catch (error) {
    const message: JoinWorkerResponse = {
      type: 'error',
      message: error instanceof Error ? error.message : String(error),
    }
    self.postMessage(message)
  }
}
