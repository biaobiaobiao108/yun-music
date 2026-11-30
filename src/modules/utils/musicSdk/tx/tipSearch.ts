import { httpFetch } from '../../request'
import { releaseRequestWhenSettled } from '../requestLifecycle'

export default {
  // regExps: {
  //   relWord: /RELWORD=(.+)/,
  // },
  requestObj: null as any,
  tipSearch(str: any, signal?: AbortSignal) {
    this.requestObj = httpFetch(
      `https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?is_xml=0&format=json&key=${encodeURIComponent(str)}&loginUin=0&hostUin=0&format=json&inCharset=utf8&outCharset=utf-8&notice=0&platform=yqq&needNewCode=0`,
      {
        headers: {
          Referer: 'https://y.qq.com/portal/player.html',
        },
        signal,
      },
    )
    releaseRequestWhenSettled(this, 'requestObj')
    return this.requestObj.promise.then(({ statusCode, body }: any) => {
      if (statusCode != 200 || body.code != 0) return Promise.reject(new Error('请求失败'))
      return body.data
    })
  },
  handleResult(rawData: any) {
    return rawData.map((info: any) => `${info.name} - ${info.singer}`)
  },
  cancelTipSearch() {
    if (this.requestObj && this.requestObj.cancelHttp) this.requestObj.cancelHttp()
  },
  async search(str: any, signal?: AbortSignal) {
    return this.tipSearch(str, signal).then((result: any) => this.handleResult(result.song.itemlist))
  },
}
