/**
 * The lock on a private library: PIN hashing, wrong-guess throttling and the
 * unlocked sessions. Nothing here touches the database or the network, so it
 * can be tested on its own; routes.ts wires it to both.
 */

import { randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'

/** Four digits: quick on a TV remote, and the throttle below is what makes it hold. */
export const PIN_PATTERN = /^\d{4}$/

export interface StoredPin {
  salt: string
  hash: string
}

function derive(pin: string, salt: Buffer): Buffer {
  return scryptSync(pin, salt, 32)
}

export function hashPin(pin: string): StoredPin {
  const salt = randomBytes(16)
  return { salt: salt.toString('hex'), hash: derive(pin, salt).toString('hex') }
}

export function verifyPin(pin: string, stored: StoredPin): boolean {
  const want = Buffer.from(stored.hash, 'hex')
  const got = derive(pin, Buffer.from(stored.salt, 'hex'))
  return want.length === got.length && timingSafeEqual(want, got)
}

/**
 * Wrong guesses are free up to a point, then each one costs a wait that
 * doubles: 30 s, 1 min, 2 min ... capped at 15 minutes. Ten thousand PINs at
 * that rate is months, not minutes. One counter for the whole server rather
 * than one per device, since an address is trivial to change on a LAN.
 */
export class Throttle {
  private failures = 0
  private blockedUntil = 0
  private readonly free: number
  private readonly now: () => number

  constructor(free = 5, now: () => number = Date.now) {
    this.free = free
    this.now = now
  }

  /** Milliseconds until another guess is allowed; 0 when one is allowed now. */
  retryIn(): number {
    return Math.max(0, this.blockedUntil - this.now())
  }

  fail(): void {
    this.failures++
    const over = this.failures - this.free
    if (over >= 0) this.blockedUntil = this.now() + Math.min(15 * 60_000, 30_000 * 2 ** over)
  }

  succeed(): void {
    this.failures = 0
    this.blockedUntil = 0
  }
}

/** One cookie's value from a Cookie header. */
export function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq !== -1 && part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim()
  }
  return undefined
}

export interface Session {
  /** Travels as a cookie: what the page's own requests carry. */
  token: string
  /**
   * Travels in media URLs. A TV hands a video's URL to its own media
   * pipeline, which does not reliably send the page's cookies along.
   */
  key: string
  seen: number
}

/**
 * Unlocked sessions, in memory only: a restart locks everything, and so does
 * going unused for `idle` milliseconds.
 */
export class Sessions {
  private byToken = new Map<string, Session>()
  private byKey = new Map<string, Session>()
  private readonly idle: number
  private readonly now: () => number

  constructor(idle = 30 * 60_000, now: () => number = Date.now) {
    this.idle = idle
    this.now = now
  }

  open(): Session {
    this.prune()
    const s: Session = { token: randomBytes(24).toString('hex'), key: randomBytes(24).toString('hex'), seen: this.now() }
    this.byToken.set(s.token, s)
    this.byKey.set(s.key, s)
    return s
  }

  /** The live session a cookie token or a URL key belongs to; using it keeps it alive. */
  find(token: string | undefined, key?: string): Session | undefined {
    const s = (token ? this.byToken.get(token) : undefined) ?? (key ? this.byKey.get(key) : undefined)
    if (!s) return undefined
    if (this.now() - s.seen > this.idle) { this.close(s); return undefined }
    s.seen = this.now()
    return s
  }

  close(s: Session): void {
    this.byToken.delete(s.token)
    this.byKey.delete(s.key)
  }

  closeAll(): void {
    this.byToken.clear()
    this.byKey.clear()
  }

  private prune(): void {
    for (const s of [...this.byToken.values()]) if (this.now() - s.seen > this.idle) this.close(s)
  }
}

/** Append one query parameter to a URL that may or may not have a query yet. */
export function withParam(url: string, name: string, value: string): string {
  const join = url.endsWith('?') || url.endsWith('&') ? '' : url.includes('?') ? '&' : '?'
  return `${url}${join}${name}=${encodeURIComponent(value)}`
}

/** Hide session keys in a URL that is about to be logged. */
export function redactUrl(url: string): string {
  return url.replace(/([?&]vk=)[^&]*/g, '$1***')
}
