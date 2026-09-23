import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export type LibraryKind = 'movies' | 'tv' | 'music' | 'mixed'

export interface Library {
  name: string
  path: string
  kind: LibraryKind
}

export interface Config {
  port: number
  host: string
  dataDir: string
  libraries: Library[]
  ffmpeg: string
  ffprobe: string
  /** Hardware encoder used for transcoding. Detected at startup. */
  hwaccel: 'qsv' | 'nvenc' | 'none'
  /**
   * TMDb v3 API key, for posters and descriptions. Read from the environment
   * first so the key need not live in a file at all. Metadata lookup is simply
   * skipped when absent -- everything else works without it.
   */
  tmdbApiKey?: string
  /**
   * DLNA/UPnP media server, so TVs find Marquee in their own media player
   * without a browser or an app. `host` pins the advertised LAN address when
   * the machine has several; otherwise the first non-internal IPv4 is used.
   */
  dlna: { enabled: boolean; name: string; host?: string }
}

const CONFIG_PATH = resolve(process.cwd(), 'marquee.config.json')

const DEFAULTS: Config = {
  port: 8080,
  host: '0.0.0.0',
  dataDir: resolve(process.cwd(), 'data'),
  libraries: [],
  ffmpeg: 'ffmpeg',
  ffprobe: 'ffprobe',
  hwaccel: 'qsv',
  dlna: { enabled: true, name: 'Marquee' },
}

export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) return { ...DEFAULTS }
  const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as Partial<Config>
  return {
    ...DEFAULTS,
    ...raw,
    tmdbApiKey: process.env.TMDB_API_KEY ?? raw.tmdbApiKey,
    dlna: { ...DEFAULTS.dlna, ...(raw.dlna ?? {}) },
    libraries: (raw.libraries ?? []).map((l) => ({ ...l, path: resolve(l.path) })),
  }
}

export const config = loadConfig()
