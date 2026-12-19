import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'

export const MAX_CACHE_SIZE_LIMIT_MB = 1024 * 1024

/**
 * 解析并校验缓存容量上限（单位 MB），拒绝非正数或非法输入并限制上限为 1 TB。
 */
export const parseCacheSizeLimitMb = (value: unknown, fallback = 2000): number => {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed || !/^\d+$/.test(trimmed)) return fallback
    const parsed = Number.parseInt(trimmed, 10)
    if (!Number.isSafeInteger(parsed) || parsed < 1) return fallback
    return Math.min(parsed, MAX_CACHE_SIZE_LIMIT_MB)
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1) {
    return Math.min(value, MAX_CACHE_SIZE_LIMIT_MB)
  }
  return fallback
}

/**
 * 解析并校验 TCP 监听端口号（1..65535），拒绝越界或带尾随字符的值。
 */
export const parseListenPort = (value: unknown): number | undefined => {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!/^\d+$/.test(trimmed)) return undefined
    const parsed = Number.parseInt(trimmed, 10)
    return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= 65535 ? parsed : undefined
  }
  if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535) {
    return value
  }
  return undefined
}

/**
 * 纯净解析配置文件（.js 或 .json），避免通过 require() 加载导致 bun --watch 追踪该文件。
 * 当用户在后台保存配置时，写盘不会误触发 bun --watch 导致服务意外重启或中断正在传输的响应。
 */
export const parseConfigFile = (filePath: string): Record<string, unknown> => {
  const content = fs.readFileSync(filePath, 'utf8')
  if (path.extname(filePath) === '.json') {
    return JSON.parse(content)
  }
  const trimmed = content.trim()
  if (trimmed.startsWith('module.exports =') || trimmed.startsWith('module.exports=')) {
    const raw = trimmed
      .replace(/^module\.exports\s*=\s*/, '')
      .replace(/;\s*$/, '')
      .trim()
    try {
      return JSON.parse(raw)
    } catch {
      // JSON 解析失败则回退至 VM 执行
    }
  }
  // No host objects enter the context: `module` is created by intrinsics
  // inside the context, and codeGeneration blocks eval/Function there, so
  // `module.constructor.constructor(...)` escapes land on the context's own
  // Function and throw. The result crosses back as JSON text only.
  const context = vm.createContext(Object.create(null), {
    codeGeneration: { strings: false, wasm: false },
  })
  vm.runInContext('globalThis.module = { exports: {} }; globalThis.exports = module.exports', context, {
    timeout: 2000,
  })
  vm.runInContext(content, context, { timeout: 2000 })
  const json = vm.runInContext('JSON.stringify(module.exports)', context) as string | undefined
  if (json === undefined) return {}
  const result = JSON.parse(json)
  return result && typeof result === 'object' && 'default' in result && result.default ? result.default : result
}
