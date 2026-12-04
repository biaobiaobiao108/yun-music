import { describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'

const root = path.join(import.meta.dir, '..')
const SOURCE_DIRECTORIES = ['src', 'frontend']
const MAX_LINES = 950
const LEGACY_ALLOWLIST = new Set(['frontend/player/src/react/audio_runtime.tsx'])

const sourceFiles = (directory: string): string[] =>
  fs.readdirSync(path.join(root, directory), { withFileTypes: true }).flatMap(entry => {
    const relative = path.join(directory, entry.name)
    if (entry.isDirectory()) return entry.name === 'dist' ? [] : sourceFiles(relative)
    return /\.(ts|tsx)$/.test(entry.name) ? [relative] : []
  })

describe('module size budget', () => {
  it('keeps new source modules below the reviewable line budget', () => {
    const oversized = SOURCE_DIRECTORIES.flatMap(sourceFiles)
      .filter(file => !LEGACY_ALLOWLIST.has(file.replaceAll(path.sep, '/')))
      .map(file => ({
        file,
        lines: fs.readFileSync(path.join(root, file), 'utf8').split('\n').length,
      }))
      .filter(item => item.lines > MAX_LINES)
    expect(oversized).toEqual([])
  })
})
