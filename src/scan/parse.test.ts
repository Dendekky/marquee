import { test } from 'node:test'
import assert from 'node:assert/strict'
import { numericSuffix, parseName, privateTitle } from './parse.ts'

const movies: [string, string, number | undefined][] = [
  ['D:/Movies/The.Matrix.1999.2160p.UHD.BluRay.x265.HDR.DTS-HD.MA.5.1-GROUP.mkv', 'The Matrix', 1999],
  ['D:/Movies/Blade Runner 2049 (2017) [1080p] [YTS.MX].mp4', 'Blade Runner 2049', 2017],
  ['D:/Movies/Arrival.2016.1080p.BluRay.x264-SPARKS.mkv', 'Arrival', 2016],
  ['D:/Movies/Dune Part Two 2024 IMAX 2160p WEB-DL DDP5.1 Atmos HDR x265-FLUX.mkv', 'Dune Part Two', 2024],
  ['D:/Movies/Oppenheimer.2023.mkv', 'Oppenheimer', 2023],
]

for (const [path, title, year] of movies) {
  test(`movie: ${title}`, () => {
    const r = parseName(path)
    assert.equal(r.kind, 'movie')
    assert.equal(r.title, title)
    assert.equal(r.year, year)
  })
}

const episodes: [string, string, number, number][] = [
  ['E:/TV/Breaking Bad/Season 03/Breaking.Bad.S03E07.One.Minute.1080p.WEB-DL.mkv', 'Breaking Bad', 3, 7],
  ['E:/TV/The Wire/The.Wire.1x02.The.Detail.DVDRip.avi', 'The Wire', 1, 2],
  ['E:/TV/Severance/Severance - S02E05 - Trojan Horse [2160p].mkv', 'Severance', 2, 5],
  ['E:/TV/Show Name/S01/S01E03.mkv', 'Show Name', 1, 3],
  ['E:/TV/Chernobyl/Chernobyl Season 1 Episode 4 The Happiness of All Mankind.mkv', 'Chernobyl', 1, 4],
]

for (const [path, series, season, episode] of episodes) {
  test(`episode: ${series} S${season}E${episode}`, () => {
    const r = parseName(path)
    assert.equal(r.kind, 'episode')
    assert.equal(r.seriesTitle, series)
    assert.equal(r.season, season)
    assert.equal(r.episode, episode)
  })
}

// Titles that contain year-shaped numbers.
const tricky: [string, string, number | undefined][] = [
  ['D:/Movies/1917.2019.1080p.BluRay.x264.mkv', '1917', 2019],
  ['D:/Movies/Blade Runner 2049 (2017).mkv', 'Blade Runner 2049', 2017],
  ['D:/Movies/2012.2009.1080p.mkv', '2012', 2009],
  ['D:/Movies/1917.mkv', '1917', undefined],
]

for (const [path, title, year] of tricky) {
  test(`tricky: ${title} (${year})`, () => {
    const r = parseName(path)
    assert.equal(r.title, title)
    assert.equal(r.year, year)
  })
}

// Absolute episode numbering (fansub convention, no season marker).
test('absolute: HorribleSubs bracket style', () => {
  const r = parseName('E:/vids/AOT/[HorribleSubs] Shingeki no Kyojin - 13 [720p].mp4')
  assert.equal(r.kind, 'episode')
  assert.equal(r.seriesTitle, 'Shingeki No Kyojin')
  assert.equal(r.episode, 13)
})

test('absolute: underscore style with quality suffix', () => {
  const r = parseName('E:/vids/Death note/AnimePahe_Death_Note_-_09_BD_720p_Panic.mp4')
  assert.equal(r.kind, 'episode')
  assert.equal(r.episode, 9)
})

test('absolute: a film with a year is NOT an episode', () => {
  const r = parseName('E:/vids/Blade Runner - 2 (1982) 1080p.mkv')
  assert.equal(r.kind, 'movie')
})

test('absolute: S01E02 still wins over absolute numbering', () => {
  const r = parseName('E:/vids/Show - 5/Show.S01E02.mkv')
  assert.equal(r.kind, 'episode')
  assert.equal(r.season, 1)
  assert.equal(r.episode, 2)
})

test('group prefix: AnimePahe stripped from series title', () => {
  const r = parseName('E:/vids/BNHA/AnimePahe_Boku_no_Hero_Academia_-_42_BD_720p.mp4')
  assert.equal(r.kind, 'episode')
  assert.equal(r.seriesTitle, 'Boku No Hero Academia')
  assert.equal(r.episode, 42)
})

test('group prefix: bracketed group still handled', () => {
  const r = parseName('E:/vids/AOT/[HorribleSubs] Shingeki no Kyojin - 22 [720p].mkv')
  assert.equal(r.seriesTitle, 'Shingeki No Kyojin')
})

test('numericSuffix: resolution tags are not episode numbers', () => {
  assert.equal(numericSuffix('Black Clover 360p'), null)
  assert.equal(numericSuffix('Some Show 1080p'), null)
})

test('numericSuffix: real numbered episodes still parse', () => {
  assert.equal(numericSuffix('demon slayer 001'), 1)
  assert.equal(numericSuffix('shingeki-no-kyojin07-lq'), 7)
  assert.equal(numericSuffix('12'), 12)
})

test('privateTitle: a locked library keeps file names as they are, minus separators', () => {
  assert.equal(privateTitle('D:/x/Some Folder/holiday_clip.2019.sample.mp4'), 'holiday clip 2019 sample')
  assert.equal(privateTitle('D:/x/Already Fine - Part 2.mp4'), 'Already Fine - Part 2')
  assert.equal(privateTitle('D:/x/___.mp4'), '___')
})
