import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync } from 'node:fs'
import { readFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { config } from '../config.ts'
import { db } from '../db.ts'

const run = promisify(execFile)

const CACHE_DIR = join(config.dataDir, 'thumbs')
mkdirSync(CACHE_DIR, { recursive: true })

const selectMedia = db.prepare('SELECT path, duration FROM media WHERE id = ?')

/** In-flight generations, so twenty cards asking at once spawn one ffmpeg each, not twenty. */
const inFlight = new Map<number, Promise<Buffer | null>>()

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * Grab a still from the video for use as card art.
 *
 * Seeks to 20% of the runtime rather than the start: opening frames are
 * usually black, a logo, or a distributor card. Falls back to 60 seconds when
 * the duration is unknown.
 */
async function generate(mediaId: number): Promise<Buffer | null> {
  const row = selectMedia.get(mediaId) as unknown as
    | { path: string; duration: number | null }
    | undefined
  if (!row) return null

  const target = join(CACHE_DIR, `${mediaId}.jpg`)
  const seek = row.duration && row.duration > 30 ? row.duration * 0.2 : 60

  try {
    await run(
      config.ffmpeg,
      [
        '-hide_banner', '-loglevel', 'error', '-y',
        '-ss', String(Math.floor(seek)),
        '-i', row.path,
        '-frames:v', '1',
        // Poster-ish aspect for the grid; -2 keeps dimensions even for JPEG.
        '-vf', 'scale=-2:480',
        '-q:v', '4',
        target,
      ],
      { timeout: 60_000, windowsHide: true },
    )
    return await readFile(target)
  } catch {
    return null
  }
}

export async function getThumbnail(mediaId: number): Promise<Buffer | null> {
  const cached = join(CACHE_DIR, `${mediaId}.jpg`)
  if (await exists(cached)) return readFile(cached)

  const running = inFlight.get(mediaId)
  if (running) return running

  const work = generate(mediaId).finally(() => inFlight.delete(mediaId))
  inFlight.set(mediaId, work)
  return work
}
