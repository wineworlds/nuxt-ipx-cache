/**
 * Nitro-Task `ipx-file-cache:prune`: räumt den Cache-Ordner nach `runtimeConfig.ipxFileCache.cleanup`
 * auf (siehe ../prune.ts). Zeitplan aus der Modul-Option `cleanup.schedule` (scheduledTasks).
 */
import { resolve } from 'node:path'
import { defineTask, useRuntimeConfig } from 'nitropack/runtime'
import type { IpxFileCacheRuntimeConfig } from '../handler'
import { pruneCache, type PruneResult } from '../prune'

export default defineTask<PruneResult | { skipped: 'disabled' }>({
  meta: {
    name: 'ipx-file-cache:prune',
    description: 'Remove IPX cache files not read for a while, stale *.tmp files and empty folders',
  },
  async run() {
    const config = useRuntimeConfig().ipxFileCache as IpxFileCacheRuntimeConfig
    if (!config.cleanup || !config.dir) return { result: { skipped: 'disabled' } }
    const result = await pruneCache(resolve(process.cwd(), config.dir), {
      // unter 1 Tag würde Einträge löschen, deren mtime ./cache.ts nur 1×/Tag auffrischt
      maxAgeMs: Math.max(1, config.cleanup.maxAgeDays) * 86_400_000,
      tmpMaxAgeMs: config.cleanup.tmpMaxAgeMinutes * 60_000,
    })
    return { result }
  },
})
