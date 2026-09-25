/**
 * Subtitle providers: sites that index subtitle files by film or episode and
 * hand them out on request. Each is wrapped behind the same two calls so the
 * player's "Find subtitles" menu can merge several and never care which one
 * answered.
 */

export interface SubtitleQuery {
  kind: 'movie' | 'episode'
  title: string
  year?: number
  /** TMDb id of the film, or of the show for an episode. */
  tmdbId?: number
  season?: number
  episode?: number
  /** OpenSubtitles moviehash of the exact file, when it could be computed. */
  hash?: string
  size?: number
  /** ISO 639-1, lowercase. */
  lang: string
  /** The video's file name without extension, for release matching. */
  stem: string
}

export interface SubtitleCandidate {
  provider: string
  /** Provider-specific handle needed to fetch it. Opaque to callers. */
  id: string
  lang: string
  language: string
  release: string
  downloads?: number
  hearingImpaired: boolean
  /** The provider says this file was made for the exact video file. */
  hashMatch: boolean
  fps?: number
  /** Computed ranking; higher first. */
  score: number
}

export interface SubtitleProvider {
  id: string
  name: string
  search(q: SubtitleQuery): Promise<SubtitleCandidate[]>
  /** Resolve to the subtitle text (SRT, VTT or ASS) and the name it came with. */
  download(candidate: SubtitleCandidate): Promise<{ text: string; filename: string; remaining?: number }>
}

export class ProviderError extends Error {
  readonly status?: number
  constructor(message: string, status?: number) {
    super(message)
    this.status = status
  }
}

/**
 * Token overlap between a subtitle's release name and the video's file name:
 * a sub labelled "YIFY 720p BluRay" against a file called the same is almost
 * certainly timed for it. Scored 0..1.
 */
export function releaseAffinity(release: string, stem: string): number {
  const tok = (s: string) => new Set(s.toLowerCase().split(/[^a-z0-9]+/).filter((t) => t.length > 1))
  const a = tok(release)
  const b = tok(stem)
  if (a.size === 0 || b.size === 0) return 0
  let hit = 0
  for (const t of a) if (b.has(t)) hit++
  return hit / Math.min(a.size, b.size)
}

export function scoreCandidate(c: Omit<SubtitleCandidate, 'score'>, q: SubtitleQuery): number {
  return (
    (c.hashMatch ? 1000 : 0) +
    releaseAffinity(c.release, q.stem) * 100 +
    Math.log10((c.downloads ?? 0) + 1) * 4 -
    (c.hearingImpaired ? 1 : 0)
  )
}
