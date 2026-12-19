import fs from 'fs'
import path from 'path'
import { getMusicTagNative } from './musicTagNative'

export const CACHE_AUDIO_EXTENSIONS = new Set(['.mp3', '.flac', '.m4a', '.ogg', '.wav', '.aac', '.opus'])

export const detectImageMime = (data: Buffer | Uint8Array) => {
  const buffer = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength)
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg'
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])))
    return 'image/png'
  if (buffer.length >= 6 && ['GIF87a', 'GIF89a'].includes(buffer.subarray(0, 6).toString('ascii'))) return 'image/gif'
  if (
    buffer.length >= 12 &&
    buffer.subarray(0, 4).toString('ascii') === 'RIFF' &&
    buffer.subarray(8, 12).toString('ascii') === 'WEBP'
  )
    return 'image/webp'
  if (buffer.length >= 2 && buffer.subarray(0, 2).toString('ascii') === 'BM') return 'image/bmp'
  return null
}

export type EmbeddedPicture = {
  data?: Uint8Array
  mimeType?: string
  coverType?: string
}

export const hasValidPictureData = (picture: EmbeddedPicture | null | undefined) => {
  try {
    const data = picture?.data
    return !!data && !!detectImageMime(data)
  } catch {
    return false
  }
}

export const selectBestPicture = (pictures: unknown): EmbeddedPicture | null => {
  if (!Array.isArray(pictures)) return null
  const valid = pictures.filter(hasValidPictureData)
  return valid.find(picture => picture?.coverType === 'Cover Art (Front)') ?? valid[0] ?? null
}

export const hasValidEmbeddedCover = (pictures: any) => {
  return selectBestPicture(pictures) !== null
}

export const isPlaceholderCoverUrl = (url: any) =>
  typeof url === 'string' && /\/T002R\d+x\d+M000\.jpg(?:$|\?)/.test(url)

export const hasUsableRemoteCover = (url: any) =>
  typeof url === 'string' && /^https?:\/\//i.test(url) && !isPlaceholderCoverUrl(url)

export const hasAdtsHeader = (head: Uint8Array): boolean =>
  head.length >= 7 &&
  head[0] === 0xff &&
  (head[1] & 0xf6) === 0xf0 &&
  ((head[2] >> 2) & 0x0f) < 13 &&
  (((head[3] & 0x03) << 11) | (head[4] << 3) | (head[5] >> 5)) >= ((head[1] & 1) === 1 ? 7 : 9)

export const getId3AudioOffset = (head: Uint8Array): number => {
  if (head.length < 10 || head[0] !== 0x49 || head[1] !== 0x44 || head[2] !== 0x33) return 0
  const tagSize = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f)
  return 10 + tagSize + (head[3] === 4 && (head[5] & 0x10) !== 0 ? 10 : 0)
}

export const detectAudioContainer = (filePath: string) => {
  try {
    const fd = fs.openSync(filePath, 'r')
    const buffer = Buffer.alloc(16)
    let head: Buffer
    try {
      head = buffer.subarray(0, fs.readSync(fd, buffer, 0, buffer.length, 0))
      const audioOffset = getId3AudioOffset(head)
      if (audioOffset) {
        const audioHeader = Buffer.alloc(7)
        const bytesRead = fs.readSync(fd, audioHeader, 0, audioHeader.length, audioOffset)
        return hasAdtsHeader(audioHeader.subarray(0, bytesRead)) ? 'aac' : 'mp3'
      }
    } finally {
      fs.closeSync(fd)
    }
    if (hasAdtsHeader(head)) return 'aac'
    if (
      head.subarray(0, 3).toString('ascii') === 'ID3' ||
      (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0)
    )
      return 'mp3'
    if (head.subarray(0, 4).toString('ascii') === 'fLaC') return 'flac'
    if (head.subarray(0, 4).toString('ascii') === 'OggS') return 'ogg'
    if (head.subarray(0, 4).toString('ascii') === 'RIFF' && head.subarray(8, 12).toString('ascii') === 'WAVE')
      return 'wav'
    if (head.length >= 12 && head.subarray(4, 8).toString('ascii') === 'ftyp') return 'mp4'
    if (head.subarray(0, 4).toString('ascii') === 'MAC ') return 'ape'
    if (head[0] === 0x7b) return 'encrypted'
    return 'unknown'
  } catch {
    return 'unknown'
  }
}

export const getMetadataUnsupportedMessage = (container: string, tagType?: string | null) => {
  if (container === 'encrypted') return '音频为加密或非标准容器，无法写入封面和歌词标签'
  if (tagType === 'ID3V1') return '当前文件仅含受限的 ID3v1 标签，无法可靠写入封面和歌词'
  return '当前音频容器不支持写入封面和歌词标签'
}

export const getAudioMetadataUnsupportedStatus = (filePath: string) => {
  const audioContainer = detectAudioContainer(filePath)
  return {
    audioContainer,
    metadataWritable: false,
    error: getMetadataUnsupportedMessage(audioContainer),
  }
}

export const readEmbeddedCoverState = async (filePath: string) => {
  const tagger = new (getMusicTagNative().MusicTagger)()
  try {
    await tagger.loadPath(filePath)
    return hasValidEmbeddedCover(tagger.pictures)
  } catch {
    return false
  } finally {
    tagger.dispose()
  }
}

export const embedLyricsIntoFile = async (filePath: string, lyricText: string) => {
  const audioContainer = detectAudioContainer(filePath)
  const tagger = new (getMusicTagNative().MusicTagger)()
  let tagType: string | null = null
  try {
    await tagger.loadPath(filePath)
    tagType = tagger.tagType
    tagger.lyrics = lyricText
    await tagger.save()
  } catch {
    return {
      success: false,
      hasEmbedLyric: false,
      audioContainer,
      metadataWritable: false,
      error: getMetadataUnsupportedMessage(audioContainer, tagType),
    }
  } finally {
    tagger.dispose()
  }

  const verifyTagger = new (getMusicTagNative().MusicTagger)()
  try {
    await verifyTagger.loadPath(filePath)
    const embeddedLyrics = verifyTagger.lyrics
    const hasEmbedLyric = !!(embeddedLyrics && embeddedLyrics.trim().length > 10)
    return {
      success: hasEmbedLyric,
      hasEmbedLyric,
      audioContainer,
      metadataWritable: true,
      error: hasEmbedLyric ? undefined : '歌词标签写入后校验失败，已保留外置歌词文件',
    }
  } catch {
    return {
      success: false,
      hasEmbedLyric: false,
      audioContainer,
      metadataWritable: false,
      error: getMetadataUnsupportedMessage(audioContainer, tagType),
    }
  } finally {
    verifyTagger.dispose()
  }
}

export const detectQualityFromBitrate = (
  bitrate: number | undefined,
  ext: string,
  tagger?: {
    quality?: string | null
    bitDepth?: number | null
    sampleRate?: number | null
  },
): LX.Quality => {
  const nativeQuality = String(tagger?.quality || '').toLowerCase()
  const losslessExtension = ext === '.flac' || ext === '.wav' || ext === '.ape' || ext === '.aiff' || ext === '.wv'
  const isLossless =
    nativeQuality === 'sq' || nativeQuality === 'hires' || (nativeQuality !== 'hq' && losslessExtension)
  const br = bitrate || 0

  if (isLossless) {
    const bitDepth = tagger?.bitDepth || 16
    const sampleRate = tagger?.sampleRate || 44100

    if (br > 4500 || sampleRate > 96000) return 'master' as LX.Quality
    if (br > 1000 || bitDepth > 16 || sampleRate > 48000) return 'flac24bit'
    return 'flac'
  }

  if (br >= 240) return '320k'
  if (br >= 170) return '192k'
  return '128k'
}

const losslessQualitySet = new Set(['flac', 'flac24bit', 'hires', 'atmos', 'atmos_plus', 'master', 'ape', 'wav'])

const isClearlyLossyAudio = (container: string, tagger?: { quality?: string | null }) => {
  const nativeQuality = String(tagger?.quality || '').toLowerCase()
  return nativeQuality === 'hq' || container === 'mp3' || container === 'ogg' || container === 'aac'
}

export const resolveInspectedQuality = (
  requestedQuality: string | undefined,
  detectedQuality: string,
  container: string,
  tagger?: {
    quality?: string | null
  },
) => {
  if (isClearlyLossyAudio(container, tagger)) return detectedQuality
  if (requestedQuality && losslessQualitySet.has(requestedQuality)) return requestedQuality
  return detectedQuality
}

export const needsQualityCorrection = (quality: string | undefined, container: string) =>
  !!quality && losslessQualitySet.has(quality) && isClearlyLossyAudio(container)

export const inspectAudioFile = async (filePath: string, requestedQuality?: string) => {
  const audioContainer = detectAudioContainer(filePath)
  const ext =
    audioContainer === 'unknown' || audioContainer === 'encrypted'
      ? path.extname(filePath).toLowerCase()
      : `.${audioContainer === 'mp4' ? 'm4a' : audioContainer}`
  const tagger = new (getMusicTagNative().MusicTagger)()
  try {
    await tagger.loadPath(filePath)
    const bitrate = Number(tagger.bitRate) || undefined
    const detectedQuality = detectQualityFromBitrate(bitrate, ext, tagger)
    return {
      audioContainer,
      extension: ext,
      quality: resolveInspectedQuality(requestedQuality, detectedQuality, audioContainer, tagger),
      bitrate,
      sampleRate: Number(tagger.sampleRate) || undefined,
      bitDepth: Number(tagger.bitDepth) || undefined,
      channels: Number(tagger.channels) || undefined,
      tagType: tagger.tagType,
    }
  } catch {
    const detectedQuality = detectQualityFromBitrate(undefined, ext)
    return {
      audioContainer,
      extension: ext,
      quality: needsQualityCorrection(requestedQuality, audioContainer)
        ? detectedQuality
        : requestedQuality || detectedQuality,
      bitrate: undefined,
      sampleRate: undefined,
      bitDepth: undefined,
      channels: undefined,
      tagType: null,
    }
  } finally {
    tagger.dispose()
  }
}

export const detectDownloadSource = (rawUrl: string, fallbackSource?: string) => {
  let value = String(rawUrl || '').toLowerCase()
  try {
    value = decodeURIComponent(value)
  } catch {
    // 百分号编码无效时保留原值。
  }

  const sourcePatterns: Array<[string, RegExp]> = [
    ['wy', /(?:^|[./])(?:music\.126\.net|music\.163\.com|163yun\.com)(?:[/:?]|$)/],
    ['tx', /(?:^|[./])(?:qqmusic\.qq\.com|music\.tc\.qq\.com|stream\.qqmusic\.qq\.com)(?:[/:?]|$)/],
  ]
  for (const [source, pattern] of sourcePatterns) {
    if (pattern.test(value)) return source
  }
  return fallbackSource || undefined
}
