import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { FastifyInstance } from 'fastify'
import { config } from '../config.ts'
import { registerDlnaRoutes } from './routes.ts'
import { lanAddress, startSsdp, type SsdpHandle } from './ssdp.ts'

/**
 * The device UUID must survive restarts: a TV remembers servers by UDN, and a
 * fresh one each launch would leave it with a growing list of dead entries.
 */
function persistentUuid(): string {
  const file = join(config.dataDir, 'dlna.json')
  try {
    if (existsSync(file)) {
      const saved = JSON.parse(readFileSync(file, 'utf8')) as { uuid?: string }
      if (saved.uuid) return saved.uuid
    }
  } catch {
    // Unreadable file: fall through and write a fresh one.
  }
  const uuid = randomUUID()
  writeFileSync(file, JSON.stringify({ uuid }, null, 2))
  return uuid
}

const uuid = persistentUuid()

/** Add the HTTP routes. Must run before the server starts listening. */
export function registerDlna(app: FastifyInstance): void {
  if (!config.dlna.enabled) return
  // UPnP eventing uses two HTTP methods Fastify does not enable by default.
  app.addHttpMethod('SUBSCRIBE')
  app.addHttpMethod('UNSUBSCRIBE')
  registerDlnaRoutes(app, uuid)
}

/** Begin advertising. Run after the server is listening, so LOCATION is live. */
export function startDlna(app: FastifyInstance): SsdpHandle | undefined {
  if (!config.dlna.enabled) return undefined

  const host = lanAddress(config.dlna.host)
  if (!host) {
    app.log.warn('DLNA: no LAN address found; not advertising')
    return undefined
  }

  return startSsdp({
    uuid,
    host,
    location: `http://${host}:${config.port}/dlna/device.xml`,
    log: { info: (m) => app.log.info(m), warn: (m) => app.log.warn(m) },
  })
}
