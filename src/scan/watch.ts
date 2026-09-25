import { watch, type FSWatcher } from 'node:fs'
import { access } from 'node:fs/promises'
import { config } from '../config.ts'

/**
 * Keep the index current without anyone pressing Scan.
 *
 * Two mechanisms, because neither is sufficient alone:
 *
 *  - A recursive filesystem watch on every library root, debounced: a download
 *    finishing or a folder being dropped in triggers a scan a few seconds
 *    later. Windows and macOS support recursive watches natively; if the
 *    platform (or an unplugged external drive) refuses one, that root is
 *    retried once a minute until it comes back.
 *  - A periodic scan as a backstop for anything a watch can miss -- network
 *    shares, drives that were swapped while the watcher was down.
 *
 * `trigger` is expected to coalesce: if a scan is already running it should
 * queue exactly one more, not pile up.
 */
export function watchLibraries(trigger: (reason: string) => void, options: { debounceMs?: number; periodMs?: number } = {}): () => void {
  const debounceMs = options.debounceMs ?? 15_000
  const periodMs = options.periodMs ?? 30 * 60_000
  const watchers = new Map<string, FSWatcher>()
  let timer: NodeJS.Timeout | undefined
  let stopped = false

  const bump = (root: string) => {
    clearTimeout(timer)
    timer = setTimeout(() => trigger(`change under ${root}`), debounceMs)
  }

  const arm = async (root: string) => {
    if (stopped || watchers.has(root)) return
    try {
      await access(root)
      const w = watch(root, { recursive: true, persistent: false }, () => bump(root))
      w.on('error', () => {
        // The drive went away or the handle was invalidated; try again later.
        w.close()
        watchers.delete(root)
      })
      watchers.set(root, w)
    } catch {
      // Offline or unsupported: the retry loop below will have another go.
    }
  }

  for (const lib of config.libraries) void arm(lib.path)
  const rearm = setInterval(() => { for (const lib of config.libraries) void arm(lib.path) }, 60_000)
  const periodic = setInterval(() => trigger('periodic'), periodMs)
  rearm.unref(); periodic.unref()

  return () => {
    stopped = true
    clearTimeout(timer); clearInterval(rearm); clearInterval(periodic)
    for (const w of watchers.values()) w.close()
    watchers.clear()
  }
}
