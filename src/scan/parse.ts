import { basename, extname } from 'node:path'

export interface ParsedName {
  kind: 'movie' | 'episode'
  title: string
  year?: number
  seriesTitle?: string
  season?: number
  episode?: number
}

/**
 * Release-scene noise. Everything from the first match onward is dropped,
 * so ordering inside the alternation does not matter -- only the position
 * of the earliest match in the string.
 */
const JUNK =
  /\b(\d{3,4}p|4k|uhd|hdr10\+?|hdr|dolby ?vision|sdr|x ?26[45]|h ?26[45]|hevc|avc|xvid|divx|av1|vp9|blu ?ray|bd ?rip|br ?rip|dvd ?rip|dvd ?scr|web ?dl|web ?rip|web|hd ?tv|hdrip|remux|proper|repack|internal|limited|unrated|uncut|extended|imax|aac\d?|ac ?3|eac ?3|ddp?\d?(?:\.\d)?|dts(?: ?hd)?(?: ?ma)?|truehd|atmos|flac|opus|\d ?ch|[257]\.1|dual ?audio|multi|subbed|dubbed|hardsub|bd)\b/i

/**
 * Fansub and release groups that prefix the name without brackets, e.g.
 * "AnimePahe_Death_Note_-_09". Bracketed groups are handled generically;
 * these are not, and left in place they fragment a series into one entry
 * per group that ever released it.
 */
const GROUP_PREFIX =
  /^(animepahe|subsplease|horriblesubs|erai[- ]raws|judas|ember|anime ?time|cleo|toonshub|nandesuka|ohys[- ]raws|-c\d+-)[\s._-]+/i

/** Bracketed groups, separators, and trailing release tags. */
function clean(raw: string): string {
  let s = raw
    .replace(/[[({][^\])}]*[\])}]/g, ' ') // [YTS.MX], (1080p), {edition}
    .replace(/[._]+/g, ' ') // dots and underscores are separators
    // A hyphen *between* two alphanumerics is a word separator
    // ("Black-Clover-Episode-1"). A spaced " - " is not, and must survive:
    // it delimits absolute episode numbers.
    .replace(/(?<=[A-Za-z0-9])-(?=[A-Za-z0-9])/g, ' ')
    .replace(GROUP_PREFIX, '') // bare group prefix, once separators are spaces
    // Trailing "-GROUP". Requires a letter in the token: a purely numeric
    // tail is an absolute episode number ("Shingeki no Kyojin - 13"), not a
    // release group, and stripping it would lose the episode entirely.
    .replace(/\s+-\s*(?=[A-Za-z0-9]*[A-Za-z])[A-Za-z0-9]+\s*$/, '')
    .trim()

  const junk = s.match(JUNK)
  if (junk?.index !== undefined && junk.index > 0) s = s.slice(0, junk.index)

  return s
    .replace(/[\s\-–—:]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()
}

function titleCase(s: string): string {
  return s.replace(/\b\w/g, (c) => c.toUpperCase())
}

/**
 * The episode number implied by a bare numbered filename.
 *
 * Junk is stripped first, which is the whole point: a raw scan for trailing
 * digits finds the "360" in "360p" and the "080" in "1080p", silently filing
 * an entire series under one episode number.
 */
/**
 * The display name of a file in a locked library: the file name as it is on
 * disk, minus the extension and the separators people type instead of
 * spaces. No release-tag stripping and no title-casing -- these are not
 * releases, and guessing would only mangle them.
 */
export function privateTitle(filePath: string): string {
  const stem = basename(filePath, extname(filePath))
  return stem.replace(/[._]+/g, ' ').replace(/\s+/g, ' ').trim() || stem
}

export function numericSuffix(name: string): number | null {
  const cleaned = clean(name)
  const m = cleaned.match(/(\d{1,3})(?!.*\d)/)
  return m ? Number(m[1]) : null
}

/**
 * Turn a release-style folder name into something a person would read:
 * "007.James.Bond.Complete.Set.1962-2015.720p.BluRay.x264-ETRG" -> "007 James Bond".
 */
export function cleanFolderName(folder: string): string {
  const stripped = folder
    .replace(/[._]+/g, ' ')
    .replace(
      /\s*\b(complete|collection|pack|trilogy|duology|quadrilogy|franchise|series|season)\b.*$/i,
      '',
    )
    .replace(/\s*\b(19|20)\d{2}\b\s*-?\s*((19|20)\d{2})?.*$/, '')
    .replace(/\s*-\s*\w+\s*$/, '')
    // Removing a trailing chunk routinely orphans its opening bracket:
    // "Marvel Films (2008-2019 1080p)" -> "Marvel Films (".
    .replace(/[\s([{\-–—:,]+$/, '')
    .replace(/\s{2,}/g, ' ')
    .trim()

  return stripped || clean(folder) || folder
}

/**
 * Episode patterns, most specific first.
 * Group 1 = season, group 2 = episode.
 */
const EPISODE_PATTERNS: RegExp[] = [
  /\bs(\d{1,2})\s*[._ -]?\s*e(\d{1,3})\b/i, // S01E02, S01.E02, s1 e2
  /\bs(\d{1,2})[._ -]?ep(\d{1,3})\b/i, // S01Ep02
  /\bseason\s*(\d{1,2})\s*episode\s*(\d{1,3})\b/i, // Season 1 Episode 2
  /\b(\d{1,2})\s*x\s*(\d{1,3})\b/i, // 1x02
]

/** A 4-digit year that is plausibly a release year. Global: used with matchAll. */
const YEAR = /\b(19\d{2}|20\d{2})\b/g
/** Same pattern, non-global -- .test() on a global regex carries lastIndex. */
const HAS_YEAR = /\b(19\d{2}|20\d{2})\b/
/** A year in brackets is unambiguous: "Blade Runner 2049 (2017)". */
const BRACKETED_YEAR = /[([](19\d{2}|20\d{2})[)\]]/

/** Filenames that carry no information and must borrow the parent folder's name. */
const UNINFORMATIVE = /^(video_ts|index|movie|film|episode ?\d*|\d{1,3}|part ?\d+)$/i

/**
 * Absolute episode numbering, the fansub convention:
 *
 *   [HorribleSubs] Shingeki no Kyojin - 13 [720p].mkv
 *   AnimePahe_Death_Note_-_09_BD_720p.mp4
 *
 * There is no season marker at all -- episodes are numbered straight through
 * the series. Matched only after clean() has removed group tags and quality
 * junk, so the number must be what remains at the end of the string.
 *
 * Applied last, and never when a year is present, because "Some Movie - 2"
 * is far more likely to be a sequel than an episode.
 */
const ABSOLUTE_EPISODE = /^(.*[A-Za-z].{2,}?)\s+-\s+(\d{1,3})$/

/**
 * An explicit "Episode N" with no season anywhere:
 *   Black-Clover-(TV)-Episode-1.mp4
 * The word itself is strong enough evidence to act on without folder context.
 */
const EPISODE_WORD = /\bepisodes?\s*(\d{1,3})\b/i

/**
 * Derive metadata from a file path. Handles both POSIX and Windows separators,
 * and falls back to the parent directory when the filename itself is useless.
 */
export function parseName(filePath: string): ParsedName {
  const ext = extname(filePath)
  const stem = basename(filePath, ext)
  const parts = filePath.split(/[\\/]/).filter(Boolean)
  const parentDir = parts.length >= 2 ? parts[parts.length - 2] : ''

  const subject =
    UNINFORMATIVE.test(stem.replace(/[._]/g, ' ').trim()) && parentDir
      ? `${parentDir} ${stem}`
      : stem

  for (const pattern of EPISODE_PATTERNS) {
    const m = subject.match(pattern)
    if (!m || m.index === undefined) continue

    const season = Number(m[1])
    const episode = Number(m[2])

    let seriesTitle = clean(subject.slice(0, m.index))
    // The series name often lives on a folder, not the file: "Show/S01/S01E02.mkv"
    if (!seriesTitle && parentDir) {
      seriesTitle = clean(
        parentDir.replace(/\bseason\s*\d+\b/i, '').replace(/^s\d{1,2}$/i, ''),
      )
      if (!seriesTitle && parts.length >= 3) seriesTitle = clean(parts[parts.length - 3])
    }

    const epTitle = clean(subject.slice(m.index + m[0].length))

    return {
      kind: 'episode',
      seriesTitle: titleCase(seriesTitle) || 'Unknown Series',
      season,
      episode,
      title: epTitle || `Episode ${episode}`,
    }
  }

  // Absolute numbering, checked before the movie branch but only on names
  // carrying no year -- a year means a film, and "Rocky - 4" style sequels
  // must not be mistaken for episode 4 of a series called Rocky.
  // The year must be looked for in the raw name as well as the cleaned one:
  // clean() removes bracketed groups, so "Blade Runner - 2 (1982)" would
  // otherwise arrive here as "Blade Runner - 2" and read as episode 2.
  const cleanedForEpisode = clean(subject)

  // "Episode 12" with no season marker: season 1, series name is whatever
  // precedes the word, falling back to the folder.
  const worded = cleanedForEpisode.match(EPISODE_WORD)
  if (worded?.index !== undefined) {
    // Dangling separators are common once a "(TV)" tag is removed from the
    // middle of a name -- "Black-Clover-(TV)-Episode-1" leaves "Black Clover- -".
    let series = cleanedForEpisode
      .slice(0, worded.index)
      .replace(/\b(tv|ova|special)\b/gi, '')
      .replace(/[\s\-_]+$/, '')
      .replace(/\s{2,}/g, ' ')
      .trim()
    if (!series && parentDir) series = clean(parentDir)
    return {
      kind: 'episode',
      seriesTitle: titleCase(series) || 'Unknown Series',
      season: 1,
      episode: Number(worded[1]),
      title: `Episode ${Number(worded[1])}`,
    }
  }

  if (!HAS_YEAR.test(subject) && !HAS_YEAR.test(cleanedForEpisode)) {
    const abs = cleanedForEpisode.match(ABSOLUTE_EPISODE)
    if (abs) {
      return {
        kind: 'episode',
        seriesTitle: titleCase(abs[1].trim()),
        season: 1,
        episode: Number(abs[2]),
        title: `Episode ${Number(abs[2])}`,
      }
    }
  }

  // A bracketed year is authoritative, and must be read before clean() strips
  // the brackets -- otherwise "Blade Runner 2049 (2017)" loses the only signal
  // separating the title's 2049 from the release year.
  const bracketed = subject.match(BRACKETED_YEAR)
  if (bracketed?.index !== undefined && bracketed.index > 0) {
    return {
      kind: 'movie',
      title: titleCase(clean(subject.slice(0, bracketed.index))),
      year: Number(bracketed[1]),
    }
  }

  // Otherwise take the LAST year-shaped token: titles containing a number
  // ("1917", "2012", "Blade Runner 2049") put it before the release year.
  const cleaned = clean(subject)
  let ym: RegExpExecArray | null = null
  for (const m of cleaned.matchAll(YEAR)) {
    if (m.index !== undefined && m.index > 0) ym = m as RegExpExecArray
  }

  if (ym?.index !== undefined) {
    return {
      kind: 'movie',
      title: titleCase(
        cleaned
          .slice(0, ym.index)
          .replace(/[\s\-–—:(]+$/, '')
          .trim(),
      ),
      year: Number(ym[1]),
    }
  }

  return { kind: 'movie', title: titleCase(cleaned) || stem }
}
