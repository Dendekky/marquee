import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TsStartProbe } from './tsstart.ts'

/** One 188-byte TS packet. `payload` is placed after the 4-byte header, rest padded. */
function packet(pid: number, pusi: boolean, payload: number[]): Buffer {
  const b = Buffer.alloc(188, 0xff)
  b[0] = 0x47
  b[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f)
  b[2] = pid & 0xff
  b[3] = 0x10 // payload only, continuity 0
  Buffer.from(payload).copy(b, 4)
  return b
}

/** PES header start for `streamId` carrying PTS (and optionally DTS), both in 90 kHz ticks. */
function pes(streamId: number, pts: number, dts?: number): number[] {
  const stamp = (prefix: number, t: number) => [
    prefix | (((t / 2 ** 30) & 0x7) << 1) | 1,
    (t / 2 ** 22) & 0xff,
    ((((t / 2 ** 15) & 0x7f) << 1) | 1) & 0xff,
    (t / 2 ** 7) & 0xff,
    (((t & 0x7f) << 1) | 1) & 0xff,
  ]
  const flags = dts === undefined ? 0x80 : 0xc0
  const data = dts === undefined ? stamp(0x20, pts) : [...stamp(0x30, pts), ...stamp(0x10, dts)]
  return [0, 0, 1, streamId, 0, 0, 0x80, flags, data.length, ...data]
}

test('reads the first video PTS and ignores audio and non-start packets', () => {
  const probe = new TsStartProbe()
  const audio = packet(0x101, true, pes(0xc0, 90000 * 0.5))
  const videoCont = packet(0x100, false, [0x12, 0x34])
  const video = packet(0x100, true, pes(0xe0, Math.round(90000 * 0.0834), 0))
  assert.equal(probe.feed(audio), undefined)
  assert.equal(probe.feed(videoCont), undefined)
  const pts = probe.feed(video)
  assert.ok(pts !== undefined)
  assert.ok(Math.abs(pts - 0.0834) < 0.0001, `got ${pts}`)
  assert.equal(probe.done, true)
})

test('survives chunks that split a packet', () => {
  const probe = new TsStartProbe()
  const stream = Buffer.concat([packet(0x0, true, [0]), packet(0x100, true, pes(0xe0, 90000 * 2))])
  const cut = 100
  assert.equal(probe.feed(stream.subarray(0, cut)), undefined)
  const pts = probe.feed(stream.subarray(cut))
  assert.ok(pts !== undefined && Math.abs(pts - 2) < 1e-6, `got ${pts}`)
})

test('reads a large timestamp without precision loss', () => {
  const probe = new TsStartProbe()
  const ticks = 90000 * 1475.5147
  const pts = probe.feed(packet(0x100, true, pes(0xe0, Math.round(ticks))))
  assert.ok(pts !== undefined && Math.abs(pts - 1475.5147) < 0.0001, `got ${pts}`)
})
