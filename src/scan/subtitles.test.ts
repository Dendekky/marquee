import { test } from 'node:test'
import assert from 'node:assert/strict'
import { describeSidecar } from './subtitles.ts'

const video = 'A.Quiet.Place.Part.II.2020.720p.WEBRip.x264'

const cases: [string, string, string | undefined, boolean][] = [
  // [subtitle stem, expected label, expected lang, forced]
  ['French (Forced).fre', 'French (forced)', 'fr', true],
  ['French.fre', 'French', 'fr', false],
  ['French Canadian.fre', 'French (Canadian)', 'fr', false],
  ['SDH.eng.HI', 'English SDH', 'en', false],
  ['English-HI', 'English SDH', 'en', false],
  ['Latin American.spa', 'Spanish (Latin American)', 'es', false],
  ['Brazilian Portuguese.por', 'Portuguese (Brazilian)', 'pt', false],
  ['Turkish', 'Turkish', 'tr', false],
  ['English.utf8', 'English', 'en', false],
  ['2_English', 'English', 'en', false], // a bare number is not a qualifier; the menu numbers duplicates itself
  ['hi', 'Hindi', 'hi', false],
  [`${video}.en.forced`, 'English (forced)', 'en', true],
  [`${video}`, 'Default', undefined, false],
  ['commentary', 'Commentary', undefined, false],
]

for (const [stem, label, lang, forced] of cases) {
  test(`sidecar: ${stem} -> ${label}`, () => {
    const r = describeSidecar(video, stem)
    assert.equal(r.label, label)
    assert.equal(r.lang, lang)
    assert.equal(r.forced, forced)
  })
}

test('language codes are ISO 639-1, not truncated 639-2', () => {
  assert.equal(describeSidecar(video, 'Spanish.spa').lang, 'es')
  assert.equal(describeSidecar(video, 'German.ger').lang, 'de')
  assert.equal(describeSidecar(video, 'Japanese.jpn').lang, 'ja')
  assert.equal(describeSidecar(video, 'Chinese.chi').lang, 'zh')
})

test('a sidecar named after a different release keeps only the language', () => {
  const r = describeSidecar(video, 'A.Quite.Place.Part.II.1080p.WEBRip.x264-YTS.MX.English')
  assert.equal(r.label, 'English')
  assert.equal(r.lang, 'en')
})

test('short qualifiers survive, release debris does not', () => {
  assert.equal(describeSidecar(video, 'English.1080p.YTS').label, 'English')
  assert.equal(describeSidecar(video, 'English (Commentary)').label, 'English (Commentary)')
})
