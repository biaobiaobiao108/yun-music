import { expect, spyOn, test } from 'bun:test'
import search from '@/modules/utils/musicSdk/wy/musicSearch'
import * as wyUtils from '@/modules/utils/musicSdk/wy/utils/index'

test('NetEase song search maps cloud search results and pagination metadata', async () => {
  const request = spyOn(wyUtils, 'eapiRequest').mockReturnValue({
    promise: Promise.resolve({
      body: {
        code: 200,
        result: {
          songCount: 42,
          songs: [
            {
              id: 123,
              name: '晴天',
              dt: 269_000,
              ar: [{ name: '周杰伦' }],
              al: { id: 456, name: '叶惠美', picUrl: 'https://cover.example/yehuimei.jpg' },
              l: { size: 4_300_000 },
              privilege: { maxbr: 128_000 },
            },
          ],
        },
      },
    }),
  } as any)

  try {
    const result = await search.search('周杰伦', 2, 20)

    expect(request).toHaveBeenCalledWith(
      '/api/cloudsearch/pc',
      { s: '周杰伦', type: 1, limit: 20, total: false, offset: 20 },
      undefined,
    )
    expect(result).toMatchObject({ source: 'wy', total: 42, limit: 20, allPage: 3 })
    expect(result.list[0]).toMatchObject({
      songmid: 123,
      name: '晴天',
      singer: '周杰伦',
      albumId: 456,
      albumName: '叶惠美',
      img: 'https://cover.example/yehuimei.jpg',
      interval: '04:29',
    })
    expect(result.list[0].types).toContainEqual({ type: '128k', size: '4.10 MB' })
  } finally {
    request.mockRestore()
  }
})
