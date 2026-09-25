import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { config } from '../config.ts'

const run = promisify(execFile)

/**
 * Where a stream opened "at t" really starts.
 *
 * A stream copy can only begin at a keyframe, so ffmpeg starts at the last
 * one before the requested time -- up to a whole GOP earlier, ten seconds on
 * some rips. A player that assumes the stream begins exactly at t then has
 * every subtitle cue early by that gap, and a different gap after every seek.
 * Asking first costs one ffprobe over a short window of the file, well under
 * a quarter of a second, and removes the guesswork entirely.
 */
export async function keyframeBefore(path: string, t: number): Promise<number> {
  if (!(t > 0)) return 0
  for (const window of [45, 300]) {
    const from = Math.max(0, t - window)
    let out: string
    try {
      ;({ stdout: out } = await run(config.ffprobe, [
        '-v', 'error', '-select_streams', 'v:0',
        '-show_entries', 'packet=pts_time,flags', '-of', 'csv=p=0',
        '-read_intervals', `${from}%${t + 0.5}`,
        path,
      ], { windowsHide: true, maxBuffer: 16 * 1024 * 1024 }))
    } catch {
      return t
    }
    let best = -1
    for (const line of out.split(/\r?\n/)) {
      const [pts, flags] = line.split(',')
      const time = Number(pts)
      if (flags?.startsWith('K') && Number.isFinite(time) && time <= t && time > best) best = time
    }
    if (best >= 0) return best
    if (from === 0) break
  }
  // Nothing found in five minutes of packets: an index-less file. ffmpeg will
  // land wherever it lands; the requested time is the best estimate we have.
  return t
}
