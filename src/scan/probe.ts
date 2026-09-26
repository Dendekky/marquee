import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { config } from '../config.ts'
import { isoCode, languageName } from './subtitles.ts'

const run = promisify(execFile)

export interface EmbeddedSubtitle {
  streamIndex: number
  lang?: string
  label: string
  forced: boolean
  /** Bitmap subtitles (PGS/VobSub) cannot be converted to WebVTT. */
  textBased: boolean
}

export interface ProbeResult {
  duration?: number
  width?: number
  height?: number
  videoCodec?: string
  audioCodec?: string
  container?: string
  /** 8 or 10 (12 exists but is rare). */
  bitDepth?: number
  /** PQ or HLG transfer: needs tone-mapping for an SDR client when re-encoded. */
  hdr?: boolean
  subtitles: EmbeddedSubtitle[]
  audio: AudioStream[]
  chapters: Chapter[]
}

/** One audio track, as the player's audio menu will list it. */
export interface AudioStream {
  /** Ordinal among audio streams (ffmpeg's 0:a:N). */
  ix: number
  codec: string
  channels?: number
  lang?: string
  title?: string
  default: boolean
}

interface FfprobeStream {
  index?: number
  codec_type?: string
  codec_name?: string
  pix_fmt?: string
  color_transfer?: string
  channels?: number
  width?: number
  height?: number
  disposition?: Record<string, number>
  tags?: Record<string, string>
}

/** Subtitle codecs that are text and can be converted to WebVTT. */
const TEXT_SUBTITLE = new Set(['subrip', 'srt', 'ass', 'ssa', 'mov_text', 'webvtt', 'text'])

interface FfprobeOutput {
  format?: { duration?: string; format_name?: string }
  streams?: FfprobeStream[]
  chapters?: { start_time?: string; end_time?: string; tags?: Record<string, string> }[]
}

export interface Chapter {
  start: number
  end: number
  title?: string
}

/**
 * Read technical metadata from a media file. Returns null when ffprobe is
 * unavailable or the file is unreadable -- callers treat that as "unprobed"
 * rather than "broken", so a missing ffmpeg never blocks a scan.
 */
export async function probe(path: string): Promise<ProbeResult | null> {
  try {
    const { stdout } = await run(
      config.ffprobe,
      [
        '-v', 'quiet',
        '-print_format', 'json',
        '-show_format',
        '-show_streams',
        '-show_chapters',
        path,
      ],
      { maxBuffer: 8 * 1024 * 1024, windowsHide: true },
    )

    const data = JSON.parse(stdout) as FfprobeOutput
    const streams = data.streams ?? []
    const video = streams.find((s) => s.codec_type === 'video')
    const audioStreams = streams.filter((s) => s.codec_type === 'audio')
    // The default track is what plays unless the viewer picks another; with
    // no disposition flag the first one is.
    const defaultIx = Math.max(0, audioStreams.findIndex((s) => s.disposition?.default))
    const audio = audioStreams[defaultIx]
    const audioList: AudioStream[] = audioStreams.map((s, ix) => {
      const raw = s.tags?.language ?? s.tags?.LANGUAGE
      const code = raw && raw !== 'und' ? raw : undefined
      const name = languageName(code)
      return {
        ix,
        codec: s.codec_name ?? 'unknown',
        channels: s.channels,
        lang: isoCode(name) ?? code,
        title: (s.tags?.title ?? s.tags?.TITLE)?.trim() || undefined,
        default: ix === defaultIx,
      }
    })
    const duration = Number(data.format?.duration)

    const subtitles: EmbeddedSubtitle[] = streams
      .filter((s) => s.codec_type === 'subtitle' && s.index !== undefined)
      .map((s) => {
        const raw = s.tags?.language ?? s.tags?.LANGUAGE
        const code = raw && raw !== 'und' ? raw : undefined
        const name = languageName(code)
        const forced = Boolean(s.disposition?.forced)
        const title = (s.tags?.title ?? s.tags?.TITLE)?.trim()

        // "English (SDH)" rather than a bare "eng" or an unqualified "SDH":
        // the language leads and the container's own title, when it adds
        // something, follows as the qualifier.
        let label = name ?? title ?? code ?? 'Unknown'
        if (name && title && title.toLowerCase() !== name.toLowerCase()) {
          // A title that already leads with the language ("English (CC)")
          // stands on its own rather than becoming "English (English (CC))".
          label = title.toLowerCase().startsWith(name.toLowerCase()) ? title : `${name} (${title})`
        }
        if (forced && !/forced/i.test(label)) label += ' (forced)'

        return {
          streamIndex: s.index!,
          lang: isoCode(name) ?? code,
          label,
          forced,
          textBased: TEXT_SUBTITLE.has((s.codec_name ?? '').toLowerCase()),
        }
      })

    return {
      duration: Number.isFinite(duration) ? duration : undefined,
      width: video?.width,
      height: video?.height,
      videoCodec: video?.codec_name,
      bitDepth: video?.pix_fmt ? (/p1[02]|p1[02]le|p1[02]be/.test(video.pix_fmt) ? (video.pix_fmt.includes('12') ? 12 : 10) : 8) : undefined,
      hdr: video?.color_transfer ? ['smpte2084', 'arib-std-b67'].includes(video.color_transfer) : undefined,
      audioCodec: audio?.codec_name,
      container: data.format?.format_name?.split(',')[0],
      subtitles,
      audio: audioList,
      chapters: (data.chapters ?? [])
        .map((c, i) => ({ start: Number(c.start_time), end: Number(c.end_time), title: (c.tags?.title ?? c.tags?.TITLE)?.trim() || `Chapter ${i + 1}` }))
        .filter((c) => Number.isFinite(c.start) && Number.isFinite(c.end)),
    }
  } catch {
    return null
  }
}
