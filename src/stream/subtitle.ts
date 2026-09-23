import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync } from 'node:fs'
import { readFile, writeFile, access } from 'node:fs/promises'
import { join } from 'node:path'
import { config } from '../config.ts'
import { db } from '../db.ts'
import { retime } from './retime.ts'

const run = promisify(execFile)

const CACHE_DIR = join(config.dataDir, 'subs')
mkdirSync(CACHE_DIR, { recursive: true })

interface SubtitleRow {
  id: number
  media_id: number
  path: string | null
  stream_ix: number | null
  offset_ms: number
  rate: number
  media_path: string
}

const selectSubtitle = db.prepare(`
  SELECT s.id, s.media_id, s.path, s.stream_ix, s.offset_ms, s.rate, m.path AS media_path
  FROM subtitle s JOIN media m ON m.id = s.media_id
  WHERE s.id = ?
`)

async function exists(path: string): Promise<boolean> {
  try {
    await access(path)
    return true
  } catch {
    return false
  }
}

/**
 * Convert a subtitle to WebVTT.
 *
 * Browsers only accept WebVTT -- SRT, the format nearly every sidecar file
 * uses, is rejected outright. ffmpeg does the conversion for every input
 * format including ASS/SSA styling and streams muxed into the container.
 *
 * Legacy subtitle files are frequently Windows-1252 rather than UTF-8, which
 * ffmpeg rejects as invalid input rather than guessing, so a failed decode is
 * retried with an explicit charset before giving up.
 */
async function convert(source: string, streamIndex: number | null): Promise<Buffer> {
  const baseArgs = (charset?: string): string[] => {
    const args = ['-hide_banner', '-loglevel', 'error']
    if (charset) args.push('-sub_charenc', charset)
    args.push('-i', source)
    if (streamIndex !== null) args.push('-map', `0:${streamIndex}`)
    args.push('-f', 'webvtt', 'pipe:1')
    return args
  }

  for (const charset of [undefined, 'CP1252', 'ISO-8859-1']) {
    try {
      const { stdout } = await run(config.ffmpeg, baseArgs(charset), {
        maxBuffer: 32 * 1024 * 1024,
        encoding: 'buffer',
        windowsHide: true,
      })
      if (stdout.length > 0) return stdout as Buffer
    } catch {
      // Try the next charset.
    }
  }

  throw new Error('Subtitle could not be converted')
}

/**
 * Return WebVTT for a subtitle id, converting and caching on first request.
 *
 * Timing corrections are applied at serve time to the cached, untouched
 * conversion, so changing one never invalidates the cache or re-runs ffmpeg.
 */
export async function getSubtitleVtt(subtitleId: number): Promise<Buffer | null> {
  const row = selectSubtitle.get(subtitleId) as unknown as SubtitleRow | undefined
  if (!row) return null

  const cached = join(CACHE_DIR, `${subtitleId}.vtt`)
  let raw: Buffer

  if (await exists(cached)) {
    raw = await readFile(cached)
  } else {
    const source = row.path ?? row.media_path
    try {
      raw = await convert(source, row.path ? null : row.stream_ix)
      await writeFile(cached, raw)
    } catch {
      return null
    }
  }

  if (row.offset_ms === 0 && row.rate === 1) return raw
  return Buffer.from(retime(raw.toString('utf8'), row.offset_ms, row.rate), 'utf8')
}
