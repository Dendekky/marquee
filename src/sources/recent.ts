import { db } from '../db.ts'
import { ids } from './local.ts'

/**
 * New arrivals: what landed in the library most recently, one card per work.
 *
 * "Arrived" is when the file entered the library: the moment the scanner first
 * saw it. The one exception is the initial import, where a single first scan
 * discovers an existing library all at once and would call every file new;
 * for those the file's own modification time stands in, since a downloaded or
 * copied file's mtime is when it reached the drive. A file *moved* into the
 * library later keeps its old mtime, which is exactly why the scan time is
 * the right answer once the library exists.
 */

export interface ArrivalRow {
  mediaId: number
  kind: string
  title_key: string
  title: string
  year: number | null
  series_title: string | null
  season: number | null
  episode: number | null
  arrived: number
  poster: string | null
  backdrop: string | null
  metaName: string | null
  metaYear: number | null
}

export interface Arrival {
  id: string
  type: 'movie' | 'series'
  name: string
  year?: number
  poster: string
  backdrop: string
  /** Epoch milliseconds of the newest file in the group. */
  arrived: number
  /** For a series: how many episodes arrived together (share the newest day). */
  episodes?: number
  /** For a series whose fresh episodes are all in one season. */
  season?: number
}

const query = db.prepare(`
  SELECT m.id AS mediaId, m.kind, m.title_key, m.title, m.year,
         m.series_title, m.season, m.episode,
         CASE
           WHEN m.added_at < (SELECT MIN(added_at) FROM media) + 3600000
             THEN CASE WHEN m.mtime > 0 AND m.mtime < m.added_at THEN m.mtime ELSE m.added_at END
           ELSE m.added_at
         END AS arrived,
         md.poster, md.backdrop, md.name AS metaName, md.year AS metaYear
  FROM media m
  LEFT JOIN metadata md
    ON md.miss = 0
   AND md.key = CASE WHEN m.kind = 'episode'
                     THEN 'series:' || m.series_title
                     ELSE m.title_key END
  WHERE m.missing = 0 AND m.kind IN ('movie', 'episode')
  ORDER BY arrived DESC
  LIMIT ?
`)

const DAY = 24 * 60 * 60 * 1000

/**
 * Collapse per-file rows (newest first) into works. A film is one card however
 * many encodes of it exist; a show is one card for everything that arrived
 * within a day of its newest episode -- a season drop reads "10 episodes", a
 * weekly release reads "1 episode".
 */
export function groupArrivals(rows: ArrivalRow[], limit: number): Arrival[] {
  const out = new Map<string, Arrival>()
  for (const r of rows) {
    const episode = r.kind === 'episode'
    const showName = r.metaName ?? r.series_title ?? r.title
    const key = episode ? `series:${showName}` : `movie:${r.title_key}`
    const existing = out.get(key)
    if (existing) {
      if (episode && existing.arrived - r.arrived <= DAY) {
        existing.episodes = (existing.episodes ?? 1) + 1
        if (existing.season !== undefined && existing.season !== r.season) existing.season = undefined
      }
      continue
    }
    if (out.size >= limit) break
    out.set(key, {
      id: episode ? ids.series(showName) : ids.movie(r.title_key),
      type: episode ? 'series' : 'movie',
      name: episode ? showName : (r.metaName ?? r.title),
      year: (episode ? r.metaYear : (r.metaYear ?? r.year)) ?? undefined,
      poster: r.poster ?? `/api/thumb/${r.mediaId}`,
      backdrop: r.backdrop ?? `/api/thumb/${r.mediaId}`,
      arrived: r.arrived,
      ...(episode ? { episodes: 1, season: r.season ?? undefined } : {}),
    })
  }
  return [...out.values()]
}

export function recentArrivals(limit = 24): Arrival[] {
  // Enough file rows to fill `limit` works even when a few season drops of
  // twenty-plus episodes sit at the top.
  const rows = query.all(Math.max(limit * 12, 200)) as unknown as ArrivalRow[]
  return groupArrivals(rows, limit)
}
