import { describe, expect, it } from 'bun:test'
import fs from 'node:fs'
import path from 'node:path'
import { readPlayerStyleSource } from './player_style_source'

const root = path.join(import.meta.dir, '..')
const read = (file: string) => fs.readFileSync(path.join(root, file), 'utf8').replaceAll('\r\n', '\n')

const FONT_ROLES = [
  '--app-font-micro',
  '--app-font-caption',
  '--app-font-body',
  '--app-font-title-md',
  '--app-font-title-lg',
  '--app-font-display',
  '--app-font-display-sm',
  '--app-font-display-md',
  '--app-font-display-lg',
]
function styleSource(): string {
  return [readPlayerStyleSource(), read('frontend/styles/admin.css'), read('frontend/styles/player-theme.css')].join(
    '\n',
  )
}

describe('design token conformance', () => {
  it('keeps every font-size on the DESIGN.md role scale', () => {
    const source = read('frontend/styles/design-tokens.css') + styleSource()
    const allowed = new Set([...FONT_ROLES, '--react-lyric-size'])
    const violations: string[] = []
    for (const match of source.matchAll(/font-size:\s*([^;!]+)(!important)?/g)) {
      const value = match[1].trim()
      if (value === '0' || value === 'inherit') continue
      const varMatch = value.match(/^var\((--[\w-]+)(?:\s*,[^)]*)?\)$/)
      if (!varMatch || !allowed.has(varMatch[1])) violations.push(value)
    }
    expect(violations).toEqual([])
  })

  it('keeps blur radii within the registered cap', () => {
    const source = styleSource()
    const over: string[] = []
    for (const match of source.matchAll(/backdrop-filter:[^;]*blur\((\d+)px\)/g)) {
      if (Number(match[1]) > 12) over.push(match[0])
    }
    expect(over).toEqual([])
  })

  it('declares contrast-checked accent roles in both themes', () => {
    const tokens = read('frontend/styles/design-tokens.css')
    for (const role of ['--app-accent-text', '--app-accent-fill']) {
      const occurrences = tokens.match(new RegExp(role.replaceAll('-', '\\-'), 'g')) ?? []
      expect(occurrences.length).toBeGreaterThanOrEqual(2)
    }
    expect(tokens).toContain('--app-text-dim: #6f6862')
    expect(tokens).toContain('--app-text-dim: #96969f')
  })

  it('keeps motion on the two registered durations and one easing token', () => {
    const source = styleSource()
    expect(source).not.toMatch(/transition[^;]*\s ease[;,\s]/)
    expect(source).not.toMatch(/animation[^;]*\s ease[;,\s]/)
    expect(source).not.toContain('text-transform: uppercase')
  })

  it('keeps single-value border-radius on the registered roles', () => {
    const source = styleSource()
    const violations: string[] = []
    for (const match of source.matchAll(/border-radius:\s*([^;]+);/g)) {
      const value = match[1].replace(/\s*!important\s*$/, '').trim()
      if (value === '0' || value === '50%' || value === '9999px' || value === 'inherit') continue
      if (/^var\((--[\w-]+)(?:\s*,[^)]*)?\)$/.test(value)) continue
      if (value.includes(' ')) {
        for (const part of value.split(/\s+/)) {
          if (part === '0') continue
          if (!/^var\((--app-radius-[\w-]+)(?:\s*,[^)]*)?\)$/.test(part)) violations.push(value)
        }
        continue
      }
      if (!/^var\((--[\w-]+)(?:\s*,[^)]*)?\)$/.test(value)) violations.push(value)
    }
    expect(violations).toEqual([])
  })
})
