import { test } from 'node:test'
import assert from 'node:assert/strict'
import { deflateRawSync } from 'node:zlib'
import { hashChunks } from './oshash.ts'
import { unzip } from './zip.ts'
import { releaseAffinity, scoreCandidate } from './providers.ts'

test('opensubtitles hash: size plus little-endian 64-bit words of both chunks, mod 2^64', () => {
  const head = Buffer.alloc(16)
  const tail = Buffer.alloc(16)
  head.writeBigUInt64LE(1n, 0); head.writeBigUInt64LE(2n, 8)
  tail.writeBigUInt64LE(0xffff_ffff_ffff_fffen, 0); tail.writeBigUInt64LE(5n, 8)
  // 100 + 1 + 2 + (2^64 - 2) + 5 = 2^64 + 106 -> 106
  assert.equal(hashChunks(100, head, tail), '000000000000006a')
})

test('opensubtitles hash ignores a trailing partial word', () => {
  const head = Buffer.alloc(9, 0xff) // 8 bytes + 1 stray
  head.writeBigUInt64LE(10n, 0)
  assert.equal(hashChunks(0, head, Buffer.alloc(0)), '000000000000000a')
})

function zipOf(entries: { name: string; data: Buffer; stored?: boolean }[]): Buffer {
  const parts: Buffer[] = []
  const central: Buffer[] = []
  let offset = 0
  for (const e of entries) {
    const name = Buffer.from(e.name)
    const payload = e.stored ? e.data : deflateRawSync(e.data)
    const local = Buffer.alloc(30)
    local.writeUInt32LE(0x04034b50, 0)
    local.writeUInt16LE(e.stored ? 0 : 8, 8)
    local.writeUInt32LE(payload.length, 18)
    local.writeUInt32LE(e.data.length, 22)
    local.writeUInt16LE(name.length, 26)
    const cd = Buffer.alloc(46)
    cd.writeUInt32LE(0x02014b50, 0)
    cd.writeUInt16LE(e.stored ? 0 : 8, 10)
    cd.writeUInt32LE(payload.length, 20)
    cd.writeUInt32LE(e.data.length, 24)
    cd.writeUInt16LE(name.length, 28)
    cd.writeUInt32LE(offset, 42)
    central.push(Buffer.concat([cd, name]))
    parts.push(local, name, payload)
    offset += local.length + name.length + payload.length
  }
  const cdBuf = Buffer.concat(central)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...parts, cdBuf, eocd])
}

test('unzip reads stored and deflated entries', () => {
  const srt = Buffer.from('1\n00:00:01,000 --> 00:00:02,000\nHello\n')
  const zip = zipOf([
    { name: 'readme.txt', data: Buffer.from('ignore me'), stored: true },
    { name: 'Film.en.srt', data: srt },
  ])
  const entries = unzip(zip)
  assert.deepEqual(entries.map((e) => e.name), ['readme.txt', 'Film.en.srt'])
  assert.equal(entries[1].data.toString(), srt.toString())
})

test('unzip rejects things that are not zips', () => {
  assert.throws(() => unzip(Buffer.from('<html>not a zip</html>')), /not a zip/)
})

test('release affinity rewards a subtitle named after the same release', () => {
  const stem = 'Snowpiercer.2013.1080p.BluRay.x264.YIFY'
  assert.ok(releaseAffinity('Snowpiercer.2013.720p.BluRay.x264.YIFY', stem) > releaseAffinity('Snowpiercer WEB-DL RARBG', stem))
})

test('an exact file match outranks any popularity', () => {
  const q = { kind: 'movie' as const, title: 'X', lang: 'en', stem: 'x' }
  const exact = scoreCandidate({ provider: 'p', id: '1', lang: 'en', language: 'English', release: 'r', downloads: 10, hearingImpaired: false, hashMatch: true }, q)
  const popular = scoreCandidate({ provider: 'p', id: '2', lang: 'en', language: 'English', release: 'r', downloads: 5_000_000, hearingImpaired: false, hashMatch: false }, q)
  assert.ok(exact > popular)
})
