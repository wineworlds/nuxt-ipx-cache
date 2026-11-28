import { fileURLToPath } from 'node:url'
import { fetch, setup } from '@nuxt/test-utils/e2e'
import { describe, expect, it } from 'vitest'

describe('disabled: enabled false', async () => {
  await setup({ rootDir: fileURLToPath(new URL('./fixtures/disabled', import.meta.url)) })

  it('Original-Antwort von @nuxt/image ohne x-ipx-cache', async () => {
    const res = await fetch('/_ipx/w_40&f_webp/wine.png')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('image/webp')
    expect(res.headers.get('x-ipx-cache')).toBeNull()
  })
})
