/**
 * Lossless, zero-copy joining of split action-cam recordings. Ported from
 * backend/app/core/video_join.py, which used ffmpeg's concat demuxer to
 * stream-copy the parts together with no re-encode.
 *
 * A camera chapter is `ftyp | mdat (every frame) | moov (the index)`. Joining
 * chapters losslessly never needs to touch the frames -- only the index has
 * to change. So this reads nothing but each part's box headers and its
 * `moov` (a few MB at most, against gigabytes of media), merges the sample
 * tables track by track, and returns a Blob assembled from:
 *
 *   ftyp | moov' | mdat header | part1.slice(media) | part2.slice(media) | ...
 *
 * where moov' is the merged index with every chunk offset rebased into that
 * layout. A Blob built from slices of Files only *references* them, so the
 * joined recording costs no memory, no disk and no storage quota, however
 * large it is, and it's ready as soon as the moovs are parsed. The previous
 * implementation re-muxed every packet through mediabunny into a second
 * full-size copy, which had to live in OPFS and so was capped by the
 * origin's quota -- an 11 GB recording didn't fit in a ~10 GB one.
 *
 * The merged moov goes first, so the result is also a fast-start file and
 * the trim preview's <video> doesn't have to seek to the end to begin.
 *
 * Only video and audio tracks are kept. A GoPro's `gpmd` telemetry and
 * `tmcd` timecode tracks are dropped (and with them every `tref` pointing at
 * them): the telemetry is read straight from the original parts instead, by
 * `extractGoProGpmfParts` (lib/telemetry/goproGpmf.ts), using the part start
 * times this function returns.
 *
 * What this can't join it refuses with IncompatiblePartsError rather than
 * falling back to a re-mux -- see docs/future-features.md.
 */

export class IncompatiblePartsError extends Error {}

export interface JoinVideosOptions {
  onProgress?: (fraction: number) => void
}

export interface JoinedVideo {
  /** The joined file. Backed by the parts themselves, not a copy of them. */
  blob: Blob
  /** Where each input part begins in the joined timeline, in seconds. What
   * the telemetry read needs to line each part's samples up with the
   * joined footage. */
  partStarts: number[]
}

// ---------------------------------------------------------------------------
// Reading boxes

interface Box {
  type: string
  /** The whole box, header included. */
  bytes: Uint8Array
  /** Everything after the header. */
  payload: Uint8Array
}

const view = (u: Uint8Array) => new DataView(u.buffer, u.byteOffset, u.byteLength)
const fourcc = (u: Uint8Array, at: number) => String.fromCharCode(u[at], u[at + 1], u[at + 2], u[at + 3])

function parseBoxes(buf: Uint8Array): Box[] {
  const dv = view(buf)
  const boxes: Box[] = []
  let pos = 0
  while (pos + 8 <= buf.length) {
    let size = dv.getUint32(pos)
    let header = 8
    if (size === 1) {
      size = Number(dv.getBigUint64(pos + 8))
      header = 16
    } else if (size === 0) {
      size = buf.length - pos
    }
    if (size < header || pos + size > buf.length) break
    const bytes = buf.subarray(pos, pos + size)
    boxes.push({ type: fourcc(buf, pos + 4), bytes, payload: bytes.subarray(header) })
    pos += size
  }
  return boxes
}

const childrenOf = (box: Box) => parseBoxes(box.payload)

function find(box: Box, ...path: string[]): Box | undefined {
  let current: Box | undefined = box
  for (const type of path) current = current && childrenOf(current).find((b) => b.type === type)
  return current
}

/** Walks a part's top-level boxes by their headers alone -- the mdat, which
 * is nearly all of the file, is stepped over, never read. */
async function readTopLevel(file: File): Promise<{ ftyp: Box | null; moov: Box }> {
  let ftyp: Box | null = null
  let moov: Box | null = null
  let pos = 0
  while (pos + 8 <= file.size) {
    const head = new Uint8Array(await file.slice(pos, pos + 16).arrayBuffer())
    const dv = view(head)
    let size = dv.getUint32(0)
    const type = fourcc(head, 4)
    if (size === 1) size = head.length >= 16 ? Number(dv.getBigUint64(8)) : 0
    else if (size === 0) size = file.size - pos
    if (size < 8 || pos + size > file.size) break
    if (type === 'ftyp' || type === 'moov') {
      const box = parseBoxes(new Uint8Array(await file.slice(pos, pos + size).arrayBuffer()))[0]
      if (type === 'ftyp') ftyp = box
      else moov = box
    }
    pos += size
  }
  if (!moov) throw new IncompatiblePartsError(`no video index (moov box) could be read from '${file.name}'`)
  return { ftyp, moov }
}

// ---------------------------------------------------------------------------
// One track of one part, decoded into plain tables

interface PartTrack {
  trak: Box
  handler: string
  timescale: number
  stsd: Box
  /** [sample_count, sample_delta] runs. */
  stts: [number, number][]
  ctts: { version: number; runs: [number, number][] } | null
  /** 1-based sync sample numbers, or null when every sample is a sync sample. */
  stss: number[] | null
  sizes: number[]
  /** [first_chunk, samples_per_chunk, sample_description_index]. */
  stsc: [number, number, number][]
  chunkOffsets: number[]
  sdtp: Uint8Array | null
  /** Sum of stts deltas, in `timescale` ticks. */
  mediaDuration: number
}

function u32Table(box: Box, columns: number): number[][] {
  const dv = view(box.payload)
  const count = dv.getUint32(4)
  const rows: number[][] = []
  for (let i = 0; i < count; i++) {
    const row: number[] = []
    for (let c = 0; c < columns; c++) row.push(dv.getUint32(8 + (i * columns + c) * 4))
    rows.push(row)
  }
  return rows
}

function readTrack(trak: Box, partName: string): PartTrack {
  const corrupt = (what: string) => new IncompatiblePartsError(`'${partName}' has a ${what} this join can't read`)
  const hdlr = find(trak, 'mdia', 'hdlr')
  const mdhd = find(trak, 'mdia', 'mdhd')
  const stbl = find(trak, 'mdia', 'minf', 'stbl')
  if (!hdlr || !mdhd || !stbl) throw corrupt('track')
  const tables = new Map(childrenOf(stbl).map((b) => [b.type, b]))
  const stsd = tables.get('stsd')
  const sttsBox = tables.get('stts')
  const stscBox = tables.get('stsc')
  const stszBox = tables.get('stsz')
  const offsetsBox = tables.get('stco') ?? tables.get('co64')
  if (!stsd || !sttsBox || !stscBox || !stszBox || !offsetsBox) throw corrupt('sample table')

  const mdhdVersion = mdhd.payload[0]
  const timescale = view(mdhd.payload).getUint32(mdhdVersion === 1 ? 20 : 12)

  const stts = u32Table(sttsBox, 2) as [number, number][]
  const cttsBox = tables.get('ctts')
  const ctts = cttsBox ? { version: cttsBox.payload[0], runs: u32Table(cttsBox, 2) as [number, number][] } : null
  const stssBox = tables.get('stss')
  const stss = stssBox ? u32Table(stssBox, 1).map((r) => r[0]) : null
  const stsc = u32Table(stscBox, 3) as [number, number, number][]

  const szView = view(stszBox.payload)
  const fixedSize = szView.getUint32(4)
  const sampleCount = szView.getUint32(8)
  const sizes =
    fixedSize !== 0
      ? new Array<number>(sampleCount).fill(fixedSize)
      : Array.from({ length: sampleCount }, (_, i) => szView.getUint32(12 + i * 4))

  const offView = view(offsetsBox.payload)
  const chunkCount = offView.getUint32(4)
  const chunkOffsets = Array.from({ length: chunkCount }, (_, i) =>
    offsetsBox.type === 'co64' ? Number(offView.getBigUint64(8 + i * 8)) : offView.getUint32(8 + i * 4),
  )

  const sdtpBox = tables.get('sdtp')
  const mediaDuration = stts.reduce((sum, [count, delta]) => sum + count * delta, 0)
  if (stts.reduce((sum, [count]) => sum + count, 0) !== sampleCount) throw corrupt('sample table')

  return {
    trak,
    handler: fourcc(hdlr.payload, 8),
    timescale,
    stsd,
    stts,
    ctts,
    stss,
    sizes,
    stsc,
    chunkOffsets,
    sdtp: sdtpBox ? sdtpBox.payload.subarray(4) : null,
    mediaDuration,
  }
}

/** Byte span of every chunk, from stsc + stsz. Also where a malformed index
 * shows up: the chunks have to account for exactly the samples there are. */
function chunkSpans(track: PartTrack, partName: string): { start: number; end: number }[] {
  const spans: { start: number; end: number }[] = []
  let sample = 0
  for (const [e, [firstChunk, perChunk]] of track.stsc.entries()) {
    const nextFirst = e + 1 < track.stsc.length ? track.stsc[e + 1][0] : track.chunkOffsets.length + 1
    for (let chunk = firstChunk; chunk < nextFirst; chunk++) {
      const start = track.chunkOffsets[chunk - 1]
      let end = start
      for (let k = 0; k < perChunk; k++) end += track.sizes[sample++] ?? NaN
      spans.push({ start, end })
    }
  }
  if (sample !== track.sizes.length || spans.some((s) => !Number.isFinite(s.end))) {
    throw new IncompatiblePartsError(`'${partName}' has a sample table this join can't read`)
  }
  return spans
}

// ---------------------------------------------------------------------------
// Compatibility

/** What has to match for the first part's sample descriptions to describe
 * every part's samples. Video: the whole description, since the decoder
 * config (SPS/PPS) is in there. Audio: format, channels and rate -- not the
 * whole thing, because an esds also records average/peak bitrate, which
 * legitimately differs chapter to chapter. */
function signatureOf(track: PartTrack): string {
  const d = track.stsd.payload
  if (track.handler === 'vide') return `vide:${track.timescale}:${Array.from(d).join(',')}`
  const entry = d.subarray(8)
  const dv = view(entry)
  return `soun:${track.timescale}:${fourcc(entry, 4)}:${dv.getUint16(24)}:${dv.getUint32(32)}`
}

// ---------------------------------------------------------------------------
// Writing boxes

function concat(chunks: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(chunks.reduce((n, c) => n + c.length, 0))
  let at = 0
  for (const c of chunks) {
    out.set(c, at)
    at += c.length
  }
  return out
}

function box(type: string, ...content: Uint8Array[]): Uint8Array {
  const body = concat(content)
  const out = new Uint8Array(8 + body.length)
  view(out).setUint32(0, out.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(body, 8)
  return out
}

function fullBox(type: string, version: number, flags: Uint8Array | number, ...content: Uint8Array[]): Uint8Array {
  const vf = new Uint8Array(4)
  vf[0] = version
  if (typeof flags === 'number') vf.set([(flags >> 16) & 255, (flags >> 8) & 255, flags & 255], 1)
  else vf.set(flags, 1)
  return box(type, vf, ...content)
}

// Arrays rather than rest parameters: a long recording's tables run to
// hundreds of thousands of entries, past what a spread call can pass.
function u32(values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 4)
  const dv = view(out)
  values.forEach((v, i) => dv.setUint32(i * 4, v >>> 0))
  return out
}

function u64(values: number[]): Uint8Array {
  const out = new Uint8Array(values.length * 8)
  const dv = view(out)
  values.forEach((v, i) => dv.setBigUint64(i * 8, BigInt(v)))
  return out
}

/** mvhd, mdhd and tkhd share a shape: version/flags, creation and
 * modification times, some fixed fields (`midBytes` of them), a duration,
 * then the rest. Re-emitted as version 1 so the joined duration can never
 * overflow 32 bits. */
function withDuration(source: Box, midBytes: number, duration: number): Uint8Array {
  const p = source.payload
  const dv = view(p)
  const wide = p[0] === 1
  const t = wide ? 8 : 4
  const time = (at: number) => (wide ? Number(dv.getBigUint64(at)) : dv.getUint32(at))
  const mid = p.subarray(4 + 2 * t, 4 + 2 * t + midBytes)
  const rest = p.subarray(4 + 2 * t + midBytes + t)
  return fullBox(source.type, 1, p.subarray(1, 4), u64([time(4), time(4 + t)]), mid, u64([duration]), rest)
}

/** Takes the first part's edit list and stretches its final (media) edit
 * over the whole joined media, so a start offset the camera put there --
 * e.g. to hide B-frame reorder delay -- still applies, once, at the start.
 * Returns the rewritten edts and the track's presentation duration. */
function joinedEdits(edts: Box, mediaDuration: number, mediaTimescale: number, movieTimescale: number) {
  const elst = find(edts, 'elst')
  if (!elst) return null
  const p = elst.payload
  const dv = view(p)
  const wide = p[0] === 1
  const count = dv.getUint32(4)
  const entries: { duration: number; mediaTime: number; rate: Uint8Array }[] = []
  let at = 8
  for (let i = 0; i < count; i++) {
    const duration = wide ? Number(dv.getBigUint64(at)) : dv.getUint32(at)
    const mediaTime = wide ? Number(dv.getBigInt64(at + 8)) : dv.getInt32(at + 4)
    at += wide ? 16 : 8
    entries.push({ duration, mediaTime, rate: p.subarray(at, at + 4) })
    at += 4
  }
  const last = entries.findLastIndex((e) => e.mediaTime >= 0)
  if (last >= 0) {
    const remaining = Math.max(0, mediaDuration - entries[last].mediaTime)
    entries[last].duration = Math.round((remaining / mediaTimescale) * movieTimescale)
  }
  const bytes = box(
    'edts',
    fullBox(
      'elst',
      1,
      0,
      u32([entries.length]),
      ...entries.flatMap((e) => {
        const time = new Uint8Array(8)
        view(time).setBigInt64(0, BigInt(e.mediaTime))
        return [u64([e.duration]), time, e.rate]
      }),
    ),
  )
  return { bytes, duration: entries.reduce((sum, e) => sum + e.duration, 0) }
}

// ---------------------------------------------------------------------------
// Merging one track across all parts

interface MergedTrack {
  /** Builds the trak once the chunk offsets' destination is known. */
  build: (bases: number[]) => Uint8Array
  /** Presentation duration in the movie timescale. */
  duration: number
}

function mergeTrack(
  tracks: PartTrack[],
  /** Each part's media starts here in its own file. */
  mediaStarts: number[],
  /** Ticks to add to each part's last sample so every track of that part
   * ends at the same instant (none for the final part). */
  padding: number[],
  movieTimescale: number,
): MergedTrack {
  const first = tracks[0]

  const stts: [number, number][] = []
  tracks.forEach((t, i) => {
    const runs = t.stts.map(([count, delta]) => [count, delta] as [number, number])
    const pad = padding[i]
    if (pad > 0 && runs.length > 0) {
      const [count, delta] = runs[runs.length - 1]
      runs.splice(runs.length - 1, 1, ...(count > 1 ? [[count - 1, delta] as [number, number]] : []), [1, delta + pad])
    }
    for (const run of runs) stts.push(run)
  })
  const mediaDuration = stts.reduce((sum, [count, delta]) => sum + count * delta, 0)

  const anyCtts = tracks.some((t) => t.ctts)
  const ctts = anyCtts ? tracks.flatMap((t) => t.ctts?.runs ?? [[t.sizes.length, 0] as [number, number]]) : null
  const cttsVersion = Math.max(0, ...tracks.map((t) => t.ctts?.version ?? 0))

  const stss: number[] | null = tracks.some((t) => t.stss) ? [] : null
  const stsc: [number, number, number][] = []
  let sampleBase = 0
  let chunkBase = 0
  for (const t of tracks) {
    if (stss) {
      if (t.stss) for (const n of t.stss) stss.push(n + sampleBase)
      else for (let n = 1; n <= t.sizes.length; n++) stss.push(n + sampleBase)
    }
    for (const [firstChunk, perChunk, desc] of t.stsc) stsc.push([firstChunk + chunkBase, perChunk, desc])
    sampleBase += t.sizes.length
    chunkBase += t.chunkOffsets.length
  }

  const sizes = tracks.flatMap((t) => t.sizes)
  const fixed = sizes.length > 0 && sizes.every((s) => s === sizes[0]) ? sizes[0] : 0
  const sdtp = tracks.every((t) => t.sdtp) ? concat(tracks.map((t) => t.sdtp!)) : null

  const movieTicks = (ticks: number) => Math.round((ticks / first.timescale) * movieTimescale)
  const edtsBox = find(first.trak, 'edts')
  const edits = edtsBox ? joinedEdits(edtsBox, mediaDuration, first.timescale, movieTimescale) : null
  const duration = edits ? edits.duration : movieTicks(mediaDuration)

  const build = (bases: number[]) => {
    const offsets = tracks.flatMap((t, i) => t.chunkOffsets.map((o) => o - mediaStarts[i] + bases[i]))
    const stbl = box(
      'stbl',
      first.stsd.bytes,
      fullBox('stts', 0, 0, u32([stts.length, ...stts.flat()])),
      ...(ctts ? [fullBox('ctts', cttsVersion, 0, u32([ctts.length, ...ctts.flat()]))] : []),
      ...(stss ? [fullBox('stss', 0, 0, u32([stss.length, ...stss]))] : []),
      ...(sdtp ? [fullBox('sdtp', 0, 0, sdtp)] : []),
      fullBox('stsc', 0, 0, u32([stsc.length, ...stsc.flat()])),
      fullBox('stsz', 0, 0, u32([fixed, sizes.length, ...(fixed ? [] : sizes)])),
      // Always 64-bit: a joined recording is routinely past 4 GB.
      fullBox('co64', 0, 0, u32([offsets.length]), u64(offsets)),
    )
    const rebuild = (container: Box, replace: (child: Box) => Uint8Array | null): Uint8Array =>
      box(container.type, ...childrenOf(container).flatMap((c) => replace(c) ?? []))

    return rebuild(first.trak, (c) => {
      if (c.type === 'tkhd') return withDuration(c, 8, duration)
      // References to the dropped timecode/telemetry tracks.
      if (c.type === 'tref') return null
      if (c.type === 'edts') return edits?.bytes ?? null
      if (c.type === 'mdia') {
        return rebuild(c, (m) => {
          if (m.type === 'mdhd') return withDuration(m, 4, mediaDuration)
          if (m.type === 'minf') return rebuild(m, (n) => (n.type === 'stbl' ? stbl : n.bytes))
          return m.bytes
        })
      }
      return c.bytes
    })
  }

  return { build, duration }
}

// ---------------------------------------------------------------------------

const KEPT_HANDLERS = new Set(['vide', 'soun'])

export async function joinVideos(parts: File[], options: JoinVideosOptions = {}): Promise<JoinedVideo> {
  const { onProgress } = options
  if (parts.length < 2) throw new IncompatiblePartsError('need at least two video parts to join')

  const tops: { ftyp: Box | null; moov: Box }[] = []
  const partTracks: PartTrack[][] = []
  for (const [i, part] of parts.entries()) {
    const top = await readTopLevel(part)
    if (find(top.moov, 'mvex')) {
      throw new IncompatiblePartsError(`'${part.name}' is a fragmented mp4, which this join doesn't support`)
    }
    const tracks = childrenOf(top.moov)
      .filter((b) => b.type === 'trak')
      .map((trak) => readTrack(trak, part.name))
      .filter((t) => KEPT_HANDLERS.has(t.handler))
    if (tracks.length === 0) {
      throw new IncompatiblePartsError(`no video or audio tracks could be read from '${part.name}'`)
    }
    if (i > 0 && tracks.map(signatureOf).join('|') !== partTracks[0].map(signatureOf).join('|')) {
      throw new IncompatiblePartsError(
        `'${part.name}' doesn't match the first part's format -- a lossless join needs every part ` +
          'to share the same tracks, codecs, and resolution. This usually means these files ' +
          "aren't chapters of the same recording, or one of them has been re-encoded.",
      )
    }
    tops.push(top)
    partTracks.push(tracks)
    // Reading the index is the whole of the work now; the bar moves per part.
    onProgress?.((i + 1) / (parts.length + 1))
  }

  // Each part contributes one contiguous byte range: from its first kept
  // chunk to the end of its last. Whatever else sits in between (the
  // dropped tracks' chunks, padding) comes along as opaque bytes.
  const ranges = partTracks.map((tracks, i) => {
    const spans = tracks.flatMap((t) => chunkSpans(t, parts[i].name))
    let start = Infinity
    let end = -Infinity
    for (const s of spans) {
      start = Math.min(start, s.start)
      end = Math.max(end, s.end)
    }
    if (start < 0 || end > parts[i].size) {
      throw new IncompatiblePartsError(`'${parts[i].name}' has a sample table pointing outside the file`)
    }
    return { start, end }
  })

  // Every track of a part is advanced by the same amount -- the part's
  // longest track -- by stretching the shorter tracks' last sample, so audio
  // and video stay in sync across each seam.
  const partLengths = partTracks.map((tracks) => Math.max(...tracks.map((t) => t.mediaDuration / t.timescale)))
  const partStarts = partLengths.map((_, i) => partLengths.slice(0, i).reduce((a, b) => a + b, 0))

  const firstMoov = tops[0].moov
  const mvhd = find(firstMoov, 'mvhd')
  if (!mvhd) throw new IncompatiblePartsError(`'${parts[0].name}' has no movie header`)
  const movieTimescale = view(mvhd.payload).getUint32(mvhd.payload[0] === 1 ? 20 : 12)

  const merged = partTracks[0].map((_, k) => {
    const tracks = partTracks.map((p) => p[k])
    const padding = tracks.map((t, i) =>
      i === tracks.length - 1 ? 0 : Math.max(0, Math.round(partLengths[i] * t.timescale) - t.mediaDuration),
    )
    return mergeTrack(
      tracks,
      ranges.map((r) => r.start),
      padding,
      movieTimescale,
    )
  })
  const movieDuration = Math.max(...merged.map((m) => m.duration))

  const buildMoov = (bases: number[]) => {
    let next = 0
    return box(
      'moov',
      ...childrenOf(firstMoov).flatMap((c) => {
        if (c.type === 'mvhd') return [withDuration(c, 4, movieDuration)]
        // The camera's own metadata (a GoPro's FIRM, LENS, HMMT, GPMF, ...).
        // It describes the first part only -- its HiLights, its telemetry --
        // so it's wrong for the joined recording. Worse, mediabunny's
        // Conversion copies it into the rendered output as iTunes-style
        // `ilst` items, and ffmpeg (so YouTube, OpenShot, ...) refuses to
        // open a file whose `ilst` holds GoPro's HMMT. ffmpeg's concat join,
        // which this replaced, never carried it over either.
        if (c.type === 'udta') return []
        if (c.type === 'trak') {
          // Tracks come out in the order they were read, which is the
          // order they appear in the moov; dropped ones are skipped.
          const handler = find(c, 'mdia', 'hdlr')
          if (!handler || !KEPT_HANDLERS.has(fourcc(handler.payload, 8))) return []
          return [merged[next++].build(bases)]
        }
        return [c.bytes]
      }),
    )
  }

  const ftyp = tops[0].ftyp?.bytes ?? box('ftyp', new TextEncoder().encode('isom'), u32([0x200]), new TextEncoder().encode('isomiso2mp41'))
  const mediaSize = ranges.reduce((n, r) => n + (r.end - r.start), 0)
  // 64-bit mdat size (size field 1 + largesize), for the same reason as co64.
  const mdatHeader = concat([u32([1]), new TextEncoder().encode('mdat'), u64([16 + mediaSize])])

  // co64 is fixed-width, so the moov's size doesn't depend on the offsets in
  // it: build once to measure, then again with the real destinations.
  const moovSize = buildMoov(ranges.map(() => 0)).length
  const bases: number[] = []
  let at = ftyp.length + moovSize + mdatHeader.length
  for (const r of ranges) {
    bases.push(at)
    at += r.end - r.start
  }
  const moov = buildMoov(bases)

  const blob = new Blob(
    [ftyp, moov, mdatHeader, ...ranges.map((r, i) => parts[i].slice(r.start, r.end))] as BlobPart[],
    { type: 'video/mp4' },
  )
  onProgress?.(1)
  return { blob, partStarts }
}
