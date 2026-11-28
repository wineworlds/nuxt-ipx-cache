import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { mkdtemp, readdir, rm, stat, truncate, utimes } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp, defineEventHandler, getRequestHeader, send, setResponseStatus, toNodeListener, useBase, type EventHandler } from 'h3'
import { createIPX, createIPXH3Handler, ipxFSStorage } from 'ipx'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  createIpxCacheHandler,
  createMissingCache,
  createSemaphore,
  createSingleFlight,
  ipxCacheKey,
  type IpxCacheOptions,
} from '../src/runtime/server/cache'

// Tests gegen das echte IPX (Fixture-Bild) über einen echten HTTP-Server, damit Header,
// 304 und Fehler-Bodies genau so geprüft werden, wie sie beim Browser ankommen.

const fixtures = fileURLToPath(new URL('./fixtures/ipx', import.meta.url))
const realIpx = () => useBase('/_ipx', createIPXH3Handler(createIPX({ storage: ipxFSStorage({ dir: fixtures }) })))

let dir: string
let server: Server | undefined
let calls = 0

/** zählt, wie oft IPX wirklich rechnet */
const counted = (handler: EventHandler) => defineEventHandler((event) => {
  calls++
  return handler(event)
})

const start = async (...handlers: EventHandler[]) => {
  const app = createApp()
  for (const handler of handlers) app.use(handler)
  server = createServer(toNodeListener(app))
  await new Promise<void>(resolve => server!.listen(0, '127.0.0.1', resolve))
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`
}

const defaults = () => ({ dir, concurrency: 2, maxQueue: 200, queueTimeout: 20_000, totalTimeout: 15_000 })
const startCache = (options: Partial<IpxCacheOptions> = {}, ipx: EventHandler = realIpx()) =>
  start(createIpxCacheHandler(counted(ipx), { ...defaults(), ...options }))

const stop = () => new Promise(resolve => server ? server.close(resolve) : resolve(undefined))

/** Antwort von IPX ohne Cache als Referenz */
const plainIpx = async (path: string) => {
  const response = await get(`${await start(realIpx())}${path}`)
  await stop()
  return response
}

/** IPX, das erst nach `open()` rechnet (hält den Slot belegt) */
const gatedIpx = () => {
  let open!: () => void
  const gate = new Promise<void>((resolve) => {
    open = resolve
  })
  const ipx = defineEventHandler(async (event) => {
    await gate
    return realIpx()(event)
  })
  return { ipx, open }
}

const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
const setAge = (files: string[], ms: number) => {
  const time = new Date(Date.now() - ms)
  return Promise.all(files.map(file => utimes(file, time, time)))
}

const get = async (url: string, headers: Record<string, string> = {}, method = 'GET') => {
  const res = await fetch(url, { headers, method })
  return { res, body: Buffer.from(await res.arrayBuffer()) }
}

const entryFiles = (path: string) => {
  const file = join(dir, ipxCacheKey(path))
  return { bin: `${file}.bin`, json: `${file}.json` }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'ipx-cache-'))
  calls = 0
})
afterEach(async () => {
  await stop()
  server = undefined
  vi.unstubAllGlobals()
  await rm(dir, { recursive: true, force: true })
})

describe('IPX-Cache-Handler', () => {
  const path = '/_ipx/w_32&f_webp/wine.png'

  it('MISS → HIT mit denselben Bytes und Headern wie IPX', async () => {
    const plain = await plainIpx(path)
    const base = await startCache()

    const miss = await get(`${base}${path}`)
    const hit = await get(`${base}${path}`)
    expect(miss.res.headers.get('x-ipx-cache')).toBe('MISS')
    expect(hit.res.headers.get('x-ipx-cache')).toBe('HIT')
    expect(calls).toBe(1)
    for (const response of [miss, hit]) {
      expect(response.res.status).toBe(200)
      expect(response.body.equals(plain.body)).toBe(true)
      for (const header of ['content-type', 'etag', 'cache-control', 'last-modified', 'content-security-policy']) {
        expect(response.res.headers.get(header), header).toBe(plain.res.headers.get(header))
      }
    }
    expect(plain.res.headers.get('content-type')).toBe('image/webp')
  })

  it('SHARED: 20 parallele Anfragen → eine Berechnung', async () => {
    const base = await startCache()
    const results = await Promise.all(Array.from({ length: 20 }, () => get(`${base}${path}`)))
    expect(calls).toBe(1)
    const states = results.map(r => r.res.headers.get('x-ipx-cache'))
    expect(states.filter(s => s === 'MISS')).toHaveLength(1)
    expect(states.filter(s => s === 'SHARED')).toHaveLength(19)
    expect(results.every(r => r.body.equals(results[0]!.body) && r.res.headers.get('content-type') === 'image/webp')).toBe(true)
  })

  it('304 bei passendem If-None-Match (MISS und HIT), sonst volles Bild', async () => {
    const base = await startCache()
    const first = await get(`${base}${path}`)
    const etag = first.res.headers.get('etag')!
    const notModified = await get(`${base}${path}`, { 'if-none-match': etag })
    expect(notModified.res.status).toBe(304)
    expect(notModified.body.length).toBe(0)

    // bedingte Anfrage bei leerem Cache: IPX muss trotzdem das volle Bild für den Cache rechnen
    await rm(dir, { recursive: true, force: true })
    const coldConditional = await get(`${base}${path}`, { 'if-none-match': etag })
    expect(coldConditional.res.status).toBe(304)
    const full = await get(`${base}${path}`)
    expect(full.res.headers.get('x-ipx-cache')).toBe('HIT')
    expect(full.body.equals(first.body)).toBe(true)
  })

  it('405 für andere Methoden als GET/HEAD', async () => {
    const base = await startCache()
    const { res } = await get(`${base}${path}`, {}, 'POST')
    expect(res.status).toBe(405)
    expect(res.headers.get('allow')).toBe('GET, HEAD')
    expect(calls).toBe(0)
  })

  it('reicht IPX-Fehler an alle Wartenden weiter und speichert sie nicht auf der Platte', async () => {
    const base = await startCache()
    const results = await Promise.all([1, 2, 3].map(() => get(`${base}/_ipx/w_32/fehlt.png`)))
    expect(results.map(r => r.res.status)).toEqual([404, 404, 404])
    expect(calls).toBe(1)
    expect(await readdir(dir)).toEqual([])
  })

  it('merkt 404 60 s im Speicher: gleiche Antwort wie IPX, ohne erneute Berechnung', async () => {
    const plain = await plainIpx('/_ipx/w_32/fehlt.png')
    const base = await startCache({ concurrency: 1, maxQueue: 0 })
    const first = await get(`${base}/_ipx/w_32/fehlt.png`)
    const now = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now + 59_000)
    try {
      const remembered = await get(`${base}/_ipx/w_32/fehlt.png`)
      expect(calls).toBe(1)
      expect(remembered.res.headers.get('x-ipx-cache')).toBe('HIT')
      for (const response of [first, remembered]) {
        expect(response.res.status).toBe(404)
        expect(response.body.toString()).toBe(plain.body.toString())
        expect(response.res.headers.get('content-type')).toBe(plain.res.headers.get('content-type'))
      }
      clock.mockReturnValue(now + 61_000)
      expect((await get(`${base}/_ipx/w_32/fehlt.png`)).res.status).toBe(404)
      expect(calls).toBe(2)
    }
    finally {
      clock.mockRestore()
    }
  })

  it('merkt 403 ebenfalls, belegt dafür keinen Slot', async () => {
    const { ipx: gated, open } = gatedIpx()
    const ipx = defineEventHandler((event) => {
      if (!event.path.includes('verboten')) return gated(event)
      setResponseStatus(event, 403)
      return { error: { message: '[403] [IPX_FORBIDDEN_PATH] Forbidden path' } }
    })
    const base = await startCache({ concurrency: 1, maxQueue: 0 }, ipx)
    expect((await get(`${base}/_ipx/w_32/verboten.png`)).res.status).toBe(403)
    const running = get(`${base}/_ipx/w_10/wine.png`) // belegt den einzigen Slot
    await wait(20)
    const again = await get(`${base}/_ipx/w_32/verboten.png`)
    expect(again.res.status).toBe(403)
    expect(JSON.parse(again.body.toString())).toEqual({ error: { message: '[403] [IPX_FORBIDDEN_PATH] Forbidden path' } })
    open()
    expect((await running).res.status).toBe(200)
  })

  it('Accept gehört nur bei f_auto zum Single-Flight-Schlüssel', async () => {
    const base = await startCache()
    await Promise.all(['image/webp', 'image/avif', '*/*'].map(accept => get(`${base}/_ipx/w_20&f_png/wine.png`, { accept })))
    expect(calls).toBe(1)
    calls = 0
    const auto = await Promise.all(['image/webp', 'image/png'].map(accept => get(`${base}/_ipx/w_20&f_auto/wine.png`, { accept })))
    expect(calls).toBe(2)
    expect(auto.map(r => r.res.headers.get('content-type'))).toEqual(['image/webp', 'image/png'])
  })

  it('503 + Retry-After bei voller Warteschlange und nach Ablauf der Wartezeit', async () => {
    const { ipx, open } = gatedIpx()
    const base = await startCache({ concurrency: 1, maxQueue: 1, queueTimeout: 100 }, ipx)

    const running = get(`${base}/_ipx/w_10/wine.png`)
    await wait(20)
    const waiting = get(`${base}/_ipx/w_11/wine.png`) // wartet, Abbruch nach 100 ms
    await wait(20)
    const full = await get(`${base}/_ipx/w_12/wine.png`)
    expect(full.res.status).toBe(503)
    expect(full.res.headers.get('retry-after')).toBe('5')

    const timedOut = await waiting
    expect(timedOut.res.status).toBe(503)
    open()
    expect((await running).res.status).toBe(200)
  })

  it('504, wenn IPX hängt; der Slot bleibt bis zum echten Ende belegt', async () => {
    let finish!: () => void
    const hanging = defineEventHandler(() => new Promise<string>((resolve) => {
      finish = () => resolve('spät')
    }))
    const base = await startCache({ concurrency: 1, maxQueue: 0, totalTimeout: 50 }, hanging)

    const timedOut = await get(`${base}/_ipx/w_10/wine.png`)
    expect(timedOut.res.status).toBe(504)
    expect((await get(`${base}/_ipx/w_11/wine.png`)).res.status).toBe(503) // Slot noch belegt
    finish()
    await wait(10)
    expect((await get(`${base}/_ipx/w_12/wine.png`)).res.status).toBe(504) // Slot wieder frei
  })

  it('speichert ein Bild, das erst nach dem 504 fertig wird', async () => {
    const { ipx, open } = gatedIpx()
    const base = await startCache({ totalTimeout: 50 }, ipx)
    expect((await get(`${base}${path}`)).res.status).toBe(504)
    open()
    await wait(50)
    const hit = await get(`${base}${path}`)
    expect(hit.res.status).toBe(200)
    expect(hit.res.headers.get('x-ipx-cache')).toBe('HIT')
    expect(calls).toBe(1)
  })

  it('unvollständiger Eintrag (.bin zu kurz) gilt als MISS', async () => {
    const base = await startCache()
    await get(`${base}${path}`)
    await truncate(entryFiles(path).bin, 5)
    const again = await get(`${base}${path}`)
    expect(again.res.headers.get('x-ipx-cache')).toBe('MISS')
    expect(calls).toBe(2)
    expect((await get(`${base}${path}`)).res.headers.get('x-ipx-cache')).toBe('HIT')
  })

  it('frischt die mtime beim Lesen höchstens einmal pro Tag auf', async () => {
    const base = await startCache()
    await get(`${base}${path}`)
    const { bin, json } = entryFiles(path)

    await setAge([bin, json], 3_600_000)
    const hourAgo = (await stat(bin)).mtimeMs
    await get(`${base}${path}`)
    expect((await stat(bin)).mtimeMs).toBe(hourAgo)

    await setAge([bin, json], 2 * 86_400_000)
    await get(`${base}${path}`)
    await wait(20)
    for (const file of [bin, json]) expect(Date.now() - (await stat(file)).mtimeMs).toBeLessThan(60_000)
  })

  it('schreibt atomar: keine Temp-Reste, nur .bin + .json', async () => {
    // drei Handler auf einem Ordner = drei Prozesse, die gleichzeitig denselben Schlüssel schreiben
    const processes = [1, 2, 3].map(() => createIpxCacheHandler(realIpx(), defaults()))
    const base = await start(defineEventHandler(event => processes[Number(getRequestHeader(event, 'x-process'))]!(event)))
    await Promise.all([0, 1, 2].map(n => get(`${base}${path}`, { 'x-process': String(n) })))
    const files = (await readdir(dir, { recursive: true })).filter(f => f.includes('.')).sort()
    const key = ipxCacheKey(path)
    expect(files).toEqual([`${key}.bin`, `${key}.json`])
  })
})

describe('Laufzeit-Guard', () => {
  it('502 statt leerem Speichern, wenn der Handler den Body selbst sendet', async () => {
    const sending = defineEventHandler(event => send(event, 'direkt gesendet'))
    const base = await startCache({}, sending)
    const { res } = await get(`${base}/_ipx/w_10/wine.png`)
    expect(res.status).toBe(502)
    expect(await readdir(dir)).toEqual([])
  })
})

describe('createSemaphore', () => {
  it('lässt höchstens limit gleichzeitig durch und lehnt über maxQueue ab', async () => {
    const queue = createSemaphore(1, 1)
    const first = await queue.acquire()
    const waiting = queue.acquire()
    expect(await queue.acquire()).toBeNull()
    expect(queue.queued).toBe(1)
    first!()
    first!() // zweite Freigabe wirkt nicht
    const second = await waiting
    expect(queue.active).toBe(1)
    second!()
    expect(queue.active).toBe(0)
  })

  it('gibt nach Ablauf der Wartezeit null zurück und nimmt den Wartenden aus der Schlange', async () => {
    vi.useFakeTimers()
    try {
      const queue = createSemaphore(1, 10)
      const first = await queue.acquire()
      const waiting = queue.acquire(1000)
      vi.advanceTimersByTime(1000)
      expect(await waiting).toBeNull()
      expect(queue.queued).toBe(0)
      first!()
      expect(queue.active).toBe(0)
    }
    finally {
      vi.useRealTimers()
    }
  })
})

describe('createSingleFlight', () => {
  // Eine Berechnung für N parallele Anfragen prüft der SHARED-Test oben über den Handler.
  it('teilt Fehler und gibt den Schlüssel danach frei', async () => {
    const flight = createSingleFlight<string>()
    const failing = () => Promise.reject(new Error('404'))
    await expect(Promise.all([flight('a', failing), flight('a', failing)])).rejects.toThrow('404')
    expect(await flight('a', async () => 'ok')).toBe('ok')
  })
})

describe('createMissingCache', () => {
  it('verwirft bei voller Map den ältesten Eintrag', () => {
    const missing = createMissingCache(60_000, 2)
    const result = { status: 404, headers: {}, body: null }
    missing.set('a', result)
    missing.set('b', result)
    missing.set('c', result)
    expect(missing.get('a')).toBeUndefined()
    expect(missing.get('b')).toBe(result)
    expect(missing.get('c')).toBe(result)
  })
})
