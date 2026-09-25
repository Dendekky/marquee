import { inflateRawSync } from 'node:zlib'

/**
 * Just enough ZIP to open a subtitle archive: walk the central directory,
 * inflate each entry. Subtitle sites hand out small zips holding one or two
 * text files; a dependency for that would be heavier than the code.
 */
export interface ZipEntry {
  name: string
  data: Buffer
}

export function unzip(buf: Buffer): ZipEntry[] {
  // End of central directory record: signature 0x06054b50, searched backwards
  // past an optional comment of up to 64 KiB.
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 22 - 65_535); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('not a zip file')

  const count = buf.readUInt16LE(eocd + 10)
  let p = buf.readUInt32LE(eocd + 16)
  const entries: ZipEntry[] = []

  for (let n = 0; n < count; n++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('corrupt zip directory')
    const method = buf.readUInt16LE(p + 10)
    const compressed = buf.readUInt32LE(p + 20)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOffset = buf.readUInt32LE(p + 42)
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen)
    p += 46 + nameLen + extraLen + commentLen

    if (name.endsWith('/')) continue // directory
    // Local header: its own name/extra lengths may differ from the directory's.
    if (buf.readUInt32LE(localOffset) !== 0x04034b50) throw new Error('corrupt zip entry')
    const lName = buf.readUInt16LE(localOffset + 26)
    const lExtra = buf.readUInt16LE(localOffset + 28)
    const start = localOffset + 30 + lName + lExtra
    const raw = buf.subarray(start, start + compressed)

    if (method === 0) entries.push({ name, data: Buffer.from(raw) })
    else if (method === 8) entries.push({ name, data: inflateRawSync(raw) })
    else throw new Error(`unsupported zip compression method ${method}`)
  }
  return entries
}
