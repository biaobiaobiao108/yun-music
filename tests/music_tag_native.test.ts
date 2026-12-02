import { afterAll, describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  detectQualityFromBitrate,
  embedLyricsIntoFile,
  getMetadataUnsupportedMessage,
  inspectAudioFile,
  readEmbeddedCoverState,
  selectBestPicture,
} from '../src/server/cacheMetadata'
import { MusicTagger } from '../src/server/musicTagNative'

const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yun-tag-test-'))
const wavPath = path.join(tempDir, 'sample.wav')

const createWavBuffer = () => {
  const sampleRate = 8000
  const dataSize = sampleRate
  const buffer = Buffer.alloc(44 + dataSize)
  buffer.write('RIFF', 0)
  buffer.writeUInt32LE(36 + dataSize, 4)
  buffer.write('WAVE', 8)
  buffer.write('fmt ', 12)
  buffer.writeUInt32LE(16, 16)
  buffer.writeUInt16LE(1, 20)
  buffer.writeUInt16LE(1, 22)
  buffer.writeUInt32LE(sampleRate, 24)
  buffer.writeUInt32LE(sampleRate, 28)
  buffer.writeUInt16LE(1, 32)
  buffer.writeUInt16LE(8, 34)
  buffer.write('data', 36)
  buffer.writeUInt32LE(dataSize, 40)
  buffer.fill(128, 44)
  return buffer
}

afterAll(() => {
  fs.rmSync(tempDir, { recursive: true, force: true })
})

describe('music-tag-native async adapter', () => {
  it('reads and writes tags through the path API', async () => {
    fs.writeFileSync(wavPath, createWavBuffer())
    const tagger = new MusicTagger()
    await tagger.loadPath(wavPath)
    expect(tagger.quality).toBe('SQ')
    expect(tagger.bitDepth).toBe(8)
    expect(tagger.sampleRate).toBe(8000)
    expect(tagger.tagType).toBeNull()
    tagger.title = '测试标题'
    tagger.artist = '测试歌手'
    tagger.lyrics = '测试歌词内容超过十个字符'
    await tagger.save()
    tagger.dispose()

    const verify = new MusicTagger()
    await verify.loadPath(wavPath)
    expect(verify.title).toBe('测试标题')
    expect(verify.artist).toBe('测试歌手')
    expect(verify.lyrics).toBe('测试歌词内容超过十个字符')
    expect(verify.tagType).toBe('ID3V2')
    verify.dispose()
  })

  it('writes tags back to an in-memory buffer', async () => {
    const source = createWavBuffer()
    const tagger = new MusicTagger()
    await tagger.loadBuffer(source)
    tagger.title = '内存标题'
    tagger.artist = '内存歌手'
    const output = await tagger.saveToBuffer()
    tagger.dispose()
    expect(output.byteLength).toBeGreaterThan(source.byteLength)

    const verify = new MusicTagger()
    await verify.loadBuffer(output)
    expect(verify.title).toBe('内存标题')
    expect(verify.artist).toBe('内存歌手')
    verify.dispose()
  })

  it('inspects and embeds lyrics through the async metadata helpers', async () => {
    fs.writeFileSync(wavPath, createWavBuffer())
    const inspection = await inspectAudioFile(wavPath, 'flac')
    expect(inspection.audioContainer).toBe('wav')
    expect(inspection.quality).toBe('flac')
    expect(inspection.bitDepth).toBe(8)
    expect(inspection.channels).toBe(1)
    expect(inspection.tagType).toBeNull()

    const embedded = await embedLyricsIntoFile(wavPath, '测试歌词内容超过十个字符')
    expect(embedded.success).toBe(true)
    expect(embedded.hasEmbedLyric).toBe(true)
    expect(await readEmbeddedCoverState(wavPath)).toBe(false)
  })
})

describe('music tag metadata helpers', () => {
  it('uses native quality as the lossless fallback', () => {
    expect(detectQualityFromBitrate(320, '.m4a', { quality: 'HQ' })).toBe('320k')
    expect(detectQualityFromBitrate(900, '.m4a', { quality: 'SQ', bitDepth: 16, sampleRate: 44100 })).toBe('flac')
    expect(detectQualityFromBitrate(900, '.m4a', { quality: 'HiRes', bitDepth: 24, sampleRate: 48000 })).toBe(
      'flac24bit',
    )
    expect(detectQualityFromBitrate(900, '.flac', { quality: 'HQ', bitDepth: 16, sampleRate: 44100 })).toBe('320k')
  })

  it('prefers the front cover and explains limited ID3v1 tags', () => {
    const front = { coverType: 'Cover Art (Front)', data: Buffer.from([0xff, 0xd8, 0xff]) }
    const other = { coverType: 'Cover Art (Other)', data: Buffer.from([0xff, 0xd8, 0xff]) }
    expect(selectBestPicture([other, front])).toBe(front)
    expect(getMetadataUnsupportedMessage('mp3', 'ID3V1')).toContain('ID3v1')
  })
})
