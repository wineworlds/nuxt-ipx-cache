import { mkdir, readdir, rm, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { $fetch, fetch, setup } from '@nuxt/test-utils/e2e'
import { describe, expect, it } from 'vitest'
import { ipxCacheKey } from '../src/runtime/server/cache'

// Echter Nuxt-Build mit @nuxt/image: prüft, dass der Original-Handler umhüllt wird
// (lokales public/-Bild über das relative fs.dir von @nuxt/image) und der Task gebaut ist.

const fixture = fileURLToPath(new URL('./fixtures/basic', import.meta.url))
const cacheDir = join(fixture, '.cache-test/ipx')

const files = async () => (await readdir(cacheDir, { recursive: true }).catch(() => [] as string[]))
  .filter(f => f.endsWith('.bin') || f.endsWith('.json'))
  .sort()

const image = async (path: string, headers: Record<string, string> = {}) => {
  const res = await fetch(path, { headers })
  return { res, body: Buffer.from(await res.arrayBuffer()) }
}

describe('basic: IPX-Provider auf node-server', async () => {
  await rm(join(fixture, '.cache-test'), { recursive: true, force: true })
  await setup({ rootDir: fixture })

  const path = '/_ipx/w_40&f_webp/wine.png'

  it('MISS → HIT mit denselben Bytes, Datei liegt im Cache-Ordner', async () => {
    const miss = await image(path)
    expect(miss.res.status).toBe(200)
    expect(miss.res.headers.get('content-type')).toBe('image/webp')
    expect(miss.res.headers.get('x-ipx-cache')).toBe('MISS')

    const hit = await image(path)
    expect(hit.res.headers.get('x-ipx-cache')).toBe('HIT')
    expect(hit.body.equals(miss.body)).toBe(true)
    expect(hit.res.headers.get('etag')).toBe(miss.res.headers.get('etag'))

    const key = ipxCacheKey(path)
    expect(await files()).toEqual([`${key}.bin`, `${key}.json`])
  })

  it('304 bei passendem If-None-Match', async () => {
    const { res } = await image(path)
    const conditional = await image(path, { 'if-none-match': res.headers.get('etag')! })
    expect(conditional.res.status).toBe(304)
  })

  it('404 im IPX-Format, nicht auf der Platte', async () => {
    const before = await files()
    const { res, body } = await image('/_ipx/w_40/fehlt.png')
    expect(res.status).toBe(404)
    expect(JSON.parse(body.toString()).error.message).toContain('IPX_FILE_NOT_FOUND')
    expect(await files()).toEqual(before)
  })

  it('405 für POST', async () => {
    const res = await fetch(path, { method: 'POST' })
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('GET, HEAD')
  })

  it('f_auto: Format nach Accept, mit Vary, nicht auf der Platte', async () => {
    const before = await files()
    const webp = await image('/_ipx/w_30&f_auto/wine.png', { accept: 'image/webp' })
    expect(webp.res.headers.get('content-type')).toBe('image/webp')
    expect(webp.res.headers.get('vary')).toMatch(/accept/i)
    expect(await files()).toEqual(before)
  })

  it('andere Routen bleiben unberührt, Prerender-Build hat geklappt', async () => {
    expect(await $fetch('/')).toContain('basic')
    expect(await $fetch('/prerendered')).toBe('prerendered')
  })

  it('Prune-Task: alte Einträge, alte .tmp und leere Ordner weg, frische bleiben', async () => {
    const old = join(cacheDir, ipxCacheKey('/_ipx/w_1/alt.png'))
    await mkdir(join(old, '..'), { recursive: true })
    const stale = new Date(Date.now() - 15 * 86_400_000)
    for (const name of [`${old}.bin`, `${old}.json`, `${old}.bin.1.0f8fad5b-d9cb-469f-a165-70867728950e.tmp`]) {
      await writeFile(name, 'x')
      await utimes(name, stale, stale)
    }
    const { result } = await $fetch<{ result: { removedFiles: number, removedDirs: number } }>('/api/prune', { method: 'POST' })
    expect(result.removedFiles).toBe(3)
    expect(result.removedDirs).toBe(2)
    expect(await files()).toEqual([`${ipxCacheKey(path)}.bin`, `${ipxCacheKey(path)}.json`])
  })
})
