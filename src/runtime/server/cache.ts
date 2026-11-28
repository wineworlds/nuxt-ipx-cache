/**
 * Datei-Cache und Lastgrenzen um den IPX-Handler von @nuxt/image (eingebunden von ./handler.ts).
 *
 * Warum: Ohne Cache rechnet IPX jedes Bild bei jedem Aufruf neu (Abruf des Originals + sharp).
 * Viele gleichzeitige Bildanfragen überlasten so den Node-Prozess (RAM, libuv-Threadpool).
 *
 * Parsen, Formatwahl und Header bleiben komplett beim Original-Handler von @nuxt/image. Diese
 * Datei speichert nur, was er geantwortet hat (Status, Header, Body), und spielt es wieder ab:
 * - HIT: `<key>.json` (Status, Header, Größe) + `<key>.bin` von der Platte; If-None-Match → 304.
 * - MISS: höchstens eine Berechnung je Bild-URL (bei f_auto je URL + Accept-Header;
 *   Single-Flight) in einem Slot der Semaphore,
 *   begrenzt durch Warteschlange (→ 503) und Gesamtzeit (→ 504).
 * - 404/403 kurz im Speicher, damit fehlende Bilder keine Slots belegen.
 * - Alte Dateien räumt der Nitro-Task `ipx-file-cache:prune` auf (./prune.ts).
 *
 * Zustand (Semaphore, Single-Flight, 404-Speicher) gilt je Prozess. Mehrere Prozesse
 * (node-cluster) teilen nur die Platte; dafür ist das Schreiben atomar.
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { IncomingMessage, ServerResponse, type OutgoingHttpHeaders } from 'node:http'
import { Socket } from 'node:net'
import { dirname, join } from 'node:path'
import {
  createEvent,
  defineEventHandler,
  getRequestHeader,
  send,
  setResponseHeader,
  setResponseHeaders,
  setResponseStatus,
  type EventHandler,
  type H3Event,
} from 'h3'

export interface IpxCacheOptions {
  /** absoluter Cache-Ordner */
  dir: string
  /** gleichzeitige IPX-Berechnungen */
  concurrency: number
  /** wartende Berechnungen bis 503 */
  maxQueue: number
  /** ms Wartezeit auf einen Slot bis 503 */
  queueTimeout: number
  /** ms je Berechnung (Abruf + sharp) bis 504 */
  totalTimeout: number
}

export interface IpxResult {
  status: number
  statusText?: string
  headers: OutgoingHttpHeaders
  body: unknown
}

class IpxCacheError extends Error {
  constructor(public status: number, message: string) {
    super(message)
  }
}

/**
 * FIFO-Semaphore. `acquire(timeoutMs)` liefert eine einmalig wirksame Freigabe-Funktion,
 * oder null bei voller Warteschlange bzw. nach `timeoutMs` (0 = unbegrenzt).
 */
export const createSemaphore = (limit: number, maxQueue: number) => {
  let active = 0
  const waiting: Array<() => void> = []

  // Freier Slot geht direkt an den nächsten Wartenden (active bleibt gleich).
  const release = () => {
    const next = waiting.shift()
    if (next) next()
    else active--
  }

  return {
    get active() { return active },
    get queued() { return waiting.length },
    acquire(timeoutMs = 0): Promise<(() => void) | null> {
      let released = false
      const once = () => {
        if (released) return
        released = true
        release()
      }
      if (active < limit) {
        active++
        return Promise.resolve(once)
      }
      if (waiting.length >= maxQueue) return Promise.resolve(null)
      return new Promise((resolve) => {
        const grant = () => {
          clearTimeout(timer)
          resolve(once)
        }
        const timer = timeoutMs > 0
          ? setTimeout(() => {
              waiting.splice(waiting.indexOf(grant), 1)
              resolve(null)
            }, timeoutMs)
          : undefined
        waiting.push(grant)
      })
    },
  }
}

/**
 * Single-Flight: je Schlüssel läuft `fn` nur einmal, gleichzeitige Aufrufer teilen das Promise.
 * Warum: Dasselbe Bild wird oft mehrfach gleichzeitig angefragt (viele Besucher nach einem
 * Newsletter, dasselbe Bild mehrfach auf einer Seite) – ohne das rechnet IPX es N-mal parallel
 * und belegt N Slots.
 */
export const createSingleFlight = <T>() => {
  const running = new Map<string, Promise<T>>()
  return (key: string, fn: () => Promise<T>): Promise<T> => {
    let promise = running.get(key)
    if (!promise) {
      promise = fn().finally(() => running.delete(key))
      running.set(key, promise)
    }
    return promise
  }
}

/**
 * Zwei Ebenen Unterordner (ab/cd/<hash>), damit kein Ordner zehntausende Dateien hat.
 * Der sha256 macht den Pfad aus der URL sicher gegen Pfad-Traversal (`../` in der URL).
 */
export const ipxCacheKey = (path: string) => {
  const hash = createHash('sha256').update(path).digest('hex')
  return join(hash.slice(0, 2), hash.slice(2, 4), hash)
}

// Höchstens eine Warnung pro Minute, damit eine volle Platte das Log nicht flutet.
let lastWarning = 0
const warn = (message: string) => {
  if (Date.now() - lastWarning < 60_000) return
  lastWarning = Date.now()
  console.warn(`[ipx-file-cache] ${message}`)
}

// Temp-Datei + rename: Ein Leser (auch ein zweiter Prozess) sieht nie eine halb geschriebene Datei,
// und gleichzeitige Schreiber überschreiben sich nur komplett.
const writeAtomic = async (file: string, data: string | Buffer) => {
  const tmp = `${file}.${process.pid}.${randomUUID()}.tmp`
  try {
    await writeFile(tmp, data)
    await rename(tmp, file)
  }
  catch (error) {
    await rm(tmp, { force: true })
    throw error
  }
}

// `.bin` vor `.json`: Ohne `.json` gilt der Eintrag als nicht vorhanden; `size` erkennt
// eine `.bin`, die nicht zur `.json` passt (z. B. von einem anderen Schreiber).
const writeEntry = async (file: string, { status, headers, body }: IpxResult) => {
  const data = Buffer.isBuffer(body) ? body : Buffer.from(String(body))
  await mkdir(dirname(file), { recursive: true })
  await writeAtomic(`${file}.bin`, data)
  await writeAtomic(`${file}.json`, JSON.stringify({ status, headers, size: data.length }))
}

const DAY_MS = 86_400_000

/** null bei fehlendem oder unvollständigem Eintrag (Aufrufer rechnet neu und überschreibt). */
const readEntry = async (file: string, ifNoneMatch?: string): Promise<IpxResult | null> => {
  try {
    const meta = JSON.parse(await readFile(`${file}.json`, 'utf8')) as { status: number, headers: OutgoingHttpHeaders, size: number }
    const info = await stat(`${file}.bin`)
    if (info.size !== meta.size) return null
    // mtime = „zuletzt gelesen“ für den Aufräum-Task (atime ist auf vielen Mounts aus). Nur
    // 1×/Tag auffrischen, sonst kostet jeder HIT zwei zusätzliche Schreibzugriffe.
    if (Date.now() - info.mtimeMs > DAY_MS) {
      const now = new Date()
      utimes(`${file}.bin`, now, now).catch(() => {})
      utimes(`${file}.json`, now, now).catch(() => {})
    }
    if (ifNoneMatch && ifNoneMatch === meta.headers.etag) return { ...meta, body: null }
    const body = await readFile(`${file}.bin`)
    return body.length === meta.size ? { ...meta, body } : null
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn(`read failed: ${(error as Error).message}`)
    return null
  }
}

/**
 * Lässt IPX auf einem abgekoppelten Event laufen (Kopie der Anfrage ohne bedingte Header).
 * Warum abgekoppelt: Das Ergebnis gehört nicht dem auslösenden Client – es wird an alle
 * Wartenden (SHARED) verteilt und gespeichert, auch wenn der Client längst ein 504 hat oder
 * die Verbindung schließt. Ohne If-None-Match/If-Modified-Since liefert IPX immer das volle
 * Bild statt 304, sonst gäbe es nichts zu speichern.
 */
const runIpx = async (handler: EventHandler, event: H3Event): Promise<IpxResult> => {
  const req = new IncomingMessage(new Socket())
  req.method = 'GET'
  req.url = event.path
  req.headers = { ...event.node.req.headers }
  delete req.headers['if-none-match']
  delete req.headers['if-modified-since']
  const res = new ServerResponse(req)
  const body = await handler(createEvent(req, res))
  // Der Handler muss den Body zurückgeben (createIPXH3Handler in ipx 3 tut das). Schreibt er
  // stattdessen selbst in die Antwort (send/sendStream), hätten wir nichts zum Verteilen.
  if (body === undefined && res.statusCode === 200) {
    warn('upstream IPX handler returned no body (incompatible @nuxt/image/ipx version?)')
    throw new IpxCacheError(502, 'Upstream IPX handler returned no body')
  }
  return { status: res.statusCode, statusText: res.statusMessage, headers: { ...res.getHeaders() }, body }
}

/**
 * Merkt sich 404/403-Antworten je Pfad im Speicher; bei voller Map fliegt der älteste Eintrag.
 * Warum nur kurz und nicht auf der Platte: Ein fehlendes Bild kann jederzeit hochgeladen
 * werden; 60 s reichen, um wiederholte Anfragen (Crawler, kaputte Links) abzufangen.
 */
export const createMissingCache = (ttlMs: number, maxEntries: number) => {
  const entries = new Map<string, { result: IpxResult, expires: number }>()
  return {
    get(key: string) {
      const entry = entries.get(key)
      if (entry && entry.expires > Date.now()) return entry.result
      entries.delete(key)
      return undefined
    },
    set(key: string, result: IpxResult) {
      entries.delete(key)
      if (entries.size >= maxEntries) entries.delete(entries.keys().next().value!)
      entries.set(key, { result, expires: Date.now() + ttlMs })
    },
  }
}

// Nur bei f_auto wählt IPX das Format nach dem Accept-Header (Schreibweisen wie IPX: f/format, _ : =).
// Bei festem Format würde Accept im Schlüssel dieselbe Berechnung je Browser wiederholen.
const isAutoFormat = (path: string) => /(?:^|[/&,])(?:f|format)[_:=]auto(?:[&,/]|$)/.test(path)

// f_auto-Antworten tragen `Vary: Accept` und werden nicht auf der Platte gespeichert
// (Dateischlüssel ist nur der Pfad).
const isCacheable = ({ status, headers }: IpxResult) =>
  status === 200 && String(headers['content-type'] ?? '').startsWith('image/') && !headers.vary

const reply = (event: H3Event, result: IpxResult, cacheStatus: 'HIT' | 'MISS' | 'SHARED') => {
  setResponseHeaders(event, result.headers as Record<string, string>)
  // Debug-Header: Ohne ihn lässt sich auf Staging/Live nicht prüfen, ob der Cache greift.
  setResponseHeader(event, 'x-ipx-cache', cacheStatus)
  const etag = result.headers.etag
  if (result.status === 200 && etag && getRequestHeader(event, 'if-none-match') === etag) {
    setResponseStatus(event, 304)
    return send(event)
  }
  setResponseStatus(event, result.status, result.statusText)
  return result.body
}

/** Gleicher Fehler-Body wie IPX. */
const replyError = (event: H3Event, status: number, message: string) => {
  if (status === 503) setResponseHeader(event, 'retry-after', 5)
  setResponseStatus(event, status)
  return { error: { message: `[${status}] [IPX_ERROR] ${message}` } }
}

export const createIpxCacheHandler = (ipxHandler: EventHandler, options: IpxCacheOptions) => {
  const slots = createSemaphore(options.concurrency, options.maxQueue)
  const flights = createSingleFlight<IpxResult>()
  const missing = createMissingCache(60_000, 5000)

  const compute = async (event: H3Event, file: string): Promise<IpxResult> => {
    const release = await slots.acquire(options.queueTimeout)
    if (!release) throw new IpxCacheError(503, 'Image queue full')
    let work: Promise<IpxResult> | undefined
    try {
      // Während wir gewartet haben, kann eine andere Berechnung fertig geworden sein: als Datei
      // (auch aus einem anderen Prozess) oder als 404/403 im Speicher.
      const cached = missing.get(event.path) ?? await readEntry(file)
      if (cached) return cached
      work = runIpx(ipxHandler, event)
    }
    finally {
      // Der Slot bleibt bis zum echten Ende von IPX belegt, auch nach dem 504 unten:
      // Abruf + sharp lassen sich nicht abbrechen und brauchen weiter RAM und CPU.
      if (work) work.then(release, release)
      else release()
    }
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new IpxCacheError(504, 'Image processing timed out')), options.totalTimeout)
    })
    // Wird auch nach dem 504 gespeichert: Die Arbeit ist ohnehin getan, und der nächste
    // Aufruf bekommt sofort einen HIT, statt wieder in den Timeout zu laufen.
    const stored = work.then(async (result) => {
      if (isCacheable(result)) {
        await writeEntry(file, result).catch(error => warn(`write failed: ${(error as Error).message}`))
      }
      else if (result.status === 404 || result.status === 403) {
        missing.set(event.path, result)
      }
      return result
    })
    try {
      return await Promise.race([stored, timeout])
    }
    finally {
      clearTimeout(timer)
    }
  }

  return defineEventHandler(async (event) => {
    if (event.method !== 'GET' && event.method !== 'HEAD') {
      setResponseHeader(event, 'allow', 'GET, HEAD')
      return replyError(event, 405, 'Method not allowed')
    }
    const file = join(options.dir, ipxCacheKey(event.path))
    const hit = missing.get(event.path) ?? await readEntry(file, getRequestHeader(event, 'if-none-match'))
    if (hit) return reply(event, hit, 'HIT')

    let leader = false
    try {
      const key = isAutoFormat(event.path) ? `${event.path}\n${getRequestHeader(event, 'accept') ?? ''}` : event.path
      const result = await flights(key, () => {
        leader = true
        return compute(event, file)
      })
      return reply(event, result, leader ? 'MISS' : 'SHARED')
    }
    catch (error) {
      if (error instanceof IpxCacheError) return replyError(event, error.status, error.message)
      throw error
    }
  })
}
