# Future features

Ideas that were considered and deliberately left out, with what would bring them back.

## Re-mux fallback for joins the zero-copy join refuses

**Status:** not planned. The app keeps a single join pipeline on purpose.

### Context

Split recordings are joined by `frontend/src/lib/mp4/join.ts` without copying any media. It
reads each part's `moov`, merges the sample tables, and returns a `Blob` assembled from a new
header plus slices of the original files. That needs no memory, no OPFS and no storage quota,
which is what made 10 GB+ recordings joinable at all.

The earlier implementation re-muxed every packet through mediabunny into a second full-size
copy streamed to OPFS. It handled more inputs but was capped by the origin's storage quota
(an 11 GB recording failed against a ~10.3 GB quota), and its OPFS snapshot could go stale
under the trim preview.

### What the zero-copy join refuses

`joinVideos` throws `IncompatiblePartsError` when:

- parts don't share the same video/audio tracks, in the same order
- a video track's sample description (codec, resolution, decoder config such as SPS/PPS)
  differs between parts
- an audio track's format, channel count or sample rate differs between parts
- a track's media timescale differs between parts
- a part is a fragmented MP4 (`mvex` present, e.g. some phones and DJI modes)
- a part has no readable `moov` (truncated or still-recording file), or its sample tables
  are inconsistent or point outside the file

Chapters of one GoPro recording satisfy all of these. Arbitrary clips from different devices
or settings, re-encoded files and fragmented MP4s don't.

### The fallback, if it's ever needed

On `IncompatiblePartsError`, re-mux instead: decode-free packet copy with mediabunny
(`EncodedPacketSink` → `EncodedVideoPacketSource`/`EncodedAudioPacketSource`) into a
`StreamTarget` over an OPFS scratch file. Fragmented inputs and differing audio bitrates are
fine for that. The previous implementation can be recovered from git history (`join.ts` and
`joinWorker.ts` before the zero-copy change).

It would bring back what zero-copy removed, and those costs are why it was left out:

- a second pipeline to maintain and test
- the storage quota limit and the up-front `navigator.storage.estimate()` check
- a joined file that is a disk-backed OPFS snapshot, invalidated if the scratch file changes
  while in use

Differing resolutions or codecs can't be joined losslessly by either method; that would
need a re-encode.

### Signals that would justify it

- users regularly joining non-GoPro or fragmented recordings and hitting the error
- a camera whose chapters differ in a way the compatibility check rejects but a re-mux
  tolerates (e.g. per-chapter decoder config changes). Loosening the check for that
  specific case may be the better fix.
