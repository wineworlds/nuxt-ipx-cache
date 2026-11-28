/**
 * Bindet den Cache in eine Nitro-Instanz ein (aufgerufen im Hook `nitro:build:before`, also
 * nach allen `nitro:init` und damit nach @nuxt/image – egal in welcher Reihenfolge die Module
 * stehen).
 *
 * - Sucht den Handler-Eintrag `<ipx.baseURL>/**` von @nuxt/image und ersetzt ihn durch den
 *   Cache-Handler; der Original-Handler bleibt unter `#ipx-file-cache/upstream` erreichbar.
 * - Registriert den Aufräum-Task mit Zeitplan.
 *
 * Warum ersetzen statt eigenem Handler: @nuxt/image registriert seine Route erst in `nitro:init`,
 * und im h3-Router gewinnt bei gleicher Route der zuletzt registrierte Handler. Ein eigener
 * `addServerHandler('/_ipx/**')` würde außerdem das IPX-Setup von @nuxt/image ganz abschalten
 * (dann fehlt auch `runtimeConfig.ipx`). `nitro.options._config` (Prerenderer) bleibt beim
 * Original-Handler.
 *
 * Eigene Datei ohne Nuxt-Kontext, damit die Erkennung ohne Build testbar ist.
 */
import type { Nitro } from 'nitropack'

export const PRUNE_TASK = 'ipx-file-cache:prune'
export const UPSTREAM_ALIAS = '#ipx-file-cache/upstream'

export interface SetupNitroOptions {
  /** absoluter Pfad zu runtime/server/handler */
  handler: string
  /** absoluter Pfad zu runtime/server/tasks/prune; ohne `cleanup` nicht nötig */
  pruneTask: string
  /** Cron-Ausdruck oder false (kein Aufräumen) */
  schedule: string | false
}

export type SetupNitroResult
  = | { active: true, baseURL: string }
    | { active: false, reason: string }

type NitroLike = Pick<Nitro, 'options'>

export const setupNitro = (nitro: NitroLike, options: SetupNitroOptions): SetupNitroResult => {
  if (nitro.options.static) return { active: false, reason: 'static build (`nuxt generate` / ipxStatic)' }
  if (!nitro.options.node) return { active: false, reason: `preset \`${nitro.options.preset}\` does not run on Node.js` }

  const baseURL = (nitro.options.runtimeConfig.ipx as { baseURL?: string } | undefined)?.baseURL || '/_ipx'
  const index = nitro.options.handlers.findIndex(handler => handler.route === `${baseURL}/**`)
  const entry = nitro.options.handlers[index]
  if (!entry || typeof entry.handler !== 'string') {
    return { active: false, reason: `no @nuxt/image IPX handler on \`${baseURL}/**\` (provider is not \`ipx\`)` }
  }
  // Nur den Handler von @nuxt/image umhüllen, keinen eigenen Handler des Projekts auf derselben Route.
  if (!/@nuxt[\\/]image[\\/].*_ipx/.test(entry.handler)) {
    return { active: false, reason: `\`${baseURL}/**\` is served by a custom handler, not by @nuxt/image` }
  }

  nitro.options.alias[UPSTREAM_ALIAS] = entry.handler
  // Neues Objekt statt Änderung: @nuxt/image legt dasselbe Objekt auch in `_config.handlers`
  // (Prerenderer) ab, und dort gibt es den Alias nicht – der Prerender-Build würde abbrechen.
  nitro.options.handlers[index] = { ...entry, handler: options.handler }

  if (options.schedule) {
    nitro.options.experimental.tasks = true
    nitro.options.tasks ||= {}
    nitro.options.tasks[PRUNE_TASK] = {
      handler: options.pruneTask,
      description: 'Remove IPX cache files not read for a while, stale *.tmp files and empty folders',
    }
    // Bestehende Einträge zum selben Cron behalten (Wert: string | string[]).
    nitro.options.scheduledTasks ||= {}
    const existing = [nitro.options.scheduledTasks[options.schedule] ?? []].flat()
    nitro.options.scheduledTasks[options.schedule] = [...new Set([...existing, PRUNE_TASK])]
  }
  return { active: true, baseURL }
}
