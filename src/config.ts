import { existsSync, readFileSync } from 'node:fs'
import { resolve } from 'node:path'

export type LibraryKind = 'movies' | 'tv' | 'music' | 'mixed'

export interface Library {
  name: string
  path: string
  kind: LibraryKind
  /**
   * A private library: indexed and playable, but shown only behind the PIN
   * screen. Never in the catalog, search, DLNA or metadata lookups (vault/).
   */
  locked?: boolean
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
  /**
   * On-demand subtitle download from the player's subtitle menu. Each provider
   * is optional; with none configured the menu simply has no "find" entry.
   * Keys can also come from OPENSUBTITLES_API_KEY and SUBDL_API_KEY.
   */
  subtitles: {
    /** ISO 639-1 codes to search, first is the default. */
    languages: string[]
    opensubtitles?: { apiKey: string; username?: string; password?: string }
    subdl?: { apiKey: string }
  }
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
  subtitles: { languages: ['en'] },
}

export function loadConfig(): Config {
  if (!existsSync(CONFIG_PATH)) return { ...DEFAULTS }
  const raw = JSON.parse(readFileSync(CONFIG_PATH, 'utf8')) as Partial<Config>
  return {
    ...DEFAULTS,
    ...raw,
    tmdbApiKey: process.env.TMDB_API_KEY ?? raw.tmdbApiKey,
    dlna: { ...DEFAULTS.dlna, ...(raw.dlna ?? {}) },
    subtitles: subtitleConfig(raw.subtitles),
    libraries: (raw.libraries ?? []).map((l) => ({ ...l, path: resolve(l.path) })),
  }
}

function subtitleConfig(raw: Partial<Config['subtitles']> | undefined): Config['subtitles'] {
  const os = process.env.OPENSUBTITLES_API_KEY ?? raw?.opensubtitles?.apiKey
  const sd = process.env.SUBDL_API_KEY ?? raw?.subdl?.apiKey
  return {
    languages: raw?.languages?.length ? raw.languages.map((l) => l.toLowerCase()) : DEFAULTS.subtitles.languages,
    ...(os ? { opensubtitles: { ...raw?.opensubtitles, apiKey: os } } : {}),
    ...(sd ? { subdl: { apiKey: sd } } : {}),
  }
}

export const config = loadConfig()
