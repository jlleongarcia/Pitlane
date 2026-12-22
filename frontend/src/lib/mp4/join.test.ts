/**
 * Fixtures are progressive mp4s built with mediabunny: a single `mdat` with
 * the `moov` *after* it, which is how a camera writes a recording (it can't
 * know the sample tables until it stops). Packet payloads are filled with a
 * recognisable byte per frame so the join can be checked for actually being
 * lossless rather than merely producing a file.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  ALL_FORMATS, BlobSource, BufferTarget, EncodedAudioPacketSource, EncodedPacket, EncodedPacketSink,
  EncodedVideoPacketSource, Input, Mp4OutputFormat, Output,
} from 'mediabunny'
import type { MetadataTags } from 'mediabunny'
import { IncompatiblePartsError, joinVideos } from './join'

const FRAMES = 120
const FPS = 30
const VIDEO_BYTES = 4096
const AUDIO_BYTES = 256
/** Minimal but valid AVCDecoderConfigurationRecord. */
const AVCC = new Uint8Array([1, 66, 0, 10, 255, 225, 0, 3, 103, 66, 0, 1, 0, 3, 104, 206, 1, 0])
/** AudioSpecificConfig: AAC-LC, 48 kHz, stereo. */
const ASC = new Uint8Array([0x11, 0x90])

interface PartOptions {
  frames?: number
  withAudio?: boolean
  width?: number
  /** Byte written into every packet of this part, so payloads are traceable
   * back to the part they came from. */
  fill?: number
  /** Audio packets to write, for a part whose sound ends before its picture. */
  audioFrames?: number
  /** Movie-level metadata, as a camera writes into the moov's udta. */
  tags?: MetadataTags
}

async function buildPart(name: string, options: PartOptions = {}): Promise<File> {
  const { frames = FRAMES, withAudio = true, width = 1920, fill, audioFrames = frames, tags } = options
  const output = new Output({ format: new Mp4OutputFormat({ fastStart: false }), target: new BufferTarget() })
  const video = new EncodedVideoPacketSource('avc')
  const audio = new EncodedAudioPacketSource('aac')
  output.addVideoTrack(video, { rotation: 180 })
  if (withAudio) output.addAudioTrack(audio)
  if (tags) output.setMetadataTags(tags)
  await output.start()

  for (let i = 0; i < frames; i++) {
    const byte = fill ?? i % 251
    await video.add(
      new EncodedPacket(new Uint8Array(VIDEO_BYTES).fill(byte), i % 30 === 0 ? 'key' : 'delta', i / FPS, 1 / FPS),
      i === 0
        ? { decoderConfig: { codec: 'avc1.42000a', codedWidth: width, codedHeight: 1080, description: AVCC } }
        : undefined,
    )
    if (withAudio && i < audioFrames) {
      await audio.add(
        new EncodedPacket(new Uint8Array(AUDIO_BYTES).fill(byte), 'key', i / FPS, 1 / FPS),
        i === 0
          ? { decoderConfig: { codec: 'mp4a.40.2', numberOfChannels: 2, sampleRate: 48000, description: ASC } }
          : undefined,
      )
    }
  }
  await output.finalize()
  return new File([new Uint8Array(output.target.buffer!)], name, { type: 'video/mp4' })
}

interface ReadTrack {
  type: string
  codec: string | null
  rotation: number | null
  timestamps: number[]
  /** (byteLength, first byte) per packet -- enough to prove the payloads came
   * through untouched and in order. */
  payloads: Array<[number, number]>
}

async function read(blob: Blob): Promise<{ duration: number | null; tracks: ReadTrack[] }> {
  const input = new Input({ source: new BlobSource(blob), formats: ALL_FORMATS })
  const tracks: ReadTrack[] = []
  for (const track of await input.getTracks()) {
    const timestamps: number[] = []
    const payloads: Array<[number, number]> = []
    for await (const packet of new EncodedPacketSink(track).packets()) {
      timestamps.push(packet.timestamp)
      payloads.push([packet.data.length, packet.data[0]])
    }
    tracks.push({
      type: track.type,
      codec: track.codec,
      rotation: track.isVideoTrack() ? track.rotation : null,
      timestamps,
      payloads,
    })
  }
  return { duration: await input.getDurationFromMetadata(), tracks }
}

/** Top-level box types of an mp4, in file order. */
async function topLevelTypes(blob: Blob): Promise<string[]> {
  const types: string[] = []
  let pos = 0
  while (pos + 8 <= blob.size) {
    const head = new DataView(await blob.slice(pos, pos + 16).arrayBuffer())
    let size = head.getUint32(0)
    if (size === 1) size = Number(head.getBigUint64(8))
    types.push(String.fromCharCode(head.getUint8(4), head.getUint8(5), head.getUint8(6), head.getUint8(7)))
    pos += size
  }
  return types
}

/** A part that tallies every byte actually read out of it, as opposed to
 * merely sliced -- slicing is how the joined Blob references the media. */
function countingReads(file: File): { file: File; bytesRead: () => number } {
  let read = 0
  const slice = file.slice.bind(file)
  file.slice = (...args: Parameters<File['slice']>) => {
    const blob = slice(...args)
    const arrayBuffer = blob.arrayBuffer.bind(blob)
    blob.arrayBuffer = async () => {
      read += blob.size
      return arrayBuffer()
    }
    return blob
  }
  return { file, bytesRead: () => read }
}

describe('joinVideos', () => {
  it('passes every packet through byte for byte, in order', async () => {
    const parts = [await buildPart('GH010433.MP4', { fill: 7 }), await buildPart('GH020433.MP4', { fill: 9 })]
    const { blob } = await joinVideos(parts)
    const joined = await read(blob)

    expect(joined.tracks.map((t) => `${t.type}/${t.codec}`)).toEqual(['video/avc', 'audio/aac'])
    for (const track of joined.tracks) {
      const size = track.type === 'video' ? VIDEO_BYTES : AUDIO_BYTES
      expect(track.payloads).toEqual([
        ...Array.from({ length: FRAMES }, (): [number, number] => [size, 7]),
        ...Array.from({ length: FRAMES }, (): [number, number] => [size, 9]),
      ])
    }
  }, 30000)

  it('lays the second part end to end after the first', async () => {
    const parts = [await buildPart('GH010433.MP4'), await buildPart('GH020433.MP4')]
    const { blob, partStarts } = await joinVideos(parts)
    const joined = await read(blob)

    expect(partStarts).toEqual([0, FRAMES / FPS])
    expect(joined.duration).toBeCloseTo((FRAMES * 2) / FPS, 3)
    for (const track of joined.tracks) {
      expect(track.timestamps).toEqual(
        Array.from({ length: FRAMES * 2 }, (_, i) => expect.closeTo(i / FPS, 4) as unknown as number),
      )
    }
  }, 30000)

  it('keeps audio and video aligned when parts are of unequal length', async () => {
    const parts = [
      await buildPart('GH010433.MP4', { frames: 90 }),
      await buildPart('GH020433.MP4', { frames: 40 }),
      await buildPart('GH030433.MP4', { frames: 65 }),
    ]
    const { blob, partStarts } = await joinVideos(parts)
    const joined = await read(blob)

    expect(partStarts[0]).toBe(0)
    expect(partStarts[1]).toBeCloseTo(90 / FPS, 6)
    expect(partStarts[2]).toBeCloseTo(130 / FPS, 6)
    // Both tracks carry every packet and start each part at the same instant,
    // which is what stops the sound drifting away from the picture at a seam.
    for (const track of joined.tracks) expect(track.timestamps).toHaveLength(195)
    expect(joined.tracks[0].timestamps).toEqual(joined.tracks[1].timestamps)
  }, 30000)

  it('preserves track rotation', async () => {
    const { blob } = await joinVideos([await buildPart('a.MP4'), await buildPart('b.MP4')])
    expect((await read(blob)).tracks[0].rotation).toBe(180)
  }, 30000)

  it('reports progress as it goes, not only on completion', async () => {
    const seen: number[] = []
    await joinVideos([await buildPart('a.MP4'), await buildPart('b.MP4')], { onProgress: (f) => seen.push(f) })

    expect(seen.length).toBeGreaterThan(1)
    expect(seen[0]).toBeGreaterThan(0)
    expect(seen[0]).toBeLessThan(1)
    expect(seen).toEqual([...seen].sort((a, b) => a - b))
    expect(seen.at(-1)).toBe(1)
  }, 30000)

  it('does not trigger a file download as a side effect', async () => {
    const createObjectURL = vi.spyOn(URL, 'createObjectURL')
    await joinVideos([await buildPart('a.MP4'), await buildPart('b.MP4')])
    expect(createObjectURL).not.toHaveBeenCalled()
    createObjectURL.mockRestore()
  }, 30000)

  it('writes the index first, with 64-bit chunk offsets', async () => {
    const { blob } = await joinVideos([await buildPart('a.MP4'), await buildPart('b.MP4')])

    // moov before mdat is what lets the trim preview start without seeking
    // to the end; co64 is what keeps offsets past 4 GB representable.
    expect(await topLevelTypes(blob)).toEqual(['ftyp', 'moov', 'mdat'])
    const head = new TextDecoder('latin1').decode(new Uint8Array(await blob.slice(0, 4096).arrayBuffer()))
    expect(head).toContain('co64')
    expect(head).not.toContain('stco')
  }, 30000)

  it("references the parts' media rather than reading or copying it", async () => {
    const a = countingReads(await buildPart('GH010433.MP4'))
    const b = countingReads(await buildPart('GH020433.MP4'))
    const total = a.file.size + b.file.size

    const { blob } = await joinVideos([a.file, b.file])

    // Only box headers and the moovs are read. The media -- ~0.5 MB per part
    // here, gigabytes for real -- is sliced into the result untouched, which
    // is what frees a join from any memory or storage quota.
    expect(a.bytesRead() + b.bytesRead()).toBeLessThan(total * 0.05)
    // The result is the parts' media plus a small new header: no second copy.
    expect(blob.size).toBeGreaterThan(total * 0.95)
    expect(blob.size).toBeLessThan(total * 1.05)
  }, 30000)

  it("drops the camera's metadata rather than copying the first part's", async () => {
    // Stand-ins for a GoPro's udta: vendor boxes like these, copied into a
    // render by mediabunny's Conversion, are what made ffmpeg -- and so
    // YouTube -- reject the output.
    const tags: MetadataTags = { title: 'GoPro', raw: { FIRM: 'HD9.01.01.72.00', HMMT: new Uint8Array([0, 0, 0, 1]) } }
    const part = await buildPart('GH010433.MP4', { tags })
    expect((await new Input({ source: new BlobSource(part), formats: ALL_FORMATS }).getMetadataTags()).raw).toBeDefined()

    const { blob } = await joinVideos([part, await buildPart('GH020433.MP4', { tags })])

    const joinedTags = await new Input({ source: new BlobSource(blob), formats: ALL_FORMATS }).getMetadataTags()
    expect(joinedTags).toEqual({})
    const head = new TextDecoder('latin1').decode(new Uint8Array(await blob.slice(0, 4096).arrayBuffer()))
    expect(head).not.toContain('udta')
  }, 30000)

  it("keeps sound in step at a seam when a part's audio ends early", async () => {
    const parts = [await buildPart('GH010433.MP4', { audioFrames: FRAMES - 3 }), await buildPart('GH020433.MP4')]
    const { blob, partStarts } = await joinVideos(parts)
    const [video, audio] = (await read(blob)).tracks

    // Part 2 starts at part 1's full length on both tracks: the short audio
    // track was padded out, rather than pulling part 2's sound in early.
    expect(partStarts[1]).toBeCloseTo(FRAMES / FPS, 6)
    expect(video.timestamps[FRAMES]).toBeCloseTo(FRAMES / FPS, 4)
    expect(audio.timestamps[FRAMES - 3]).toBeCloseTo(FRAMES / FPS, 4)
  }, 30000)

  it('rejects parts whose track layouts differ', async () => {
    const parts = [await buildPart('GH010433.MP4'), await buildPart('other.MP4', { withAudio: false })]
    await expect(joinVideos(parts)).rejects.toThrow(IncompatiblePartsError)
  }, 30000)

  it('rejects parts whose resolutions differ', async () => {
    const parts = [await buildPart('GH010433.MP4'), await buildPart('other.MP4', { width: 1280 })]
    await expect(joinVideos(parts)).rejects.toThrow(IncompatiblePartsError)
  }, 30000)

  it('rejects a single part', async () => {
    await expect(joinVideos([await buildPart('GH010433.MP4')])).rejects.toThrow(IncompatiblePartsError)
  }, 30000)

  it('rejects a part with no readable media', async () => {
    const full = await buildPart('GH010433.MP4')
    const truncated = new File([await full.slice(0, 2048).arrayBuffer()], 'truncated.MP4', { type: 'video/mp4' })
    await expect(joinVideos([truncated, full])).rejects.toThrow(/truncated.MP4/)
  }, 30000)
})
