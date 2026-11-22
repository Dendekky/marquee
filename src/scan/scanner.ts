import { readdir, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { existsSync } from 'node:fs'
import { join, extname, basename, parse, dirname, relative } from 'node:path'
import { config, type Library } from '../config.ts'
import { db, episodeKey, titleKey } from '../db.ts'
import { cleanFolderName, numericSuffix, parseName, privateTitle } from './parse.ts'
import { probe } from './probe.ts'
import { describeSidecar, findSidecars } from './subtitles.ts'

const VIDEO_EXT = new Set([
  '.mkv', '.mp4', '.m4v', '.avi', '.mov', '.wmv', '.flv',
  '.webm', '.mpg', '.mpeg', '.m2ts', '.ts', '.vob', '.ogv', '.divx',
])

/** Directories that never contain primary content. */
const SKIP_DIR = /^(\.|@eadir|extras?|featurettes?|sample|subs?|subtitles?|behind the scenes|trailers?|deleted scenes|\$recycle\.bin|system volume information)$/i

/** Files that are not the main feature. */
const SKIP_FILE = /(^|[\s._-])(sample|trailer|rarbg|proof|screens?)([\s._-]|$)/i

export interface ScanStats {
  libraries: number
  skippedOffline: string[]
  found: number
  added: number
  /** Files recognised at a new path by size and mtime: history kept. */
  moved: number
  updated: number
  markedMissing: number
  probed: number
  subtitles: number
  promotedToEpisodes?: number
  orphansRemoved?: number
}

/** In a locked library only the filesystem's own housekeeping is skipped. */
const SYSTEM_DIR = /^(\..*|@eadir|\$recycle\.bin|system volume information)$/i

/**
 * `everything`: a locked library is taken as it is. The rules that keep
 * samples, trailers and extras out of a film library would throw away
 * ordinary clips there.
 */
async function* walk(dir: string, depth = 0, everything = false): AsyncGenerator<string> {
  if (depth > 12) return // guard against symlink loops

  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch {
    return // unreadable directory (permissions, disconnected mid-scan)
  }

  for (const entry of entries) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      if ((everything ? SYSTEM_DIR : SKIP_DIR).test(entry.name)) continue
      yield* walk(full, depth + 1, everything)
    } else if (entry.isFile()) {
      if (!VIDEO_EXT.has(extname(entry.name).toLowerCase())) continue
      if (!everything && SKIP_FILE.test(basename(entry.name, extname(entry.name)))) continue
      yield full
    }
  }
}

const selectByPath = db.prepare('SELECT id, size, mtime, probed FROM media WHERE path = ?')

const insertMedia = db.prepare(`
  INSERT INTO media (path, library, kind, title, year, series_title, season, episode,
                     title_key, folder, size, mtime, container, added_at, missing)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
`)

// Upserts rather than delete-and-insert, so a subtitle keeps its row id -- and
// with it any timing correction the viewer has saved -- across rescans.
const upsertSidecar = db.prepare(`
  INSERT INTO subtitle (media_id, path, stream_ix, lang, label, forced)
  VALUES (?, ?, NULL, ?, ?, ?)
  ON CONFLICT(media_id, path) WHERE path IS NOT NULL
  DO UPDATE SET lang = excluded.lang, label = excluded.label, forced = excluded.forced
`)
const upsertEmbedded = db.prepare(`
  INSERT INTO subtitle (media_id, path, stream_ix, lang, label, forced)
  VALUES (?, NULL, ?, ?, ?, ?)
  ON CONFLICT(media_id, stream_ix) WHERE stream_ix IS NOT NULL
  DO UPDATE SET lang = excluded.lang, label = excluded.label, forced = excluded.forced
`)
/**
 * Register a sidecar that appeared outside a scan (a subtitle just downloaded
 * from the player). Same labelling and the same upsert as the scanner, so a
 * later scan finds the row already there and keeps it.
 */
export function indexSidecar(mediaId: number, videoPath: string, sidecarPath: string): number {
  const d = describeSidecar(parse(videoPath).name, parse(sidecarPath).name)
  upsertSidecar.run(mediaId, sidecarPath, d.lang ?? null, d.label, d.forced ? 1 : 0)
  const row = db.prepare('SELECT id FROM subtitle WHERE media_id = ? AND path = ?').get(mediaId, sidecarPath) as { id: number }
  return row.id
}

// Rows for sidecar files that have since been deleted, or streams no longer
// present, are removed by exclusion from the set just seen.
const pruneSidecars = db.prepare(`
  DELETE FROM subtitle WHERE media_id = ? AND path IS NOT NULL
    AND path NOT IN (SELECT value FROM json_each(?))
`)
const pruneEmbedded = db.prepare(`
  DELETE FROM subtitle WHERE media_id = ? AND stream_ix IS NOT NULL
    AND stream_ix NOT IN (SELECT value FROM json_each(?))
`)

/**
 * The first path segment beneath the library root, which is how box sets and
 * franchises present themselves on disk ("007.James.Bond.Complete.Set/...").
 * Null when the file sits directly in the root.
 */
function topFolder(libraryPath: string, filePath: string): string | null {
  const rel = filePath.slice(libraryPath.length).replace(/^[\\/]+/, '')
  const parts = rel.split(/[\\/]/)
  return parts.length > 1 ? parts[0] : null
}

const touchMedia = db.prepare(
  'UPDATE media SET size = ?, mtime = ?, missing = 0, probed = 0 WHERE id = ?',
)

const clearMissing = db.prepare('UPDATE media SET missing = 0 WHERE id = ?')

const applyProbe = db.prepare(`
  UPDATE media SET duration = ?, width = ?, height = ?, video_codec = ?,
                   audio_codec = ?, container = COALESCE(?, container), audio_streams = ?, chapters = ?,
                   bit_depth = ?, hdr = ?, probed = 1
  WHERE id = ?
`)

// A file that vanished from one path and appeared at another with the same
// size and mtime is the same file, renamed or moved. Keeping its row keeps its
// watch history, subtitle timing and arrival date; a fresh row would call it
// a brand-new, never-watched title.
const selectTwin = db.prepare(
  'SELECT id, path FROM media WHERE library = ? AND size = ? AND mtime = ? AND path <> ?',
)
const adoptMedia = db.prepare(`
  UPDATE media SET path = ?, kind = ?, title = ?, year = ?, series_title = ?, season = ?, episode = ?,
                   title_key = ?, folder = ?, missing = 0
  WHERE id = ?
`)
const selectSidecarsOf = db.prepare('SELECT id, path FROM subtitle WHERE media_id = ? AND path IS NOT NULL')
const moveSidecar = db.prepare('UPDATE subtitle SET path = ? WHERE id = ?')


const promoteToEpisode = db.prepare(`
  UPDATE media SET kind = 'episode', series_title = ?, season = 1, episode = ?,
                   title = ?, title_key = ?, year = NULL
  WHERE id = ?
`)

/**
 * Reclassify folders that are really one series numbered straight through.
 *
 * Plenty of shows ship as "demon slayer 001.mp4", "1.mkv" or
 * "shingeki-no-kyojin01-lq.mp4" -- no season marker, no "episode" keyword,
 * nothing a filename-level rule could safely act on. "Rocky 4" and "Alien 3"
 * look identical to those in isolation.
 *
 * Folder context resolves it. A folder holding several year-less files that
 * are each distinguished only by a number is a series, not a set of films:
 * real film collections carry years, which is what keeps box sets like the
 * Bond set out of this.
 */
function inferNumberedSeries(libraries: Library[]): number {
  if (libraries.length === 0) return 0

  const names = libraries.map((l) => l.name)
  const placeholders = names.map(() => '?').join(',')
  const candidates = db
    .prepare(
      `SELECT id, path, folder, year FROM media
       WHERE kind = 'movie' AND missing = 0 AND folder IS NOT NULL
         AND library IN (${placeholders})`,
    )
    .all(...(names as never[])) as unknown as {
    id: number
    path: string
    folder: string
    year: number | null
  }[]

  const byFolder = new Map<string, typeof candidates>()
  for (const row of candidates) {
    const list = byFolder.get(row.folder)
    if (list) list.push(row)
    else byFolder.set(row.folder, [row])
  }

  let promoted = 0

  for (const [folder, group] of byFolder) {
    if (group.length < 3) continue
    // Any year at all suggests films, not episodes.
    if (group.some((r) => r.year !== null)) continue

    const numbered = group
      .map((r) => {
        const episode = numericSuffix(basename(r.path, extname(r.path)))
        return episode === null ? null : { row: r, episode }
      })
      .filter((x): x is { row: (typeof group)[number]; episode: number } => x !== null)

    if (numbered.length < group.length * 0.8) continue

    // The numbers must vary: a folder whose files all yield the same value had
    // something other than an episode number extracted. Duplicates beyond that
    // are expected and desirable -- several files per episode is precisely the
    // case this exists to collapse -- so no ratio is imposed here. Junk like
    // "360p" is already excluded by numericSuffix.
    const distinct = new Set(numbered.map((n) => n.episode))
    if (distinct.size < 3) continue

    const seriesTitle = cleanFolderName(folder)
    for (const { row, episode } of numbered) {
      promoteToEpisode.run(
        seriesTitle,
        episode,
        `Episode ${episode}`,
        episodeKey(seriesTitle, 1, episode),
        row.id,
      )
      promoted++
    }
  }

  return promoted
}

/**
 * Index every configured library.
 *
 * An offline library root is skipped wholesale and its rows are left untouched.
 * This is deliberate: external drives disappear routinely, and treating an
 * unplugged drive as "everything was deleted" would wipe watch history and
 * make the library flicker in and out of existence between scans.
 */
export interface ScanOptions {
  /** Re-run ffprobe on every file, not only new or changed ones. */
  reprobe?: boolean
}

export async function scan(options: ScanOptions = {}): Promise<ScanStats> {
  const stats: ScanStats = {
    libraries: 0,
    skippedOffline: [],
    found: 0,
    added: 0,
    moved: 0,
    updated: 0,
    markedMissing: 0,
    probed: 0,
    subtitles: 0,
  }

  // Rows for libraries no longer in the config are orphans: nothing will ever
  // rescan them, so without this they would haunt the catalog permanently.
  // Distinct from an offline drive, which stays configured and comes back.
  if (config.libraries.length > 0) {
    const configured = config.libraries.map((l) => l.name)
    const placeholders = configured.map(() => '?').join(',')
    const removed = db
      .prepare(`DELETE FROM media WHERE library NOT IN (${placeholders})`)
      .run(...configured)
    if (removed.changes) stats.orphansRemoved = Number(removed.changes)
  }

  // A row's kind must agree with its library's lock. When the lock is switched
  // on or off for a library that is already indexed, its rows are dropped and
  // indexed again under the new rules, so nothing private lingers in the
  // catalog and nothing public stays hidden.
  if (config.libraries.length > 0) {
    const locked = config.libraries.filter((l) => l.locked).map((l) => l.name)
    const marks = locked.map(() => '?').join(',')
    const stale = db
      .prepare(
        locked.length
          ? `DELETE FROM media WHERE (kind = 'private') <> (library IN (${marks}))`
          : `DELETE FROM media WHERE kind = 'private'`,
      )
      .run(...locked)
    if (stale.changes) stats.orphansRemoved = (stats.orphansRemoved ?? 0) + Number(stale.changes)
  }

  const online: Library[] = []
  for (const lib of config.libraries) {
    if (existsSync(lib.path)) online.push(lib)
    else stats.skippedOffline.push(lib.name)
  }
  stats.libraries = online.length

  const seen = new Set<string>()
  // Every file seen goes through the worker pool; `probe` says whether it
  // needs ffprobe or only a sidecar-subtitle refresh.
  const toProbe: { id: number; path: string; probe: boolean }[] = []

  for (const lib of online) {
    for await (const path of walk(lib.path, 0, lib.locked)) {
      stats.found++
      seen.add(path)

      let info
      try {
        info = await stat(path)
      } catch {
        continue
      }

      const size = info.size
      const mtime = Math.floor(info.mtimeMs)
      const existing = selectByPath.get(path) as
        | { id: number; size: number; mtime: number; probed: number }
        | undefined

      if (existing) {
        if (existing.size !== size || existing.mtime !== mtime) {
          touchMedia.run(size, mtime, existing.id)
          stats.updated++
          toProbe.push({ id: existing.id, path, probe: true })
        } else {
          clearMissing.run(existing.id)
          // Unchanged files still get their sidecar subtitles refreshed:
          // .srt files come and go independently of the video.
          toProbe.push({ id: existing.id, path, probe: options.reprobe || !existing.probed })
        }
        continue
      }

      // A locked library is not parsed for titles, years or episode numbers:
      // each file is simply itself, named as it is on disk and never grouped.
      const parsed: { kind: string; title: string; year?: number; seriesTitle?: string; season?: number; episode?: number } =
        lib.locked ? { kind: 'private', title: privateTitle(path) } : parseName(path)
      const key = lib.locked
        ? `private:${createHash('sha1').update(path).digest('hex').slice(0, 16)}`
        : parsed.kind === 'episode'
          ? episodeKey(parsed.seriesTitle ?? 'unknown', parsed.season ?? 0, parsed.episode ?? 0)
          : titleKey(parsed.title, parsed.year)

      const twin = (selectTwin.all(lib.name, size, mtime, path) as { id: number; path: string }[])
        .find((t) => !existsSync(t.path))
      if (twin) {
        adoptMedia.run(
          path, parsed.kind, parsed.title, parsed.year ?? null, parsed.seriesTitle ?? null,
          parsed.season ?? null, parsed.episode ?? null, key, topFolder(lib.path, path), twin.id,
        )
        // Sidecars that moved along with it keep their rows (and timing fixes).
        const oldDir = dirname(twin.path)
        const newDir = dirname(path)
        for (const s of selectSidecarsOf.all(twin.id) as { id: number; path: string }[]) {
          const candidate = join(newDir, relative(oldDir, s.path))
          if (candidate !== s.path && existsSync(candidate)) moveSidecar.run(candidate, s.id)
        }
        stats.moved++
        toProbe.push({ id: twin.id, path, probe: options.reprobe ?? false })
        continue
      }

      const result = insertMedia.run(
        path,
        lib.name,
        parsed.kind,
        parsed.title,
        parsed.year ?? null,
        parsed.seriesTitle ?? null,
        parsed.season ?? null,
        parsed.episode ?? null,
        key,
        topFolder(lib.path, path),
        size,
        mtime,
        extname(path).slice(1).toLowerCase(),
        Date.now(),
      )
      stats.added++
      toProbe.push({ id: Number(result.lastInsertRowid), path, probe: true })
    }
  }

  // Folder-level series inference runs after every file is indexed: it needs
  // to see a whole folder at once to tell a numbered series from a box set.
  stats.promotedToEpisodes = inferNumberedSeries(online.filter((l) => !l.locked))

  // Only consider rows belonging to libraries that were actually online.
  if (online.length > 0) {
    const names = online.map((l) => l.name)
    const placeholders = names.map(() => '?').join(',')
    const rows = db
      .prepare(`SELECT id, path FROM media WHERE missing = 0 AND library IN (${placeholders})`)
      .all(...names) as { id: number; path: string }[]

    const markMissing = db.prepare('UPDATE media SET missing = 1 WHERE id = ?')
    for (const row of rows) {
      if (!seen.has(row.path)) {
        markMissing.run(row.id)
        stats.markedMissing++
      }
    }
  }

  // Probe after indexing, so the library is browsable immediately.
  //
  // Probing is the slow half of a scan: each file costs an ffprobe process and
  // a seek on the drive. Serially, a few thousand files on an external disk
  // takes the better part of an hour. A small amount of concurrency overlaps
  // process startup with I/O wait; too much just thrashes the drive head.
  const CONCURRENCY = 6
  let cursor = 0
  const dirCache = new Map<string, string[]>()

  async function probeWorker(): Promise<void> {
    while (cursor < toProbe.length) {
      const item = toProbe[cursor++]

      const sidecars = await findSidecars(item.path, dirCache)
      for (const sidecar of sidecars) {
        upsertSidecar.run(item.id, sidecar.path, sidecar.lang ?? null, sidecar.label, sidecar.forced ? 1 : 0)
        stats.subtitles++
      }
      pruneSidecars.run(item.id, JSON.stringify(sidecars.map((s) => s.path)))

      if (!item.probe) continue

      const result = await probe(item.path)
      if (!result) continue

      const streamIndexes: number[] = []
      for (const embedded of result.subtitles) {
        // Bitmap subtitles (PGS, VobSub) cannot become WebVTT without OCR.
        if (!embedded.textBased) continue
        upsertEmbedded.run(item.id, embedded.streamIndex, embedded.lang ?? null, embedded.label, embedded.forced ? 1 : 0)
        streamIndexes.push(embedded.streamIndex)
        stats.subtitles++
      }
      pruneEmbedded.run(item.id, JSON.stringify(streamIndexes))

      applyProbe.run(
        result.duration ?? null,
        result.width ?? null,
        result.height ?? null,
        result.videoCodec ?? null,
        result.audioCodec ?? null,
        result.container ?? null,
        JSON.stringify(result.audio),
        JSON.stringify(result.chapters),
        result.bitDepth ?? null,
        result.hdr === undefined ? null : result.hdr ? 1 : 0,
        item.id,
      )
      stats.probed++
    }
  }

  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, toProbe.length) }, probeWorker),
  )

  return stats
}
