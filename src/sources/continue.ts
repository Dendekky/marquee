import { db } from '../db.ts'

export interface ContinueEntry {
  mediaId: number
  position: number
  duration: number | null
  /** True for an unstarted episode offered because the previous one was finished. */
  next?: boolean
  type: 'movie' | 'series'
  /** The work id the detail page and player address. */
  id: string
  seriesId?: string
  name: string
  subtitle?: string
  poster: string
  backdrop: string
}

interface Row {
  mediaId: number
  position: number
  duration: number | null
  kind: string
  title_key: string
  title: string
  series_title: string | null
  season: number | null
  episode: number | null
  poster: string | null
  backdrop: string | null
  metaName: string | null
}

const query = db.prepare(`
  SELECT p.media_id AS mediaId, p.position, m.duration,
         m.kind, m.title_key, m.title, m.series_title, m.season, m.episode,
         md.poster, md.backdrop, md.name AS metaName
  FROM progress p
  JOIN media m ON m.id = p.media_id
  LEFT JOIN metadata md
    ON md.miss = 0
   AND md.key = CASE WHEN m.kind = 'episode'
                     THEN 'series:' || m.series_title
                     ELSE m.title_key END
  WHERE p.watched = 0 AND p.position > 30 AND m.missing = 0
    AND m.kind IN ('movie', 'episode')
    AND (m.duration IS NULL OR p.position < m.duration * 0.95)
  ORDER BY p.updated_at DESC
  LIMIT 20
`)

/**
 * A file name with no real episode title parses to its release debris
 * ("1080p x265 ELiTE"); shown next to S04E01 that is noise, so it becomes
 * "Episode 1". A title with any ordinary word in it is kept.
 */
export function episodeTitle(title: string | null | undefined, episode: number | null | undefined): string {
  const t = (title ?? '').trim().replace(/^[\s\-–—:.]+/, '')
  // Real episode titles do not contain resolutions, codecs or source tags.
  const debris = /(^|[\s._-])(\d{3,4}p|x26[45]|h\.?26[45]|hevc|web-?dl|webrip|blu-?ray|brrip|bdrip|hdtv|hdrip|dvdrip|remux)([\s._-]|$)/i
  return !t || debris.test(t) ? `Episode ${episode ?? '?'}` : t
}

/** Watched enough to count as seen: the flag set at the end, or past 90%. */
export function isFinished(p: { position: number; watched?: number | boolean } | undefined, duration: number | null): boolean {
  if (!p) return false
  if (p.watched) return true
  return duration != null && duration > 0 && p.position >= duration * 0.9
}

interface EpisodeRow {
  id: number
  season: number | null
  episode: number | null
  duration: number | null
  title: string
  title_key: string
}

/**
 * The episode a series should offer next: the one most recently left part-way
 * through, else the one after the most recently finished, else the first that
 * has never been finished. Shared by the home row and the series page so
 * they never disagree.
 */
export function pickNextEpisode(
  episodes: EpisodeRow[],
  progress: Map<number, { position: number; watched: number; updated_at: number }>,
): { row: EpisodeRow; position: number; reason: 'resume' | 'next' | 'first' } | null {
  if (episodes.length === 0) return null
  const ordered = [...episodes].sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0))

  let latest: EpisodeRow | undefined
  let latestAt = -1
  for (const e of ordered) {
    const p = progress.get(e.id)
    if (p && p.updated_at > latestAt) { latest = e; latestAt = p.updated_at }
  }
  if (latest) {
    const p = progress.get(latest.id)!
    if (!isFinished(p, latest.duration)) {
      // Left part-way: resume it. Barely started: it is still the one to play,
      // just from the beginning.
      return p.position > 30 ? { row: latest, position: p.position, reason: 'resume' } : { row: latest, position: 0, reason: 'next' }
    }
    const after = ordered.slice(ordered.indexOf(latest) + 1).find((e) => !isFinished(progress.get(e.id), e.duration))
    if (after) return { row: after, position: 0, reason: 'next' }
  }
  const first = ordered.find((e) => !isFinished(progress.get(e.id), e.duration))
  return first ? { row: first, position: 0, reason: latest ? 'next' : 'first' } : null
}

const seriesWithHistory = db.prepare(`
  SELECT m.series_title AS series, MAX(p.updated_at) AS last_at
  FROM progress p JOIN media m ON m.id = p.media_id
  WHERE m.kind = 'episode' AND m.missing = 0 AND m.series_title IS NOT NULL
  GROUP BY m.series_title
  ORDER BY last_at DESC
  LIMIT 40
`)
const episodesOf = db.prepare(`
  SELECT m.id, m.season, m.episode, m.duration, m.title, m.title_key,
         md.poster, md.backdrop, md.name AS metaName
  FROM media m
  LEFT JOIN metadata md ON md.miss = 0 AND md.key = 'series:' || m.series_title
  WHERE m.kind = 'episode' AND m.missing = 0 AND m.series_title = ?
`)
const progressOf = db.prepare(`
  SELECT p.media_id, p.position, p.watched, p.updated_at
  FROM progress p JOIN media m ON m.id = p.media_id
  WHERE m.kind = 'episode' AND m.series_title = ?
`)

export function progressMapFor(series: string): Map<number, { position: number; watched: number; updated_at: number }> {
  const rows = progressOf.all(series) as unknown as { media_id: number; position: number; watched: number; updated_at: number }[]
  return new Map(rows.map((r) => [r.media_id, r]))
}

/**
 * Next Up: for every series with viewing history whose most recent episode
 * was finished, the episode after it -- what Netflix puts in the same row as
 * the half-watched films. Series with an episode left part-way are already in
 * Continue Watching and are skipped here.
 */
export function nextUp(): ContinueEntry[] {
  const pad = (n: number | null) => String(n ?? 0).padStart(2, '0')
  const out: ContinueEntry[] = []
  for (const s of seriesWithHistory.all() as unknown as { series: string; last_at: number }[]) {
    const eps = episodesOf.all(s.series) as unknown as (EpisodeRow & { poster: string | null; backdrop: string | null; metaName: string | null })[]
    const pick = pickNextEpisode(eps, progressMapFor(s.series))
    if (!pick || pick.reason !== 'next') continue
    const e = pick.row as typeof eps[number]
    const name = e.metaName ?? s.series
    out.push({
      mediaId: e.id,
      position: 0,
      duration: e.duration,
      next: true,
      type: 'series',
      id: `local:episode:${encodeURIComponent(e.title_key)}`,
      seriesId: `local:series:${encodeURIComponent(name)}`,
      name,
      subtitle: `Up next · S${pad(e.season)}E${pad(e.episode)} · ${episodeTitle(e.title, e.episode)}`,
      poster: e.poster ?? `/api/thumb/${e.id}`,
      backdrop: e.backdrop ?? `/api/thumb/${e.id}`,
    })
  }
  return out
}

/**
 * Partially watched items, most recent first: between 30 seconds in and 95%
 * through, and not marked watched. Derived from `progress` on every call
 * rather than stored, so it can never drift from the truth.
 */
/**
 * One row per show. A viewer who has three episodes of a series half-watched
 * is watching one series, not three things; the row is the episode they
 * touched last, which is where they would pick it up. Films pass through.
 * Entries must arrive most recent first.
 */
export function onePerSeries<T extends { seriesId?: string }>(entries: T[]): T[] {
  const seen = new Set<string>()
  return entries.filter((e) => {
    if (!e.seriesId) return true
    if (seen.has(e.seriesId)) return false
    seen.add(e.seriesId)
    return true
  })
}

export function continueWatching(): ContinueEntry[] {
  const pad = (n: number | null) => String(n ?? 0).padStart(2, '0')

  return onePerSeries((query.all() as unknown as Row[]).map((r) => {
    const episode = r.kind === 'episode'
    return {
      mediaId: r.mediaId,
      position: r.position,
      duration: r.duration,
      type: episode ? 'series' : 'movie',
      id: `${episode ? 'local:episode:' : 'local:movie:'}${encodeURIComponent(r.title_key)}`,
      seriesId: episode ? `local:series:${encodeURIComponent(r.metaName ?? r.series_title ?? '')}` : undefined,
      name: episode ? (r.metaName ?? r.series_title ?? r.title) : (r.metaName ?? r.title),
      subtitle: episode ? `S${pad(r.season)}E${pad(r.episode)} · ${episodeTitle(r.title, r.episode)}` : undefined,
      poster: r.poster ?? `/api/thumb/${r.mediaId}`,
      backdrop: r.backdrop ?? `/api/thumb/${r.mediaId}`,
    }
  }))
}
