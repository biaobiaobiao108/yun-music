import { afterEach, describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { walkCacheFilesAsync } from '../src/server/cacheFileWalker'

const roots: string[] = []

const tempRoot = () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yun-cache-walker-'))
  roots.push(root)
  return root
}

afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
})

describe('cache file walker', () => {
  it('walks nested files while skipping symlinked files and directories', async () => {
    const root = tempRoot()
    const outside = tempRoot()
    const nested = path.join(root, 'album')
    fs.mkdirSync(nested)
    fs.writeFileSync(path.join(root, 'root.mp3'), 'root')
    fs.writeFileSync(path.join(nested, 'nested.flac'), 'nested')
    fs.writeFileSync(path.join(outside, 'outside.mp3'), 'outside')
    fs.symlinkSync(path.join(outside, 'outside.mp3'), path.join(root, 'linked.mp3'))
    fs.symlinkSync(outside, path.join(root, 'linked-dir'))

    const files: string[] = []
    for await (const file of walkCacheFilesAsync(root)) files.push(file)

    expect(files.sort()).toEqual([path.join(nested, 'nested.flac'), path.join(root, 'root.mp3')].sort())
  })

  it('keeps lexical paths when the cache root itself is a symlink', async () => {
    const parent = tempRoot()
    const realRoot = path.join(parent, 'real-cache')
    const aliasRoot = path.join(parent, 'cache-alias')
    fs.mkdirSync(realRoot)
    fs.writeFileSync(path.join(realRoot, 'song.mp3'), 'song')
    fs.symlinkSync(realRoot, aliasRoot)

    const files: string[] = []
    for await (const file of walkCacheFilesAsync(aliasRoot)) files.push(file)

    expect(files).toEqual([path.join(aliasRoot, 'song.mp3')])
  })
})
