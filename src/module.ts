/**
 * @wineworlds/nuxt-ipx-cache – Datei-Cache mit Lastbremse vor dem IPX-Handler von @nuxt/image.
 *
 * Ablauf:
 * 1. setup: Optionen nach `runtimeConfig.ipxFileCache` (zur Laufzeit per
 *    `NUXT_IPX_FILE_CACHE_*` überschreibbar).
 * 2. Hook `nitro:build:before`: Handler von @nuxt/image umhüllen und Aufräum-Task
 *    registrieren (./nitro.ts).
 *
 * Kein IPX-Handler (Provider ipxStatic/none, `nuxt generate`, Preset ohne Node.js) → No-op.
 */
import { createResolver, defineNuxtModule, useLogger } from '@nuxt/kit'
import { defu } from 'defu'
import { setupNitro } from './nitro'

export interface ModuleOptions {
  /**
   * Cache einschalten. Zur Laufzeit abschaltbar mit `NUXT_IPX_FILE_CACHE_ENABLED=false`
   * (dann antwortet der Original-Handler direkt).
   * @default true
   */
  enabled: boolean
  /**
   * Cache-Ordner, relativ zum Arbeitsverzeichnis des Server-Prozesses (oder absolut).
   * Liegt bewusst außerhalb von `.output`, damit er Deploys überlebt.
   * @default '.cache/ipx'
   */
  dir: string
  /**
   * Gleichzeitige IPX-Berechnungen je Prozess.
   * @default 2
   */
  concurrency: number
  /**
   * Wartende Berechnungen je Prozess, danach 503.
   * @default 200
   */
  maxQueue: number
  /**
   * Sekunden Wartezeit auf einen freien Slot, danach 503.
   * @default 20
   */
  queueTimeout: number
  /**
   * Sekunden je Berechnung (Abruf des Originals + sharp), danach 504.
   * @default 15
   */
  totalTimeout: number
  /**
   * Auch im Dev-Server (`nuxi dev`) cachen.
   * @default false
   */
  dev: boolean
  /**
   * Aufräumen als Nitro Scheduled Task (`ipx-file-cache:prune`); `false` schaltet es ab.
   */
  cleanup: false | {
    /**
     * Cron-Ausdruck für Nitros `scheduledTasks`.
     * @default '0 * * * *'
     */
    schedule?: string
    /**
     * Einträge löschen, die so viele Tage nicht gelesen wurden (mindestens 1).
     * @default 14
     */
    maxAgeDays?: number
    /**
     * `*.tmp`-Reste löschen, die älter als so viele Minuten sind.
     * @default 60
     */
    tmpMaxAgeMinutes?: number
  }
}

// Optional typisiert, damit `cleanup: { maxAgeDays: 30 }` ohne Typfehler geht; defu ergänzt den Rest.
const CLEANUP_DEFAULTS = { schedule: '0 * * * *', maxAgeDays: 14, tmpMaxAgeMinutes: 60 }

export default defineNuxtModule<ModuleOptions>({
  meta: {
    name: '@wineworlds/nuxt-ipx-cache',
    configKey: 'ipxFileCache',
    compatibility: {
      nuxt: '>=4.4.0',
    },
  },
  defaults: {
    enabled: true,
    dir: '.cache/ipx',
    concurrency: 2,
    maxQueue: 200,
    queueTimeout: 20,
    totalTimeout: 15,
    dev: false,
    cleanup: CLEANUP_DEFAULTS,
  },
  setup(options, nuxt) {
    const logger = useLogger('ipx-file-cache')
    const resolver = createResolver(import.meta.url)

    if (!options.enabled) {
      logger.info('Disabled (`ipxFileCache.enabled: false`).')
      return
    }
    if (nuxt.options.dev && !options.dev) return

    const schedule = options.cleanup ? options.cleanup.schedule ?? CLEANUP_DEFAULTS.schedule : false
    const cleanup = options.cleanup
      ? {
          maxAgeDays: options.cleanup.maxAgeDays ?? CLEANUP_DEFAULTS.maxAgeDays,
          tmpMaxAgeMinutes: options.cleanup.tmpMaxAgeMinutes ?? CLEANUP_DEFAULTS.tmpMaxAgeMinutes,
        }
      : false
    const runtimeConfig = nuxt.options.runtimeConfig as Record<string, unknown>
    runtimeConfig.ipxFileCache = defu(runtimeConfig.ipxFileCache as object | undefined, {
      enabled: true,
      dir: options.dir,
      concurrency: options.concurrency,
      maxQueue: options.maxQueue,
      queueTimeout: options.queueTimeout,
      totalTimeout: options.totalTimeout,
      cleanup,
    })

    nuxt.hook('nitro:build:before', (nitro) => {
      const result = setupNitro(nitro, {
        handler: resolver.resolve('./runtime/server/handler'),
        pruneTask: resolver.resolve('./runtime/server/tasks/prune'),
        schedule,
      })
      if (!result.active) return logger.info(`Cache inactive: ${result.reason}.`)
      logger.success(`Caching ${result.baseURL}/** in \`${options.dir}\`${schedule ? `, cleanup \`${schedule}\`` : ''}.`)
    })
  },
})
