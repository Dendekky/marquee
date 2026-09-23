import dgram from 'node:dgram'
import { networkInterfaces } from 'node:os'

/**
 * SSDP: the discovery half of UPnP.
 *
 * A TV learns about media servers two ways, and both are needed in practice:
 * it multicasts an M-SEARCH and we answer it by unicast, and it also listens
 * for the periodic NOTIFY "alive" announcements we multicast on our own.
 * Windows runs its own SSDP listener on the same port, which is why the
 * socket binds with address reuse.
 */

const MULTICAST = '239.255.255.250'
const PORT = 1900
const MAX_AGE = 1800
const NOTIFY_INTERVAL_MS = 60_000

export const DEVICE_TYPE = 'urn:schemas-upnp-org:device:MediaServer:1'
export const CD_SERVICE = 'urn:schemas-upnp-org:service:ContentDirectory:1'
export const CM_SERVICE = 'urn:schemas-upnp-org:service:ConnectionManager:1'
export const SERVER_HEADER = 'UPnP/1.0 DLNADOC/1.50 Marquee/0.1'

export interface SsdpOptions {
  uuid: string
  /** Absolute URL of the device description document. */
  location: string
  /** LAN address to advertise from. */
  host: string
  log: { info: (msg: string) => void; warn: (msg: string) => void }
}

export interface SsdpHandle {
  stop(): Promise<void>
}

export function lanAddress(preferred?: string): string | undefined {
  if (preferred) return preferred
  for (const iface of Object.values(networkInterfaces())) {
    for (const net of iface ?? []) {
      // Skip link-local 169.254.x addresses: virtual adapters that lead nowhere.
      if (net.family === 'IPv4' && !net.internal && !net.address.startsWith('169.254.')) {
        return net.address
      }
    }
  }
  return undefined
}

/** Every (NT/ST, USN) pair this device answers for. */
function targets(uuid: string): [string, string][] {
  const udn = `uuid:${uuid}`
  return [
    ['upnp:rootdevice', `${udn}::upnp:rootdevice`],
    [udn, udn],
    [DEVICE_TYPE, `${udn}::${DEVICE_TYPE}`],
    [CD_SERVICE, `${udn}::${CD_SERVICE}`],
    [CM_SERVICE, `${udn}::${CM_SERVICE}`],
  ]
}

export function startSsdp(opts: SsdpOptions): SsdpHandle {
  const { uuid, location, host, log } = opts
  const all = targets(uuid)

  // Listener for M-SEARCH: bound to the wildcard address so multicast arrives,
  // joined on the LAN interface so the right adapter is used.
  const listener = dgram.createSocket({ type: 'udp4', reuseAddr: true })
  // Sender for our own announcements, pinned to the LAN address.
  const sender = dgram.createSocket({ type: 'udp4', reuseAddr: true })

  let notifyTimer: NodeJS.Timeout | undefined
  let ready = false

  const headersFor = (kind: 'response' | 'alive' | 'byebye', st: string, usn: string): string => {
    const common = [`USN: ${usn}`, `Content-Length: 0`]
    if (kind === 'response') {
      return [
        'HTTP/1.1 200 OK',
        `CACHE-CONTROL: max-age=${MAX_AGE}`,
        `DATE: ${new Date().toUTCString()}`,
        'EXT:',
        `LOCATION: ${location}`,
        `SERVER: ${SERVER_HEADER}`,
        `ST: ${st}`,
        ...common,
      ].join('\r\n') + '\r\n\r\n'
    }
    const lines = [
      'NOTIFY * HTTP/1.1',
      `HOST: ${MULTICAST}:${PORT}`,
      `NT: ${st}`,
      `NTS: ssdp:${kind}`,
    ]
    if (kind === 'alive') {
      lines.push(`CACHE-CONTROL: max-age=${MAX_AGE}`, `LOCATION: ${location}`, `SERVER: ${SERVER_HEADER}`)
    }
    return [...lines, ...common].join('\r\n') + '\r\n\r\n'
  }

  const notify = (kind: 'alive' | 'byebye'): Promise<void> =>
    new Promise((resolve) => {
      let pending = all.length
      for (const [nt, usn] of all) {
        sender.send(Buffer.from(headersFor(kind, nt, usn)), PORT, MULTICAST, () => {
          if (--pending === 0) resolve()
        })
      }
    })

  listener.on('message', (msg, rinfo) => {
    const text = msg.toString('latin1')
    if (!text.startsWith('M-SEARCH')) return
    const st = /^ST:\s*(.+?)\s*$/im.exec(text)?.[1]
    if (!st) return

    const matches =
      st === 'ssdp:all' ? all : all.filter(([nt]) => nt.toLowerCase() === st.toLowerCase())
    if (matches.length === 0) return

    // The spec asks responders to spread replies over the searcher's MX
    // window; a short random delay is enough to avoid a burst.
    const mx = Math.min(5, Number(/^MX:\s*(\d+)/im.exec(text)?.[1] ?? 1))
    setTimeout(() => {
      for (const [nt, usn] of matches) {
        const reply = Buffer.from(headersFor('response', st === 'ssdp:all' ? nt : st, usn))
        listener.send(reply, rinfo.port, rinfo.address)
      }
    }, Math.random() * mx * 300)
  })

  listener.on('error', (err) => log.warn(`SSDP listener error: ${err.message}`))
  sender.on('error', (err) => log.warn(`SSDP sender error: ${err.message}`))

  listener.bind(PORT, '0.0.0.0', () => {
    try {
      listener.addMembership(MULTICAST, host)
    } catch (err) {
      log.warn(`SSDP could not join multicast group on ${host}: ${(err as Error).message}`)
    }
  })

  sender.bind(0, host, () => {
    try {
      sender.setMulticastInterface(host)
      sender.setMulticastTTL(4)
    } catch (err) {
      log.warn(`SSDP sender setup: ${(err as Error).message}`)
    }
    ready = true
    // Announce now, then keep announcing well inside the max-age window.
    void notify('alive')
    notifyTimer = setInterval(() => void notify('alive'), NOTIFY_INTERVAL_MS)
    log.info(`DLNA advertising as uuid:${uuid} at ${location}`)
  })

  return {
    async stop() {
      if (notifyTimer) clearInterval(notifyTimer)
      // A byebye lets TVs drop us immediately instead of after max-age.
      if (ready) await notify('byebye')
      await new Promise<void>((r) => listener.close(() => r()))
      await new Promise<void>((r) => sender.close(() => r()))
    },
  }
}
