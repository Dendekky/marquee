import { DatabaseSync } from 'node:sqlite'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { config } from './config.ts'

mkdirSync(config.dataDir, { recursive: true })

export const db = new DatabaseSync(join(config.dataDir, 'marquee.db'))

db.exec('PRAGMA journal_mode = WAL')
db.exec('PRAGMA foreign_keys = ON')

db.exec(`
CREATE TABLE IF NOT EXISTS media (
  id            INTEGER PRIMARY KEY,
  path          TEXT    NOT NULL UNIQUE,
  library       TEXT    NOT NULL,
  kind          TEXT    NOT NULL,            -- movie | episode | private (a locked library; see vault/)
  title         TEXT    NOT NULL,
  year          INTEGER,
  series_title  TEXT,
  season        INTEGER,
  episode       INTEGER,

  -- Grouping keys. Several files routinely represent the same title: a 1080p
  -- rip and a 360p re-encode of the same episode are two rows but one thing
  -- to watch. The catalog groups on these; the stream picker reveals them.
  title_key     TEXT    NOT NULL,            -- identifies the work
  folder        TEXT,                        -- top-level folder under the library root

  size          INTEGER NOT NULL,
  mtime         INTEGER NOT NULL,
  container     TEXT,
  duration      REAL,
  width         INTEGER,
  height        INTEGER,
  video_codec   TEXT,
  audio_codec   TEXT,
  probed        INTEGER NOT NULL DEFAULT 0,
  missing       INTEGER NOT NULL DEFAULT 0,
  added_at      INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_media_kind    ON media(kind);
CREATE INDEX IF NOT EXISTS idx_media_key     ON media(title_key);
CREATE INDEX IF NOT EXISTS idx_media_folder  ON media(folder);
CREATE INDEX IF NOT EXISTS idx_media_series  ON media(series_title, season, episode);
CREATE INDEX IF NOT EXISTS idx_media_missing ON media(missing);

CREATE TABLE IF NOT EXISTS progress (
  media_id   INTEGER PRIMARY KEY REFERENCES media(id) ON DELETE CASCADE,
  position   REAL    NOT NULL DEFAULT 0,
  watched    INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

-- External subtitle files sitting beside the video, plus subtitle streams
-- found inside the container. Both are offered to the player the same way.
CREATE TABLE IF NOT EXISTS subtitle (
  id        INTEGER PRIMARY KEY,
  media_id  INTEGER NOT NULL REFERENCES media(id) ON DELETE CASCADE,
  path      TEXT,          -- sidecar file; NULL for an embedded stream
  stream_ix INTEGER,       -- ffmpeg stream index; NULL for a sidecar
  lang      TEXT,
  label     TEXT NOT NULL,
  forced    INTEGER NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_subtitle_media ON subtitle(media_id);

-- External metadata (TMDb). Keyed by work, not by file, and kept in its own
-- table so that rebuilding the file index never discards a lookup -- and so
-- that everything still works when no API key is configured.
CREATE TABLE IF NOT EXISTS metadata (
  key         TEXT PRIMARY KEY,   -- movie title_key, or "series:<series title>"
  kind        TEXT NOT NULL,
  tmdb_id     INTEGER,
  name        TEXT,
  year        INTEGER,
  overview    TEXT,
  poster      TEXT,
  backdrop    TEXT,
  rating      REAL,
  genres      TEXT,
  -- Set when a lookup completed but matched nothing, so hopeless names
  -- ("tfpdl-aqotwf221080wd") are not retried on every scan.
  miss        INTEGER NOT NULL DEFAULT 0,
  fetched_at  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_metadata_tmdb ON metadata(tmdb_id);
`)

/**
 * Additive migrations. CREATE TABLE IF NOT EXISTS leaves an existing table
 * exactly as it was, so any column introduced after a table first shipped is
 * applied here instead. Each is idempotent.
 */
function addColumn(table: string, column: string, ddl: string): void {
  // The column may arrive quoted ("cast" is a reserved word); compare bare.
  const name = column.replace(/"/g, '')
  const cols = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as { name: string }[]
  if (!cols.some((c) => c.name === name)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`)
  }
}

// Subtitle timing corrections. Stored per subtitle rather than per viewer: a
// mistimed file is mistimed for everyone, and the TV should benefit from a
// fix made on a laptop.
addColumn('subtitle', 'offset_ms', 'INTEGER NOT NULL DEFAULT 0')
addColumn('subtitle', 'rate', 'REAL NOT NULL DEFAULT 1')
// Detail-page facts fetched per title after the initial match: cast and crew
// as JSON, a certification, the vote count behind the rating.
addColumn('metadata', 'tagline', 'TEXT')
addColumn('metadata', '"cast"', 'TEXT')
addColumn('metadata', 'crew', 'TEXT')
addColumn('metadata', 'certification', 'TEXT')
addColumn('metadata', 'votes', 'INTEGER')
addColumn('metadata', 'details_at', 'INTEGER')
// Every audio track of a file as JSON, for the player's audio menu. NULL until
// probed by code that knows about it; filled in on demand after that.
addColumn('media', 'audio_streams', 'TEXT')
addColumn('media', 'chapters', 'TEXT')
addColumn('media', 'bit_depth', 'INTEGER')
addColumn('media', 'hdr', 'INTEGER')
// TMDb recommendations, as tmdb ids (JSON); resolved against the library at request time.
addColumn('metadata', 'similar', 'TEXT')

// Per-season TMDb detail: season name/poster/overview and every episode's
// title, synopsis, still and air date, fetched on first visit to a series page.
db.exec(`
CREATE TABLE IF NOT EXISTS season_meta (
  series_key TEXT    NOT NULL,
  season     INTEGER NOT NULL,
  name       TEXT,
  overview   TEXT,
  poster     TEXT,
  episodes   TEXT    NOT NULL,
  fetched_at INTEGER NOT NULL,
  PRIMARY KEY (series_key, season)
);
`)

// "My List": works the viewer wants to get to, keyed by work id ("local:movie:…").
db.exec(`
CREATE TABLE IF NOT EXISTS watchlist (
  id       TEXT PRIMARY KEY,
  added_at INTEGER NOT NULL
);
`)

// The PIN for private libraries, as a salted scrypt hash. One row at most.
db.exec(`
CREATE TABLE IF NOT EXISTS vault (
  id     INTEGER PRIMARY KEY CHECK (id = 1),
  salt   TEXT    NOT NULL,
  hash   TEXT    NOT NULL,
  set_at INTEGER NOT NULL
);
`)

// Subtitle rows must be stable across rescans: timing corrections are keyed
// by row id, so re-deriving a file's subtitles has to update rows in place
// rather than replace them. Two partial unique indexes give the scanner's
// upserts something to conflict on -- one identity for sidecar files, one for
// embedded streams. Earlier scans could insert a sidecar twice (on a
// case-insensitive filesystem "Subs" and "subs" are one directory), so
// duplicates are collapsed first, keeping the oldest row and its correction.
db.exec(`
  DELETE FROM subtitle
   WHERE id NOT IN (SELECT MIN(id) FROM subtitle GROUP BY media_id, path, stream_ix);
  CREATE UNIQUE INDEX IF NOT EXISTS ux_subtitle_path
    ON subtitle(media_id, path) WHERE path IS NOT NULL;
  CREATE UNIQUE INDEX IF NOT EXISTS ux_subtitle_stream
    ON subtitle(media_id, stream_ix) WHERE stream_ix IS NOT NULL;
`)

/**
 * Normalised identity for a work, used to collapse duplicate files.
 *
 * Punctuation, case, articles and spacing vary wildly between release groups,
 * so the key keeps only alphanumerics. The year is included when known: two
 * films can share a title ("The Italian Job", 1969 and 2003) and must not
 * merge. Files whose year could not be parsed are reconciled later against
 * year-bearing entries with the same title.
 */
export function titleKey(title: string, year?: number | null): string {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '')
  return year ? `${base}:${year}` : base
}

/** Grouping key for one episode of one series. */
export function episodeKey(series: string, season: number, episode: number): string {
  return `${series.toLowerCase().replace(/[^a-z0-9]+/g, '')}:s${season}e${episode}`
}
