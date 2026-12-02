import type { MetaPicture as NativeMetaPicture, MusicFile } from 'music-tag-native'

/** Keep the tagger surface used by cache writers while hiding library API churn. */
export class MusicTagger {
  private file: MusicFile | null = null
  private sourceBuffer: Uint8Array | null = null

  async loadPath(filePath: string): Promise<void> {
    this.file = await getMusicTagNative().MusicFile.load(filePath)
    this.sourceBuffer = null
  }

  async loadBuffer(buffer: Uint8Array): Promise<void> {
    this.file = await getMusicTagNative().MusicFile.load(buffer)
    this.sourceBuffer = buffer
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

  get quality(): 'HQ' | 'SQ' | 'HiRes' {
    return this.current.quality
  }

  get channels(): number | null {
    return this.current.channels
  }

  get tagType(): 'AIFF' | 'APE' | 'ID3V1' | 'ID3V2' | 'ILST' | 'RIFF' | 'VORBIS' | null {
    return this.file?.tagType ?? null
  }

  path(): string | null {
    return this.current.path()
  }

  async save(): Promise<void> {
    await this.current.save()
  }

  async saveToBuffer(): Promise<Uint8Array> {
    if (!this.sourceBuffer) throw new Error('只有从内存加载的音乐文件才能写回内存')
    return await this.current.save(this.sourceBuffer)
  }

  dispose(): void {
    this.file = null
    this.sourceBuffer = null
  }
}

export type MusicTagNative = {
  MusicTagger: typeof MusicTagger
  MusicFile: typeof MusicFile
  MetaPicture: typeof import('music-tag-native').MetaPicture
}

let musicTagNative: MusicTagNative | null = null
export const getMusicTagNative = (): MusicTagNative => {
  if (!musicTagNative) {
    // eslint-disable-next-line @typescript-eslint/no-require-imports -- 原生模块通过 CJS 导出
    const native = require('music-tag-native') as Omit<MusicTagNative, 'MusicTagger'>
    musicTagNative = { ...native, MusicTagger }
  }
  return musicTagNative
}
