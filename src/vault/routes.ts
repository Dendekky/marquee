/**
 * Private libraries: content that is indexed and playable but stays out of
 * sight until a PIN is entered.
 *
 * A library marked `"locked": true` in the config is indexed with
 * kind = 'private'. Every listing in the app (catalog, search, new arrivals,
 * continue watching, DLNA, metadata lookup) selects kind 'movie' or
 * 'episode', so private rows are invisible to all of them by construction
 * rather than by a filter each query has to remember. What remains is the
 * by-id routes -- stream, transcode, thumbnail, scrub sheets, progress,
 * subtitles -- and one hook here refuses those for a private file unless the
 * request comes from an unlocked session. A refusal is a plain 404, the same
 * answer an id that does not exist gets.
 *
 * The PIN is chosen in the app the first time the lock screen is opened and
 * kept only as a salted scrypt hash. Sessions live in memory: restarting the
 * server locks it, as does leaving it unused.
 *
 * This guards the app, not the disk: anyone who can open the folder on the
 * PC itself can still play the files.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { config } from '../config.ts'
import { db } from '../db.ts'
import { privateStream } from '../sources/local.ts'
import { PIN_PATTERN, Sessions, Throttle, hashPin, readCookie, verifyPin, withParam, type Session, type StoredPin } from './lock.ts'

const COOKIE = 'mq_vault'

const sessions = new Sessions()
const throttle = new Throttle()

const readPin = db.prepare('SELECT salt, hash FROM vault WHERE id = 1')
const writePin = db.prepare(`
  INSERT INTO vault (id, salt, hash, set_at) VALUES (1, ?, ?, ?)
  ON CONFLICT(id) DO UPDATE SET salt = excluded.salt, hash = excluded.hash, set_at = excluded.set_at
`)

function storedPin(): StoredPin | undefined {
  return readPin.get() as unknown as StoredPin | undefined
}

/** Whether any library is locked at all; without one the feature does not exist. */
export function vaultConfigured(): boolean {
  return config.libraries.some((l) => l.locked)
}

function sessionOf(request: FastifyRequest): Session | undefined {
  const key = (request.query as { vk?: string } | undefined)?.vk
  return sessions.find(readCookie(request.headers.cookie, COOKIE), typeof key === 'string' ? key : undefined)
}

function grant(reply: FastifyReply): Session {
  const s = sessions.open()
  // A session cookie: gone when the browser closes. HttpOnly keeps it from scripts.
  reply.header('Set-Cookie', `${COOKIE}=${s.token}; Path=/; HttpOnly; SameSite=Strict`)
  return s
}

function revoke(reply: FastifyReply): void {
  reply.header('Set-Cookie', `${COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0`)
}

const kindOfMedia = db.prepare('SELECT kind FROM media WHERE id = ?')
const kindOfSubtitle = db.prepare('SELECT m.kind FROM subtitle s JOIN media m ON m.id = s.media_id WHERE s.id = ?')

const selectItems = db.prepare(`
  SELECT m.id, m.title AS name, m.folder, m.duration, m.height,
         -- When the file itself is older than its row, the file's date is the
         -- truer "added": otherwise the first scan stamps everything "today".
         CASE WHEN m.mtime > 0 AND m.mtime < m.added_at THEN m.mtime ELSE m.added_at END AS added,
         p.position, p.watched, p.updated_at AS playedAt
  FROM media m LEFT JOIN progress p ON p.media_id = m.id
  WHERE m.kind = 'private' AND m.missing = 0
  ORDER BY m.folder, m.title
`)

interface ItemRow {
  id: number
  name: string
  folder: string | null
  duration: number | null
  height: number | null
  added: number
  position: number | null
  watched: number | null
  playedAt: number | null
}

export function registerVault(app: FastifyInstance): void {
  // ---- the gate

  app.addHook('preHandler', async (request, reply) => {
    const url = request.routeOptions.url ?? ''
    const params = (request.params ?? {}) as { mediaId?: string; id?: string }
    let kind: string | undefined
    if (params.mediaId !== undefined) {
      kind = (kindOfMedia.get(Number(params.mediaId)) as { kind: string } | undefined)?.kind
    } else if (url.startsWith('/api/subtitle/') && params.id !== undefined) {
      kind = (kindOfSubtitle.get(Number(params.id)) as { kind: string } | undefined)?.kind
    }
    if (kind !== 'private') return

    // A private file's name and hash never go to a subtitle provider, unlocked or not.
    const allowed = !url.startsWith('/api/subtitles/') && sessionOf(request) !== undefined
    if (!allowed) return reply.code(404).send({ error: 'Unknown media' })
    ;(request as FastifyRequest & { privateMedia?: boolean }).privateMedia = true
  })

  // Nothing private is left behind in a browser's cache for a later, locked visit to find.
  app.addHook('onSend', async (request, reply, payload) => {
    if ((request as FastifyRequest & { privateMedia?: boolean }).privateMedia || (request.routeOptions.url ?? '').startsWith('/api/vault/')) {
      reply.header('Cache-Control', 'private, no-store')
    }
    return payload
  })

  // ---- the lock

  app.get('/api/vault/state', async (request) => ({
    configured: vaultConfigured(),
    pinSet: storedPin() !== undefined,
    unlocked: vaultConfigured() && sessionOf(request) !== undefined,
    retryIn: Math.ceil(throttle.retryIn() / 1000),
  }))

  /** First run only: choose the PIN. Refused once one exists. */
  app.post('/api/vault/setup', async (request, reply) => {
    if (!vaultConfigured()) return reply.code(404).send({ error: 'Not found' })
    if (storedPin()) return reply.code(409).send({ error: 'A PIN is already set' })
    const pin = String((request.body as { pin?: unknown } | undefined)?.pin ?? '')
    if (!PIN_PATTERN.test(pin)) return reply.code(400).send({ error: 'The PIN must be four digits' })
    const h = hashPin(pin)
    writePin.run(h.salt, h.hash, Date.now())
    grant(reply)
    request.log.info('vault: PIN set')
    return { ok: true }
  })

  app.post('/api/vault/unlock', async (request, reply) => {
    const stored = storedPin()
    if (!vaultConfigured() || !stored) return reply.code(404).send({ error: 'Not found' })
    const wait = throttle.retryIn()
    if (wait > 0) return reply.code(429).send({ error: 'Too many wrong tries', retryIn: Math.ceil(wait / 1000) })
    const pin = String((request.body as { pin?: unknown } | undefined)?.pin ?? '')
    if (!PIN_PATTERN.test(pin) || !verifyPin(pin, stored)) {
      throttle.fail()
      request.log.warn({ ip: request.ip }, 'vault: wrong PIN')
      return reply.code(401).send({ error: 'Wrong PIN', retryIn: Math.ceil(throttle.retryIn() / 1000) })
    }
    throttle.succeed()
    grant(reply)
    return { ok: true }
  })

  app.post('/api/vault/lock', async (request, reply) => {
    const s = sessionOf(request)
    if (s) sessions.close(s)
    revoke(reply)
    return { ok: true }
  })

  /** Change the PIN from inside: needs the current one again, and locks every other device. */
  app.post('/api/vault/pin', async (request, reply) => {
    const stored = storedPin()
    if (!stored || !sessionOf(request)) return reply.code(404).send({ error: 'Not found' })
    const body = (request.body ?? {}) as { current?: unknown; next?: unknown }
    const wait = throttle.retryIn()
    if (wait > 0) return reply.code(429).send({ error: 'Too many wrong tries', retryIn: Math.ceil(wait / 1000) })
    if (!verifyPin(String(body.current ?? ''), stored)) {
      throttle.fail()
      return reply.code(401).send({ error: 'Wrong PIN' })
    }
    const next = String(body.next ?? '')
    if (!PIN_PATTERN.test(next)) return reply.code(400).send({ error: 'The PIN must be four digits' })
    const h = hashPin(next)
    writePin.run(h.salt, h.hash, Date.now())
    throttle.succeed()
    sessions.closeAll()
    grant(reply)
    request.log.info('vault: PIN changed')
    return { ok: true }
  })

  // ---- the contents

  app.get('/api/vault/library', async (request, reply) => {
    if (!sessionOf(request)) return reply.code(404).send({ error: 'Not found' })
    const items = (selectItems.all() as unknown as ItemRow[]).map((r) => ({
      id: r.id,
      name: r.name,
      folder: r.folder ?? '',
      duration: r.duration ?? undefined,
      height: r.height ?? undefined,
      added: r.added,
      position: r.position ?? 0,
      watched: !!r.watched || (!!r.duration && (r.position ?? 0) >= r.duration * 0.9),
      playedAt: r.playedAt ?? undefined,
    }))
    return { items }
  })

  /** How to play one private file on this device. The hook above has already vouched for the caller. */
  app.get('/api/vault/stream/:mediaId', async (request, reply) => {
    const s = sessionOf(request)
    const { mediaId } = request.params as { mediaId: string }
    const stream = s ? await privateStream(Number(mediaId), (request.query as { caps?: string }).caps) : null
    if (!s || !stream) return reply.code(404).send({ error: 'Unknown media' })
    return {
      ...stream,
      url: withParam(stream.url, 'vk', s.key),
      trackUrl: stream.trackUrl ? withParam(stream.trackUrl, 'vk', s.key) : undefined,
    }
  })
}
