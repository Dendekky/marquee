import { open } from 'node:fs/promises'

/**
 * The OpenSubtitles "moviehash": file size plus the sum of the first and last
 * 64 KiB read as little-endian 64-bit words, all modulo 2^64, as 16 hex
 * digits. It identifies a specific encode of a film, so a subtitle indexed
 * against the same hash is timed for this exact file -- no drift, no offset.
 */
const CHUNK = 65_536

export function hashChunks(size: number | bigint, head: Buffer, tail: Buffer): string {
  let sum = BigInt(size)
  for (const buf of [head, tail]) {
    for (let i = 0; i + 8 <= buf.length; i += 8) sum += buf.readBigUInt64LE(i)
  }
  return (sum & 0xffff_ffff_ffff_ffffn).toString(16).padStart(16, '0')
}

export async function opensubtitlesHash(path: string): Promise<{ hash: string; size: number } | null> {
  const fh = await open(path, 'r')
  try {
    const { size } = await fh.stat()
    // The algorithm is undefined for files smaller than two chunks, and the
    // service ignores hashes for them anyway.
    if (size < CHUNK * 2) return null
    const head = Buffer.alloc(CHUNK)
    const tail = Buffer.alloc(CHUNK)
    await fh.read(head, 0, CHUNK, 0)
    await fh.read(tail, 0, CHUNK, size - CHUNK)
    return { hash: hashChunks(size, head, tail), size }
  } finally {
    await fh.close()
  }
}
