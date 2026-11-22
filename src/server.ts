import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import { networkInterfaces } from 'node:os'
import { join } from 'node:path'
import { statSync } from 'node:fs'
import { config } from './config.ts'
import { db } from './db.ts'
import { scan } from './scan/scanner.ts'
import { watchLibraries } from './scan/watch.ts'
import { enrich, backfillDetails } from './meta/enrich.ts'
import { catalog, listSources, meta, streams } from './sources/registry.ts'
import { parseCaps, plan } from './stream/compat.ts'
import { detectHwaccel, ffmpegAvailable } from './stream/detect.ts'
import { serveFile } from './stream/direct.ts'
import { serveTranscode } from './stream/transcode.ts'
import { keyframeBefore } from './stream/seek.ts'
import { streamStart } from './stream/tsstart.ts'
import { rebase } from './stream/retime.ts'
import { trickplay, trickplaySheet } from './stream/trickplay.ts'
import { cachedImage, contentTypeFor, localiseImageUrls } from './stream/images.ts'
import { getSubtitleVtt } from './stream/subtitle.ts'
import { getThumbnail } from './stream/thumb.ts'
import { continueWatching, nextUp } from './sources/continue.ts'
import { recentArrivals } from './sources/recent.ts'
import { setWatched, addToList, removeFromList, watchlistIds } from './sources/marks.ts'
import { titlesWithPerson, peopleMatching, episodesMatching } from './sources/local.ts'
import { findSubtitles, fetchSubtitle, providers as subtitleProviders } from './subs/search.ts'
import { ProviderError } from './subs/providers.ts'
import { registerDlna, startDlna } from './dlna/index.ts'
import { registerVault } from './vault/routes.ts'
import { redactUrl } from './vault/lock.ts'
import type { MediaType } from './sources/types.ts'

const app = Fastify({
  logger: {
    level: 'info',
    // The default request line, minus the session key a private stream's URL carries.
    serializers: {
      req: (request) => ({
        method: request.method,
        url: redactUrl(request.url),
        host: request.host,
        remoteAddress: request.ip,
        remotePort: request.socket?.remotePort,
      }),
    },
  },
})

await app.register(fastifyStatic, {
  root: join(import.meta.dirname, 'web'),
  // Always revalidate. Without this a TV's browser applies heuristic freshness
  // and keeps running a stale app.js for minutes after an update; a 304 costs
  // nothing on a LAN.
  cacheControl: false,
  setHeaders: (res) => { res.header('Cache-Control', 'no-cache') },
  prefix: '/',
})

// Artwork URLs in every JSON response point at the local image cache rather
// than TMDb's CDN (the rows keep the originals; DLNA keeps them too, since a
// TV's own media browser fetches art itself).
app.addHook('onSend', async (_request, reply, payload) => {
  const type = String(reply.getHeader('content-type') ?? '')
  if (typeof payload === 'string' && type.includes('application/json')) return localiseImageUrls(payload)
  return payload
})

app.get('/api/img/:size/:file', async (request, reply) => {
  const { size, file } = request.params as { size: string; file: string }
  const buf = await cachedImage(size, file)
  if (!buf) return reply.code(404).send({ error: 'No such image' })
  reply.header('Content-Type', contentTypeFor(file))
  reply.header('Cache-Control', 'public, max-age=31536000, immutable')
  return reply.send(buf)
})

// Before any route exists, so its gate covers every one of them.
registerVault(app)

// UPnP control points POST SOAP as XML; the DLNA routes want it as a string.
app.addContentTypeParser(
  ['text/xml', 'application/xml', 'application/soap+xml'],
  { parseAs: 'string' },
  (_request, body, done) => done(null, body),
)

const mediaById = db.prepare(
  'SELECT id, path, container, video_codec, audio_codec, probed FROM media WHERE id = ?',
)

interface MediaRow {
  audio_streams?: string | null
  id: number
  path: string
  container: string | null
  video_codec: string | null
  audio_codec: string | null
  probed: number
}

function asType(value: unknown): MediaType {
  if (value === 'series') return 'series'
  if (value === 'collection') return 'collection'
  return 'movie'
}

// ---------------------------------------------------------------- catalog

app.get('/api/sources', async () => listSources())

app.get('/api/catalog', async (request) => {
  const q = request.query as { type?: string; search?: string; limit?: string; offset?: string }
  return catalog({
    type: asType(q.type),
    search: q.search?.trim() || undefined,
    limit: q.limit ? Number(q.limit) : undefined,
    offset: q.offset ? Number(q.offset) : undefined,
  })
})

app.get('/api/meta/:type/:id', async (request, reply) => {
  const { type, id } = request.params as { type: string; id: string }
  const result = await meta(asType(type), decodeURIComponent(id))
  if (!result) return reply.code(404).send({ error: 'Not found' })
  return result
})

app.get('/api/streams/:type/:id', async (request) => {
  const { type, id } = request.params as { type: string; id: string }
  const { caps } = request.query as { caps?: string }
  return streams(asType(type), decodeURIComponent(id), { caps })
})

// ---------------------------------------------------------------- playback

app.get('/api/stream/:mediaId', async (request, reply) => {
  const { mediaId } = request.params as { mediaId: string }
  const row = mediaById.get(Number(mediaId)) as MediaRow | undefined
  if (!row) return reply.code(404).send({ error: 'Unknown media' })
  return serveFile(row.path, request, reply)
})

/** Where a stream opened at `t` will actually begin: the last keyframe at or before it. */
app.get('/api/seekpoint/:mediaId', async (request, reply) => {
  const { mediaId } = request.params as { mediaId: string }
  const row = mediaById.get(Number(mediaId)) as MediaRow | undefined
  if (!row) return reply.code(404).send({ error: 'Unknown media' })
  const t = Number((request.query as { t?: string }).t ?? 0)
  const at = await keyframeBefore(row.path, Number.isFinite(t) ? t : 0)
  return { t: at, requested: t }
})

/**
 * Where a piped stream's picture began, measured from the bytes ffmpeg wrote
 * (tsstart.ts). 202 while the first video packet has not gone out yet.
 */
app.get('/api/streamstart/:sid', async (request, reply) => {
  const { sid } = request.params as { sid: string }
  const row = streamStart(sid)
  if (!row) return reply.code(404).send({ error: 'Unknown stream' })
  if (row.pts === undefined) return reply.code(202).send({ pending: true })
  return { pts: row.pts }
})

// The thumbnail cache is keyed by size and mtime, which the in-memory row cache does not carry.
const trickRow = db.prepare('SELECT id, path, size, mtime, duration, width, height FROM media WHERE id = ? AND missing = 0')

/** Scrub thumbnails: the manifest (or {pending:true} while they are being made) and the sheets. */
app.get('/api/trick/:mediaId', async (request, reply) => {
  const { mediaId } = request.params as { mediaId: string }
  const row = trickRow.get(Number(mediaId)) as { id: number; path: string; size: number; mtime: number; duration: number | null; width: number | null; height: number | null } | undefined
  if (!row) return reply.code(404).send({ error: 'Unknown media' })
  const result = await trickplay(row)
  if ('pending' in result) return reply.code(202).send(result)
  reply.header('Cache-Control', 'public, max-age=86400')
  return result
})
app.get('/api/trick/:mediaId/:n', async (request, reply) => {
  const { mediaId, n } = request.params as { mediaId: string; n: string }
  const row = trickRow.get(Number(mediaId)) as { id: number; size: number; mtime: number } | undefined
  if (!row) return reply.code(404).send({ error: 'Unknown media' })
  const buf = await trickplaySheet(row, Number(n))
  if (!buf) return reply.code(404).send({ error: 'No such sheet' })
  reply.header('Content-Type', 'image/jpeg')
  reply.header('Cache-Control', 'public, max-age=31536000, immutable')
  return reply.send(buf)
})

app.get('/api/transcode/:mediaId', async (request, reply) => {
  const { mediaId } = request.params as { mediaId: string }
  const row = mediaById.get(Number(mediaId)) as MediaRow | undefined
  if (!row) return reply.code(404).send({ error: 'Unknown media' })

  const { caps, a } = request.query as { caps?: string; a?: string }
  // `a` picks an audio track; its codec, not the default track's, decides the
  // plan, and a chosen track can never be served direct (browsers cannot
  // switch native audio tracks), so it goes through the remux path.
  let audioIndex = 0
  let media: typeof row = row
  // Read the track list fresh: the cached row predates any on-demand probe.
  const fresh = a !== undefined
    ? (db.prepare('SELECT audio_streams FROM media WHERE id = ?').get(row.id) as { audio_streams: string | null } | undefined)
    : undefined
  if (a !== undefined && fresh?.audio_streams) {
    try {
      const tracks = JSON.parse(fresh.audio_streams) as { ix: number; codec: string }[]
      const track = tracks.find((t) => t.ix === Number(a))
      if (track) { audioIndex = track.ix; media = { ...row, audio_codec: track.codec } }
    } catch {}
  }
  let p = plan(media, parseCaps(caps))
  if (p.mode === 'direct' && a === undefined) return serveFile(row.path, request, reply)
  if (p.mode === 'direct') p = { ...p, mode: 'remux' }
  const source = db.prepare('SELECT hdr FROM media WHERE id = ?').get(row.id) as { hdr: number | null } | undefined
  return serveTranscode(row.path, p, request, reply, row.video_codec, audioIndex, { hdr: source?.hdr })
})

// ---------------------------------------------------------- subs and art

/** Candidates from every configured subtitle provider, best first. */
app.get('/api/subtitles/find/:mediaId', async (request, reply) => {
  const { mediaId } = request.params as { mediaId: string }
  const { lang } = request.query as { lang?: string }
  try {
    return await findSubtitles(Number(mediaId), lang?.toLowerCase())
  } catch (err) {
    const status = err instanceof ProviderError && err.status && err.status >= 400 && err.status < 600 ? err.status : 502
    return reply.code(status).send({ error: err instanceof Error ? err.message : 'Subtitle search failed' })
  }
})

/** Download one candidate, save it beside the video, index it, return the track. */
app.post('/api/subtitles/fetch/:mediaId', async (request, reply) => {
  const { mediaId } = request.params as { mediaId: string }
  const body = (request.body ?? {}) as { provider?: string; id?: string; lang?: string }
  if (!body.provider || !body.id) return reply.code(400).send({ error: 'provider and id are required' })
  try {
    const track = await fetchSubtitle(Number(mediaId), body.provider, body.id, body.lang?.toLowerCase())
    request.log.info({ mediaId, provider: body.provider, label: track.label }, 'subtitle downloaded')
    return track
  } catch (err) {
    const status = err instanceof ProviderError && err.status && err.status >= 400 && err.status < 600 ? err.status : 502
    return reply.code(status).send({ error: err instanceof Error ? err.message : 'Subtitle download failed' })
  }
})

app.get('/api/subtitle/:id', async (request, reply) => {
  const { id } = request.params as { id: string }
  const vtt = await getSubtitleVtt(Number(id))
  if (!vtt) return reply.code(404).send({ error: 'Subtitle unavailable' })
  // `o`: the file time at which the player's stream (and clock) starts.
  const o = Number((request.query as { o?: string }).o ?? 0)
  const served = Number.isFinite(o) && o > 0 && o < 86400 ? rebase(typeof vtt === 'string' ? vtt : vtt.toString('utf8'), Math.round(o * 1000)) : vtt

  return reply
    .header('Content-Type', 'text/vtt; charset=utf-8')
    .header('Cache-Control', 'public, max-age=86400')
    .send(served)
})

const writeSubtitleSync = db.prepare('UPDATE subtitle SET offset_ms = ?, rate = ? WHERE id = ?')

/**
 * Persist a timing correction for one subtitle. Bounds are generous but real:
 * a rate outside 0.5-2 is never a frame-rate mismatch, and an offset over an
 * hour is a wrong file, not a sync problem.
 */
app.post('/api/subtitle/:id/sync', async (request, reply) => {
  const { id } = request.params as { id: string }
  const body = (request.body ?? {}) as { offset?: number; rate?: number }
  const offset = Number(body.offset ?? 0)
  const rate = Number(body.rate ?? 1)

  if (!Number.isFinite(offset) || Math.abs(offset) > 3600) {
    return reply.code(400).send({ error: 'offset must be seconds within ±3600' })
  }
  if (!Number.isFinite(rate) || rate < 0.5 || rate > 2) {
    return reply.code(400).send({ error: 'rate must be between 0.5 and 2' })
  }

  const result = writeSubtitleSync.run(Math.round(offset * 1000), rate, Number(id))
  if (!result.changes) return reply.code(404).send({ error: 'Unknown subtitle' })
  return { ok: true, offset, rate }
})

app.get('/api/thumb/:mediaId', async (request, reply) => {
  const { mediaId } = request.params as { mediaId: string }
  const image = await getThumbnail(Number(mediaId))
  if (!image) return reply.code(404).send({ error: 'No thumbnail' })

  return reply
    .header('Content-Type', 'image/jpeg')
    .header('Cache-Control', 'public, max-age=604800')
    .send(image)
})

// ---------------------------------------------------------------- progress

const readProgress = db.prepare('SELECT position, watched FROM progress WHERE media_id = ?')
const writeProgress = db.prepare(`
  INSERT INTO progress (media_id, position, watched, updated_at)
  VALUES (?, ?, ?, ?)
  ON CONFLICT(media_id) DO UPDATE SET
    position = excluded.position, watched = excluded.watched, updated_at = excluded.updated_at
`)

app.get('/api/progress/:mediaId', async (request) => {
  const { mediaId } = request.params as { mediaId: string }
  return readProgress.get(Number(mediaId)) ?? { position: 0, watched: 0 }
})

app.post('/api/progress/:mediaId', async (request, reply) => {
  const { mediaId } = request.params as { mediaId: string }
  const body = request.body as { position?: number; watched?: boolean }
  const id = Number(mediaId)
  if (!mediaById.get(id)) return reply.code(404).send({ error: 'Unknown media' })

  writeProgress.run(id, Number(body.position ?? 0), body.watched ? 1 : 0, Date.now())
  return { ok: true }
})

/**
 * Partially watched items, most recent first. Each carries enough to reopen
 * the exact file at the exact position without a second round trip.
 */
// Half-watched films and episodes, then the next episode of shows whose last
// one was finished -- one row, as the streaming apps do it.
app.get('/api/continue', async () => {
  const cont = continueWatching()
  const seen = new Set(cont.map((c) => c.seriesId ?? c.id))
  return [...cont, ...nextUp().filter((n) => !seen.has(n.seriesId ?? n.id))]
})
/** One search across titles, people, genres and episodes. */
app.get('/api/search', async (request) => {
  const q = String((request.query as { q?: string }).q ?? '').trim()
  if (q.length < 2) return { titles: [], people: [], genres: [], episodes: [] }
  const fold = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()
  const needle = fold(q)
  const [movies, series] = await Promise.all([catalog({ type: 'movie' }), catalog({ type: 'series' })])
  const titles = [...movies, ...series].filter((i) => fold(i.name).includes(needle)).slice(0, 40)
  const genres = [...new Set([...movies, ...series].flatMap((i) => i.genres ?? []))].filter((g) => fold(g).includes(needle)).sort()
  return { titles, people: peopleMatching(q), genres, episodes: episodesMatching(q) }
})

/** Everything in the library featuring a person (cast, director or creator). */
app.get('/api/person/:name', async (request) => titlesWithPerson((request.params as { name: string }).name))

/** My List, as catalog items, newest addition first. */
app.get('/api/list', async () => {
  const wanted = watchlistIds()
  if (wanted.length === 0) return []
  const [movies, series] = await Promise.all([catalog({ type: 'movie' }), catalog({ type: 'series' })])
  const byId = new Map([...movies, ...series].map((i) => [i.id, i]))
  return wanted.map((id) => byId.get(id)).filter(Boolean)
})
// Fastify has already decoded the param once; decoding again would eat the
// percent-escapes that are part of the id itself.
app.put('/api/list/:id', async (request) => { addToList((request.params as { id: string }).id); return { ok: true } })
app.delete('/api/list/:id', async (request) => { removeFromList((request.params as { id: string }).id); return { ok: true } })

/** Mark a film, episode or whole show watched / unwatched. */
app.post('/api/watched/:id', async (request, reply) => {
  const id = (request.params as { id: string }).id
  const body = (request.body ?? {}) as { watched?: boolean }
  const n = setWatched(id, body.watched !== false)
  if (n === 0) return reply.code(404).send({ error: 'Nothing to mark' })
  return { ok: true, files: n }
})

app.get('/api/recent', async (request) => {
  const { limit } = request.query as { limit?: string }
  const n = Number(limit)
  return recentArrivals(Number.isFinite(n) && n > 0 ? Math.min(n, 100) : 24)
})

// ---------------------------------------------------------------- scanning

let scanning = false
let rescanQueued = false

/**
 * Index the libraries, then fetch metadata for anything new. Only one scan
 * runs at a time; a request that arrives mid-scan queues exactly one more, so
 * a burst of file changes ends in a single catch-up pass rather than a pile.
 */
async function runScan(opts: { reprobe?: boolean; metadata?: boolean; reason: string }) {
  if (scanning) { rescanQueued = true; return { scanning: true, message: 'Scan already in progress' } }
  scanning = true
  try {
    do {
      rescanQueued = false
      const stats = await scan({ reprobe: opts.reprobe })
      app.log.info({ ...stats, reason: opts.reason }, 'scan complete')
      // Metadata is fetched after indexing so the library is browsable at once.
      if (opts.metadata === false) return stats
      const metadata = await enrich()
      app.log.info(metadata, 'metadata complete')
      const detailsStats = await backfillDetails()
      if (detailsStats.fetched || detailsStats.failed) app.log.info(detailsStats, 'details backfill complete')
      if (!rescanQueued) return { ...stats, metadata }
      opts = { reason: 'queued during scan' }
    } while (true)
  } finally {
    scanning = false
  }
}

app.post('/api/scan', async (request) => {
  const q = request.query as { metadata?: string; reprobe?: string }
  return runScan({ reprobe: q.reprobe === 'true', metadata: q.metadata !== 'false', reason: 'request' })
})

/** Re-run metadata lookup alone, without touching the file index. */
app.post('/api/metadata', async (request) => {
  const q = request.query as { force?: string }
  const stats = await enrich({ force: q.force === 'true' })
  app.log.info(stats, 'metadata complete')
  return stats
})

/**
 * Identify the client. Exists to learn what browser engine a TV runs, which
 * decides whether the web UI can be packaged as a TV app or needs a
 * compatibility build. Logged as well as returned, so a device with no
 * readable screen still reports in.
 */
app.get('/whoami', async (request, reply) => {
  const info = {
    ip: request.ip,
    userAgent: request.headers['user-agent'] ?? null,
    acceptLanguage: request.headers['accept-language'] ?? null,
  }
  request.log.info(info, 'whoami')
  return reply
    .type('text/html; charset=utf-8')
    .send(`<!doctype html><meta name="viewport" content="width=device-width"><body style="background:#111;color:#eee;font:22px/1.5 sans-serif;padding:40px">
<h1 style="color:#e5a00d">Marquee sees you</h1><p>${info.ip}</p><p style="font-size:16px;word-break:break-all">${String(info.userAgent ?? 'no user agent')}</p></body>`)
})

/** Identifies the web UI files currently on disk; a client that loaded an older set reloads itself. */
function uiBuild(): string {
  try {
    return ['app.js', 'index.html'].map((f) => Math.floor(statSync(join(import.meta.dirname, 'web', f)).mtimeMs).toString(36)).join('-')
  } catch {
    return 'unknown'
  }
}

app.get('/api/status', async () => ({
  ui: uiBuild(),
  // Locked libraries are not advertised: not their names, not their paths.
  libraries: config.libraries.filter((l) => !l.locked).map((l) => ({ name: l.name, path: l.path, kind: l.kind })),
  hwaccel: config.hwaccel,
  counts: db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM media WHERE kind = 'movie'   AND missing = 0) AS movies,
         (SELECT COUNT(DISTINCT series_title) FROM media WHERE kind = 'episode' AND missing = 0) AS series,
         (SELECT COUNT(*) FROM media WHERE kind = 'episode' AND missing = 0) AS episodes,
         (SELECT COUNT(*) FROM media WHERE missing = 1 AND kind IN ('movie', 'episode')) AS missing`,
    )
    .get(),
}))

// ---------------------------------------------------------------- startup

function localAddresses(port: number): string[] {
  const urls: string[] = []
  for (const iface of Object.values(networkInterfaces())) {
    for (const net of iface ?? []) {
      if (net.family === 'IPv4' && !net.internal) urls.push(`http://${net.address}:${port}`)
    }
  }
  return urls
}

async function start(): Promise<void> {
  if (await ffmpegAvailable()) {
    config.hwaccel = await detectHwaccel()
    app.log.info(`ffmpeg ready, hardware encoder: ${config.hwaccel}`)
  } else {
    config.hwaccel = 'none'
    app.log.warn('ffmpeg not found - transcoding and remuxing are unavailable')
  }

  if (config.libraries.length === 0) {
    app.log.warn('No libraries configured. Add them to marquee.config.json, then POST /api/scan')
  }

  // DLNA routes must exist before listening; advertising must wait until after.
  registerDlna(app)

  await app.listen({ port: config.port, host: config.host })

  // Keep the index current: watch the library roots, scan periodically, and
  // make one pass now to pick up whatever changed while the server was down.
  if (config.libraries.length > 0) {
    watchLibraries((reason) => { void runScan({ reason }).catch((err) => app.log.error(err, 'scan failed')) })
    setTimeout(() => { void runScan({ reason: 'startup' }).catch((err) => app.log.error(err, 'scan failed')) }, 5_000)
  }

  for (const url of localAddresses(config.port)) {
    app.log.info(`Reachable on your network at ${url}`)
  }

  const ssdp = startDlna(app)

  // A clean stop sends SSDP byebye so TVs drop the entry at once.
  for (const signal of ['SIGINT', 'SIGTERM'] as const) {
    process.once(signal, async () => {
      await ssdp?.stop()
      await app.close()
      process.exit(0)
    })
  }
}

start().catch((err) => {
  app.log.error(err)
  process.exit(1)
})
