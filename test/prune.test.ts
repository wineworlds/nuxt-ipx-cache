import { mkdir, mkdtemp, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ipxCacheKey } from '../src/runtime/server/cache'
import { LOCK_FILE, pruneCache } from '../src/runtime/server/prune'

const DAY = 86_400_000
const options = { maxAgeMs: 14 * DAY, tmpMaxAgeMs: 3_600_000 }
const TMP = '.123.0f8fad5b-d9cb-469f-a165-70867728950e.tmp'

let dir: string

const file = async (path: string, ageMs: number) => {
  const full = join(dir, path)
  await mkdir(join(full, '..'), { recursive: true })
  await writeFile(full, 'x')
  const time = new Date(Date.now() - ageMs)
  await utimes(full, time, time)
  return full
}

/** Eintrag wie von cache.ts geschrieben (ab/cd/<sha256>) */
const entry = (name: string) => ipxCacheKey(`/_ipx/w_10/${name}.png`)

const exists = (path: string) => stat(join(dir, path)).then(() => true, () => false)

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ipx-prune-'))
})
afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('pruneCache', () => {
  it('löscht lange nicht gelesene Einträge, alte .tmp und leere Ordner; Frisches bleibt', async () => {
    const old = entry('alt')
    const fresh = entry('frisch')
    await file(`${old}.bin`, 15 * DAY)
    await file(`${old}.json`, 15 * DAY)
    await file(`${fresh}.bin`, 13 * DAY)
    await file(`${fresh}.json`, 13 * DAY)
    await file(`${fresh}.bin${TMP}`, 2 * 3_600_000)
    await file(`${fresh}.json${TMP.replace('.123.', '.124.')}`, 60_000)

    const result = await pruneCache(dir, options)

    expect(result).toEqual({ removedFiles: 3, removedDirs: 2, keptFiles: 3, errors: 0 })
    expect(await exists(old.slice(0, 2))).toBe(false)
    expect(await exists(`${fresh}.bin`)).toBe(true)
    expect(await exists(`${fresh}.json`)).toBe(true)
    expect(await exists(`${fresh}.bin${TMP}`)).toBe(false)
    // Lock wieder freigegeben, Cache-Ordner selbst bleibt
    expect(await readdir(dir)).toEqual([fresh.slice(0, 2)])
  })

  it('lässt fremde Dateien und Ordner in Ruhe (falsch gesetztes dir)', async () => {
    const foreign = ['.env', 'package.json', '.output/server/index.mjs', 'ab/readme.txt', 'ab/cd/notiz.bin', 'node_modules/x/index.js']
    for (const path of foreign) await file(path, 400 * DAY)
    const result = await pruneCache(dir, options)
    expect(result.removedFiles).toBe(0)
    for (const path of foreign) expect(await exists(path), path).toBe(true)
  })

  it('bricht ab, solange ein anderer Lauf die Lock-Datei hält (node-cluster)', async () => {
    const old = entry('alt')
    await file(`${old}.bin`, 15 * DAY)
    await file(LOCK_FILE, 60_000)
    expect(await pruneCache(dir, options)).toEqual({ skipped: 'locked', removedFiles: 0, removedDirs: 0, keptFiles: 0, errors: 0 })
    expect(await exists(`${old}.bin`)).toBe(true)
  })

  it('übernimmt eine verwaiste Lock-Datei', async () => {
    await file(`${entry('alt')}.bin`, 15 * DAY)
    await file(LOCK_FILE, 2 * 3_600_000)
    const result = await pruneCache(dir, options)
    expect(result.removedFiles).toBe(1)
    expect(await exists(LOCK_FILE)).toBe(false)
  })

  it('gleichzeitige Läufe: genau einer räumt auf', async () => {
    await file(`${entry('alt')}.bin`, 15 * DAY)
    const results = await Promise.all([1, 2, 3].map(() => pruneCache(dir, options)))
    expect(results.filter(r => r.skipped === 'locked').length).toBeGreaterThanOrEqual(1)
    expect(results.reduce((sum, r) => sum + r.removedFiles, 0)).toBe(1)
  })

  it('fehlender Cache-Ordner ist kein Fehler', async () => {
    expect((await pruneCache(join(dir, 'gibt-es-nicht'), options)).skipped).toBe('missing')
  })
})
