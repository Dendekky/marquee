import { config } from '../config.ts'
import { db } from '../db.ts'

/**
 * Per-season detail from TMDb: the season's own name, overview and poster,
 * and for every episode its real title, synopsis, still and air date. One
 * request per season, fetched the first time a series page needs it and
 * kept for good -- misses too, so a show TMDb has no season data for is not
 * asked about on every visit.
 */

const BASE = 'https://api.themoviedb.org/3'
const IMAGE = 'https://image.tmdb.org/t/p'

export interface EpisodeMeta {
  episode: number
  name?: string
  overview?: string
  still?: string
  airDate?: string
  runtime?: number
}

export interface SeasonMeta {
  season: number
  name?: string
  overview?: string
  poster?: string
  episodes: EpisodeMeta[]
}

const select = db.prepare('SELECT name, overview, poster, episodes FROM season_meta WHERE series_key = ? AND season = ?')
const insert = db.prepare(`
  INSERT INTO season_meta (series_key, season, name, overview, poster, episodes, fetched_at)
  VALUES (?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(series_key, season) DO UPDATE SET
    name = excluded.name, overview = excluded.overview, poster = excluded.poster,
    episodes = excluded.episodes, fetched_at = excluded.fetched_at
`)

interface TmdbSeason {
  name?: string
  overview?: string
  poster_path?: string | null
  episodes?: { episode_number: number; name?: string; overview?: string; still_path?: string | null; air_date?: string; runtime?: number | null }[]
}

const inflight = new Map<string, Promise<SeasonMeta>>()

export function seasonMeta(seriesKey: string, tmdbId: number | null | undefined, season: number): Promise<SeasonMeta> {
  const cached = select.get(seriesKey, season) as { name: string | null; overview: string | null; poster: string | null; episodes: string } | undefined
  if (cached) {
    return Promise.resolve({
      season,
      name: cached.name ?? undefined,
      overview: cached.overview ?? undefined,
      poster: cached.poster ?? undefined,
      episodes: JSON.parse(cached.episodes) as EpisodeMeta[],
    })
  }
  const key = `${seriesKey}:${season}`
  if (!inflight.has(key)) {
    inflight.set(key, fetchSeason(seriesKey, tmdbId, season).finally(() => inflight.delete(key)))
  }
  return inflight.get(key)!
}

async function fetchSeason(seriesKey: string, tmdbId: number | null | undefined, season: number): Promise<SeasonMeta> {
  const empty: SeasonMeta = { season, episodes: [] }
  if (!config.tmdbApiKey || !tmdbId) return empty
  let d: TmdbSeason
  try {
    const res = await fetch(`${BASE}/tv/${tmdbId}/season/${season}?api_key=${config.tmdbApiKey}`)
    if (!res.ok) {
      // 404 is a real answer (TMDb has no such season); anything else is
      // transient and should be retried next time, so is not recorded.
      if (res.status === 404) insert.run(seriesKey, season, null, null, null, '[]', Date.now())
      return empty
    }
    d = (await res.json()) as TmdbSeason
  } catch {
    return empty
  }
  const meta: SeasonMeta = {
    season,
    name: d.name && !/^season \d+$/i.test(d.name) ? d.name : undefined,
    overview: d.overview || undefined,
    poster: d.poster_path ? `${IMAGE}/w342${d.poster_path}` : undefined,
    episodes: (d.episodes ?? []).map((e) => ({
      episode: e.episode_number,
      name: e.name || undefined,
      overview: e.overview || undefined,
      still: e.still_path ? `${IMAGE}/w300${e.still_path}` : undefined,
      airDate: e.air_date || undefined,
      runtime: e.runtime ?? undefined,
    })),
  }
  insert.run(seriesKey, season, meta.name ?? null, meta.overview ?? null, meta.poster ?? null, JSON.stringify(meta.episodes), Date.now())
  return meta
}
