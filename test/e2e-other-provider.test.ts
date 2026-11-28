import { fileURLToPath } from 'node:url'
import { $fetch, fetch, setup } from '@nuxt/test-utils/e2e'
import { describe, expect, it } from 'vitest'

describe('other-provider: kein IPX-Handler', async () => {
  await setup({ rootDir: fileURLToPath(new URL('./fixtures/other-provider', import.meta.url)) })

  it('No-op: /_ipx gibt es nicht, Seite läuft', async () => {
    const res = await fetch('/_ipx/w_40/wine.png')
    expect(res.headers.get('x-ipx-cache')).toBeNull()
    expect(res.headers.get('content-type')).not.toMatch(/^image\//)
    expect(await $fetch('/')).toContain('other-provider')
  })
})
