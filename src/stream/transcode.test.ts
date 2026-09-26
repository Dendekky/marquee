import { test } from 'node:test'
import assert from 'node:assert/strict'
import { videoFilters, buildArgs } from './transcode.ts'

test('a re-encode is always pinned to 8-bit 4:2:0', () => {
  const f = videoFilters({ hdr: 0 }).join(' ')
  assert.match(f, /format=(nv12|yuv420p)$/)
  assert.doesNotMatch(f, /tonemap/)
})

test('an HDR source is tone-mapped before encoding', () => {
  const f = videoFilters({ hdr: 1 }).join(' ')
  assert.match(f, /zscale=t=linear/)
  assert.match(f, /tonemap=/)
  assert.match(f, /format=(nv12|yuv420p)$/)
})

test('a stream copy carries no video filter; an encode does', () => {
  const copy = buildArgs('x.mkv', { mode: 'remux', video: 'copy', audio: 'copy', format: 'mpegts' }, 0, 'h264')
  assert.ok(!copy.includes('-vf'))
  const enc = buildArgs('x.mkv', { mode: 'transcode', video: 'encode', audio: 'copy', format: 'mp4' }, 0, 'hevc', 'default', 0, { hdr: 0 })
  assert.ok(enc.includes('-vf'))
})
