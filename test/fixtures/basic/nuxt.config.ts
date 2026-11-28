import { fileURLToPath } from 'node:url'
import IpxFileCache from '../../../src/module'

export default defineNuxtConfig({
  modules: ['@nuxt/image', IpxFileCache],
  compatibilityDate: '2025-07-15',
  // Prerender-Build läuft mit dem Original-Handler von @nuxt/image (Regression: Alias fehlte dort)
  nitro: {
    prerender: { routes: ['/prerendered'] },
  },
  ipxFileCache: {
    // absolut, damit der Test den Ordner unabhängig vom cwd des Servers findet
    dir: fileURLToPath(new URL('./.cache-test/ipx', import.meta.url)),
  },
})
