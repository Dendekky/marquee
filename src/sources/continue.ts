import { db } from '../db.ts'

export interface ContinueEntry {
  mediaId: number
  position: number
  duration: number | null
  type: 'movie' | 'series'
  /** The work id the detail page and player address. */
  id: string
  seriesId?: string
  name: string
  subtitle?: string
  poster: string
  backdrop: string
}

interface Row {
  mediaId: number
  position: number
  duration: number | null
  kind: string
  title_key: string
  title: string
  series_title: string | null
  season: number | null
  episode: number | null
  poster: string | null
  backdrop: string | null
  metaName: string | null
}

const query = db.prepare(`
  SELECT p.media_id AS mediaId, p.position, m.duration,
         m.kind, m.title_key, m.title, m.series_title, m.season, m.episode,
         md.poster, md.backdrop, md.name AS metaName
  FROM progress p
  JOIN media m ON m.id = p.media_id
  LEFT JOIN metadata md
    ON md.miss = 0
   AND md.key = CASE WHEN m.kind = 'episode'
                     THEN 'series:' || m.series_title
                     ELSE m.title_key END
  WHERE p.watched = 0 AND p.position > 30 AND m.missing = 0
    AND (m.duration IS NULL OR p.position < m.duration * 0.95)
  ORDER BY p.updated_at DESC
  LIMIT 20
`)

/**
 * Partially watched items, most recent first: between 30 seconds in and 95%
 * through, and not marked watched. Derived from `progress` on every call
 * rather than stored, so it can never drift from the truth.
 */
export function continueWatching(): ContinueEntry[] {
  const pad = (n: number | null) => String(n ?? 0).padStart(2, '0')

  return (query.all() as unknown as Row[]).map((r) => {
    const episode = r.kind === 'episode'
    return {
      mediaId: r.mediaId,
      position: r.position,
      duration: r.duration,
      type: episode ? 'series' : 'movie',
      id: `${episode ? 'local:episode:' : 'local:movie:'}${encodeURIComponent(r.title_key)}`,
      seriesId: episode ? `local:series:${encodeURIComponent(r.metaName ?? r.series_title ?? '')}` : undefined,
      name: episode ? (r.metaName ?? r.series_title ?? r.title) : (r.metaName ?? r.title),
      subtitle: episode ? `S${pad(r.season)}E${pad(r.episode)} · ${r.title}` : undefined,
      poster: r.poster ?? `/api/thumb/${r.mediaId}`,
      backdrop: r.backdrop ?? `/api/thumb/${r.mediaId}`,
    }
  })
}
