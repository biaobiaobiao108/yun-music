import { describe, test, expect } from 'bun:test'
import fs from 'fs'
import path from 'path'
import os from 'os'
import { MAX_CACHE_SIZE_LIMIT_MB, parseCacheSizeLimitMb, parseConfigFile } from '../src/utils/configLoader'

describe('parseConfigFile (Safe Config Loader without require)', () => {
  const tmpDir = path.join(os.tmpdir(), `config-test-${Date.now()}`)
  fs.mkdirSync(tmpDir, { recursive: true })

  test('parses module.exports with JSON-compatible object', () => {
    const file = path.join(tmpDir, 'test1.js')
    fs.writeFileSync(file, 'module.exports = {\n  "serverName": "custom-name",\n  "port": 9527\n}\n')
    const parsed = parseConfigFile(file)
    expect(parsed.serverName).toBe('custom-name')
    expect(parsed.port).toBe(9527)
  })

  test('parses module.exports with JavaScript comments and expressions', () => {
    const file = path.join(tmpDir, 'test2.js')
    fs.writeFileSync(file, '// Some comment\nmodule.exports = {\n  port: 8000 + 100,\n  name: "evaled"\n};\n')
    const parsed = parseConfigFile(file)
    expect(parsed.port).toBe(8100)
    expect(parsed.name).toBe('evaled')
  })

  test('parses .json file', () => {
    const file = path.join(tmpDir, 'test3.json')
    fs.writeFileSync(file, JSON.stringify({ serverName: 'json-name' }))
    const parsed = parseConfigFile(file)
    expect(parsed.serverName).toBe('json-name')
  })

  test('parses module.exports with default export', () => {
    const file = path.join(tmpDir, 'test4.js')
    fs.writeFileSync(file, 'module.exports = { default: { serverName: "default-name" } };')
    const parsed = parseConfigFile(file)
    expect(parsed.serverName).toBe('default-name')
  })

  test('throws on invalid syntax', () => {
    const file = path.join(tmpDir, 'test5.js')
    fs.writeFileSync(file, 'module.exports = { broken... }')
    expect(() => parseConfigFile(file)).toThrow()
  })

  test('rejects constructor escapes from the config VM', () => {
    const viaModule = path.join(tmpDir, 'test-escape-module.js')
    fs.writeFileSync(viaModule, "module.exports = module.constructor.constructor('return process.env.HOME')()")
    expect(() => parseConfigFile(viaModule)).toThrow()
    const viaThis = path.join(tmpDir, 'test-escape-this.js')
    fs.writeFileSync(viaThis, "module.exports = this.constructor.constructor('return process.env.HOME')()")
    expect(() => parseConfigFile(viaThis)).toThrow()
  })

  test('parseCacheSizeLimitMb rejects non-positive or invalid values and caps upper bound', () => {
    expect(parseCacheSizeLimitMb('2000')).toBe(2000)
    expect(parseCacheSizeLimitMb(' 512 ')).toBe(512)
    expect(parseCacheSizeLimitMb('-50')).toBe(2000)
    expect(parseCacheSizeLimitMb('0')).toBe(2000)
    expect(parseCacheSizeLimitMb('abc')).toBe(2000)
    expect(parseCacheSizeLimitMb('12mb')).toBe(2000)
    expect(parseCacheSizeLimitMb('99999999')).toBe(MAX_CACHE_SIZE_LIMIT_MB)
    expect(parseCacheSizeLimitMb(1024)).toBe(1024)
    expect(parseCacheSizeLimitMb(-1, 1500)).toBe(1500)
  })
})
