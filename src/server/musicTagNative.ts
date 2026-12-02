import type { MetaPicture as NativeMetaPicture, MusicFile } from 'music-tag-native'

/** Keep the synchronous tagger surface used by cache writers while hiding library API churn. */
export class MusicTagger {
  private file: MusicFile | null = null

  loadPath(filePath: string): void {
    this.file = getMusicTagNative().MusicFile.loadSync(filePath)
  }

  private get current(): MusicFile {
    if (!this.file) throw new Error('音乐文件尚未加载')
    return this.file
  }

  get title(): string | null {
    return this.current.title
  }
  set title(value: string | null) {
    this.current.title = value
  }

  get artist(): string | null {
    return this.current.artist
  }
  set artist(value: string | null) {
    this.current.artist = value
  }

  get album(): string | null {
    return this.current.album
  }
  set album(value: string | null) {
    this.current.album = value
  }

  get lyrics(): string | null {
    return this.current.lyrics
  }
  set lyrics(value: string | null) {
    this.current.lyrics = value
  }

  get pictures(): NativeMetaPicture[] | null {
    return this.current.pictures
  }
  set pictures(value: NativeMetaPicture[] | null) {
    this.current.pictures = value
  }

  get duration(): number {
    return this.current.duration
  }

  get bitRate(): number | null {
    return this.current.bitRate
  }

  get sampleRate(): number | null {
    return this.current.sampleRate
  }

  get bitDepth(): number | null {
    return this.current.bitDepth
  }

  save(): void {
    this.current.saveSync()
  }

  dispose(): void {
    this.file = null
  }
}

export type MusicTagNative = {
  MusicTagger: typeof MusicTagger
  MusicFile: typeof MusicFile
  MetaPicture: typeof import('music-tag-native').MetaPicture
}

let musicTagNative: MusicTagNative | null = null
export const getMusicTagNative = (): MusicTagNative => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- 原生模块通过 CJS 导出
  if (!musicTagNative) musicTagNative = require('music-tag-native') as MusicTagNative
  return musicTagNative
}
