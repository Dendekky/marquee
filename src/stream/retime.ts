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

/**
 * Re-base a VTT onto a stream that starts `startMs` into the file: every cue
 * moves earlier by that much, cues already over are dropped, one still running
 * is clipped to start at zero. Done here rather than in the player because a
 * TV browser can hand the page a track's cue list before it has finished
 * inserting cues, so a client-side pass misses some and those keep file time.
 */
export function rebase(vtt: string, startMs: number): string {
  if (!(startMs > 0)) return vtt
  const blocks = vtt.split(/\n\n+/)
  const out: string[] = []
  for (const block of blocks) {
    const lines = block.split('\n')
    const ix = lines.findIndex((l) => l.includes('-->'))
    if (ix < 0) { out.push(block); continue } // header or note
    const times = lines[ix].match(/(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})/g) ?? []
    if (times.length < 2) { out.push(block); continue }
    const ms = (t: string) => {
      const m = t.match(/(?:(\d+):)?(\d{2}):(\d{2})[.,](\d{3})/)!
      return ((m[1] ? Number(m[1]) : 0) * 3600 + Number(m[2]) * 60 + Number(m[3])) * 1000 + Number(m[4])
    }
    const [t0, t1] = times as [string, string]
    const start = ms(t0) - startMs
    const end = ms(t1) - startMs
    if (end <= 0) continue
    const rest = lines[ix].slice(lines[ix].indexOf(t1) + t1.length)
    lines[ix] = `${format(Math.max(0, start))} --> ${format(end)}${rest}`
    out.push(lines.join('\n'))
  }
  return out.join('\n\n')
}
