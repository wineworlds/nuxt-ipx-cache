import IpxFileCache from '../../../src/module'

export default defineNuxtConfig({
  modules: ['@nuxt/image', IpxFileCache],
  compatibilityDate: '2025-07-15',
  image: {
    provider: 'cloudinary',
    cloudinary: { baseURL: 'https://res.cloudinary.com/demo/image/upload/' },
  },
})
