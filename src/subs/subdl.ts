import { ProviderError, scoreCandidate, type SubtitleCandidate, type SubtitleProvider, type SubtitleQuery } from './providers.ts'
import { unzip } from './zip.ts'

/**
 * Subdl. Searches by TMDb id or title; every download is a small zip holding
 * the subtitle file(s), so the largest text file inside is taken.
 */
const API = 'https://api.subdl.com/api/v1/subtitles'
const DL = 'https://dl.subdl.com'

interface SdSub {
  release_name: string
  name: string
  lang: string
  language: string
  author?: string
  url: string
  hi?: boolean
  season?: number | null
  episode?: number | null
}

export function subdl(opts: { apiKey: string }): SubtitleProvider {
  return {
    id: 'subdl',
    name: 'Subdl',

    async search(q: SubtitleQuery): Promise<SubtitleCandidate[]> {
      const params = new URLSearchParams({ api_key: opts.apiKey, languages: q.lang.toUpperCase(), subs_per_page: '30' })
      params.set('type', q.kind === 'episode' ? 'tv' : 'movie')
      if (q.tmdbId) params.set('tmdb_id', String(q.tmdbId))
      else {
        params.set('film_name', q.title)
        if (q.year && q.kind === 'movie') params.set('year', String(q.year))
      }
      if (q.kind === 'episode') {
        if (q.season !== undefined) params.set('season_number', String(q.season))
        if (q.episode !== undefined) params.set('episode_number', String(q.episode))
      }

      const res = await fetch(`${API}?${params}`)
      if (!res.ok) throw new ProviderError(`Subdl search failed (${res.status})`, res.status)
      const body = (await res.json()) as { status: boolean; error?: string; subtitles?: SdSub[] }
      if (!body.status) throw new ProviderError(`Subdl: ${body.error ?? 'search failed'}`)

      const out: SubtitleCandidate[] = []
      for (const s of body.subtitles ?? []) {
        if (!s.url) continue
        // Season packs list one entry for a whole season; skip those unless the
        // provider marked the episode we asked for.
        if (q.kind === 'episode' && q.episode !== undefined && s.episode != null && s.episode !== q.episode) continue
        const base = {
          provider: 'subdl',
          id: s.url,
          lang: (s.language ?? q.lang).toLowerCase(),
          language: s.lang ?? q.lang,
          release: s.release_name || s.name?.replace(/\.zip$/i, '') || 'Subtitle',
          hearingImpaired: Boolean(s.hi),
          hashMatch: false,
        }
        out.push({ ...base, score: scoreCandidate(base, q) })
      }
      return out
    },

    async download(c: SubtitleCandidate) {
      const res = await fetch(`${DL}${c.id}`)
      if (!res.ok) throw new ProviderError(`Subdl download failed (${res.status})`, res.status)
      const buf = Buffer.from(await res.arrayBuffer())
      const entries = unzip(buf).filter((e) => /\.(srt|vtt|ass|ssa|sub)$/i.test(e.name))
      if (entries.length === 0) throw new ProviderError('Subdl: archive held no subtitle file')
      // Prefer SRT, then the largest file: packs sometimes include a tiny
      // "forced" track beside the full one.
      entries.sort((a, b) => Number(/\.srt$/i.test(b.name)) - Number(/\.srt$/i.test(a.name)) || b.data.length - a.data.length)
      return { text: entries[0].data.toString('utf8'), filename: entries[0].name }
    },
  }
}
