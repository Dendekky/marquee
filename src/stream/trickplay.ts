import { execFile } from 'node:child_process'
import { mkdirSync, existsSync } from 'node:fs'
import { readFile, writeFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { config } from '../config.ts'

const run = promisify(execFile)

/**
 * Scrub thumbnails ("trickplay"): one small frame every few seconds of a
 * file, packed into 10x10 JPEG sheets, so the player can show where a seek
 * will land. Built once per file in the background on first play and cached
 * under data/trick; a request while building answers "pending" and the player
 * simply asks again later. Decoding keyframes only keeps a two-hour film to
 * well under a minute.
 */
const DIR = join(config.dataDir, 'trick')
mkdirSync(DIR, { recursive: true })

export interface TrickplayManifest {
  interval: number
  width: number
  height: number
  cols: number
  rows: number
  /** Number of frames actually produced. */
  count: number
  /** Number of sheet images, addressed as /api/trick/:id/0..n-1. */
  sheets: number
}

const COLS = 10
const ROWS = 10
const WIDTH = 320

const building = new Map<string, Promise<TrickplayManifest | null>>()

function keyFor(mediaId: number, size: number, mtime: number): string {
  return `${mediaId}-${size}-${Math.floor(mtime / 1000)}`
}

export async function trickplay(
  media: { id: number; path: string; size: number; mtime: number; duration: number | null; width: number | null; height: number | null },
): Promise<TrickplayManifest | { pending: true }> {
  const key = keyFor(media.id, media.size, media.mtime)
  const manifestPath = join(DIR, `${key}.json`)
  if (existsSync(manifestPath)) return JSON.parse(await readFile(manifestPath, 'utf8')) as TrickplayManifest

  if (!building.has(key)) {
    const job = build(media, key, manifestPath).finally(() => building.delete(key))
    building.set(key, job)
  }
  return { pending: true }
}

async function build(
  media: { path: string; duration: number | null; width: number | null; height: number | null },
  key: string,
  manifestPath: string,
): Promise<TrickplayManifest | null> {
  const duration = media.duration ?? 0
  // Aim for a few hundred frames: 10 s apart for a film, wider for anything longer.
  const interval = duration > 3 * 3600 ? 30 : duration > 5400 ? 15 : 10
  const aspect = media.width && media.height ? media.height / media.width : 9 / 16
  const height = Math.max(2, Math.round((WIDTH * aspect) / 2) * 2)
  const pattern = join(DIR, `${key}_%03d.jpg`)
  try {
    await run(
      config.ffmpeg,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-skip_frame', 'nokey',
        '-i', media.path,
        '-an', '-sn', '-dn',
        '-vf', `fps=1/${interval},scale=${WIDTH}:${height},tile=${COLS}x${ROWS}`,
        '-q:v', '5',
        '-threads', '2',
        pattern,
      ],
      { timeout: 15 * 60_000, windowsHide: true, maxBuffer: 1024 * 1024 },
    )
    const sheets = (await readdir(DIR)).filter((f) => f.startsWith(`${key}_`) && f.endsWith('.jpg')).length
    const count = duration ? Math.min(sheets * COLS * ROWS, Math.ceil(duration / interval)) : sheets * COLS * ROWS
    const manifest: TrickplayManifest = { interval, width: WIDTH, height, cols: COLS, rows: ROWS, count, sheets }
    await writeFile(manifestPath, JSON.stringify(manifest))
    return manifest
  } catch {
    return null
  }
}

/** The n-th sheet of a file's thumbnails, or null when it does not exist. */
export async function trickplaySheet(media: { id: number; size: number; mtime: number }, n: number): Promise<Buffer | null> {
  const file = join(DIR, `${keyFor(media.id, media.size, media.mtime)}_${String(n + 1).padStart(3, '0')}.jpg`)
  if (!existsSync(file)) return null
  return readFile(file)
}
