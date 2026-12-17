import { expect, spyOn, test } from 'bun:test'
import * as requestUtils from '@/modules/utils/request'
import search from '@/modules/utils/musicSdk/tx/extendSearch'

test('QQ singer and album search use the working legacy CGI and map metadata', async () => {
  const fetch = spyOn(requestUtils, 'httpFetch')
  fetch.mockImplementation((_url, options: any) => {
    void options
    const type = new URL(String(_url)).searchParams.get('t')
    const data =
      type === '9'
        ? { singer: { totalnum: 42, list: [{ singerMID: 'singer-mid', singerName: 'Singer', albumNum: 3 }] } }
        : {
            album: {
              totalnum: 42,
              list: [
                {
                  albumMID: 'album-mid',
                  albumName: 'Album',
                  singerMID: 'singer-mid',
                  singerName: 'Singer',
                  publicTime: '2024-01-02',
                },
              ],
            },
          }
    return {
      promise: Promise.resolve({
        statusCode: 200,
        body: { code: 0, data },
      }),
    } as any
  })
  try {
    const singer = await search.searchSinger('Singer', 1, 10)
    expect(singer.list[0]).toMatchObject({ id: 'singer-mid', name: 'Singer', albumSize: 3 })
    expect(singer.total).toBe(42)
    const album = await search.searchAlbum('Album', 1, 10)
    expect(album.list[0]).toMatchObject({ id: 'album-mid', artistId: 'singer-mid', publishTime: '2024-01-02' })
    expect(album.allPage).toBe(5)
    expect(new URL(String(fetch.mock.calls[0]?.[0])).searchParams.get('t')).toBe('9')
    expect(new URL(String(fetch.mock.calls[1]?.[0])).searchParams.get('t')).toBe('8')
  } finally {
    fetch.mockRestore()
  }
})

test('QQ search rejects a response without the expected result list', async () => {
  const fetch = spyOn(requestUtils, 'httpFetch').mockReturnValue({
    promise: Promise.resolve({ statusCode: 200, body: { code: 0, data: {} } }),
  } as any)
  try {
    await expect(search.searchSinger('Singer')).rejects.toThrow('QQ 音乐搜索返回了无效数据')
  } finally {
    fetch.mockRestore()
  }
})
