import { writeFile, access } from 'node:fs/promises'
import { dirname, join, parse } from 'node:path'
import { config } from '../config.ts'
import { db } from '../db.ts'
import { indexSidecar } from '../scan/scanner.ts'
import { subtitlesFor } from '../sources/local.ts'
import type { SubtitleTrack } from '../sources/types.ts'
import { opensubtitlesHash } from './oshash.ts'
import { openSubtitles } from './opensubtitles.ts'
import { subdl } from './subdl.ts'
import { ProviderError, type SubtitleCandidate, type SubtitleProvider, type SubtitleQuery } from './providers.ts'

/**
 * "Find subtitles" for one video: ask every configured provider, merge, rank,
 * and on request fetch one, save it beside the video and index it -- so it is
 * a normal sidecar from then on, on every device, with timing correction.
 */

let cached: SubtitleProvider[] | undefined
export function providers(): SubtitleProvider[] {
  if (cached) return cached
  cached = []
  const s = config.subtitles
  if (s.opensubtitles?.apiKey) cached.push(openSubtitles(s.opensubtitles))
  if (s.subdl?.apiKey) cached.push(subdl(s.subdl))
  return cached
}

interface MediaRow {
  id: number
  path: string
  kind: string
  title: string
  year: number | null
  series_title: string | null
  season: number | null
  episode: number | null
  title_key: string
}

const selectMedia = db.prepare('SELECT id, path, kind, title, year, series_title, season, episode, title_key FROM media WHERE id = ?')
const selectTmdb = db.prepare('SELECT tmdb_id, name, year FROM metadata WHERE key = ? AND miss = 0')

async function buildQuery(row: MediaRow, lang: string): Promise<SubtitleQuery> {
  const episode = row.kind === 'episode'
  const meta = selectTmdb.get(episode ? `series:${row.series_title}` : row.title_key) as
    | { tmdb_id: number | null; name: string | null; year: number | null }
    | undefined
  const hashed = await opensubtitlesHash(row.path).catch(() => null)
  return {
    kind: episode ? 'episode' : 'movie',
    title: meta?.name ?? (episode ? row.series_title ?? row.title : row.title),
    year: (episode ? undefined : (meta?.year ?? row.year)) ?? undefined,
    tmdbId: meta?.tmdb_id ?? undefined,
    season: episode ? (row.season ?? undefined) : undefined,
    episode: episode ? (row.episode ?? undefined) : undefined,
    hash: hashed?.hash,
    size: hashed?.size,
    lang,
    stem: parse(row.path).name,
  }
}

export interface FoundSubtitle extends SubtitleCandidate {
  providerName: string
}

// Searches are cached briefly: the menu is reopened often, and a fetch needs
// the candidate the viewer picked without a second round of API calls.
const searches = new Map<string, { at: number; results: FoundSubtitle[] }>()
const TTL = 60 * 60_000

export async function findSubtitles(mediaId: number, lang = config.subtitles.languages[0] ?? 'en'): Promise<FoundSubtitle[]> {
  const list = providers()
  if (list.length === 0) throw new ProviderError('No subtitle provider configured', 503)
  const key = `${mediaId}:${lang}`
  const hit = searches.get(key)
  if (hit && Date.now() - hit.at < TTL) return hit.results

  const row = selectMedia.get(mediaId) as MediaRow | undefined
  if (!row) throw new ProviderError('Unknown media', 404)
  const query = await buildQuery(row, lang)

  const settled = await Promise.allSettled(list.map((p) => p.search(query)))
  const results: FoundSubtitle[] = []
  const errors: string[] = []
  settled.forEach((r, i) => {
    if (r.status === 'fulfilled') results.push(...r.value.map((c) => ({ ...c, providerName: list[i].name })))
    else errors.push(r.reason instanceof Error ? r.reason.message : String(r.reason))
  })
  // Every provider failing is an error worth showing; one failing is not.
  if (results.length === 0 && errors.length === list.length) throw new ProviderError(errors.join('; '), 502)

  results.sort((a, b) => b.score - a.score)
  const top = results.slice(0, 20)
  searches.set(key, { at: Date.now(), results: top })
  return top
}

async function exists(path: string): Promise<boolean> {
  return access(path).then(() => true, () => false)
}

function extensionFor(text: string): string {
  if (/^﻿?WEBVTT/.test(text)) return 'vtt'
  if (/^\s*\[Script Info\]/im.test(text)) return 'ass'
  return 'srt'
}

export async function fetchSubtitle(mediaId: number, providerId: string, candidateId: string, lang?: string): Promise<SubtitleTrack & { remaining?: number }> {
  const row = selectMedia.get(mediaId) as MediaRow | undefined
  if (!row) throw new ProviderError('Unknown media', 404)
  const provider = providers().find((p) => p.id === providerId)
  if (!provider) throw new ProviderError('Unknown subtitle provider', 400)

  // The candidate comes from a recent search; if that has expired, run it again.
  const language = lang ?? config.subtitles.languages[0] ?? 'en'
  let candidate = searches.get(`${mediaId}:${language}`)?.results.find((c) => c.provider === providerId && c.id === candidateId)
  if (!candidate) candidate = (await findSubtitles(mediaId, language)).find((c) => c.provider === providerId && c.id === candidateId)
  if (!candidate) throw new ProviderError('That subtitle is no longer offered', 410)

  const { text, remaining } = await provider.download(candidate)
  const body = text.replace(/^﻿/, '')
  if (!/-->/.test(body) && !/\[Events\]/i.test(body)) throw new ProviderError('The download was not a subtitle file')

  // Saved beside the video under the sidecar naming the scanner understands:
  // "<video>.<lang>.srt", ".hi" marking hearing-impaired, a counter if taken.
  const { name: stem } = parse(row.path)
  const dir = dirname(row.path)
  const ext = extensionFor(body)
  const tag = `${candidate.lang}${candidate.hearingImpaired ? '.hi' : ''}`
  let target = join(dir, `${stem}.${tag}.${ext}`)
  for (let n = 2; await exists(target); n++) target = join(dir, `${stem}.${tag}.${n}.${ext}`)
  await writeFile(target, body, 'utf8')

  const id = indexSidecar(row.id, row.path, target)
  const track = subtitlesFor(row.id).find((t) => t.id === id)
  if (!track) throw new ProviderError('Saved the file but could not index it')
  return { ...track, remaining }
}
