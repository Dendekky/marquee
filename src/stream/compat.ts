/**
 * Playback planning.
 *
 * What a client can decode varies enormously: a desktop browser manages H.264
 * and AAC in MP4 and little else, while an LG TV's pipeline plays HEVC, AC-3
 * and DTS natively -- in the right container. So the decision is made per
 * stream against the client's declared capabilities, and only what the client
 * cannot handle is re-encoded. The outcomes, cheapest first:
 *
 *   direct    - send the bytes untouched. Zero CPU.
 *   remux     - rewrap with every stream copied. Roughly disk speed: the
 *               common MKV case, and the whole TV story.
 *   transcode - at least one stream re-encoded. Copying the other one still
 *               matters: H.264 video with AC-3 audio needs only the audio
 *               converted, which is a fraction of the cost of the video.
 *
 * Anything that goes through ffmpeg is wrapped in the client's *stream format*:
 * fragmented MP4 for browsers, MPEG-TS for clients that ask for it. LG webOS
 * is the case in point -- its <video> stops demuxing a streamed fragmented MP4
 * after the second fragment, whatever the fragment layout, yet plays a
 * transport stream indefinitely.
 */

export type PlaybackMode = 'direct' | 'remux' | 'transcode'

/** Container used for anything that goes through ffmpeg. */
export type StreamFormat = 'mp4' | 'mpegts'

export interface Capabilities {
  video: Set<string>
  audio: Set<string>
  /** Container families the client plays over a plain HTTP range request. */
  containers: Set<string>
  streamFormat: StreamFormat
}

export interface PlaybackPlan {
  mode: PlaybackMode
  video: 'copy' | 'encode'
  audio: 'copy' | 'encode'
  format: StreamFormat
}

/** What a mainstream desktop browser is assumed to manage when it says nothing. */
export const DEFAULT_CAPS: Capabilities = {
  video: new Set(['h264', 'vp8', 'vp9', 'av1']),
  audio: new Set(['aac', 'mp3', 'opus', 'vorbis', 'flac']),
  containers: new Set(['mp4', 'webm']),
  streamFormat: 'mp4',
}

/**
 * Parse the client's `caps` query string: a comma list of codec and container
 * tokens the player detected with canPlayType ("h264,hevc,aac,ac3,eac3,mkv").
 * Unknown tokens are ignored; an absent string means the conservative default.
 */
export function parseCaps(raw?: string | null): Capabilities {
  if (!raw) return DEFAULT_CAPS
  const tokens = new Set(raw.toLowerCase().split(',').map((t) => t.trim()).filter(Boolean))
  const pick = (allowed: string[]) => new Set(allowed.filter((t) => tokens.has(t)))

  // `nodirect`: the client can decode the codecs but must never be handed a
  // progressive file. LG webOS's <video> stalls ~320 KB into any plain MP4 --
  // so for it every file goes through a stream-copy remux, whatever the codecs.
  const containers = tokens.has('nodirect')
    ? new Set<string>()
    : new Set(['mp4', ...(tokens.has('webm') ? ['webm'] : []), ...(tokens.has('mkv') ? ['matroska'] : [])])

  const caps: Capabilities = {
    video: pick(['h264', 'hevc', 'vp8', 'vp9', 'av1', 'mpeg4']),
    audio: pick(['aac', 'mp3', 'opus', 'vorbis', 'flac', 'ac3', 'eac3', 'dts', 'truehd']),
    containers,
    // `ts`: wrap ffmpeg output in an MPEG transport stream instead of
    // fragmented MP4. See the header comment for why a TV wants this.
    streamFormat: tokens.has('ts') ? 'mpegts' : 'mp4',
  }
  // A client that reports nothing decodable has sent a broken string; fall back.
  if (caps.video.size === 0 || caps.audio.size === 0) return DEFAULT_CAPS
  return caps
}

export interface MediaCodecInfo {
  container?: string | null
  video_codec?: string | null
  audio_codec?: string | null
  probed?: number
}

/** ffprobe reports the MP4 family as "mov" and both MKV and WebM as "matroska". */
function containerFamily(container: string): string {
  if (['mov', 'mp4', 'm4v', 'm4a', '3gp'].includes(container)) return 'mp4'
  if (['matroska', 'mkv'].includes(container)) return 'matroska'
  return container
}

/** Streams that cannot be carried in an MP4 container even when the client could decode them. */
const NOT_MP4_MUXABLE_AUDIO = new Set(['truehd', 'pcm_s16le', 'pcm_s24le', 'wmav2'])

/** MPEG-TS carries the broadcast codecs and little else: no VP8/VP9/AV1, no Vorbis/FLAC. */
const TS_MUXABLE_VIDEO = new Set(['h264', 'hevc', 'mpeg2video', 'mpeg4'])
const TS_MUXABLE_AUDIO = new Set(['aac', 'mp3', 'mp2', 'ac3', 'eac3', 'dts', 'opus'])

/** Can this stream be copied, unchanged, into the given container? */
function muxable(format: StreamFormat, kind: 'video' | 'audio', codec: string): boolean {
  if (format === 'mpegts') return (kind === 'video' ? TS_MUXABLE_VIDEO : TS_MUXABLE_AUDIO).has(codec)
  return kind === 'video' || !NOT_MP4_MUXABLE_AUDIO.has(codec)
}

export function plan(media: MediaCodecInfo, caps: Capabilities = DEFAULT_CAPS): PlaybackPlan {
  const format = caps.streamFormat
  // Unprobed files are sent as-is; the client will complain if it cannot cope,
  // and guessing a transcode for every unknown file would be far worse.
  if (!media.probed) return { mode: 'direct', video: 'copy', audio: 'copy', format }

  const container = containerFamily(media.container?.toLowerCase() ?? '')
  const video = media.video_codec?.toLowerCase() ?? ''
  const audio = media.audio_codec?.toLowerCase() ?? ''

  const videoOk = caps.video.has(video)
  const audioOk = caps.audio.has(audio)
  const containerOk = caps.containers.has(container)

  if (videoOk && audioOk && containerOk) return { mode: 'direct', video: 'copy', audio: 'copy', format }

  const v = videoOk && muxable(format, 'video', video) ? 'copy' : 'encode'
  const a = audioOk && muxable(format, 'audio', audio) ? 'copy' : 'encode'
  return { mode: v === 'copy' && a === 'copy' ? 'remux' : 'transcode', video: v, audio: a, format }
}

/** Backwards-compatible shorthand for callers that only need the mode. */
export function decideMode(media: MediaCodecInfo, caps: Capabilities = DEFAULT_CAPS): PlaybackMode {
  return plan(media, caps).mode
}

/** Human-readable quality label for the stream picker, e.g. "1080p · HEVC · 8.4 Mbps · 4.1 GB". */
export function describeQuality(media: {
  width?: number | null
  height?: number | null
  video_codec?: string | null
  size?: number | null
  duration?: number | null
  bit_depth?: number | null
  hdr?: number | null
}): string {
  const parts: string[] = []

  const h = media.height ?? 0
  if (h >= 2000) parts.push('4K')
  else if (h > 0) parts.push(`${h}p`)

  if (media.video_codec) parts.push(media.video_codec.toUpperCase() + (media.bit_depth && media.bit_depth > 8 ? ` ${media.bit_depth}-bit` : ''))
  if (media.hdr) parts.push('HDR')

  // Bitrate is what actually separates two files of the same resolution, so
  // it belongs in the label rather than only in the sort order.
  if (media.size && media.duration && media.duration > 0) {
    const mbps = (media.size * 8) / media.duration / 1e6
    parts.push(`${mbps < 10 ? mbps.toFixed(1) : Math.round(mbps)} Mbps`)
  }

  if (media.size) {
    const gb = media.size / 1024 ** 3
    const mb = media.size / 1024 ** 2
    if (gb >= 1) parts.push(`${gb.toFixed(1)} GB`)
    else if (mb >= 1) parts.push(`${Math.round(mb)} MB`)
    else parts.push(`${Math.round(media.size / 1024)} KB`)
  }

  return parts.join(' · ')
}
