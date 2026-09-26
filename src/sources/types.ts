/**
 * The source abstraction.
 *
 * Every provider of watchable content -- the local disk library, a public
 * domain archive, anything added later -- implements this interface. The
 * server and UI never special-case one: browsing asks each source for a
 * catalog, and pressing play asks each source how it would deliver the item.
 *
 * Deliberately close in shape to Stremio's addon protocol, so an existing
 * addon can be wrapped by an adapter rather than reimplemented.
 */

/**
 * `collection` is a grouping of works that ship together on disk -- a box set,
 * a franchise folder. It behaves like any other catalog entry: a card that
 * opens to reveal its contents.
 */
export type MediaType = 'movie' | 'series' | 'collection'

/** A card in a grid. Cheap to produce: no per-item I/O beyond the index. */
export interface MetaPreview {
  /** Namespaced and globally unique, e.g. "local:movie:12". */
  id: string
  type: MediaType
  name: string
  poster?: string
  year?: number
  description?: string
  /** For sorting and filtering in the browse views. */
  rating?: number
  genres?: string[]
  /** When it entered the library, epoch ms. */
  added?: number
  /** Seen to the end (every episode, for a show). */
  watched?: boolean
  /** Shows: episodes not yet finished. */
  unwatched?: number
  /** Films: how far through the best file, 0..1, when part-way. */
  progress?: number
  inList?: boolean
}

/** A single episode within a series. */
export interface Video {
  id: string
  title: string
  season: number
  episode: number
  overview?: string
  watched?: boolean
  /** 0..1 when part-way through. */
  progress?: number
  /** From the metadata provider, when it knows the episode. */
  still?: string
  airDate?: string
}

/** Full detail for one item. */
export interface Meta extends MetaPreview {
  background?: string
  runtime?: number
  genres?: string[]
  /** 0-10, from the metadata provider, with the number of votes behind it. */
  rating?: number
  votes?: number
  certification?: string
  tagline?: string
  cast?: { name: string; character?: string; profile?: string }[]
  /** Directors for a film, creators for a show. */
  crew?: string[]
  /** Series only: per-season name, poster and overview from the metadata provider. */
  seasons?: { season: number; name?: string; poster?: string; overview?: string }[]
  /** Titles in this library that the metadata provider recommends alongside this one. */
  similar?: MetaPreview[]
  /** Series only: the episode to offer on Play, and where in it to start. */
  nextUp?: { id: string; season: number; episode: number; title: string; position: number; reason: 'resume' | 'next' | 'first' }
  /** Present for series only, ordered by season then episode. */
  videos?: Video[]
  /** Present for collections only: the works inside it. */
  items?: MetaPreview[]
}

/** One selectable subtitle track for a stream. */
export interface SubtitleTrack {
  id: number
  label: string
  lang?: string
  url: string
  forced: boolean
  /**
   * Timing correction already baked into the served WebVTT. Seconds to shift
   * every cue by, and a rate multiplier for subtitles authored at a different
   * frame rate than the video (25 fps text on a 23.976 fps encode drifts by
   * ~2.5 seconds a minute). The player needs these as its baseline so that
   * further nudges are applied relative to the right starting point.
   */
  offset?: number
  rate?: number
}

/** One playable route to an item. Several may exist; the UI lets the user pick. */
/** One selectable audio track of a stream. */
export interface AudioTrack {
  /** Ordinal among the file's audio streams; passed as `a=` to the transcode route. */
  ix: number
  label: string
  lang?: string
  codec: string
  channels?: number
  default: boolean
}

export interface Stream {
  /** Which source produced this. */
  sourceId: string
  /** Shown in the stream picker, e.g. "1080p BluRay · 8.2 GB". */
  title: string
  /** URL the player should open. Relative URLs are served by this server. */
  url: string
  /** Rough ranking hint; higher sorts first. Local files should outrank remote. */
  priority?: number
  /** True when the player can seek freely (a local file or a real HTTP range server). */
  seekable?: boolean
  /** Every audio track, when the file has more than one. */
  audio?: AudioTrack[]
  /** Base URL of the transcode route, to which `&a=<ix>` selects a track. */
  trackUrl?: string
  /** Chapter marks from the container, when it has any. */
  chapters?: { start: number; end: number; title?: string }[]
  /** Subtitle tracks available for this particular file. */
  subtitles?: SubtitleTrack[]
  /**
   * Runtime in seconds. A transcoded stream has no length the browser can
   * read, so the player must be told, or the scrubber has nothing to draw.
   */
  duration?: number
  /** Numeric id of the backing file, for progress tracking. */
  mediaId?: number
}

export interface CatalogRequest {
  type: MediaType
  /** Free-text search across titles. */
  search?: string
  limit?: number
  offset?: number
}

export interface Source {
  readonly id: string
  readonly name: string
  readonly types: readonly MediaType[]

  /** Browse. Omit to be a stream-only source (resolves items found elsewhere). */
  catalog?(req: CatalogRequest): Promise<MetaPreview[]>

  /** Detail for one id. Return null when this source does not know the id. */
  meta?(type: MediaType, id: string): Promise<Meta | null>

  /** How this source would play the given id. Empty array means "cannot". */
  streams(type: MediaType, id: string, options?: StreamOptions): Promise<Stream[]>
}

export interface StreamOptions {
  /**
   * What the requesting player can decode, as the comma list the web UI builds
   * with canPlayType ("h264,hevc,aac,ac3,mkv"). Lets a source hand a TV the
   * raw file where a desktop browser would need a transcode.
   */
  caps?: string
}
