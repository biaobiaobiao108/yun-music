export type MusicTagNative = {
  MusicTagger: new () => any
  MetaPicture: new (mime: string, data: Uint8Array, type: string) => any
}

let musicTagNative: MusicTagNative | null = null
export const getMusicTagNative = (): MusicTagNative => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- 原生模块通过 CJS 导出
  if (!musicTagNative) musicTagNative = require('music-tag-native') as MusicTagNative
  return musicTagNative
}
