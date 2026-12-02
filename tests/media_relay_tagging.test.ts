import { describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import { Readable } from 'node:stream'
import type { HttpContext } from '../src/server/core'
import { MusicTagger } from '../src/server/musicTagNative'
import { MAX_BUFFERED_TAGGING_BYTES, pipeTaggedDownload } from '../src/server/routes/mediaRelayTagging'

const createWavBuffer = (dataSize = 8000) => {
  const sampleRate = 8000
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

describe('media relay buffered tagging', () => {
  it('tags small payloads in memory without creating a temp file', async () => {
    const source = createWavBuffer()
    const proxyRes = Readable.from([source]) as any
    proxyRes.headers = { 'content-length': String(source.byteLength) }
    let tempFileTracked = false
    const response = await new Promise<Response>((resolve, reject) => {
      pipeTaggedDownload({
        ctx: {
          query: new URLSearchParams({ name: '测试标题', singer: '测试歌手', album: '测试专辑' }),
          request: new Request('http://localhost/'),
          fail: (status: number, message: string) => {
            reject(new Error(`${status}: ${message}`))
            return new Response(message, { status })
          },
        } as unknown as HttpContext,
        proxyRes,
        headers: { 'content-type': 'audio/wav' },
        filename: 'sample.wav',
        taskId: null,
        consumeProxyBytes: () => true,
        isSettled: () => false,
        finishExpectedAbort: () => {},
        settleResponse: response => resolve(response),
        trackTempFile: () => {
          tempFileTracked = true
        },
        createTempFileResponse: () => {
          throw new Error('temporary file path should not be used')
        },
      })
    })

    expect(source.byteLength).toBeLessThanOrEqual(MAX_BUFFERED_TAGGING_BYTES)
    expect(tempFileTracked).toBe(false)
    expect(response.headers.get('content-length')).toBe(String((await response.clone().arrayBuffer()).byteLength))

    const tagged = new Uint8Array(await response.arrayBuffer())
    const tagger = new MusicTagger()
    await tagger.loadBuffer(tagged)
    expect(tagger.title).toBe('测试标题')
    expect(tagger.artist).toBe('测试歌手')
    expect(tagger.album).toBe('测试专辑')
    tagger.dispose()
  })

  it('keeps the streaming temp-file path for larger payloads', async () => {
    const source = createWavBuffer(MAX_BUFFERED_TAGGING_BYTES + 4096)
    const proxyRes = Readable.from([source]) as any
    proxyRes.headers = { 'content-length': String(source.byteLength) }
    let tempPath = ''
    const response = await new Promise<Response>((resolve, reject) => {
      pipeTaggedDownload({
        ctx: {
          query: new URLSearchParams({ name: '大文件标题', singer: '大文件歌手' }),
          request: new Request('http://localhost/'),
          fail: (status: number, message: string) => {
            reject(new Error(`${status}: ${message}`))
            return new Response(message, { status })
          },
        } as unknown as HttpContext,
        proxyRes,
        headers: { 'content-type': 'audio/wav' },
        filename: 'large.wav',
        taskId: null,
        consumeProxyBytes: () => true,
        isSettled: () => false,
        finishExpectedAbort: () => {},
        settleResponse: response => resolve(response),
        trackTempFile: path => {
          tempPath = path
        },
        createTempFileResponse: (path, headers) => new Response(fs.readFileSync(path), { status: 200, headers }),
      })
    })

    expect(tempPath).not.toBe('')
    const tagged = new Uint8Array(await response.arrayBuffer())
    const tagger = new MusicTagger()
    await tagger.loadBuffer(tagged)
    expect(tagger.title).toBe('大文件标题')
    expect(tagger.artist).toBe('大文件歌手')
    tagger.dispose()
    fs.rmSync(tempPath, { force: true })
  })
})
