import { getConfig } from '@/runtime/appContext'
import { getBuiltinSource } from '@/modules/utils/musicSdk'
import { NativeLruCache } from '@/utils/nativeLru'
import { memoryCacheBudgets } from '../resourceBudget'

export interface SingerDetail {
  name: string
  mid: string
  source: 'tx' | 'wy'
  pic: string
  desc: string
}

const singerCache = new NativeLruCache<string, SingerDetail>({
  max: 512,
  ttl: 30 * 60 * 1000,
  maxBytes: memoryCacheBudgets.singers,
})

export const getSingerCacheStats = () => singerCache.getStats()

export async function getSingerMid(singerName: string, sourcePriority?: Array<'tx' | 'wy'>): Promise<string | null> {
  const detail = await getSingerDetail(singerName, sourcePriority)
  return detail?.mid || null
}

export async function getSingerPic(singerName: string, sourcePriority?: Array<'tx' | 'wy'>): Promise<string | null> {
  const detail = await getSingerDetail(singerName, sourcePriority)
  return detail?.pic || null
}

export async function getSingerDetail(
  singerName: string,
  sourcePriority?: Array<'tx' | 'wy'>,
): Promise<SingerDetail | null> {
  const priority = sourcePriority || getConfig()['singer.sourcePriority'] || ['tx', 'wy']
  const cacheKey = `${singerName}_${priority.join('_')}`
  const cached = singerCache.get(cacheKey)
  if (cached) return cached

  for (const source of priority) {
    try {
      const sdk = getBuiltinSource(source)
      if (!sdk?.extendSearch?.searchSinger) continue

      const searchResult = await sdk.extendSearch.searchSinger(singerName, 1, 5)
      const singerList = searchResult?.list || []
      if (singerList.length === 0) continue

      // Prefer an exact name match, then the first result.
      let matched = singerList.find((s: any) => s.name === singerName)
      if (!matched) matched = singerList[0]

      const mid = String(matched.mid || matched.id)
      if (!mid) continue

      let desc = matched.alias?.[0] || ''
      let pic = matched.picUrl || matched.img || matched.avatar || ''

      if (sdk.extendDetail?.getArtistDetail) {
        const detail = await sdk.extendDetail.getArtistDetail(mid).catch(() => null)
        if (detail) {
          desc = detail.desc || desc
          pic = detail.avatar || detail.pic || pic
        }
      }

      // TX can derive a singer avatar from the MID.
      if (!pic && source === 'tx' && mid) {
        pic = `https://y.gtimg.cn/music/photo_new/T001R500x500M000${mid}.jpg`
      }

      const detail: SingerDetail = {
        name: singerName,
        mid,
        source,
        pic,
        desc,
      }

      singerCache.set(cacheKey, detail)
      return detail
    } catch (err) {
      console.warn(`[SingerUtils] 从 ${source} 获取歌手 [${singerName}] 失败:`, err)
      continue
    }
  }

  return null
}
