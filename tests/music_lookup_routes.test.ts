import { describe, expect, test } from 'bun:test'
import { createMusicLookupRouter } from '@/server/routes/musicLookupRoutes'

describe('music lookup route validation', () => {
  test('rejects unsupported sources and search types with 400', async () => {
    const router = createMusicLookupRouter()
    for (const query of ['source=kw&name=test', 'source=wy&name=test&type=unknown']) {
      const response = await router.handle(new Request(`http://localhost/api/music/search?${query}`))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 400, success: false })
    }
  })

  test('rejects unsupported sources on detail endpoints with 400', async () => {
    const router = createMusicLookupRouter()
    for (const path of [
      '/api/music/artistDetail?id=1&source=kw',
      '/api/music/artistAlbums?id=1&source=kw',
      '/api/music/artistSongs?id=1&source=kw',
      '/api/music/albumSongs?id=1&source=kw',
    ]) {
      const response = await router.handle(new Request(`http://localhost${path}`))
      expect(response.status).toBe(400)
      expect(await response.json()).toMatchObject({ code: 400, success: false })
    }
  })
})
