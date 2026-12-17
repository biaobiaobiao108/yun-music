import { expect, spyOn, test } from 'bun:test'
import * as requestUtils from '@/modules/utils/request'
import search from '@/modules/utils/musicSdk/tx/musicSearch'

test('QQ song search uses the working legacy CGI and maps song metadata', async () => {
  const fetch = spyOn(requestUtils, 'httpFetch').mockReturnValue({
    promise: Promise.resolve({
      statusCode: 200,
      body: {
        code: 0,
        data: {
          song: {
            totalnum: 42,
            list: [
              {
                songmid: '0039MnYb0qxYhV',
                songid: 97773,
                songname: '晴天',
                singer: [{ mid: '0025NhlN2yWrP4', name: '周杰伦' }],
                albummid: '000MkMni19ClKG',
                albumname: '叶惠美',
                interval: 269,
                media_mid: '003Qui1q2u1Zho',
                size128: 4317292,
                size320: 10792943,
                sizeflac: 55397039,
              },
            ],
          },
        },
      },
    }),
  } as any)

  try {
    const result = await search.search('晴天 周杰伦', 2, 10)
    const url = new URL(String(fetch.mock.calls[0]?.[0]))

    expect(`${url.origin}${url.pathname}`).toBe('https://c.y.qq.com/soso/fcgi-bin/client_search_cp')
    expect(url.searchParams.get('w')).toBe('晴天 周杰伦')
    expect(url.searchParams.get('t')).toBe('0')
    expect(url.searchParams.get('p')).toBe('2')
    expect(url.searchParams.get('n')).toBe('10')
    expect(result).toMatchObject({ source: 'tx', total: 42, limit: 10, allPage: 5 })
    expect(result.list[0]).toMatchObject({
      songmid: '0039MnYb0qxYhV',
      songId: 97773,
      name: '晴天',
      singer: '周杰伦',
      albumName: '叶惠美',
      albumId: '000MkMni19ClKG',
      interval: '04:29',
      strMediaMid: '003Qui1q2u1Zho',
    })
    expect(result.list[0].types).toContainEqual({ type: '320k', size: '10.29 MB' })
  } finally {
    fetch.mockRestore()
  }
})

test('QQ song search rejects a response without a song list', async () => {
  const fetch = spyOn(requestUtils, 'httpFetch').mockReturnValue({
    promise: Promise.resolve({ statusCode: 200, body: { code: 0, data: {} } }),
  } as any)
  try {
    await expect(search.search('晴天', 1, 20)).rejects.toThrow('QQ 音乐搜索返回了无效数据')
  } finally {
    fetch.mockRestore()
  }
})
