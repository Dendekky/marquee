import { db } from '../db.ts'
import { config } from '../config.ts'
import { catalog, meta, streams } from '../sources/registry.ts'
import { continueWatching } from '../sources/continue.ts'
import { recentArrivals } from '../sources/recent.ts'
import { decideMode } from '../stream/compat.ts'
import { mimeFor } from '../stream/direct.ts'
import type { MetaPreview, Stream } from '../sources/types.ts'

/**
 * The ContentDirectory tree, expressed as DIDL-Lite.
 *
 * A TV browses this like a folder hierarchy. Every node has a string ObjectID
 * and a parentID, and the TV asks either for a node's own description
 * (BrowseMetadata) or for a page of its children (BrowseDirectChildren).
 *
 *   0                      root
 *   continue               Continue Watching
 *   movies                 one item per film work
 *   collections / c:<id>   box sets, each opening to its films
 *   series / s:<id>        shows; multi-season shows open to s:<id>/<n>
 *   i:<parent>|<type>|<id> a playable item, parent kept so BrowseMetadata
 *                          can place it
 */

export interface BrowseResult {
  didl: string
  returned: number
  total: number
}

export function xml(value: unknown): string {
  return String(value ?? '').replace(/[<>&"']/g, (c) => (
    { '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&apos;' } as Record<string, string>
  )[c])
}

const DIDL_NS =
  'xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
  'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
  'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/" ' +
  'xmlns:dlna="urn:schemas-dlna-org:metadata-1-0/"'

const wrap = (inner: string) => `<DIDL-Lite ${DIDL_NS}>${inner}</DIDL-Lite>`

const TOP: { id: string; title: string }[] = [
  { id: 'continue', title: 'Continue Watching' },
  { id: 'recent', title: 'New Arrivals' },
  { id: 'movies', title: 'Movies' },
  { id: 'series', title: 'TV Shows' },
  { id: 'collections', title: 'Collections' },
]

const pad = (n: number) => String(n).padStart(2, '0')

/** Typographic separators become plain hyphens: TV fonts are not guaranteed to have them. */
const plain = (s: string) => s.replace(/\s*[·—–]\s*/g, ' - ')

/** DLNA duration form: hours unpadded, then MM:SS.mmm. */
function hms(seconds?: number | null): string | undefined {
  if (!seconds || seconds <= 0) return undefined
  const s = Math.floor(seconds)
  return `${Math.floor(s / 3600)}:${pad(Math.floor((s % 3600) / 60))}:${pad(s % 60)}.000`
}

const abs = (url: string, base: string) => (/^https?:\/\//i.test(url) ? url : base + url)

function albumArt(url: string | undefined, base: string): string {
  return url ? `<upnp:albumArtURI dlna:profileID="JPEG_TN">${xml(abs(url, base))}</upnp:albumArtURI>` : ''
}

function container(
  id: string,
  parentID: string,
  title: string,
  opts: { childCount?: number; art?: string; base?: string } = {},
): string {
  const cc = opts.childCount !== undefined ? ` childCount="${opts.childCount}"` : ''
  return (
    `<container id="${xml(id)}" parentID="${xml(parentID)}" restricted="1" searchable="0"${cc}>` +
    `<dc:title>${xml(plain(title))}</dc:title><upnp:class>object.container.storageFolder</upnp:class>` +
    albumArt(opts.art, opts.base ?? '') +
    `</container>`
  )
}

// ------------------------------------------------------------ resources

interface MediaRow {
  id: number
  path: string
  size: number
  container: string | null
  duration: number | null
  width: number | null
  height: number | null
  video_codec: string | null
  audio_codec: string | null
  probed: number
}

const mediaRow = db.prepare(
  'SELECT id, path, size, container, duration, width, height, video_codec, audio_codec, probed FROM media WHERE id = ?',
)

const FLAGS = 'DLNA.ORG_FLAGS=01700000000000000000000000000000'

/**
 * The <res> elements for a stream. The raw file comes first: a TV decodes far
 * more than a browser does (MKV, HEVC, AC-3, DTS), so what needs a transcode
 * for the web UI plays direct here, with byte-range seeking. The transcode is
 * offered second as a fallback; it is a live pipe, so no range seeking.
 */
function resources(stream: Stream, base: string): string {
  if (stream.sourceId !== 'local' || !stream.mediaId) {
    return `<res protocolInfo="http-get:*:video/mp4:*">${xml(abs(stream.url, base))}</res>`
  }
  const row = mediaRow.get(stream.mediaId) as unknown as MediaRow | undefined
  if (!row) return ''

  const dur = hms(row.duration)
  const shared =
    (row.size ? ` size="${row.size}"` : '') +
    (dur ? ` duration="${dur}"` : '') +
    (row.width && row.height ? ` resolution="${row.width}x${row.height}"` : '')

  const raw =
    `<res protocolInfo="http-get:*:${mimeFor(row.path)}:DLNA.ORG_OP=01;DLNA.ORG_CI=0;${FLAGS}"${shared}>` +
    `${xml(`${base}/api/stream/${row.id}`)}</res>`

  if (decideMode(row) === 'direct') return raw

  const fallback =
    `<res protocolInfo="http-get:*:video/mp4:DLNA.ORG_OP=00;DLNA.ORG_CI=1;${FLAGS}"${dur ? ` duration="${dur}"` : ''}>` +
    `${xml(`${base}/api/transcode/${row.id}`)}</res>`
  return raw + fallback
}

function item(
  id: string,
  parentID: string,
  title: string,
  opts: { year?: number; art?: string; list: Stream[]; base: string },
): string {
  const best = opts.list[0]
  if (!best) return ''
  const date = opts.year ? `<dc:date>${opts.year}-01-01</dc:date>` : ''
  return (
    `<item id="${xml(id)}" parentID="${xml(parentID)}" restricted="1">` +
    `<dc:title>${xml(plain(title))}</dc:title><upnp:class>object.item.videoItem</upnp:class>` +
    date +
    albumArt(opts.art, opts.base) +
    resources(best, opts.base) +
    `</item>`
  )
}

const itemId = (parent: string, type: 'movie' | 'series', workId: string) => `i:${parent}|${type}|${workId}`

function parseItemId(id: string): { parent: string; type: 'movie' | 'series'; workId: string } | null {
  const m = /^i:([^|]*)\|(movie|series)\|(.+)$/.exec(id)
  return m ? { parent: m[1], type: m[2] as 'movie' | 'series', workId: m[3] } : null
}

const countIn = (description?: string) => Number(/\d+/.exec(description ?? '')?.[0] ?? 0) || undefined

// ---------------------------------------------------------------- listing

interface Listing {
  total: number
  page(start: number, count: number): Promise<string[]>
}

const slice = <T>(all: T[], start: number, count: number) =>
  all.slice(start, count > 0 ? start + count : undefined)

async function movieItems(previews: MetaPreview[], parent: string, base: string): Promise<string[]> {
  return Promise.all(
    previews.map(async (p) =>
      item(itemId(parent, 'movie', p.id), parent, p.name, {
        year: p.year,
        art: p.poster,
        list: await streams('movie', p.id),
        base,
      }),
    ),
  )
}

async function children(objectId: string, base: string): Promise<Listing | null> {
  if (objectId === '0') {
    const [movies, series] = await Promise.all([catalog({ type: 'movie' }), catalog({ type: 'series' })])
    const counts: Record<string, number> = {
      continue: continueWatching().length,
      recent: recentArrivals().length,
      movies: movies.filter((m) => m.type === 'movie').length,
      series: series.length,
      collections: movies.filter((m) => m.type === 'collection').length,
    }
    return {
      total: TOP.length,
      page: async (s, c) => slice(TOP, s, c).map((t) => container(t.id, '0', t.title, { childCount: counts[t.id] })),
    }
  }

  if (objectId === 'continue') {
    const entries = continueWatching()
    return {
      total: entries.length,
      page: async (s, c) =>
        Promise.all(
          slice(entries, s, c).map(async (e) => {
            const list = await streams(e.type, e.id)
            const preferred = list.find((x) => x.mediaId === e.mediaId)
            const ordered = preferred ? [preferred, ...list.filter((x) => x !== preferred)] : list
            const title = e.subtitle ? `${e.name} — ${e.subtitle}` : e.name
            return item(itemId('continue', e.type, e.id), 'continue', title, { art: e.poster, list: ordered, base })
          }),
        ),
    }
  }

  if (objectId === 'recent') {
    const entries = recentArrivals()
    return {
      total: entries.length,
      page: async (s, c) =>
        Promise.all(
          slice(entries, s, c).map(async (e) => {
            if (e.type === 'series') {
              const label = e.episodes && e.episodes > 1 ? `${e.name} — ${e.episodes} new episodes` : e.name
              return container(`s:${e.id}`, 'recent', label, { art: e.poster, base })
            }
            const list = await streams('movie', e.id)
            return item(itemId('recent', 'movie', e.id), 'recent', e.name, { art: e.poster, list, base })
          }),
        ),
    }
  }

  if (objectId === 'movies') {
    const films = (await catalog({ type: 'movie' })).filter((m) => m.type === 'movie')
    return { total: films.length, page: (s, c) => movieItems(slice(films, s, c), 'movies', base) }
  }

  if (objectId === 'collections') {
    const cols = (await catalog({ type: 'movie' })).filter((m) => m.type === 'collection')
    return {
      total: cols.length,
      page: async (s, c) =>
        slice(cols, s, c).map((col) =>
          container(`c:${col.id}`, 'collections', col.name, { childCount: countIn(col.description), art: col.poster, base }),
        ),
    }
  }

  if (objectId.startsWith('c:')) {
    const m = await meta('collection', objectId.slice(2))
    if (!m?.items) return null
    return { total: m.items.length, page: (s, c) => movieItems(slice(m.items!, s, c), objectId, base) }
  }

  if (objectId === 'series') {
    const shows = await catalog({ type: 'series' })
    return {
      total: shows.length,
      page: async (s, c) =>
        slice(shows, s, c).map((show) =>
          container(`s:${show.id}`, 'series', show.name, { childCount: countIn(show.description), art: show.poster, base }),
        ),
    }
  }

  if (objectId.startsWith('s:')) {
    const seasonMatch = /^(s:.+)\/(\d+)$/.exec(objectId)
    const seriesId = seasonMatch ? seasonMatch[1].slice(2) : objectId.slice(2)
    const m = await meta('series', seriesId)
    if (!m?.videos) return null

    const seasons = [...new Set(m.videos.map((v) => v.season))].sort((a, b) => a - b)

    // A multi-season show opens to season folders; a single season goes
    // straight to its episodes.
    if (!seasonMatch && seasons.length > 1) {
      return {
        total: seasons.length,
        page: async (s, c) =>
          slice(seasons, s, c).map((n) =>
            container(`${objectId}/${n}`, objectId, `Season ${n}`, {
              childCount: m.videos!.filter((v) => v.season === n).length,
              art: m.poster,
              base,
            }),
          ),
      }
    }

    const season = seasonMatch ? Number(seasonMatch[2]) : seasons[0]
    const episodes = m.videos.filter((v) => v.season === season)
    return {
      total: episodes.length,
      page: async (s, c) =>
        Promise.all(
          slice(episodes, s, c).map(async (v) => {
            const list = await streams('series', v.id)
            return item(itemId(objectId, 'series', v.id), objectId, `S${pad(v.season)}E${pad(v.episode)} · ${v.title}`, {
              art: list[0]?.mediaId ? `/api/thumb/${list[0].mediaId}` : m.poster,
              list,
              base,
            })
          }),
        ),
    }
  }

  return null
}

// --------------------------------------------------------------- metadata

const episodeByKey = db.prepare(
  `SELECT title, season, episode FROM media WHERE title_key = ? AND kind = 'episode' AND missing = 0 LIMIT 1`,
)

/** A single node's own DIDL entry, for BrowseMetadata. */
async function describe(objectId: string, base: string): Promise<string | null> {
  if (objectId === '0') return container('0', '-1', config.dlna.name, { childCount: TOP.length })

  const top = TOP.find((t) => t.id === objectId)
  if (top) return container(top.id, '0', top.title)

  if (objectId.startsWith('c:')) {
    const m = await meta('collection', objectId.slice(2))
    return m ? container(objectId, 'collections', m.name, { childCount: m.items?.length, art: m.poster, base }) : null
  }

  if (objectId.startsWith('s:')) {
    const seasonMatch = /^(s:.+)\/(\d+)$/.exec(objectId)
    const m = await meta('series', (seasonMatch ? seasonMatch[1] : objectId).slice(2))
    if (!m) return null
    if (seasonMatch) {
      return container(objectId, seasonMatch[1], `Season ${seasonMatch[2]}`, { art: m.poster, base })
    }
    return container(objectId, 'series', m.name, { childCount: m.videos?.length, art: m.poster, base })
  }

  const parsed = parseItemId(objectId)
  if (!parsed) return null
  const list = await streams(parsed.type, parsed.workId)

  if (parsed.type === 'movie') {
    const m = await meta('movie', parsed.workId)
    if (!m) return null
    return item(objectId, parsed.parent, m.name, { year: m.year, art: m.poster, list, base })
  }

  // Episodes have no per-item meta() in the source model; the local index knows them.
  const key = decodeURIComponent(parsed.workId.split(':').pop() ?? '')
  const row = episodeByKey.get(key) as unknown as { title: string; season: number; episode: number } | undefined
  if (!row) return null
  return item(objectId, parsed.parent, `S${pad(row.season)}E${pad(row.episode)} · ${row.title}`, {
    art: list[0]?.mediaId ? `/api/thumb/${list[0].mediaId}` : undefined,
    list,
    base,
  })
}

// ----------------------------------------------------------------- browse

export async function browse(
  objectId: string,
  flag: string,
  start: number,
  count: number,
  base: string,
): Promise<BrowseResult | null> {
  if (flag === 'BrowseMetadata') {
    const entry = await describe(objectId, base)
    return entry ? { didl: wrap(entry), returned: 1, total: 1 } : null
  }

  const listing = await children(objectId, base)
  if (!listing) return null
  const entries = (await listing.page(start, count)).filter(Boolean)
  return { didl: wrap(entries.join('')), returned: entries.length, total: listing.total }
}
