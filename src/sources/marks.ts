import { db } from '../db.ts'
import { ids } from './local.ts'

/**
 * Marks: "watched" and "my list".
 *
 * Watched is not a separate flag but the same `progress` rows playback
 * writes, so marking a film watched by hand and reaching its end are the same
 * fact. A work is watched when every file that counts is finished: a film's
 * best file, every episode of a show. My List is its own table keyed by work
 * id, since it is a wish, not a history.
 */

const FINISHED = `(p.watched = 1 OR (m.duration > 0 AND p.position >= m.duration * 0.9))`

const selectFinished = db.prepare(`
  SELECT p.media_id FROM progress p JOIN media m ON m.id = p.media_id WHERE ${FINISHED}
`)
const selectProgress = db.prepare(`
  SELECT p.media_id, p.position, m.duration FROM progress p JOIN media m ON m.id = p.media_id
  WHERE p.watched = 0 AND p.position > 30 AND (m.duration IS NULL OR p.position < m.duration * 0.95)
`)

/** Media ids that count as seen. */
export function finishedIds(): Set<number> {
  return new Set((selectFinished.all() as unknown as { media_id: number }[]).map((r) => r.media_id))
}

/** Media ids part-way through, with how far (0..1). */
export function partialProgress(): Map<number, number> {
  const out = new Map<number, number>()
  for (const r of selectProgress.all() as unknown as { media_id: number; position: number; duration: number | null }[]) {
    if (r.duration && r.duration > 0) out.set(r.media_id, Math.min(1, r.position / r.duration))
  }
  return out
}

const markRow = db.prepare(`
  INSERT INTO progress (media_id, position, watched, updated_at) VALUES (?, 0, 1, ?)
  ON CONFLICT(media_id) DO UPDATE SET position = 0, watched = 1, updated_at = excluded.updated_at
`)
const unmarkRow = db.prepare('DELETE FROM progress WHERE media_id = ?')

const movieFiles = db.prepare(`SELECT id FROM media WHERE kind = 'movie' AND missing = 0 AND title_key = ?`)
const episodeFiles = db.prepare(`SELECT id FROM media WHERE kind = 'episode' AND missing = 0 AND title_key = ?`)
const seriesFiles = db.prepare(`
  SELECT m.id FROM media m
  LEFT JOIN metadata md ON md.key = 'series:' || m.series_title AND md.miss = 0
  WHERE m.kind = 'episode' AND m.missing = 0 AND COALESCE(md.name, m.series_title) = ?
`)

/** The files a work id stands for. */
export function filesOf(id: string): number[] {
  const parsed = ids.parse(id)
  if (!parsed) return []
  const stmt = parsed.kind === 'movie' ? movieFiles : parsed.kind === 'episode' ? episodeFiles : parsed.kind === 'series' ? seriesFiles : null
  if (!stmt) return []
  return (stmt.all(parsed.value) as unknown as { id: number }[]).map((r) => r.id)
}

/** Mark a film, an episode or a whole show watched or unwatched. Returns how many files changed. */
export function setWatched(id: string, watched: boolean): number {
  const files = filesOf(id)
  const now = Date.now()
  db.exec('BEGIN')
  try {
    for (const f of files) watched ? markRow.run(f, now) : unmarkRow.run(f)
    db.exec('COMMIT')
  } catch (err) {
    db.exec('ROLLBACK')
    throw err
  }
  return files.length
}

// ---- My List

const listAll = db.prepare('SELECT id FROM watchlist ORDER BY added_at DESC')
const listAdd = db.prepare('INSERT OR IGNORE INTO watchlist (id, added_at) VALUES (?, ?)')
const listRemove = db.prepare('DELETE FROM watchlist WHERE id = ?')

export function watchlistIds(): string[] {
  return (listAll.all() as unknown as { id: string }[]).map((r) => r.id)
}
export function addToList(id: string): void { listAdd.run(id, Date.now()) }
export function removeFromList(id: string): void { listRemove.run(id) }
