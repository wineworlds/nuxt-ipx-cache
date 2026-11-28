import type { Nitro } from 'nitropack'
import { describe, expect, it } from 'vitest'
import { PRUNE_TASK, UPSTREAM_ALIAS, setupNitro } from '../src/nitro'

// Erkennung und Umhüllen ohne Build: Nitro-Optionen so, wie @nuxt/image 2.0 sie in `nitro:init` setzt.
const IMAGE_ROUTE = '/node_modules/@nuxt/image/dist/runtime/server/routes/_ipx'

const fakeNitro = (overrides: Record<string, unknown> = {}) => ({
  options: {
    static: false,
    node: true,
    preset: 'node-server',
    runtimeConfig: { ipx: { baseURL: '/_ipx' } },
    handlers: [
      { route: '/api/hello', handler: '/app/server/api/hello.ts' },
      { route: '/_ipx/**', middleware: false, handler: IMAGE_ROUTE },
    ],
    alias: {},
    experimental: {},
    tasks: {},
    scheduledTasks: { '0 * * * *': 'app:other' },
    ...overrides,
  },
}) as unknown as Pick<Nitro, 'options'>

const options = { handler: '/mod/handler', pruneTask: '/mod/tasks/prune', schedule: '0 * * * *' as const }

describe('setupNitro', () => {
  it('lässt den Prerenderer beim Original (gleiches Objekt in _config.handlers)', () => {
    const nitro = fakeNitro()
    const shared = nitro.options.handlers[1]!
    ;(nitro.options as unknown as { _config: { handlers: unknown[] } })._config = { handlers: [shared] }
    setupNitro(nitro, options)
    expect(shared.handler).toBe(IMAGE_ROUTE)
    expect(nitro.options.handlers[1]).not.toBe(shared)
    expect(nitro.options.handlers[1]!.handler).toBe('/mod/handler')
  })

  it('umhüllt keinen eigenen Handler des Projekts auf /_ipx/**', () => {
    const nitro = fakeNitro({ handlers: [{ route: '/_ipx/**', handler: '/app/server/routes/_ipx/[...].ts' }] })
    const result = setupNitro(nitro, options)
    expect(result.active).toBe(false)
    expect(nitro.options.handlers[0]!.handler).toBe('/app/server/routes/_ipx/[...].ts')
  })

  it('ersetzt den IPX-Handler, merkt sich das Original und registriert den Task', () => {
    const nitro = fakeNitro()
    expect(setupNitro(nitro, options)).toEqual({ active: true, baseURL: '/_ipx' })
    expect(nitro.options.handlers[1]).toEqual({ route: '/_ipx/**', middleware: false, handler: '/mod/handler' })
    expect(nitro.options.handlers[0]!.handler).toBe('/app/server/api/hello.ts')
    expect(nitro.options.alias[UPSTREAM_ALIAS]).toBe(IMAGE_ROUTE)
    expect(nitro.options.experimental.tasks).toBe(true)
    expect(nitro.options.tasks[PRUNE_TASK]!.handler).toBe('/mod/tasks/prune')
    // vorhandener Task zum selben Cron bleibt
    expect(nitro.options.scheduledTasks['0 * * * *']).toEqual(['app:other', PRUNE_TASK])
  })

  it('nutzt eine eigene ipx.baseURL', () => {
    const nitro = fakeNitro({
      runtimeConfig: { ipx: { baseURL: '/img' } },
      handlers: [{ route: '/img/**', handler: IMAGE_ROUTE }],
    })
    expect(setupNitro(nitro, options)).toEqual({ active: true, baseURL: '/img' })
    expect(nitro.options.handlers[0]!.handler).toBe('/mod/handler')
  })

  it('ohne cleanup kein Task', () => {
    const nitro = fakeNitro({ scheduledTasks: {} })
    setupNitro(nitro, { ...options, schedule: false })
    expect(nitro.options.experimental.tasks).toBeUndefined()
    expect(nitro.options.scheduledTasks).toEqual({})
  })

  it.each([
    ['nuxt generate / ipxStatic', { static: true }, /static build/],
    ['Preset ohne Node.js', { node: false, preset: 'cloudflare-pages' }, /cloudflare-pages/],
    ['anderer Provider (kein IPX-Handler)', { handlers: [], runtimeConfig: {} }, /no @nuxt\/image IPX handler/],
  ])('No-op: %s', (_, overrides, reason) => {
    const nitro = fakeNitro(overrides)
    const before = JSON.stringify(nitro.options)
    const result = setupNitro(nitro, options)
    expect(result.active).toBe(false)
    expect(!result.active && result.reason).toMatch(reason)
    expect(JSON.stringify(nitro.options)).toBe(before)
  })
})
