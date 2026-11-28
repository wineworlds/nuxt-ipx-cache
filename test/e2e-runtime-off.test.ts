import { fileURLToPath } from 'node:url'
import { fetch, setup } from '@nuxt/test-utils/e2e'
import { describe, expect, it } from 'vitest'

describe('basic mit NUXT_IPX_FILE_CACHE_ENABLED=false', async () => {
  await setup({
    rootDir: fileURLToPath(new URL('./fixtures/basic', import.meta.url)),
    env: { NUXT_IPX_FILE_CACHE_ENABLED: 'false' },
  })

  it('reicht zur Laufzeit an den Original-Handler durch', async () => {
    const res = await fetch('/_ipx/w_41&f_webp/wine.png')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/webp')
    expect(res.headers.get('x-ipx-cache')).toBeNull()
  })
})
