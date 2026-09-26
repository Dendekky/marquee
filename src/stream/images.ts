import { mkdirSync, existsSync } from 'node:fs'
import { readFile, writeFile, rename } from 'node:fs/promises'
import { join } from 'node:path'

/**
 * Local cache of artwork from TMDb's image CDN.
 *
 * Metadata rows keep the original `https://image.tmdb.org/t/p/<size>/<file>`
 * URLs; API responses rewrite them to `/api/img/<size>/<file>` (see the
 * onSend hook in server.ts), and this fetches each image once, keeps it under
 * data/img, and serves it with immutable cache headers. A TV on a LAN then
 * never waits on the internet for a poster, and the library browses offline.
 */
const DIR = join(process.cwd(), 'data', 'img')
mkdirSync(DIR, { recursive: true })

export const TMDB_IMAGE_BASE = 'https://image.tmdb.org/t/p/'
const SIZE = /^(original|w\d{2,4}|h\d{2,4})$/
const FILE = /^[A-Za-z0-9_-]+\.(jpg|jpeg|png|webp|svg)$/

const inflight = new Map<string, Promise<Buffer | null>>()

export function contentTypeFor(file: string): string {
  const ext = file.slice(file.lastIndexOf('.') + 1).toLowerCase()
  return ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : ext === 'svg' ? 'image/svg+xml' : 'image/jpeg'
}

export async function cachedImage(size: string, file: string): Promise<Buffer | null> {
  if (!SIZE.test(size) || !FILE.test(file)) return null
  const local = join(DIR, `${size}_${file}`)
  if (existsSync(local)) return readFile(local)
  const key = `${size}/${file}`
  if (!inflight.has(key)) {
    inflight.set(key, fetchAndStore(key, local).finally(() => inflight.delete(key)))
  }
  return inflight.get(key)!
}

async function fetchAndStore(key: string, local: string): Promise<Buffer | null> {
  try {
    const res = await fetch(TMDB_IMAGE_BASE + key)
    if (!res.ok) return null
    const buf = Buffer.from(await res.arrayBuffer())
    // Write beside, then rename: a concurrent reader never sees a half file.
    const tmp = `${local}.${process.pid}.part`
    await writeFile(tmp, buf)
    await rename(tmp, local).catch(() => {})
    return buf
  } catch {
    return null
  }
}

/** Rewrite every TMDb image URL in a JSON payload to the local cache route. */
export function localiseImageUrls(json: string): string {
  return json.includes(TMDB_IMAGE_BASE) ? json.split(TMDB_IMAGE_BASE).join('/api/img/') : json
}
