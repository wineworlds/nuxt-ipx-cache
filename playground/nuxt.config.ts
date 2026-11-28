export default defineNuxtConfig({
  modules: ['@nuxt/image', '../src/module'],
  devtools: { enabled: true },
  compatibilityDate: '2025-07-15',
  ipxFileCache: {
    // im Playground auch unter `nuxi dev` cachen
    dev: true,
  },
})
