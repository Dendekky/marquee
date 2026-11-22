import { db } from '../db.ts'
import { pickNextEpisode, progressMapFor, episodeTitle } from './continue.ts'
import { finishedIds, partialProgress, watchlistIds } from './marks.ts'
import { seasonMeta } from '../meta/seasons.ts'
import { probe } from '../scan/probe.ts'
import { languageName } from '../scan/subtitles.ts'
import { cleanFolderName } from '../scan/parse.ts'
import { describeQuality, parseCaps, plan, type Capabilities } from '../stream/compat.ts'
import type {
  CatalogRequest,
  MediaType,
  Meta,
  MetaPreview,
  Source,
  Stream,
  StreamOptions,
  SubtitleTrack,
  Video,
  AudioTrack,
} from './types.ts'

export const SOURCE_ID = 'local'

/**
 * Id scheme. Ids address *works*, not files -- a work may be backed by several
 * files (a 1080p rip and a 360p re-encode of the same episode). Resolving a
 * work to its files is the job of streams().
 *
 *   local:movie:<title_key>
 *   local:series:<series title>
 *   local:episode:<episode key>
 *   local:collection:<folder>
 */
export const ids = {
  movie: (key: string) => `${SOURCE_ID}:movie:${encodeURIComponent(key)}`,
  series: (title: string) => `${SOURCE_ID}:series:${encodeURIComponent(title)}`,
  episode: (key: string) => `${SOURCE_ID}:episode:${encodeURIComponent(key)}`,
  collection: (folder: string) => `${SOURCE_ID}:collection:${encodeURIComponent(folder)}`,

  parse(id: string): { kind: string; value: string } | null {
    const m = id.match(/^local:(movie|series|episode|collection):(.+)$/)
    return m ? { kind: m[1], value: decodeURIComponent(m[2]) } : null
  },
}

interface MediaRow {
  id: number
  path: string
  audio_streams?: string | null
  chapters?: string | null
  bit_depth?: number | null
  hdr?: number | null
  title: string
  year: number | null
  series_title: string | null
  season: number | null
  episode: number | null
  title_key: string
  folder: string | null
  size: number
  container: string | null
  duration: number | null
  width: number | null
  height: number | null
  video_codec: string | null
  audio_codec: string | null
  probed: number
}

const COLS = `id, path, title, year, series_title, season, episode, title_key, folder,
              size, container, duration, width, height, video_codec, audio_codec, probed, audio_streams, chapters, bit_depth, hdr`

function rows(sql: string, ...params: unknown[]): MediaRow[] {
  return db.prepare(sql).all(...(params as never[])) as unknown as MediaRow[]
}

/** Rough resolution tier. Ranking within a tier is done on bitrate. */
function tier(row: MediaRow): number {
  const h = row.height ?? 0
  if (h >= 2000) return 4 // 4K
  if (h >= 1000) return 3 // 1080p
  if (h >= 700) return 2 // 720p
  if (h > 0) return 1 // SD
  return 0 // unknown
}

/** Bits per second, the honest quality signal. Zero when duration is unknown. */
function bitrate(row: MediaRow): number {
  return row.duration && row.duration > 0 ? (row.size * 8) / row.duration : 0
}

/**
 * Best file first.
 *
 * Resolution tier leads, but only as a tier: comparing raw height would rank a
 * 1080p 800MB re-encode above a 720p BluRay remux, when the remux is visibly
 * better. Within a tier, bitrate decides -- it reflects how much detail
 * actually survived encoding, which neither resolution nor file size alone does.
 *
 * Size is the last resort, for files whose duration never probed.
 */
function byQuality(a: MediaRow, b: MediaRow): number {
  return tier(b) - tier(a) || bitrate(b) - bitrate(a) || b.size - a.size
}

/** The title portion of a title_key, with any ":year" suffix removed. */
function keyBase(key: string): string {
  const colon = key.lastIndexOf(':')
  return colon === -1 ? key : key.slice(0, colon)
}

/**
 * Collapse files into works.
 *
 * Beyond exact key matches, this reconciles entries whose year could not be
 * parsed: "Apocalypse.Now.Redux.DVDRIP.mp4" and "Apocalypse Now Redux (1979)"
 * produce different keys but are one film. A year-less group is folded into a
 * year-bearing one only when exactly one candidate exists, so genuine remakes
 * sharing a title stay apart.
 */
function groupMovies(all: MediaRow[]): Map<string, MediaRow[]> {
  const exact = new Map<string, MediaRow[]>()
  for (const row of all) {
    const list = exact.get(row.title_key)
    if (list) list.push(row)
    else exact.set(row.title_key, [row])
  }

  const byBase = new Map<string, string[]>()
  for (const key of exact.keys()) {
    const base = keyBase(key)
    const list = byBase.get(base)
    if (list) list.push(key)
    else byBase.set(base, [key])
  }

  for (const [base, keys] of byBase) {
    if (keys.length < 2) continue
    const dated = keys.filter((k) => k !== base)
    if (dated.length !== 1 || !keys.includes(base)) continue

    // Exactly one dated variant and one undated: fold the undated into it.
    const target = exact.get(dated[0])!
    target.push(...exact.get(base)!)
    exact.delete(base)
  }

  return exact
}

interface MetadataRow {
  key: string
  tmdb_id: number | null
  name: string | null
  year: number | null
  overview: string | null
  poster: string | null
  backdrop: string | null
  rating: number | null
  genres: string | null
  votes?: number | null
  certification?: string | null
  tagline?: string | null
  cast?: string | null
  crew?: string | null
}

const META_COLS = 'key, tmdb_id, name, year, overview, poster, backdrop, rating, genres'
const DETAIL_COLS = `${META_COLS}, votes, certification, tagline, "cast", crew, similar`

/** All metadata in one query, to avoid a lookup per card. */
function metadataMap(): Map<string, MetadataRow> {
  const all = db
    .prepare(`SELECT ${META_COLS} FROM metadata WHERE miss = 0`)
    .all() as unknown as MetadataRow[]
  return new Map(all.map((m) => [m.key, m]))
}

const oneMetadata = db.prepare(`SELECT ${DETAIL_COLS} FROM metadata WHERE key = ? AND miss = 0`)

/** The detail-page facts of a metadata row, JSON columns decoded. */
function detailsOf(md?: MetadataRow): Pick<Meta, 'rating' | 'votes' | 'certification' | 'tagline' | 'cast' | 'crew'> {
  if (!md) return {}
  const json = <T>(s: string | null | undefined): T | undefined => {
    if (!s) return undefined
    try { return JSON.parse(s) as T } catch { return undefined }
  }
  const cast = json<Meta['cast']>(md.cast)
  const crew = json<string[]>(md.crew)
  return {
    rating: md.rating ?? undefined,
    votes: md.votes ?? undefined,
    certification: md.certification ?? undefined,
    tagline: md.tagline ?? undefined,
    cast: cast?.length ? cast : undefined,
    crew: crew?.length ? crew : undefined,
  }
}

interface Marks {
  finished: Set<number>
  partial: Map<number, number>
  list: Set<string>
  added: Map<string, number>
}

/** Arrival time of every movie work: scan time, or mtime for the initial import (see recent.ts). */
const ARRIVED = `CASE
  WHEN m.added_at < (SELECT MIN(added_at) FROM media) + 3600000
    THEN CASE WHEN m.mtime > 0 AND m.mtime < m.added_at THEN m.mtime ELSE m.added_at END
  ELSE m.added_at END`
const selectArrivals = db.prepare(`SELECT m.title_key AS key, MAX(${ARRIVED}) AS added FROM media m WHERE m.kind = 'movie' AND m.missing = 0 GROUP BY m.title_key`)
function arrivalByKey(): Map<string, number> {
  return new Map((selectArrivals.all() as unknown as { key: string; added: number }[]).map((r) => [r.key, r.added]))
}

function moviePreview(group: MediaRow[], meta?: MetadataRow, marks?: Marks): MetaPreview {
  const best = [...group].sort(byQuality)[0]
  const versions = group.length > 1 ? `${group.length} versions` : undefined
  const id = ids.movie(best.title_key)

  return {
    id,
    type: 'movie',
    // A real poster when one was matched; otherwise a still from the file.
    poster: meta?.poster ?? `/api/thumb/${best.id}`,
    name: meta?.name ?? best.title,
    year: meta?.year ?? group.find((r) => r.year)?.year ?? undefined,
    description: versions,
    rating: meta?.rating ?? undefined,
    genres: meta?.genres ? meta.genres.split(', ') : undefined,
    ...(marks
      ? {
          added: marks.added.get(best.title_key),
          watched: group.some((r) => marks.finished.has(r.id)),
          progress: group.map((r) => marks.partial.get(r.id)).find((p) => p !== undefined),
          inList: marks.list.has(id),
        }
      : {}),
  }
}

// Regular tracks before forced ones, English first among them, then by name.
const selectSubtitles = db.prepare(
  `SELECT id, lang, label, forced, offset_ms, rate FROM subtitle
   WHERE media_id = ?
   ORDER BY forced, CASE WHEN lang = 'en' THEN 0 ELSE 1 END, label, id`,
)

export function subtitlesFor(mediaId: number): SubtitleTrack[] {
  const found = selectSubtitles.all(mediaId) as unknown as {
    id: number
    lang: string | null
    label: string
    forced: number
    offset_ms: number
    rate: number
  }[]

  // Two files can still legitimately describe themselves identically; a
  // numbered suffix keeps every menu entry distinguishable.
  const seen = new Map<string, number>()

  return found.map((s) => {
    const n = (seen.get(s.label) ?? 0) + 1
    seen.set(s.label, n)
    return {
      id: s.id,
      label: n > 1 ? `${s.label} (${n})` : s.label,
      lang: s.lang ?? undefined,
      // The correction is part of the URL so that a changed sync setting is a
      // new resource to the browser cache rather than a stale hit.
      url: `/api/subtitle/${s.id}?s=${s.offset_ms}_${s.rate}`,
      forced: Boolean(s.forced),
      offset: s.offset_ms / 1000,
      rate: s.rate,
    }
  })
}

// ---- "More like this" and people, resolved against what the library holds

const selectByTmdb = db.prepare(
  `SELECT md.key, md.kind, md.tmdb_id, md.name, md.year, md.poster, md.rating, md.genres FROM metadata md WHERE md.miss = 0 AND md.tmdb_id IS NOT NULL`,
)
const movieKeyPresent = db.prepare(`SELECT 1 FROM media WHERE kind = 'movie' AND missing = 0 AND title_key = ? LIMIT 1`)
const seriesNamePresent = db.prepare(`
  SELECT 1 FROM media m LEFT JOIN metadata md ON md.key = 'series:' || m.series_title AND md.miss = 0
  WHERE m.kind = 'episode' AND m.missing = 0 AND COALESCE(md.name, m.series_title) = ? LIMIT 1`)

interface MetaLite { key: string; kind: string; tmdb_id: number; name: string | null; year: number | null; poster: string | null; rating: number | null; genres: string | null }

/** A catalog card for a metadata row, if the library actually holds that title. */
function previewFor(md: MetaLite): MetaPreview | null {
  if (md.kind === 'movie') {
    if (!movieKeyPresent.get(md.key)) return null
    return { id: ids.movie(md.key), type: 'movie', name: md.name ?? md.key, year: md.year ?? undefined, poster: md.poster ?? undefined, rating: md.rating ?? undefined, genres: md.genres ? md.genres.split(', ') : undefined }
  }
  const name = md.name ?? md.key.replace(/^series:/, '')
  if (!seriesNamePresent.get(name)) return null
  return { id: ids.series(name), type: 'series', name, year: md.year ?? undefined, poster: md.poster ?? undefined, rating: md.rating ?? undefined, genres: md.genres ? md.genres.split(', ') : undefined }
}

/** Library titles among a list of TMDb ids, in the given order. */
function similarInLibrary(json: string | null | undefined, exceptKey: string): MetaPreview[] {
  if (!json) return []
  let wanted: number[]
  try { wanted = JSON.parse(json) as number[] } catch { return [] }
  if (wanted.length === 0) return []
  const byId = new Map<number, MetaLite[]>()
  for (const md of selectByTmdb.all() as unknown as MetaLite[]) {
    if (md.key === exceptKey) continue
    const list = byId.get(md.tmdb_id) ?? []
    list.push(md)
    byId.set(md.tmdb_id, list)
  }
  const out: MetaPreview[] = []
  const seen = new Set<string>()
  for (const id of wanted) {
    for (const md of byId.get(id) ?? []) {
      const p = previewFor(md)
      if (p && !seen.has(p.id)) { seen.add(p.id); out.push(p) }
    }
  }
  return out
}

const selectWithPerson = db.prepare(
  `SELECT key, kind, tmdb_id, name, year, poster, rating, genres, "cast", crew FROM metadata
   WHERE miss = 0 AND ("cast" LIKE ? OR crew LIKE ?)`,
)

/** Everything in the library a person appears in, with the role they had here. */
export function titlesWithPerson(name: string): { person: { name: string; profile?: string }; titles: (MetaPreview & { role?: string })[] } {
  const needle = `%${JSON.stringify(name).slice(1, -1)}%`
  const rows = selectWithPerson.all(needle, needle) as unknown as (MetaLite & { cast: string | null; crew: string | null })[]
  let profile: string | undefined
  const titles: (MetaPreview & { role?: string })[] = []
  for (const md of rows) {
    let role: string | undefined
    try {
      const cast = JSON.parse(md.cast ?? '[]') as { name: string; character?: string; profile?: string }[]
      const hit = cast.find((c) => c.name === name)
      if (hit) { role = hit.character; profile = profile ?? hit.profile }
      const crew = JSON.parse(md.crew ?? '[]') as string[]
      if (!hit && crew.includes(name)) role = md.kind === 'movie' ? 'Director' : 'Creator'
      if (!hit && !crew.includes(name)) continue
    } catch { continue }
    const p = previewFor(md)
    if (p) titles.push({ ...p, role })
  }
  titles.sort((a, b) => (b.year ?? 0) - (a.year ?? 0))
  return { person: { name, profile }, titles }
}

const selectPeopleJson = db.prepare(`SELECT kind, "cast", crew FROM metadata WHERE miss = 0 AND ("cast" LIKE ? OR crew LIKE ?)`)

/** People whose name contains the query, with how many library titles each is in and a headshot. */
export function peopleMatching(q: string): { name: string; profile?: string; count: number }[] {
  const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const needle = fold(q)
  const like = `%${q}%`
  // A name matches at the start of any of its words: "hell" finds Hellboy's
  // cast list by surname, not every Michelle.
  const matches = (name: string) => fold(name).split(/[\s-]+/).some((w) => w.startsWith(needle)) || fold(name).startsWith(needle)
  const found = new Map<string, { name: string; profile?: string; count: number }>()
  for (const md of selectPeopleJson.all(like, like) as unknown as { kind: string; cast: string | null; crew: string | null }[]) {
    try {
      for (const c of JSON.parse(md.cast ?? '[]') as { name: string; profile?: string }[]) {
        if (!matches(c.name)) continue
        const e = found.get(c.name) ?? { name: c.name, profile: c.profile, count: 0 }
        e.count++; e.profile = e.profile ?? c.profile; found.set(c.name, e)
      }
      for (const name of JSON.parse(md.crew ?? '[]') as string[]) {
        if (!matches(name)) continue
        const e = found.get(name) ?? { name, count: 0 }
        e.count++; found.set(name, e)
      }
    } catch {}
  }
  return [...found.values()].sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)).slice(0, 24)
}

const selectSeasonEpisodes = db.prepare(`SELECT series_key, season, episodes FROM season_meta WHERE episodes LIKE ?`)
const selectSeriesName = db.prepare(`SELECT name FROM metadata WHERE key = ? AND miss = 0`)
const selectEpisodeRow = db.prepare(`SELECT title_key, title, series_title FROM media WHERE kind = 'episode' AND missing = 0 AND series_title = ? AND season = ? AND episode = ?`)
const selectEpisodesByTitle = db.prepare(`
  SELECT m.title_key, m.title, m.series_title, m.season, m.episode, COALESCE(md.name, m.series_title) AS show, md.poster
  FROM media m LEFT JOIN metadata md ON md.key = 'series:' || m.series_title AND md.miss = 0
  WHERE m.kind = 'episode' AND m.missing = 0 AND m.title LIKE ? LIMIT 30`)

/** Episodes whose title (from TMDb, or the file) contains the query. */
export function episodesMatching(q: string): { id: string; seriesId: string; show: string; season: number; episode: number; title: string; still?: string; poster?: string }[] {
  const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const needle = fold(q)
  const out: { id: string; seriesId: string; show: string; season: number; episode: number; title: string; still?: string; poster?: string }[] = []
  const seen = new Set<string>()
  for (const r of selectSeasonEpisodes.all(`%${q}%`) as unknown as { series_key: string; season: number; episodes: string }[]) {
    const seriesTitle = r.series_key.replace(/^series:/, '')
    const show = (selectSeriesName.get(r.series_key) as { name: string | null } | undefined)?.name ?? seriesTitle
    let eps: { episode: number; name?: string; still?: string }[] = []
    try { eps = JSON.parse(r.episodes) } catch {}
    for (const e of eps) {
      if (!e.name || !fold(e.name).includes(needle)) continue
      const row = selectEpisodeRow.get(seriesTitle, r.season, e.episode) as { title_key: string } | undefined
      if (!row || seen.has(row.title_key)) continue
      seen.add(row.title_key)
      out.push({ id: ids.episode(row.title_key), seriesId: ids.series(show), show, season: r.season, episode: e.episode, title: e.name, still: e.still })
    }
  }
  for (const r of selectEpisodesByTitle.all(`%${q}%`) as unknown as { title_key: string; title: string; series_title: string; season: number; episode: number; show: string; poster: string | null }[]) {
    if (seen.has(r.title_key) || !fold(r.title).includes(needle) || /^(\d{3,4}p|episode \d+)/i.test(r.title)) continue
    seen.add(r.title_key)
    out.push({ id: ids.episode(r.title_key), seriesId: ids.series(r.show), show: r.show, season: r.season, episode: r.episode, title: r.title, poster: r.poster ?? undefined })
  }
  return out.slice(0, 30)
}

/** Human label for an audio track: "Japanese · AAC 2.0", "English · Commentary · AC3 5.1". */
export function audioLabel(t: { lang?: string; title?: string; codec: string; channels?: number }): string {
  const layout = t.channels === 1 ? 'mono' : t.channels === 2 ? '2.0' : t.channels === 6 ? '5.1' : t.channels === 8 ? '7.1' : t.channels ? `${t.channels}ch` : ''
  const parts = [languageName(t.lang) ?? (t.lang ? t.lang.toUpperCase() : undefined) ?? 'Unknown']
  if (t.title && !parts[0].toLowerCase().startsWith(t.title.toLowerCase()) && !t.title.toLowerCase().startsWith(parts[0].toLowerCase())) parts.push(t.title)
  parts.push(`${t.codec.toUpperCase()}${layout ? ' ' + layout : ''}`)
  return parts.join(' · ')
}

function audioTracks(row: MediaRow): AudioTrack[] {
  if (!row.audio_streams) return []
  try {
    const list = JSON.parse(row.audio_streams) as { ix: number; codec: string; channels?: number; lang?: string; title?: string; default: boolean }[]
    return list.map((t) => ({ ix: t.ix, label: audioLabel(t), lang: t.lang, codec: t.codec, channels: t.channels, default: t.default }))
  } catch {
    return []
  }
}

const saveAudioStreams = db.prepare('UPDATE media SET audio_streams = ?, chapters = ?, bit_depth = ?, hdr = ? WHERE id = ?')

/**
 * Files indexed before audio tracks and chapters were recorded have none yet;
 * probe them the first time their streams are requested and remember the answer.
 */
async function ensureAudioStreams(row: MediaRow): Promise<void> {
  if ((row.audio_streams != null && row.chapters != null && row.bit_depth != null) || !row.probed) return
  const result = await probe(row.path)
  const audio = JSON.stringify(result?.audio ?? [])
  const chapters = JSON.stringify(result?.chapters ?? [])
  const depth = result?.bitDepth ?? 8
  const hdr = result?.hdr ? 1 : 0
  saveAudioStreams.run(audio, chapters, depth, hdr, row.id)
  row.audio_streams = audio
  row.chapters = chapters
  row.bit_depth = depth
  row.hdr = hdr
}

function chaptersOf(row: MediaRow): Stream['chapters'] {
  if (!row.chapters) return undefined
  try {
    const list = JSON.parse(row.chapters) as { start: number; end: number; title?: string }[]
    // Muxers that have no names to give write the start time as the title.
    const named = list.map((c, i) => ({ ...c, title: !c.title || /^\d{1,2}:\d{2}(:\d{2})?([.,]\d+)?$/.test(c.title) ? `Chapter ${i + 1}` : c.title }))
    return named.length > 1 ? named : undefined
  } catch {
    return undefined
  }
}

function toStream(row: MediaRow, caps: Capabilities, rawCaps?: string): Stream {
  const p = plan(row, caps)
  const quality = describeQuality(row)
  const prefix =
    p.mode === 'direct' ? 'Direct Play'
    : p.mode === 'remux' ? 'Remux'
    : p.video === 'copy' ? 'Transcode (audio)'
    : 'Transcode'

  // The client's capabilities travel with the URL so the transcode route
  // reaches the same per-stream decision this label was made from.
  const capsQuery = rawCaps ? `?caps=${encodeURIComponent(rawCaps)}` : ''
  const audio = audioTracks(row)

  return {
    sourceId: SOURCE_ID,
    title: quality ? `${quality} · ${prefix}` : prefix,
    url: p.mode === 'direct' ? `/api/stream/${row.id}` : `/api/transcode/${row.id}${capsQuery}`,
    audio: audio.length > 1 ? audio : undefined,
    trackUrl: audio.length > 1 ? `/api/transcode/${row.id}${capsQuery || '?'}` : undefined,
    chapters: chaptersOf(row),
    priority: 100 + (row.height ?? 0) / 100,
    seekable: p.mode === 'direct',
    subtitles: subtitlesFor(row.id),
    duration: row.duration ?? undefined,
    mediaId: row.id,
  }
}

/**
 * How to play one file of a locked library. Addressed by file, not by work:
 * private files are never grouped, and never reachable through streams().
 */
export async function privateStream(id: number, rawCaps?: string): Promise<Stream | null> {
  const [row] = rows(`SELECT ${COLS} FROM media WHERE id = ? AND kind = 'private' AND missing = 0`, id)
  if (!row) return null
  await ensureAudioStreams(row)
  return toStream(row, parseCaps(rawCaps), rawCaps)
}

export const localSource: Source = {
  id: SOURCE_ID,
  name: 'Local Library',
  types: ['movie', 'series', 'collection'],

  async catalog(req: CatalogRequest): Promise<MetaPreview[]> {
    const limit = req.limit ?? 500
    const offset = req.offset ?? 0
    const like = req.search ? `%${req.search}%` : null

    if (req.type === 'series') {
      // Grouping on the TMDb name rather than the folder-derived one is what
      // collapses "Boku No Hero Academia" and "My Hero Academia" into a single
      // show: both resolve to the same title upstream. Without a match the
      // parsed name is used, so this degrades to the old behaviour offline.
      const series = db
        .prepare(
          `SELECT COALESCE(md.name, m.series_title) AS display,
                  COUNT(DISTINCT m.title_key) AS episodes,
                  MAX(md.poster)   AS poster,
                  MAX(md.overview) AS overview,
                  MAX(md.year)     AS year,
                  MAX(md.rating)   AS rating,
                  MAX(md.genres)   AS genres,
                  MIN(m.id)        AS first_id,
                  MAX(${ARRIVED})  AS added,
                  COUNT(DISTINCT CASE WHEN p.watched = 1 OR (m.duration > 0 AND p.position >= m.duration * 0.9) THEN m.title_key END) AS finished
           FROM media m
           LEFT JOIN metadata md ON md.key = 'series:' || m.series_title AND md.miss = 0
           LEFT JOIN progress p ON p.media_id = m.id
           WHERE m.kind = 'episode' AND m.missing = 0 AND m.series_title IS NOT NULL
             AND (? IS NULL OR COALESCE(md.name, m.series_title) LIKE ?)
           GROUP BY display COLLATE NOCASE
           ORDER BY display COLLATE NOCASE
           LIMIT ? OFFSET ?`,
        )
        .all(like, like, limit, offset) as unknown as {
        display: string
        episodes: number
        poster: string | null
        overview: string | null
        year: number | null
        rating: number | null
        genres: string | null
        first_id: number
        added: number | null
        finished: number
      }[]

      const list = new Set(watchlistIds())
      return series.map((s) => {
        const id = ids.series(s.display)
        const unwatched = Math.max(0, s.episodes - s.finished)
        return {
          id,
          type: 'series' as const,
          name: s.display,
          year: s.year ?? undefined,
          poster: s.poster ?? `/api/thumb/${s.first_id}`,
          description: unwatched && unwatched < s.episodes ? `${unwatched} of ${s.episodes} unwatched` : `${s.episodes} episode${s.episodes === 1 ? '' : 's'}`,
          rating: s.rating ?? undefined,
          genres: s.genres ? s.genres.split(', ') : undefined,
          added: s.added ?? undefined,
          watched: s.episodes > 0 && unwatched === 0,
          unwatched,
          inList: list.has(id),
        }
      })
    }

    // Movies, with box-set folders promoted to collections.
    const all = rows(
      `SELECT ${COLS} FROM media
       WHERE kind = 'movie' AND missing = 0 AND (? IS NULL OR title LIKE ?)`,
      like,
      like,
    )

    const groups = groupMovies(all)
    const meta = metadataMap()
    const marks = { finished: finishedIds(), partial: partialProgress(), list: new Set(watchlistIds()), added: arrivalByKey() }

    // A folder holding more than one distinct film is a box set. Folders are
    // keyed by their cleaned display name, so a franchise split across several
    // directories ("Friday.The.13th.1-4", "Friday.The.13th.Collection")
    // presents as one collection rather than two identically-named ones.
    const folderWorks = new Map<string, Set<string>>()
    for (const [key, group] of groups) {
      const folder = group[0].folder
      if (!folder) continue
      const name = cleanFolderName(folder)
      const set = folderWorks.get(name) ?? new Set<string>()
      set.add(key)
      folderWorks.set(name, set)
    }

    const previews: MetaPreview[] = []
    const consumed = new Set<string>()

    for (const [name, keys] of folderWorks) {
      if (keys.size < 2) continue
      for (const key of keys) consumed.add(key)

      const members = [...keys].flatMap((k) => groups.get(k) ?? [])
      const best = [...members].sort(byQuality)[0]
      previews.push({
        id: ids.collection(name),
        type: 'collection',
        name,
        poster: `/api/thumb/${best.id}`,
        description: `${keys.size} films`,
      })
    }

    for (const [key, group] of groups) {
      if (consumed.has(key)) continue
      previews.push(moviePreview(group, meta.get(key), marks))
    }

    return previews
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(offset, offset + limit)
  },

  async meta(type: MediaType, id: string): Promise<Meta | null> {
    const parsed = ids.parse(id)
    if (!parsed) return null

    if (parsed.kind === 'movie') {
      const group = rows(
        `SELECT ${COLS} FROM media WHERE title_key = ? AND kind = 'movie' AND missing = 0`,
        parsed.value,
      )
      if (group.length === 0) return null
      const best = [...group].sort(byQuality)[0]
      const md = oneMetadata.get(parsed.value) as unknown as MetadataRow | undefined

      return {
        ...moviePreview(group, md, { finished: finishedIds(), partial: partialProgress(), list: new Set(watchlistIds()), added: arrivalByKey() }),
        similar: similarInLibrary((md as (MetadataRow & { similar?: string | null }) | undefined)?.similar, parsed.value),
        runtime: best.duration ?? undefined,
        description: md?.overview ?? undefined,
        background: md?.backdrop ?? undefined,
        genres: md?.genres ? md.genres.split(', ') : undefined,
        ...detailsOf(md),
      }
    }

    if (parsed.kind === 'collection') {
      // The id is a display name, which no SQL predicate can reproduce, so the
      // folders are resolved in code and then queried by exact match.
      const folders = (
        db
          .prepare(
            `SELECT DISTINCT folder FROM media
             WHERE kind = 'movie' AND missing = 0 AND folder IS NOT NULL`,
          )
          .all() as unknown as { folder: string }[]
      )
        .map((r) => r.folder)
        .filter((f) => cleanFolderName(f) === parsed.value)

      if (folders.length === 0) return null

      const placeholders = folders.map(() => '?').join(',')
      const members = rows(
        `SELECT ${COLS} FROM media
         WHERE folder IN (${placeholders}) AND kind = 'movie' AND missing = 0`,
        ...folders,
      )
      if (members.length === 0) return null

      const grouped = groupMovies(members)
      const collectionMeta = metadataMap()
      const items = [...grouped.values()]
        .map((g) => moviePreview(g, collectionMeta.get(g[0].title_key)))
        .sort((a, b) => (a.year ?? 0) - (b.year ?? 0) || a.name.localeCompare(b.name))

      return {
        id,
        type: 'collection',
        name: parsed.value,
        description: `${items.length} films`,
        poster: items[0]?.poster,
        items,
      }
    }

    if (parsed.kind === 'series') {
      // The id is a display name, which may cover several parsed series titles
      // once TMDb has reconciled them ("Boku No Hero Academia" and
      // "My Hero Academia" are one show), so episodes come from all of them.
      const episodes = rows(
        `SELECT ${COLS} FROM media m
         WHERE m.kind = 'episode' AND m.missing = 0
           AND COALESCE(
                 (SELECT md.name FROM metadata md
                   WHERE md.key = 'series:' || m.series_title AND md.miss = 0),
                 m.series_title
               ) = ?
         ORDER BY season, episode`,
        parsed.value,
      )
      if (episodes.length === 0) return null

      const seriesMeta = db
        .prepare(
          `SELECT md.overview, md.poster, md.backdrop, md.year, md.genres, md.rating, md.votes, md.certification, md.tagline, md."cast", md.crew
           FROM metadata md WHERE md.miss = 0 AND md.name = ? AND md.kind = 'tv' LIMIT 1`,
        )
        .get(parsed.value) as unknown as MetadataRow | undefined

      // One entry per episode, however many files back it.
      const seen = new Map<string, MediaRow>()
      for (const row of episodes) {
        const existing = seen.get(row.title_key)
        if (!existing || byQuality(row, existing) < 0) seen.set(row.title_key, row)
      }

      const seriesRows = [...seen.values()]
      const progress = new Map<number, { position: number; watched: number; updated_at: number }>()
      for (const title of new Set(seriesRows.map((r) => r.series_title).filter((t): t is string => !!t))) {
        for (const [k, v] of progressMapFor(title)) progress.set(k, v)
      }
      const pick = pickNextEpisode(
        seriesRows.map((r) => ({ id: r.id, season: r.season, episode: r.episode, duration: r.duration, title: r.title, title_key: r.title_key })),
        progress,
      )

      const videos: Video[] = [...seen.values()]
        .sort((a, b) => (a.season ?? 0) - (b.season ?? 0) || (a.episode ?? 0) - (b.episode ?? 0))
        .map((r) => {
          const p = progress.get(r.id)
          const done = !!p && (p.watched === 1 || (!!r.duration && r.duration > 0 && p.position >= r.duration * 0.9))
          return {
            id: ids.episode(r.title_key),
            title: episodeTitle(r.title, r.episode),
            season: r.season ?? 0,
            episode: r.episode ?? 0,
            watched: done,
            progress: !done && p && p.position > 30 && r.duration ? Math.min(1, p.position / r.duration) : undefined,
          }
        })

      // Season and episode detail from TMDb, fetched once per season on first visit.
      const seriesKey = seriesRows.map((r) => `series:${r.series_title}`).find((k) => k) ?? `series:${parsed.value}`
      const tmdbRow = db.prepare('SELECT tmdb_id, similar FROM metadata WHERE key = ? AND miss = 0').get(seriesKey) as { tmdb_id: number | null; similar: string | null } | undefined
      const seasonNumbers = [...new Set(videos.map((v) => v.season))]
      const seasonDetails = await Promise.all(seasonNumbers.map((n) => seasonMeta(seriesKey, tmdbRow?.tmdb_id, n)))
      for (const v of videos) {
        const sd = seasonDetails.find((s) => s.season === v.season)
        const ep = sd?.episodes.find((e) => e.episode === v.episode)
        if (!ep) continue
        if (ep.name && /^Episode \d+$/.test(v.title)) v.title = ep.name
        else if (ep.name && !v.title) v.title = ep.name
        v.overview = ep.overview
        v.still = ep.still
        v.airDate = ep.airDate
      }
      const seasons = seasonDetails.map((s) => ({ season: s.season, name: s.name, poster: s.poster, overview: s.overview }))

      return {
        id,
        type: 'series',
        name: parsed.value,
        seasons,
        similar: similarInLibrary(tmdbRow?.similar, seriesKey),
        watched: videos.length > 0 && videos.every((v) => v.watched),
        unwatched: videos.filter((v) => !v.watched).length,
        inList: watchlistIds().includes(id),
        nextUp: pick
          ? { id: ids.episode(pick.row.title_key), season: pick.row.season ?? 0, episode: pick.row.episode ?? 0, title: episodeTitle(pick.row.title, pick.row.episode), position: pick.position, reason: pick.reason }
          : undefined,
        description: seriesMeta?.overview ?? `${videos.length} episodes`,
        poster: seriesMeta?.poster ?? `/api/thumb/${[...seen.values()][0].id}`,
        background: seriesMeta?.backdrop ?? undefined,
        year: seriesMeta?.year ?? undefined,
        genres: seriesMeta?.genres ? seriesMeta.genres.split(', ') : undefined,
        ...detailsOf(seriesMeta as MetadataRow | undefined),
        videos,
      }
    }

    return null
  },

  async streams(_type: MediaType, id: string, options: StreamOptions = {}): Promise<Stream[]> {
    const parsed = ids.parse(id)
    if (!parsed || parsed.kind === 'collection' || parsed.kind === 'series') return []

    const found = rows(
      `SELECT ${COLS} FROM media WHERE title_key = ? AND missing = 0 AND kind IN ('movie', 'episode')`,
      parsed.value,
    )
    const caps = parseCaps(options.caps)
    await Promise.all(found.map(ensureAudioStreams))
    return found.sort(byQuality).map((row) => toStream(row, caps, options.caps))
  },
}
