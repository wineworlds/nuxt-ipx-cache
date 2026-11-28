/**
 * Räumt den Cache-Ordner auf (aufgerufen vom Nitro-Task `ipx-file-cache:prune`):
 * - Einträge, deren mtime älter als `maxAgeMs` ist. Die mtime frischt ./cache.ts beim Lesen
 *   höchstens 1×/Tag auf, sie bedeutet also „zuletzt gelesen“.
 * - `*.tmp` älter als `tmpMaxAgeMs` (Reste abgebrochener Schreibvorgänge).
 * - leere Unterordner (der Cache-Ordner selbst bleibt).
 *
 * Gelöscht wird nur, was nach ./cache.ts aussieht (`ab/cd/<sha256>.bin|.json` und deren
 * `.tmp`-Dateien). Warum: Zeigt `dir` versehentlich auf einen fremden Ordner (leere Env-Variable
 * → App-Verzeichnis, `.cache` mit Dateien anderer Tools), bleiben dessen Dateien unberührt.
 *
 * Warum mit Lock-Datei: Im Preset node-cluster startet jeder Worker seinen eigenen Scheduler,
 * der Task läuft also N-mal gleichzeitig. Nur wer die Lock-Datei anlegen kann, räumt auf; die
 * anderen brechen ab. Ein Lock älter als `lockStaleMs` (abgestürzter Prozess) wird übernommen.
 * Alles ist zusätzlich idempotent (fehlende Dateien werden ignoriert), ein Doppellauf schadet nicht.
 */
import { open, readdir, rm, rmdir, stat } from 'node:fs/promises'
import { join } from 'node:path'

export interface PruneOptions {
  /** ms seit dem letzten Lesen, danach wird ein Eintrag gelöscht */
  maxAgeMs: number
  /** ms, danach wird eine `*.tmp`-Datei gelöscht */
  tmpMaxAgeMs: number
  /** ms, danach gilt eine Lock-Datei als verwaist (Default 1 h) */
  lockStaleMs?: number
}

export interface PruneResult {
  /** gesetzt, wenn nicht aufgeräumt wurde */
  skipped?: 'locked' | 'missing'
  removedFiles: number
  removedDirs: number
  keptFiles: number
  /** Dateien/Ordner, die wegen eines Fehlers (z. B. EACCES) übersprungen wurden */
  errors: number
}

export const LOCK_FILE = '.prune.lock'

// Aufbau aus ./cache.ts (ipxCacheKey, writeAtomic): ab/cd/<sha256>.bin|.json[.<pid>.<uuid>.tmp]
const SHARD_DIR = /^[0-9a-f]{2}$/
const ENTRY_FILE = /^[0-9a-f]{64}\.(?:bin|json)$/
const TMP_FILE = /^[0-9a-f]{64}\.(?:bin|json)\.\d+\.[0-9a-f-]{36}\.tmp$/

const code = (error: unknown) => (error as NodeJS.ErrnoException).code

/** Legt die Lock-Datei exklusiv an; liefert die Freigabe oder null, wenn ein anderer Lauf aktiv ist. */
const acquireLock = async (dir: string, staleMs: number): Promise<(() => Promise<void>) | null> => {
  const file = join(dir, LOCK_FILE)
  const release = () => rm(file, { force: true })
  for (let attempt = 0; attempt < 2; attempt++) {
    let handle
    try {
      handle = await open(file, 'wx')
    }
    catch (error) {
      if (code(error) !== 'EEXIST') throw error
      const info = await stat(file).catch(() => null)
      if (info && Date.now() - info.mtimeMs < staleMs) return null
      await release()
      continue
    }
    // Schlägt das Schreiben fehl (z. B. volle Platte), darf das Lock nicht eine Stunde liegen bleiben.
    try {
      await handle.writeFile(`${process.pid} ${new Date().toISOString()}\n`)
    }
    catch (error) {
      await release()
      throw error
    }
    finally {
      await handle.close()
    }
    return release
  }
  return null
}

export const pruneCache = async (dir: string, options: PruneOptions): Promise<PruneResult> => {
  const result: PruneResult = { removedFiles: 0, removedDirs: 0, keptFiles: 0, errors: 0 }
  try {
    await stat(dir)
  }
  catch (error) {
    if (code(error) === 'ENOENT') return { ...result, skipped: 'missing' }
    throw error
  }
  const release = await acquireLock(dir, options.lockStaleMs ?? 3_600_000)
  if (!release) return { ...result, skipped: 'locked' }

  const now = Date.now()
  // Ein einzelner nicht lesbarer Ordner oder eine gesperrte Datei soll nicht jedes Aufräumen verhindern.
  const failed = (error: unknown) => {
    if (code(error) !== 'ENOENT') result.errors++
  }

  const removeFile = async (path: string, limit: number) => {
    const info = await stat(path).catch(failed)
    if (!info) return
    if (now - info.mtimeMs <= limit) {
      result.keptFiles++
      return
    }
    try {
      await rm(path, { force: true })
      result.removedFiles++
    }
    catch (error) {
      failed(error)
    }
  }

  // depth 0 = Cache-Ordner, 1 = ab/, 2 = ab/cd/ (dort liegen die Einträge)
  const walk = async (current: string, depth: number) => {
    const entries = await readdir(current, { withFileTypes: true }).catch(failed)
    if (!entries) return
    for (const entry of entries) {
      const path = join(current, entry.name)
      if (depth < 2) {
        if (!entry.isDirectory() || !SHARD_DIR.test(entry.name)) continue
        await walk(path, depth + 1)
        // Nur leere Ordner verschwinden; ENOTEMPTY ist der Normalfall. Schreibt ./cache.ts
        // gerade in diesen Ordner, scheitert höchstens dieses eine Speichern (nur Warnung).
        try {
          await rmdir(path)
          result.removedDirs++
        }
        catch (error) {
          if (code(error) !== 'ENOTEMPTY' && code(error) !== 'EEXIST') failed(error)
        }
        continue
      }
      if (!entry.isFile()) continue
      if (ENTRY_FILE.test(entry.name)) await removeFile(path, options.maxAgeMs)
      else if (TMP_FILE.test(entry.name)) await removeFile(path, options.tmpMaxAgeMs)
    }
  }

  try {
    await walk(dir, 0)
  }
  finally {
    await release()
  }
  if (result.errors) console.warn(`[ipx-file-cache] prune: ${result.errors} file(s) or folder(s) could not be read or removed`)
  return result
}
