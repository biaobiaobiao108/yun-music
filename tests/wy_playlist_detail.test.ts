import { expect, spyOn, test } from 'bun:test'
import * as requestUtils from '@/modules/utils/request'
import musicDetail from '@/modules/utils/musicSdk/wy/musicDetail'
import songList from '@/modules/utils/musicSdk/wy/songList'

test('NetEase playlist detail uses the web API and loads only the requested track page', async () => {
  const fetch = spyOn(requestUtils, 'httpFetch').mockReturnValue({
    promise: Promise.resolve({
      statusCode: 200,
      body: {
        code: 200,
        playlist: {
          trackCount: 3,
          trackIds: [{ id: 11 }, { id: 22 }, { id: 33 }],
          tracks: [],
          playCount: 12345,
          name: '纯治愈音乐',
          coverImgUrl: 'https://cover.example/playlist.jpg',
          description: 'description',
          creator: { nickname: '小锦来也' },
        },
      },
    }),
  } as any)
  const getList = spyOn(musicDetail, 'getList').mockResolvedValue({ source: 'wy', list: [{ songmid: 22 }] } as any)
  const signal = new AbortController().signal

  try {
    const result = await songList.getListDetail('18107455612', 2, 1, signal)

    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0]?.[0]).toBe('https://music.163.com/weapi/v3/playlist/detail')
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'post', signal })
    expect(getList).toHaveBeenCalledWith([22], signal)
    expect(result).toMatchObject({
      source: 'wy',
      total: 3,
      page: 2,
      limit: 1,
      list: [{ songmid: 22 }],
      info: { name: '纯治愈音乐', author: '小锦来也' },
    })
  } finally {
    fetch.mockRestore()
    getList.mockRestore()
  }
})
