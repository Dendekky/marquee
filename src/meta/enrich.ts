import { config } from '../config.ts'
import { db } from '../db.ts'
import { lookup, details, type TmdbDetails } from './tmdb.ts'

export interface EnrichStats {
  skipped?: string
  considered: number
  looked_up: number
  matched: number
  missed: number
}

const upsert = db.prepare(`
  INSERT INTO metadata (key, kind, tmdb_id, name, year, overview, poster, backdrop,
                        rating, genres, miss, fetched_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(key) DO UPDATE SET
    tmdb_id = excluded.tmdb_id, name = excluded.name, year = excluded.year,
    overview = excluded.overview, poster = excluded.poster,
    backdrop = excluded.backdrop, rating = excluded.rating,
    genres = excluded.genres, miss = excluded.miss, fetched_at = excluded.fetched_at
`)

const saveDetails = db.prepare(`
  UPDATE metadata SET tagline = ?, "cast" = ?, crew = ?, certification = ?,
                      rating = COALESCE(?, rating), votes = ?, similar = ?, details_at = ?
  WHERE key = ?
`)

function storeDetails(key: string, d: TmdbDetails | null): void {
  if (!d) {
    // Recorded as attempted so a title TMDb has no details for is not retried
    // on every scan; a later forced enrich starts over.
    saveDetails.run(null, null, null, null, null, null, '[]', Date.now(), key)
    return
  }
  saveDetails.run(
    d.tagline ?? null, JSON.stringify(d.cast), JSON.stringify(d.crew),
    d.certification ?? null, d.rating ?? null, d.votes ?? null, JSON.stringify(d.similar), Date.now(), key,
  )
}

/**
 * Fetch cast, crew and certification for matched titles that do not have
 * them yet -- everything matched before this existed, and anything whose
 * detail request failed. One request per title, so it is throttled and runs
 * after the main pass rather than inside it.
 */
export async function backfillDetails(): Promise<{ fetched: number; failed: number }> {
  if (!config.tmdbApiKey) return { fetched: 0, failed: 0 }
  const rows = db
    .prepare(`SELECT key, kind, tmdb_id FROM metadata WHERE miss = 0 AND tmdb_id IS NOT NULL AND (details_at IS NULL OR similar IS NULL)`)
    .all() as unknown as { key: string; kind: 'movie' | 'tv'; tmdb_id: number }[]
  const stats = { fetched: 0, failed: 0 }
  let cursor = 0
  async function worker(): Promise<void> {
    while (cursor < rows.length) {
      const r = rows[cursor++]
      const d = await details(r.kind, r.tmdb_id)
      storeDetails(r.key, d)
      if (d) stats.fetched++
      else stats.failed++
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, rows.length) }, worker))
  return stats
}

interface Work {
  key: string
  kind: 'movie' | 'tv'
  query: string
  year?: number
}

/** Every distinct work in the library that has not been looked up yet. */
function pending(force: boolean): Work[] {
  const filter = force ? '' : 'AND m.key IS NULL'

  const movies = db
    .prepare(
      `SELECT media.title_key AS key, media.title AS query, MAX(media.year) AS year
       FROM media LEFT JOIN metadata m ON m.key = media.title_key
       WHERE media.kind = 'movie' AND media.missing = 0 ${filter}
       GROUP BY media.title_key`,
    )
    .all() as unknown as { key: string; query: string; year: number | null }[]

  const series = db
    .prepare(
      `SELECT 'series:' || media.series_title AS key, media.series_title AS query
       FROM media LEFT JOIN metadata m ON m.key = 'series:' || media.series_title
       WHERE media.kind = 'episode' AND media.missing = 0
         AND media.series_title IS NOT NULL ${filter}
       GROUP BY media.series_title`,
    )
    .all() as unknown as { key: string; query: string }[]

  return [
    ...movies.map((r) => ({ key: r.key, kind: 'movie' as const, query: r.query, year: r.year ?? undefined })),
    ...series.map((r) => ({ key: r.key, kind: 'tv' as const, query: r.query })),
  ]
}

/**
 * Fetch metadata for everything in the library that lacks it.
 *
 * Runs after a scan rather than during it: the library must be browsable
 * immediately, and this is network-bound work that can take minutes. Misses
 * are recorded so that unparseable names are not retried forever.
 */
export async function enrich(options: { force?: boolean } = {}): Promise<EnrichStats> {
  if (!config.tmdbApiKey) {
    return { skipped: 'No tmdbApiKey configured', considered: 0, looked_up: 0, matched: 0, missed: 0 }
  }

  const works = pending(options.force ?? false)
  const stats: EnrichStats = { considered: works.length, looked_up: 0, matched: 0, missed: 0 }

  // TMDb tolerates far more, but there is no reason to hammer it, and a modest
  // pool keeps a scan from saturating the connection.
  const CONCURRENCY = 8
  let cursor = 0

  async function worker(): Promise<void> {
    while (cursor < works.length) {
      const work = works[cursor++]
      const match = await lookup(work.kind, work.query, work.year)
      stats.looked_up++

      if (match) {
        upsert.run(
          work.key, work.kind, match.tmdbId, match.name, match.year ?? null,
          match.overview ?? null, match.poster ?? null, match.backdrop ?? null,
          match.rating ?? null, match.genres ?? null, 0, Date.now(),
        )
        storeDetails(work.key, await details(work.kind, match.tmdbId))
        stats.matched++
      } else {
        upsert.run(
          work.key, work.kind, null, null, null, null, null, null, null, null, 1, Date.now(),
        )
        stats.missed++
      }
    }
  }

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, works.length) }, worker))
  return stats
}
