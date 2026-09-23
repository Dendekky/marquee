import { createReadStream } from 'node:fs'
import { stat } from 'node:fs/promises'
import { extname } from 'node:path'
import type { FastifyReply, FastifyRequest } from 'fastify'

const MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.divx': 'video/x-msvideo',
  '.wmv': 'video/x-ms-wmv',
  '.flv': 'video/x-flv',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.vob': 'video/mpeg',
  '.ts': 'video/mp2t',
  '.m2ts': 'video/mp2t',
  '.ogv': 'video/ogg',
}

export function mimeFor(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? 'application/octet-stream'
}

/**
 * Headers DLNA renderers look for on a media response. Harmless to browsers,
 * so they are sent unconditionally: OP=01 says byte-range seeking works,
 * CI=0 that the content is not converted on the fly.
 */
function dlnaHeaders(reply: FastifyReply): void {
  reply.header('transferMode.dlna.org', 'Streaming')
  reply.header(
    'contentFeatures.dlna.org',
    'DLNA.ORG_OP=01;DLNA.ORG_CI=0;DLNA.ORG_FLAGS=01700000000000000000000000000000',
  )
}

/**
 * Serve a file with HTTP range support.
 *
 * Range handling is what makes seeking work: without it a player must download
 * from the start to reach any position, which on a 40 GB remux means seeking is
 * unusable. With it, the player asks for exactly the byte window it needs.
 */
export async function serveFile(
  path: string,
  request: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  let size: number
  try {
    size = (await stat(path)).size
  } catch {
    reply.code(404).send({ error: 'File not found or drive offline' })
    return
  }

  const type = mimeFor(path)
  const range = request.headers.range
  const q = request.query as { plain?: string; full?: string }

  // TV media pipelines are opaque; the byte ranges they ask for, and how much
  // they actually read before hanging up, are the only window into why one
  // refuses to start.
  request.log.info({ range: range ?? null, ua: request.headers['user-agent'] ?? null, size }, 'stream request')
  const started = Date.now()
  reply.raw.once('close', () => {
    request.log.info(
      { bytesWritten: reply.raw.socket?.bytesWritten ?? null, finished: reply.raw.writableFinished, ms: Date.now() - started },
      'stream closed',
    )
  })

  reply.header('Accept-Ranges', 'bytes')
  reply.header('Content-Type', type)
  // `plain=1` omits the DLNA hints: some pipelines behave differently when they see them.
  if (!q.plain) dlnaHeaders(reply)

  // `full=1` answers a whole-file range ("bytes=0-") as an ordinary 200 rather
  // than a 206, which some players expect for their first request.
  const wholeFile = !range || (q.full && /^bytes=0-$/.test(range.trim()))
  if (wholeFile) {
    reply.header('Content-Length', size)
    return reply.send(createReadStream(path))
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim())
  if (!match) {
    reply.code(416).header('Content-Range', `bytes */${size}`).send()
    return
  }

  const [, rawStart, rawEnd] = match
  let start: number
  let end: number

  if (rawStart === '') {
    // Suffix form "bytes=-500" means the final 500 bytes.
    const suffix = Number(rawEnd)
    if (!Number.isFinite(suffix) || suffix <= 0) {
      reply.code(416).header('Content-Range', `bytes */${size}`).send()
      return
    }
    start = Math.max(0, size - suffix)
    end = size - 1
  } else {
    start = Number(rawStart)
    end = rawEnd === '' ? size - 1 : Number(rawEnd)
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
    reply.code(416).header('Content-Range', `bytes */${size}`).send()
    return
  }

  end = Math.min(end, size - 1)

  reply
    .code(206)
    .header('Content-Range', `bytes ${start}-${end}/${size}`)
    .header('Content-Length', end - start + 1)

  return reply.send(createReadStream(path, { start, end }))
}
