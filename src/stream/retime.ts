/** A WebVTT timestamp: "HH:MM:SS.mmm", or the short "MM:SS.mmm" form. */
const STAMP = /(\d+:)?(\d{2}):(\d{2})\.(\d{3})/g

const two = (n: number) => String(n).padStart(2, '0')

function format(ms: number): string {
  const hh = Math.floor(ms / 3_600_000)
  const mm = Math.floor((ms % 3_600_000) / 60_000)
  const ss = Math.floor((ms % 60_000) / 1000)
  return `${two(hh)}:${two(mm)}:${two(ss)}.${String(ms % 1000).padStart(3, '0')}`
}

/**
 * Re-time every cue in a WebVTT document: t' = t * rate + offset.
 *
 * `rate` corrects drift from subtitles authored at a different frame rate than
 * the video (25 fps text on a 23.976 fps encode gains ~2.5 s a minute);
 * `offsetMs` corrects a constant lead or lag.
 *
 * Only lines holding a cue timing -- the ones containing "-->" -- are touched,
 * so cue text that happens to resemble a timestamp is left alone. Times are
 * clamped at zero rather than allowed to go negative, which WebVTT forbids.
 */
export function retime(vtt: string, offsetMs: number, rate: number): string {
  if (offsetMs === 0 && rate === 1) return vtt

  return vtt
    .split('\n')
    .map((line) => {
      if (!line.includes('-->')) return line
      return line.replace(STAMP, (_, h: string | undefined, m: string, s: string, ms: string) => {
        const hours = h ? Number(h.slice(0, -1)) : 0
        const raw = (hours * 3600 + Number(m) * 60 + Number(s)) * 1000 + Number(ms)
        return format(Math.max(0, Math.round(raw * rate + offsetMs)))
      })
    })
    .join('\n')
}
