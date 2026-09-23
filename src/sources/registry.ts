import type { CatalogRequest, MediaType, Meta, MetaPreview, Source, Stream, StreamOptions } from './types.ts'
import { localSource } from './local.ts'

/**
 * The source registry.
 *
 * Adding a provider -- a public domain archive, a Stremio addon adapter, a
 * second server -- means pushing it here. Nothing else in the codebase needs
 * to know it exists.
 */
const sources: Source[] = [localSource]

export function register(source: Source): void {
  if (sources.some((s) => s.id === source.id)) {
    throw new Error(`Duplicate source id: ${source.id}`)
  }
  sources.push(source)
}

export function listSources(): { id: string; name: string; types: readonly MediaType[] }[] {
  return sources.map((s) => ({ id: s.id, name: s.name, types: s.types }))
}

/** A failing source must never take down the whole request. */
async function settled<T>(work: Promise<T>[], fallback: T): Promise<T[]> {
  const results = await Promise.allSettled(work)
  return results.map((r) => (r.status === 'fulfilled' ? r.value : fallback))
}

export async function catalog(req: CatalogRequest): Promise<MetaPreview[]> {
  const capable = sources.filter((s) => s.catalog && s.types.includes(req.type))
  const lists = await settled(
    capable.map((s) => s.catalog!(req)),
    [] as MetaPreview[],
  )
  return lists.flat()
}

export async function meta(type: MediaType, id: string): Promise<Meta | null> {
  const capable = sources.filter((s) => s.meta)
  const results = await settled(
    capable.map((s) => s.meta!(type, id)),
    null as Meta | null,
  )
  return results.find((m): m is Meta => m !== null) ?? null
}

/**
 * Every way the item can be played, best first. Local files sort above remote
 * ones via their priority, so pressing play uses the disk when the disk has it.
 */
export async function streams(type: MediaType, id: string, options: StreamOptions = {}): Promise<Stream[]> {
  const lists = await settled(
    sources.map((s) => s.streams(type, id, options)),
    [] as Stream[],
  )
  return lists.flat().sort((a, b) => (b.priority ?? 0) - (a.priority ?? 0))
}
