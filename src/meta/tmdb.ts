import { config } from '../config.ts'

const BASE = 'https://api.themoviedb.org/3'
const IMAGE = 'https://image.tmdb.org/t/p'

export interface TmdbMatch {
  tmdbId: number
  name: string
  year?: number
  overview?: string
  poster?: string
  backdrop?: string
  rating?: number
  genres?: string
}

interface SearchResult {
  id: number
  title?: string
  name?: string
  original_title?: string
  original_name?: string
  release_date?: string
  first_air_date?: string
  overview?: string
  poster_path?: string | null
  backdrop_path?: string | null
  vote_average?: number
  vote_count?: number
  popularity?: number
  genre_ids?: number[]
}

/** Strip punctuation and case so "My Hero Academia!" matches "my hero academia". */
function normalize(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()
}

/**
 * Pick the best search result.
 *
 * The API's own ordering is by popularity, which is a measure of what is
 * trending rather than what is canonical: searching "Boku no Hero Academia"
 * returns the spin-off "My Hero Academia: Vigilantes" first (88 votes) ahead
 * of the main series (5,394 votes), because the spin-off aired recently.
 *
 * Vote count is the durable signal, so it dominates here, with an exact title
 * match and a matching year able to override it.
 */
function score(result: SearchResult, query: string, year?: number): number {
  const name = result.title ?? result.name ?? ''
  const original = result.original_title ?? result.original_name ?? ''
  const q = normalize(query)

  let value = 0

  const names = [normalize(name), normalize(original)]
  if (names.includes(q)) value += 6
  else if (names.some((n) => n.includes(q) || q.includes(n))) value += 2.5

  const released = result.release_date ?? result.first_air_date
  if (year && released) {
    const diff = Math.abs(Number(released.slice(0, 4)) - year)
    if (diff === 0) value += 4
    else if (diff === 1) value += 1.5
    else if (diff > 3) value -= 2
  }

  value += Math.log10((result.vote_count ?? 0) + 1) * 1.2
  value += Math.log10((result.popularity ?? 0) + 1) * 0.3

  return value
}

const GENRE_CACHE = new Map<string, Map<number, string>>()

async function genreNames(kind: 'movie' | 'tv'): Promise<Map<number, string>> {
  const cached = GENRE_CACHE.get(kind)
  if (cached) return cached

  const map = new Map<number, string>()
  try {
    const res = await fetch(`${BASE}/genre/${kind}/list?api_key=${config.tmdbApiKey}`)
    const data = (await res.json()) as { genres?: { id: number; name: string }[] }
    for (const g of data.genres ?? []) map.set(g.id, g.name)
  } catch {
    // Genres are decoration; a failure here must not fail the lookup.
  }

  GENRE_CACHE.set(kind, map)
  return map
}

/**
 * Look a title up. Returns null when nothing matched, which callers record so
 * the search is not repeated on every scan.
 */
export async function lookup(
  kind: 'movie' | 'tv',
  query: string,
  year?: number,
): Promise<TmdbMatch | null> {
  if (!config.tmdbApiKey) return null

  const params = new URLSearchParams({ api_key: config.tmdbApiKey, query })
  if (year) params.set(kind === 'movie' ? 'year' : 'first_air_date_year', String(year))

  let results: SearchResult[]
  try {
    const res = await fetch(`${BASE}/search/${kind}?${params}`)
    if (!res.ok) return null
    const data = (await res.json()) as { results?: SearchResult[] }
    results = data.results ?? []
  } catch {
    return null
  }

  // A year filter that returns nothing is often wrong (re-releases, mislabelled
  // rips), so fall back to an unfiltered search before giving up.
  if (results.length === 0 && year) return lookup(kind, query)
  if (results.length === 0) return null

  const best = results.reduce((a, b) => (score(b, query, year) > score(a, query, year) ? b : a))
  const genres = await genreNames(kind)
  const released = best.release_date ?? best.first_air_date

  return {
    tmdbId: best.id,
    name: best.title ?? best.name ?? query,
    year: released ? Number(released.slice(0, 4)) : undefined,
    overview: best.overview || undefined,
    poster: best.poster_path ? `${IMAGE}/w500${best.poster_path}` : undefined,
    backdrop: best.backdrop_path ? `${IMAGE}/w1280${best.backdrop_path}` : undefined,
    rating: best.vote_average || undefined,
    genres: (best.genre_ids ?? [])
      .map((id) => genres.get(id))
      .filter(Boolean)
      .join(', ') || undefined,
  }
}
