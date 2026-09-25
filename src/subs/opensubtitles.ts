import { ProviderError, scoreCandidate, type SubtitleCandidate, type SubtitleProvider, type SubtitleQuery } from './providers.ts'

/**
 * OpenSubtitles REST API v1. Two quirks worth knowing: query parameters must
 * be in alphabetical order or the API answers with a redirect, and every
 * request must carry a User-Agent naming the application.
 */
const BASE = 'https://api.opensubtitles.com/api/v1'
const UA = 'Marquee v0.1.0'

interface OsFile { file_id: number; file_name: string }
interface OsAttributes {
  language: string
  release: string
  download_count: number
  hearing_impaired: boolean
  moviehash_match?: boolean
  fps?: number
  files: OsFile[]
}

export function openSubtitles(opts: { apiKey: string; username?: string; password?: string }): SubtitleProvider {
  let token: string | undefined
  let tokenAt = 0

  const headers = (auth = false): Record<string, string> => ({
    'Api-Key': opts.apiKey,
    'User-Agent': UA,
    Accept: 'application/json',
    'Content-Type': 'application/json',
    ...(auth && token ? { Authorization: `Bearer ${token}` } : {}),
  })

  // A login lifts the download quota from the anonymous allowance to the
  // account's. Tokens last a day; refresh after twenty hours.
  async function login(): Promise<void> {
    if (!opts.username || !opts.password) return
    if (token && Date.now() - tokenAt < 20 * 3_600_000) return
    const res = await fetch(`${BASE}/login`, {
      method: 'POST',
      headers: headers(),
      body: JSON.stringify({ username: opts.username, password: opts.password }),
    })
    if (!res.ok) throw new ProviderError(`OpenSubtitles login failed (${res.status})`, res.status)
    const body = (await res.json()) as { token?: string }
    token = body.token
    tokenAt = Date.now()
  }

  return {
    id: 'opensubtitles',
    name: 'OpenSubtitles',

    async search(q: SubtitleQuery): Promise<SubtitleCandidate[]> {
      const params = new URLSearchParams({ languages: q.lang, order_by: 'download_count' })
      if (q.hash) params.set('moviehash', q.hash)
      if (q.kind === 'episode') {
        if (q.tmdbId) params.set('parent_tmdb_id', String(q.tmdbId))
        else params.set('query', q.title)
        if (q.season !== undefined) params.set('season_number', String(q.season))
        if (q.episode !== undefined) params.set('episode_number', String(q.episode))
      } else if (q.tmdbId) {
        params.set('tmdb_id', String(q.tmdbId))
      } else {
        params.set('query', q.title)
        if (q.year) params.set('year', String(q.year))
      }
      params.sort()

      const res = await fetch(`${BASE}/subtitles?${params}`, { headers: headers() })
      if (!res.ok) throw new ProviderError(`OpenSubtitles search failed (${res.status})`, res.status)
      const body = (await res.json()) as { data?: { attributes: OsAttributes }[] }

      const out: SubtitleCandidate[] = []
      for (const item of body.data ?? []) {
        const a = item.attributes
        const file = a.files?.[0]
        if (!file) continue
        const base = {
          provider: 'opensubtitles',
          id: String(file.file_id),
          lang: a.language?.toLowerCase() ?? q.lang,
          language: a.language ?? q.lang,
          release: a.release || file.file_name,
          downloads: a.download_count,
          hearingImpaired: Boolean(a.hearing_impaired),
          hashMatch: Boolean(a.moviehash_match),
          fps: a.fps || undefined,
        }
        out.push({ ...base, score: scoreCandidate(base, q) })
      }
      return out
    },

    async download(c: SubtitleCandidate) {
      await login()
      const res = await fetch(`${BASE}/download`, {
        method: 'POST',
        headers: headers(true),
        body: JSON.stringify({ file_id: Number(c.id), sub_format: 'srt' }),
      })
      const body = (await res.json().catch(() => ({}))) as { link?: string; file_name?: string; remaining?: number; message?: string; reset_time?: string }
      if (!res.ok || !body.link) {
        const why = body.message ?? `HTTP ${res.status}`
        const when = body.reset_time ? ` (resets in ${body.reset_time})` : ''
        throw new ProviderError(`OpenSubtitles: ${why}${when}`, res.status)
      }
      const file = await fetch(body.link, { headers: { 'User-Agent': UA } })
      if (!file.ok) throw new ProviderError(`OpenSubtitles file fetch failed (${file.status})`, file.status)
      return { text: await file.text(), filename: body.file_name ?? `${c.release}.srt`, remaining: body.remaining }
    },
  }
}
