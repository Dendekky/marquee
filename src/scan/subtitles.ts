import { readdir } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'

export interface SidecarSubtitle {
  path: string
  lang?: string
  label: string
  forced: boolean
}

const SUBTITLE_EXT = new Set(['.srt', '.vtt', '.ass', '.ssa', '.sub'])
const VIDEO_EXT = /\.(mkv|mp4|m4v|avi|mov|wmv|flv|webm|mpg|mpeg|m2ts|ts|vob|ogv|divx)$/i
const SUBS_DIR = /^(subs?|subtitles?)$/i

/** Language name -> ISO 639-1, the code browsers expect in `srclang`. */
const ISO: Record<string, string> = {
  English: 'en', French: 'fr', Spanish: 'es', German: 'de', Italian: 'it',
  Portuguese: 'pt', Dutch: 'nl', Japanese: 'ja', Korean: 'ko', Chinese: 'zh',
  Russian: 'ru', Arabic: 'ar', Hindi: 'hi', Turkish: 'tr', Polish: 'pl',
  Swedish: 'sv', Norwegian: 'no', Danish: 'da', Finnish: 'fi', Greek: 'el',
  Hebrew: 'he', Czech: 'cs', Hungarian: 'hu', Romanian: 'ro', Thai: 'th',
  Vietnamese: 'vi', Indonesian: 'id', Malay: 'ms', Ukrainian: 'uk',
  Bulgarian: 'bg', Croatian: 'hr', Serbian: 'sr', Slovak: 'sk', Slovenian: 'sl',
  Telugu: 'te', Tamil: 'ta', Lithuanian: 'lt', Latvian: 'lv', Filipino: 'fil',
  Estonian: 'et', Macedonian: 'mk', Icelandic: 'is', Malayalam: 'ml',
  Kannada: 'kn', Galician: 'gl', Catalan: 'ca', Basque: 'eu', Ndebele: 'nr',
  Bengali: 'bn', Urdu: 'ur', Persian: 'fa', Marathi: 'mr', Punjabi: 'pa',
}

/** Filename token -> language name. Names, ISO 639-1 and 639-2 codes alike. */
const LANGUAGES: Record<string, string> = {}
function alias(name: string, ...codes: string[]): void {
  for (const token of [name.toLowerCase(), ...codes]) LANGUAGES[token] = name
}
alias('English', 'en', 'eng')
alias('French', 'fr', 'fre', 'fra')
alias('Spanish', 'es', 'spa')
alias('German', 'de', 'ger', 'deu')
alias('Italian', 'it', 'ita')
alias('Portuguese', 'pt', 'por')
alias('Dutch', 'nl', 'dut', 'nld')
alias('Japanese', 'ja', 'jpn')
alias('Korean', 'ko', 'kor')
alias('Chinese', 'zh', 'chi', 'zho')
alias('Russian', 'ru', 'rus')
alias('Arabic', 'ar', 'ara')
alias('Hindi', 'hin') // deliberately not "hi": in filenames that means hearing-impaired
alias('Turkish', 'tr', 'tur')
alias('Polish', 'pl', 'pol')
alias('Swedish', 'sv', 'swe')
alias('Norwegian', 'no', 'nor')
alias('Danish', 'da', 'dan')
alias('Finnish', 'fi', 'fin')
alias('Greek', 'el', 'gre', 'ell')
alias('Hebrew', 'he', 'heb')
alias('Czech', 'cs', 'cze', 'ces')
alias('Hungarian', 'hu', 'hun')
alias('Romanian', 'ro', 'rum', 'ron')
alias('Thai', 'th', 'tha')
alias('Vietnamese', 'vi', 'vie')
alias('Indonesian', 'id', 'ind')
alias('Malay', 'ms', 'may', 'msa')
alias('Ukrainian', 'uk', 'ukr')
alias('Bulgarian', 'bg', 'bul')
alias('Croatian', 'hr', 'hrv')
alias('Serbian', 'sr', 'srp')
alias('Slovak', 'sk', 'slo', 'slk')
alias('Slovenian', 'sl', 'slv')
alias('Norwegian', 'nob', 'nno') // Bokmål and Nynorsk both present as Norwegian
alias('Telugu', 'te', 'tel')
alias('Tamil', 'ta', 'tam')
alias('Lithuanian', 'lt', 'lit')
alias('Latvian', 'lv', 'lav')
alias('Filipino', 'fil', 'tgl', 'tagalog')
alias('Estonian', 'et', 'est')
alias('Macedonian', 'mk', 'mac', 'mkd')
alias('Icelandic', 'is', 'ice', 'isl')
alias('Malayalam', 'ml', 'mal')
alias('Kannada', 'kn', 'kan')
alias('Galician', 'gl', 'glg')
alias('Catalan', 'ca', 'cat')
alias('Basque', 'eu', 'baq', 'eus')
alias('Ndebele', 'nr', 'nbl')
alias('Bengali', 'bn', 'ben')
alias('Urdu', 'ur', 'urd')
alias('Persian', 'fa', 'per', 'fas', 'farsi')
alias('Marathi', 'mr', 'mar')
alias('Punjabi', 'pa', 'pan')

/** Tokens that describe the track rather than name it. */
const MARKERS = new Set(['forced', 'sdh', 'cc', 'hi', 'utf8', 'utf', '8', 'srt', 'sub', 'subs', 'subtitle', 'subtitles'])

/** Release-name debris, for sidecars named after a rip rather than a language. */
const JUNK = /^(\d{3,4}p|4k|(19|20)\d{2}|x26[45]|h26[45]|hevc|avc|xvid|web|webrip|webdl|dl|bluray|brrip|bdrip|dvdrip|hdtv|hdrip|aac|ac3|dts|ddp?|atmos|yts|yify|mx|ag|lt|am|rarbg|galaxyrg|tgx|evo|repack|proper|extended|remux|10bit|amzn|nf|dsnp|hmax|\d)$/i

function titleCase(s: string): string {
  return s.replace(/\b\w/g, (c) => c.toUpperCase())
}

/** Language name for a filename or container tag token ("eng", "fre", "english"). */
export function languageName(token: string | undefined | null): string | undefined {
  return token ? LANGUAGES[token.toLowerCase()] : undefined
}

/** ISO 639-1 code for a language name, the form browsers want in `srclang`. */
export function isoCode(name: string | undefined): string | undefined {
  return name ? ISO[name] : undefined
}

/**
 * Describe a sidecar from whatever its filename carries beyond the video's
 * name: "Movie.en.forced.srt", "French (Forced).fre.srt", "SDH.eng.HI.srt",
 * "Latin American.spa.srt". Tokens are split on every non-alphanumeric, so
 * brackets never glue a marker to its neighbour.
 *
 * Anything that is neither a language nor a marker is kept as a qualifier --
 * that is what tells four French tracks apart.
 */
export function describeSidecar(videoStem: string, subtitleStem: string): Omit<SidecarSubtitle, 'path'> {
  const sharesStem = subtitleStem.toLowerCase().startsWith(videoStem.toLowerCase())
  const suffix = sharesStem ? subtitleStem.slice(videoStem.length) : subtitleStem
  const tokens = suffix.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)

  // "hi" is hearing-impaired when it accompanies a language, Hindi otherwise.
  let langName: string | undefined
  for (const t of tokens) {
    if (t !== 'hi' && LANGUAGES[t]) {
      langName = LANGUAGES[t]
      break
    }
  }
  if (!langName && tokens.includes('hi')) langName = 'Hindi'

  const forced = tokens.includes('forced')
  const sdh =
    tokens.includes('sdh') || tokens.includes('cc') || (langName !== 'Hindi' && tokens.includes('hi'))

  // Qualifiers are a word or two ("Canadian", "Latin American"). A long run of
  // leftover tokens is the name of a release the file was lifted from, which
  // says nothing about the track. That judgement is made on the raw leftovers,
  // before debris is stripped: filtering first can whittle a release name down
  // to a single misspelt word that then masquerades as a qualifier.
  const candidates = tokens.filter((t) => !LANGUAGES[t] && !MARKERS.has(t))
  const videoTokens = new Set(videoStem.toLowerCase().split(/[^a-z0-9]+/))
  const extras =
    candidates.length > 3 ? [] : candidates.filter((t) => !JUNK.test(t) && !videoTokens.has(t))

  let label: string
  if (langName) label = extras.length ? `${langName} (${titleCase(extras.join(' '))})` : langName
  else if (extras.length) label = titleCase(extras.join(' '))
  else label = sharesStem ? 'Default' : 'Subtitles'
  if (sdh) label += ' SDH'
  if (forced) label += ' (forced)'

  return { lang: langName ? ISO[langName] : undefined, label, forced }
}

/**
 * Find subtitle files belonging to a video.
 *
 * Three conventions are covered: a sibling sharing the video's name; any
 * subtitle at all when the folder holds exactly one video (a film's own
 * folder); and a `Subs/` directory beside it. Directory listings are cached
 * per scan because a season folder holds dozens of videos sharing one parent.
 */
export async function findSidecars(
  videoPath: string,
  dirCache: Map<string, string[]>,
): Promise<SidecarSubtitle[]> {
  const dir = dirname(videoPath)
  const stem = basename(videoPath, extname(videoPath))
  const found: SidecarSubtitle[] = []

  const listing = async (target: string): Promise<string[]> => {
    const cached = dirCache.get(target)
    if (cached) return cached
    try {
      const names = await readdir(target)
      dirCache.set(target, names)
      return names
    } catch {
      dirCache.set(target, [])
      return []
    }
  }

  const names = await listing(dir)
  const soleVideo = names.filter((n) => VIDEO_EXT.test(n)).length === 1

  for (const name of names) {
    if (!SUBTITLE_EXT.has(extname(name).toLowerCase())) continue
    const subStem = basename(name, extname(name))
    if (!soleVideo && !subStem.toLowerCase().startsWith(stem.toLowerCase())) continue
    found.push({ path: join(dir, name), ...describeSidecar(stem, subStem) })
  }

  // The subtitle folder is matched from the real listing rather than probed
  // under guessed capitalisations: on a case-insensitive filesystem "Subs" and
  // "subs" are the same directory and would be indexed twice.
  for (const name of names) {
    if (!SUBS_DIR.test(name)) continue
    const subDir = join(dir, name)
    for (const file of await listing(subDir)) {
      if (!SUBTITLE_EXT.has(extname(file).toLowerCase())) continue
      found.push({ path: join(subDir, file), ...describeSidecar(stem, basename(file, extname(file))) })
    }
  }

  return found
}
