/**
 * Where a piped MPEG-TS stream's picture really begins.
 *
 * ffmpeg shifts a stream's timestamps so that none are negative, which puts
 * the first *decode* stamp at zero and the first frame's *presentation* stamp
 * one reorder delay later: two frames on most x264/x265 material, more with
 * deeper B-frame pyramids, and something else again out of a hardware
 * encoder. A player whose clock starts at that first decode stamp (webOS,
 * for one) therefore reports the first frame at 0.08 s or so, not at 0, and
 * every subtitle cue a client times against that clock lands early by the
 * same amount.
 *
 * Rather than predict the delay per codec and encoder, read it off the bytes
 * as they leave ffmpeg: the first video PES header carries the PTS. The
 * client asks for it by the id it attached to the stream URL.
 */

const TS_PACKET = 188
const MAX_SCAN = 4 * 1024 * 1024 // give up after this much without a video PES

export class TsStartProbe {
  private pending = Buffer.alloc(0)
  private scanned = 0
  /** Seconds of the first video presentation timestamp, once seen. */
  pts: number | undefined
  done = false

  feed(chunk: Buffer): number | undefined {
    if (this.done) return this.pts
    let buf = this.pending.length ? Buffer.concat([this.pending, chunk]) : chunk
    // Align on a sync byte with another one a packet later, so a chunk that
    // starts mid-packet does not produce a false header.
    let i = 0
    while (i + TS_PACKET <= buf.length && !(buf[i] === 0x47 && (i + TS_PACKET >= buf.length || buf[i + TS_PACKET] === 0x47))) i++
    for (; i + TS_PACKET <= buf.length; i += TS_PACKET) {
      if (buf[i] !== 0x47) continue
      const pts = videoPts(buf, i)
      if (pts !== undefined) {
        this.pts = pts
        this.done = true
        this.pending = Buffer.alloc(0)
        return pts
      }
    }
    this.scanned += i
    if (this.scanned > MAX_SCAN) { this.done = true; return undefined }
    this.pending = Buffer.from(buf.subarray(i))
    return undefined
  }
}

/** PTS in seconds if this packet starts a video PES with one; else undefined. */
function videoPts(b: Buffer, p: number): number | undefined {
  const pusi = (b[p + 1] & 0x40) !== 0
  if (!pusi) return undefined
  const afc = (b[p + 3] >> 4) & 0x3
  let o = p + 4
  if (afc === 0 || afc === 2) return undefined // no payload
  if (afc === 3) o += 1 + b[o] // skip adaptation field
  if (o + 14 > p + TS_PACKET) return undefined
  if (b[o] !== 0 || b[o + 1] !== 0 || b[o + 2] !== 1) return undefined // not a PES start
  const streamId = b[o + 3]
  if (streamId < 0xe0 || streamId > 0xef) return undefined // video stream ids only
  const flags = b[o + 7]
  if ((flags & 0x80) === 0) return undefined // no PTS in this header
  const q = o + 9
  if (q + 5 > p + TS_PACKET) return undefined
  const pts =
    ((b[q] & 0x0e) * 2 ** 29) +
    (b[q + 1] * 2 ** 22) +
    ((b[q + 2] & 0xfe) * 2 ** 14) +
    (b[q + 3] * 2 ** 7) +
    ((b[q + 4] & 0xfe) >> 1)
  return pts / 90000
}

// ---- registry: stream id -> measured start, for the client to collect

const starts = new Map<string, { pts?: number; at: number }>()
const TTL = 10 * 60 * 1000

export const STREAM_ID = /^[A-Za-z0-9_-]{4,64}$/

export function openStreamStart(sid: string): void {
  prune()
  starts.set(sid, { at: Date.now() })
}

export function recordStreamStart(sid: string, pts: number): void {
  const row = starts.get(sid)
  if (row) row.pts = pts
  else starts.set(sid, { pts, at: Date.now() })
}

/** `undefined` when nothing is known about the id, `{pts: undefined}` while still pending. */
export function streamStart(sid: string): { pts?: number } | undefined {
  return starts.get(sid)
}

function prune(): void {
  const cutoff = Date.now() - TTL
  for (const [k, v] of starts) if (v.at < cutoff) starts.delete(k)
}
