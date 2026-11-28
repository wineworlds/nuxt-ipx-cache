/**
 * Ersetzt den Handler-Eintrag `<ipx.baseURL>/**` von @nuxt/image (siehe module.ts) und legt
 * Datei-Cache und Lastgrenzen (./cache.ts) um den Original-Handler.
 *
 * Warum umhüllen statt nachbauen: Der Original-Handler bleibt für Optionen, Speicher (fs/http),
 * Formatwahl und Header zuständig – auch nach Updates von @nuxt/image. Bei einem MISS ruft der
 * Cache ihn mit einem abgekoppelten Event auf.
 *
 * `runtimeConfig.ipxFileCache.enabled = false` (Env `NUXT_IPX_FILE_CACHE_ENABLED=false`)
 * reicht zur Laufzeit direkt an den Original-Handler durch.
 */
import { resolve } from 'node:path'
import { defineEventHandler, type EventHandler } from 'h3'
import { useRuntimeConfig } from 'nitropack/runtime'
// Alias aus module.ts: zeigt auf die Route-Datei von @nuxt/image.
// @ts-expect-error virtueller Alias, nur im Nitro-Build vorhanden
import upstream from '#ipx-file-cache/upstream'
import { createIpxCacheHandler } from './cache'

export interface IpxFileCacheRuntimeConfig {
  enabled: boolean
  dir: string
  concurrency: number
  maxQueue: number
  /** Sekunden */
  queueTimeout: number
  /** Sekunden */
  totalTimeout: number
  cleanup: false | { maxAgeDays: number, tmpMaxAgeMinutes: number }
}

// Einmal je Prozess: Semaphore, Single-Flight und 404-Speicher müssen für alle Anfragen gemeinsam gelten.
let handler: EventHandler | undefined

export default defineEventHandler((event) => {
  const config = useRuntimeConfig(event).ipxFileCache as IpxFileCacheRuntimeConfig
  // Leerer Ordner (z. B. leere Env-Variable) würde ins App-Verzeichnis schreiben: dann ohne Cache.
  if (!config.enabled || !config.dir) return (upstream as EventHandler)(event)
  // Untergrenzen gegen Fehlkonfiguration (0 → jede Anfrage 503/504).
  handler ??= createIpxCacheHandler(upstream as EventHandler, {
    dir: resolve(process.cwd(), config.dir),
    concurrency: Math.max(1, config.concurrency),
    maxQueue: Math.max(0, config.maxQueue),
    queueTimeout: Math.max(1, config.queueTimeout) * 1000,
    totalTimeout: Math.max(1, config.totalTimeout) * 1000,
  })
  return handler(event)
})
