import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCaps, plan, DEFAULT_CAPS, describeQuality } from './compat.ts'

const mkvHevcAc3 = { container: 'matroska', video_codec: 'hevc', audio_codec: 'ac3', probed: 1 }
const mp4H264Ac3 = { container: 'mov', video_codec: 'h264', audio_codec: 'ac3', probed: 1 }
const mp4H264Aac = { container: 'mov', video_codec: 'h264', audio_codec: 'aac', probed: 1 }
const mkvH264Aac = { container: 'matroska', video_codec: 'h264', audio_codec: 'aac', probed: 1 }
const tv = parseCaps('h264,hevc,vp9,av1,aac,mp3,ac3,eac3,opus')

test('desktop browser: MKV HEVC/AC-3 needs a full transcode', () => {
  assert.deepEqual(plan(mkvHevcAc3), { mode: 'transcode', video: 'encode', audio: 'encode', format: 'mp4' })
})

test('desktop browser: H.264 with AC-3 re-encodes only the audio', () => {
  assert.deepEqual(plan(mp4H264Ac3), { mode: 'transcode', video: 'copy', audio: 'encode', format: 'mp4' })
})

test('desktop browser: MKV with fine codecs is a remux', () => {
  assert.deepEqual(plan(mkvH264Aac), { mode: 'remux', video: 'copy', audio: 'copy', format: 'mp4' })
})

test('desktop browser: plain MP4 is direct', () => {
  assert.equal(plan(mp4H264Aac).mode, 'direct')
})

test('LG webview: MKV HEVC/AC-3 is a remux, nothing re-encoded', () => {
  assert.deepEqual(plan(mkvHevcAc3, tv), { mode: 'remux', video: 'copy', audio: 'copy', format: 'mp4' })
})

test('LG webview: MP4 H.264/AC-3 is direct', () => {
  assert.equal(plan(mp4H264Ac3, tv).mode, 'direct')
})

test('TrueHD can never be copied into MP4', () => {
  const p = plan({ container: 'matroska', video_codec: 'h264', audio_codec: 'truehd', probed: 1 }, parseCaps('h264,truehd,aac'))
  assert.equal(p.audio, 'encode')
})

test('unprobed files are always sent as-is', () => {
  assert.equal(plan({ probed: 0 }, tv).mode, 'direct')
})

test('a garbage caps string falls back to the default', () => {
  assert.equal(parseCaps('nonsense,tokens'), DEFAULT_CAPS)
  assert.equal(parseCaps(''), DEFAULT_CAPS)
})

test('nodirect: a plain MP4 the client could decode is still remuxed', () => {
  const tv = parseCaps('h264,hevc,aac,nodirect')
  assert.deepEqual(plan(mp4H264Aac, tv), { mode: 'remux', video: 'copy', audio: 'copy', format: 'mp4' })
})

test('nodirect with AC-3 not in caps: video copied, audio re-encoded', () => {
  const tv = parseCaps('h264,hevc,aac,nodirect')
  assert.deepEqual(plan(mp4H264Ac3, tv), { mode: 'transcode', video: 'copy', audio: 'encode', format: 'mp4' })
})

test('ts: ffmpeg output is a transport stream, codecs still copied', () => {
  const tv = parseCaps('h264,hevc,aac,ac3,eac3,dts,nodirect,ts')
  assert.deepEqual(plan(mkvHevcAc3, tv), { mode: 'remux', video: 'copy', audio: 'copy', format: 'mpegts' })
  assert.deepEqual(plan(mp4H264Aac, tv), { mode: 'remux', video: 'copy', audio: 'copy', format: 'mpegts' })
})

test('ts: codecs a transport stream cannot carry are re-encoded even if decodable', () => {
  const tv = parseCaps('h264,vp9,aac,flac,nodirect,ts')
  const vp9flac = { container: 'matroska', video_codec: 'vp9', audio_codec: 'flac', probed: 1 }
  assert.deepEqual(plan(vp9flac, tv), { mode: 'transcode', video: 'encode', audio: 'encode', format: 'mpegts' })
})

test('ts does not affect direct play', () => {
  const tv = parseCaps('h264,aac,mkv,ts')
  assert.equal(plan(mkvH264Aac, tv).mode, 'direct')
})

test('quality label names 10-bit and HDR', () => {
  assert.equal(describeQuality({ height: 1080, video_codec: 'hevc', bit_depth: 10, hdr: 1 }), '1080p · HEVC 10-bit · HDR')
  assert.equal(describeQuality({ height: 720, video_codec: 'h264', bit_depth: 8, hdr: 0 }), '720p · H264')
})
