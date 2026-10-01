import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { config } from '../config.ts'
import { STREAM_ID, TsStartProbe, openStreamStart, recordStreamStart } from './tsstart.ts'
import type { PlaybackPlan } from './compat.ts'

/**
 * Fragmented MP4 flags.
 *
 * A normal MP4 puts its index (the moov atom) at the end of the file, which
 * cannot work when streaming -- the player would need the whole file before it
 * could start. These flags emit a streamable fragmented MP4 instead, playable
 * from the first bytes.
 */
const FRAGMENTED = 'frag_keyframe+empty_moov+default_base_moof'

function videoEncoderArgs(): string[] {
  switch (config.hwaccel) {
    case 'qsv':
      return ['-c:v', 'h264_qsv', '-preset', 'veryfast', '-global_quality', '24']
    case 'nvenc':
      return ['-c:v', 'h264_nvenc', '-preset', 'p4', '-rc', 'vbr', '-cq', '24']
    default:
      return ['-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23']
  }
}

export interface MuxVariant {
  /** Output container. Fragmented MP4 unless stated. */
  format?: 'mp4' | 'mpegts'
  /** Replaces the default fragmenting movflags (MP4 only). */
  movflags?: string
  /** Fragment timer in microseconds; null fragments at keyframes only (MP4 only). */
  fragDuration?: string | null
  /** Any further output options. */
  args?: string[]
}

/**
 * Named mux variants, selectable per request with `?x=<name>`, for testing how
 * a particular device's demuxer copes with streamed containers.
 * `default` is what production uses.
 */
export const MUX_VARIANTS: Record<string, MuxVariant> = {
  default: {},
  // No edit list: the AAC encoder's priming delay is otherwise expressed as an
  // `elst`, which some TV demuxers reject inside fragmented MP4.
  noeditlist: { args: ['-use_editlist', '0'] },
  // Express B-frame reordering as negative composition offsets instead of an edit list.
  negcts: { movflags: FRAGMENTED + '+negative_cts_offsets' },
  both: { movflags: FRAGMENTED + '+negative_cts_offsets', args: ['-use_editlist', '0'] },
  // Shift timestamps so nothing starts negative.
  makezero: { args: ['-avoid_negative_ts', 'make_zero'] },
  // Fragment at keyframes only (one GOP per fragment, however long).
  keyframes: { fragDuration: null },
  // Fixed-length fragments that never split at keyframes.
  timed: { movflags: 'empty_moov+default_base_moof' },
  // CMAF-style fragments (styp per fragment), what HLS/DASH players are fed.
  cmaf: { movflags: 'cmaf' },
  // MPEG transport stream: no fragment structure at all.
  ts: { format: 'mpegts' },
}

/** The container a request is actually served in: the plan's, unless a variant overrides it. */
export function outputFormat(plan: PlaybackPlan, variant: string = 'default'): 'mp4' | 'mpegts' {
  return (MUX_VARIANTS[variant] ?? MUX_VARIANTS.default).format ?? plan.format
}

export function outputMime(plan: PlaybackPlan, variant: string = 'default'): string {
  return outputFormat(plan, variant) === 'mpegts' ? 'video/mp2t' : 'video/mp4'
}

/**
 * Video filters for a re-encode. Browsers decode 8-bit 4:2:0 H.264 and nothing
 * fancier, so the output is pinned to that whatever the source; QuickSync
 * happens to do the conversion on its own, the software encoder would emit
 * High 10 that no browser plays. An HDR source (PQ or HLG) is tone-mapped to
 * BT.709 first, or it comes out grey and washed. The TV path never gets here:
 * it copies HEVC 10-bit and HDR as-is and the set handles both.
 */
export function videoFilters(source: { hdr?: boolean | number | null }): string[] {
  const chain: string[] = []
  if (source.hdr) {
    chain.push('zscale=t=linear:npl=100', 'format=gbrpf32le', 'zscale=p=bt709', 'tonemap=tonemap=hable:desat=0', 'zscale=t=bt709:m=bt709:r=tv')
  }
  chain.push(config.hwaccel === 'qsv' ? 'format=nv12' : 'format=yuv420p')
  return ['-vf', chain.join(',')]
}

export function buildArgs(
  path: string,
  plan: PlaybackPlan,
  seek: number,
  videoCodec?: string | null,
  variant: string = 'default',
  audioIndex: number = 0,
  source: { hdr?: boolean | number | null } = {},
): string[] {
  const args: string[] = ['-hide_banner', '-loglevel', 'error']

  // -ss before -i seeks by keyframe without decoding what precedes it, which
  // is near-instant even an hour into a file. After -i it would decode from 0.
  if (seek > 0) args.push('-ss', String(seek))

  args.push('-i', path)

  // Take the first video and audio stream only. Many rips carry several audio
  // tracks and a dozen subtitle tracks; muxing them all into a fragmented MP4
  // either fails outright or confuses browser players.
  args.push('-map', '0:v:0', '-map', `0:a:${audioIndex}?`, '-sn', '-dn')

  // Each stream is copied or re-encoded on its own merits: copying H.264 while
  // converting an AC-3 track costs a fraction of re-encoding the picture.
  const v = MUX_VARIANTS[variant] ?? MUX_VARIANTS.default
  const format = outputFormat(plan, variant)

  if (plan.video === 'copy') {
    args.push('-c:v', 'copy')
    // HEVC in MP4 is tagged hvc1 for the widest player support; ffmpeg's
    // default hev1 is rejected by some.
    if (format === 'mp4' && videoCodec?.toLowerCase() === 'hevc') args.push('-tag:v', 'hvc1')
  } else {
    args.push(...videoFilters(source), ...videoEncoderArgs())
  }

  if (plan.audio === 'copy') {
    args.push('-c:a', 'copy')
  } else {
    // Downmix to stereo: AC-3/DTS multichannel is exactly what browsers reject.
    args.push('-c:a', 'aac', '-ac', '2', '-b:a', '192k')
  }

  args.push(...(v.args ?? []))

  if (format === 'mpegts') {
    // Transport stream: every packet is self-delimiting, nothing to fragment.
    // The Annex B conversion for copied H.264/HEVC is requested explicitly.
    // ffmpeg would insert it itself, but decides by sniffing the first packet;
    // some web rips store their first keyframe with raw start codes and the
    // rest with length prefixes, and that first packet fools the sniff, so the
    // whole first GOP goes out unconverted and the TV never gets a first
    // frame. The filter passes genuinely Annex B input through untouched.
    if (plan.video === 'copy') {
      const codec = videoCodec?.toLowerCase()
      if (codec === 'h264') args.push('-bsf:v', 'h264_mp4toannexb')
      else if (codec === 'hevc') args.push('-bsf:v', 'hevc_mp4toannexb')
    }
    // No mux delay: timestamps start at zero rather than the muxer's default
    // 1.4 s, so the player's clock lines up with the seek point exactly.
    args.push('-muxdelay', '0', '-muxpreload', '0', '-flush_packets', '1', '-f', 'mpegts', 'pipe:1')
    return args
  }

  // Fragments close at keyframes *or* after 1.5 s, whichever comes first. With
  // keyframes alone, a source with a long GOP makes the player wait for the
  // whole first GOP (5-10 s on some web rips) before it has anything to show;
  // a TV pipeline reads that as a stall. Flushing per packet keeps the pipe
  // from adding latency of its own.
  args.push('-movflags', v.movflags ?? FRAGMENTED)
  const frag = v.fragDuration === undefined ? '1500000' : v.fragDuration
  if (frag !== null) args.push('-frag_duration', frag)
  args.push('-flush_packets', '1', '-f', 'mp4', 'pipe:1')
  return args
}

/**
 * Stream a file through ffmpeg.
 *
 * The output is not seekable by the client -- there is no index to seek within
 * and no known length. The UI handles seeking by reopening the stream with a
 * new `t` offset, which is how Plex and Jellyfin behave when transcoding too.
 */
export async function serveTranscode(
  path: string,
  plan: PlaybackPlan,
  request: FastifyRequest,
  reply: FastifyReply,
  videoCodec?: string | null,
  audioIndex: number = 0,
  source: { hdr?: boolean | number | null } = {},
): Promise<void> {
  const q = request.query as { t?: string; x?: string; sid?: string }
  const seek = Number(q.t ?? 0)
  const variant = q.x && q.x in MUX_VARIANTS ? q.x : 'default'
  const args = buildArgs(path, plan, Number.isFinite(seek) && seek > 0 ? seek : 0, videoCodec, variant, audioIndex, source)

  let child: ChildProcessWithoutNullStreams
  try {
    child = spawn(config.ffmpeg, args, { windowsHide: true })
  } catch {
    reply.code(500).send({ error: 'ffmpeg could not be started' })
    return
  }

  let stderr = ''
  child.stderr.on('data', (chunk: Buffer) => {
    // Keep only the tail; a failing ffmpeg can produce a great deal of output.
    stderr = (stderr + chunk.toString()).slice(-2000)
  })

  // Without this, seeking in the UI would leave an ffmpeg process per abandoned
  // stream, each still encoding. A few seeks would saturate the machine.
  const started = Date.now()
  const kill = () => {
    if (!child.killed) child.kill('SIGKILL')
  }
  request.raw.on('close', () => {
    kill()
    // How much the client actually consumed is what tells a stalled pipeline
    // apart from a rejected stream.
    request.log.info({ bytes: request.raw.socket?.bytesWritten ?? 0, ms: Date.now() - started, variant }, 'transcode closed')
  })
  request.raw.on('aborted', kill)

  child.on('error', () => {
    if (!reply.sent) reply.code(500).send({ error: 'ffmpeg failed to run' })
  })

  child.on('exit', (code) => {
    if (code && code !== 0 && !reply.sent) {
      request.log.error({ code, stderr, args }, 'ffmpeg exited non-zero')
    }
  })

  request.log.info({ mode: plan.mode, video: plan.video, audio: plan.audio, format: outputFormat(plan, variant), seek, variant, audioIndex }, 'transcode start')

  reply.header('Content-Type', outputMime(plan, variant))
  reply.header('Cache-Control', 'no-store')
  // Explicitly not seekable: advertising ranges we cannot honour makes players
  // issue range requests and then stall when the response ignores them.
  reply.header('Accept-Ranges', 'none')

  // The client may ask where this stream's picture starts (see tsstart.ts).
  // Tapping the pipe here costs nothing once the first video PES has passed.
  const sid = q.sid && STREAM_ID.test(q.sid) && outputFormat(plan, variant) === 'mpegts' ? q.sid : null
  if (sid) {
    openStreamStart(sid)
    const probe = new TsStartProbe()
    const tap = (chunk: Buffer) => {
      const pts = probe.feed(chunk)
      if (probe.done) {
        child.stdout.off('data', tap)
        if (pts !== undefined) recordStreamStart(sid, pts)
      }
    }
    child.stdout.on('data', tap)
  }

  return reply.send(child.stdout)
}
