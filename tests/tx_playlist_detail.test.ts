import { expect, spyOn, test } from 'bun:test'
import * as requestUtils from '@/modules/utils/request'
import songList from '@/modules/utils/musicSdk/tx/songList'

test('QQ playlist detail reports an unavailable playlist instead of reading a missing cdlist entry', async () => {
  const fetch = spyOn(requestUtils, 'httpFetch').mockReturnValue({
    promise: Promise.resolve({
      statusCode: 200,
      body: { code: 0, subcode: 4000, msg: 'playlist unavailable' },
    }),
  } as any)

  try {
    await expect(songList.getListDetail('7707261125')).rejects.toThrow('歌单不存在或已下架')
    expect(fetch).toHaveBeenCalledTimes(1)
  } finally {
    fetch.mockRestore()
  }
})
