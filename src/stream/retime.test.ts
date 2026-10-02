import { test } from 'node:test'
import assert from 'node:assert/strict'
import { retime, rebase } from './retime.ts'

const doc = [
  'WEBVTT',
  '',
  '1',
  '00:00:10.000 --> 00:00:12.000',
  'Three blind mice',
  '',
  '2',
  '01:05:00.500 --> 01:05:03.250 line:90%',
  'See how they run at 00:00:10.000 sharp',
  '',
].join('\n')

test('identity when nothing to correct', () => {
  assert.equal(retime(doc, 0, 1), doc)
})

test('positive offset shifts both stamps, preserves settings and text', () => {
  const out = retime(doc, 1500, 1)
  assert.match(out, /^00:00:11\.500 --> 00:00:13\.500$/m)
  assert.match(out, /^01:05:02\.000 --> 01:05:04\.750 line:90%$/m)
  // A timestamp-looking string inside cue text is not a timing and stays put.
  assert.match(out, /See how they run at 00:00:10\.000 sharp/)
})

test('negative offset clamps at zero instead of going negative', () => {
  const out = retime('WEBVTT\n\n00:00:00.500 --> 00:00:02.000\nx\n', -1000, 1)
  assert.match(out, /^00:00:00\.000 --> 00:00:01\.000$/m)
})

test('short MM:SS.mmm form is understood and normalised', () => {
  const out = retime('WEBVTT\n\n00:10.000 --> 00:12.000\nx\n', 500, 1)
  assert.match(out, /^00:00:10\.500 --> 00:00:12\.500$/m)
})

test('rate stretches times proportionally', () => {
  const out = retime('WEBVTT\n\n00:01:00.000 --> 00:01:02.000\nx\n', 0, 25 / 23.976)
  // A minute in becomes ~62.56 s: 25 fps subtitles on a 23.976 fps video.
  assert.match(out, /^00:01:02\.563 --> 00:01:04\.648$/m)
})

test('hours above 99 do not break the format', () => {
  const out = retime('WEBVTT\n\n100:00:00.000 --> 100:00:01.000\nx\n', 0, 1.0001)
  assert.match(out, /^100:00:36\.000 --> 100:00:37\.000$/m)
})

test('rebase moves cues onto a stream that starts mid-file', () => {
  const vtt = 'WEBVTT\n\n00:00:08.000 --> 00:00:13.000\nOfficial YIFY movies site\n\n00:52:58.500 --> 00:53:02.000 line:90%\nstill running\n\n00:53:10.000 --> 00:53:12.000\nlater\n'
  const out = rebase(vtt, 3180_000)
  assert.ok(!out.includes('YIFY'), 'a cue already over is dropped')
  assert.ok(out.includes('00:00:00.000 --> 00:00:02.000 line:90%'), `a running cue is clipped to zero: ${out}`)
  assert.ok(out.includes('00:00:10.000 --> 00:00:12.000'), 'later cues shift')
  assert.equal(rebase(vtt, 0), vtt)
})
