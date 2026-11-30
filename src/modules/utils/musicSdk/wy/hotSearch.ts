import { eapiRequest } from './utils/index'

export default {
  async getList(signal?: AbortSignal, retryNum: any = 0) {
    if (retryNum > 2) return Promise.reject(new Error('try max num'))

    const _requestObj = eapiRequest(
      '/api/search/chart/detail',
      {
        id: 'HOT_SEARCH_SONG#@#',
      },
      signal,
    )
    const { body, statusCode } = await _requestObj.promise
    if (statusCode != 200 || body.code !== 200) throw new Error('获取热搜词失败')

    return { source: 'wy', list: this.filterList(body.data.itemList) }
  },
  filterList(rawList: any) {
    return rawList.map((item: any) => item.searchWord)
  },
}
