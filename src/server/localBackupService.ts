import { getConfig, getDataPath, getUserPath } from '@/runtime/appContext'
import * as archiver from 'archiver'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Transform } from 'node:stream'
import { createDatabaseBackupCopy, getDb, restoreDatabaseBackupCopy } from '@/database'
import { pauseDataRequests, releaseDataOperation, tryAcquireDataOperation } from './dataOperationLock'
import { releaseAll, suspendAll } from './serverDownloadQueue'
import { indexManager } from './cacheIndex'
import { cacheListSyncState, lyricMissCache } from './cacheEvents'
import { invalidateGlobalCacheStats } from './cacheStats'

const safeBackupName = (value: string): string => value.replace(/[^a-zA-Z0-9._-]/g, '-')
let backupInProgress = false

const suspendQueueForBackup = async (): Promise<void> => {
  try {
    await suspendAll()
  } catch (error) {
    releaseAll()
    releaseDataOperation('backup')
    throw error
  }
}

export const MAX_LOCAL_BACKUP_BYTES = 100 * 1024 * 1024
export const MAX_BACKUP_UPLOAD_BYTES = MAX_LOCAL_BACKUP_BYTES + 1024 * 1024
const MAX_LOCAL_BACKUP_ENTRIES = 20_000
const MAX_LOCAL_BACKUP_EXTRACTED_BYTES = 512 * 1024 * 1024
const MAX_UNZIP_OUTPUT_BYTES = 32 * 1024 * 1024
const MAX_LOCAL_BACKUP_CONFIG_BYTES = 1 * 1024 * 1024
export const ARCHIVE_COMMAND_TIMEOUT_MS = 30 * 1000

export class LocalBackupTooLargeError extends Error {
  constructor(maxArchiveBytes = MAX_LOCAL_BACKUP_BYTES) {
    const limit = maxArchiveBytes === MAX_LOCAL_BACKUP_BYTES ? '100 MiB' : `${maxArchiveBytes} 字节`
    super(`备份压缩文件超过 ${limit} 上限，无法通过恢复接口上传，请清理用户数据后重试`)
    this.name = 'LocalBackupTooLargeError'
  }
}

type ArchiveTool = 'unzip' | 'tar'

const readLimitedStream = async (
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onLimitExceeded?: () => void,
): Promise<Uint8Array> => {
  if (!stream) return new Uint8Array()
  const reader = stream.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value)
      total += chunk.byteLength
      if (total > maxBytes) {
        onLimitExceeded?.()
        try {
          await reader.cancel()
        } catch {
          // 停止操作尽力而为，流程已在拆解中。
        }
        throw new Error('备份工具输出超出限制')
      }
      chunks.push(chunk)
    }
  } catch (error) {
    // Cancel the pipe before releasing its reader. Leaving a child pipe open
    // after stopping reads can block the archive process forever.
    try {
      await reader.cancel(error)
    } catch {
      // 停止操作尽力而为，流程已在拆解中。
    }
    throw error
  } finally {
    reader.releaseLock()
  }
  const result = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  return result
}

export const runArchiveCommand = async (
  args: string[],
  maxOutputBytes = MAX_UNZIP_OUTPUT_BYTES,
  timeoutMs = ARCHIVE_COMMAND_TIMEOUT_MS,
): Promise<string> => {
  let terminatedForLimit = false
  const child = Bun.spawn(args, {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: timeoutMs,
    killSignal: 'SIGKILL',
  })
  const terminate = () => {
    if (!child.killed) child.kill('SIGKILL')
  }
  const stopForLimit = () => {
    terminatedForLimit = true
    terminate()
  }
  const stdoutPromise = readLimitedStream(child.stdout, maxOutputBytes, stopForLimit)
  const stderrPromise = readLimitedStream(child.stderr, Math.min(maxOutputBytes, 512 * 1024), stopForLimit)
  try {
    const [stdoutBytes, stderrBytes, exitCode] = await Promise.all([stdoutPromise, stderrPromise, child.exited])
    const stdout = new TextDecoder().decode(stdoutBytes)
    const stderr = new TextDecoder().decode(stderrBytes)
    if (!terminatedForLimit && (child.signalCode === 'SIGKILL' || child.signalCode === 9)) {
      throw new Error('备份工具执行超时')
    }
    if (exitCode !== 0) {
      throw new Error(stderr.trim().slice(0, 512) || '备份压缩包无法读取')
    }
    return stdout
  } catch (error) {
    terminate()
    // Ensure both pipe readers finish cancellation and the child has exited
    // before propagating the error to the restore handler's finally block.
    await Promise.allSettled([stdoutPromise, stderrPromise, child.exited])
    throw error
  }
}

type ArchiveCommandRunner = (args: string[], maxOutputBytes?: number) => Promise<string>

/** Probe the supplied archive itself; GNU and BusyBox tar exist but cannot read ZIP files. */
export const detectArchiveTool = async (
  archivePath: string,
  run: ArchiveCommandRunner = runArchiveCommand,
): Promise<{ tool: ArchiveTool; entries: string }> => {
  let unzipError: unknown
  try {
    return { tool: 'unzip', entries: await run(['unzip', '-Z1', archivePath]) }
  } catch (error) {
    unzipError = error
    // macOS ships a libarchive-based tar that can read ZIPs. Testing the actual
    // archive keeps that path while rejecting GNU/BusyBox tar, which only
    // report a successful --version despite lacking ZIP support.
  }

  try {
    return { tool: 'tar', entries: await run(['tar', '-tf', archivePath]) }
  } catch (error) {
    if (error instanceof Error && error.message === '备份工具执行超时') throw error
    if (unzipError instanceof Error && unzipError.message === '备份工具执行超时') throw unzipError
    throw new Error('服务器缺少可读取 ZIP 备份的 unzip 或兼容 tar', { cause: error })
  }
}

const isAllowedBackupEntry = (rawName: string): boolean => {
  const name = rawName.replaceAll('\\', '/').trim()
  if (!name || name.startsWith('/') || name.includes('\u0000')) return false
  const withoutTrailingSlash = name.endsWith('/') ? name.slice(0, -1) : name
  if (!withoutTrailingSlash) return true
  const segments = withoutTrailingSlash.split('/')
  if (segments.some(segment => !segment || segment === '.' || segment === '..')) return false
  return (
    withoutTrailingSlash === 'config.js' ||
    withoutTrailingSlash === 'database' ||
    withoutTrailingSlash === 'database/yun-yin.db' ||
    withoutTrailingSlash === 'users' ||
    withoutTrailingSlash.startsWith('users/')
  )
}

const validateBackupEntries = (rawEntries: string[]): string[] => {
  const entries = rawEntries.map(entry => entry.trim())
  if (entries.length === 0 || entries.length > MAX_LOCAL_BACKUP_ENTRIES) {
    throw new Error('备份文件条目数量超出限制')
  }
  const seen = new Set<string>()
  for (let index = 0; index < entries.length; index++) {
    const rawEntry = rawEntries[index]
    const entry = entries[index]
    if (
      rawEntry !== entry ||
      /[\r\n]/.test(entry) ||
      entry.includes('\\') ||
      entry.includes('*') ||
      entry.includes('?') ||
      /[[\]]/.test(entry)
    ) {
      throw new Error('备份文件包含不允许的路径')
    }
    if (Buffer.byteLength(entry, 'utf8') > 1024) throw new Error('备份文件路径过长')
    const normalized = entry
    if (!isAllowedBackupEntry(normalized)) throw new Error('备份文件包含不允许的路径')
    const key = normalized.endsWith('/') ? normalized.slice(0, -1) : normalized
    if (seen.has(key)) throw new Error('备份文件包含重复条目')
    seen.add(key)
  }
  return entries
}

const validateBackupEntryTypes = (listing: string): void => {
  // Info-ZIP exposes Unix symlinks as lrwxrwxrwx. We extract entries one by
  // one below, but rejecting them explicitly also prevents restoring a
  // symlink as an unexpected regular file.
  if (listing.split(/\r?\n/).some(line => /^\s*l[-rwx]{9}\s/.test(line))) {
    throw new Error('备份文件不允许包含符号链接')
  }
}

const waitForDrain = (output: fs.WriteStream): Promise<void> =>
  new Promise((resolve, reject) => {
    const cleanup = () => {
      output.removeListener('drain', onDrain)
      output.removeListener('error', onError)
    }
    const onDrain = () => {
      cleanup()
      resolve()
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    output.once('drain', onDrain)
    output.once('error', onError)
  })

const finishWrite = (output: fs.WriteStream): Promise<void> =>
  new Promise((resolve, reject) => {
    const onFinish = () => {
      cleanup()
      resolve()
    }
    const onError = (error: Error) => {
      cleanup()
      reject(error)
    }
    const cleanup = () => {
      output.removeListener('finish', onFinish)
      output.removeListener('error', onError)
    }
    output.once('finish', onFinish)
    output.once('error', onError)
    output.end()
  })

// destroy() 返回时 pending open 可能还没落盘，删除目标文件前必须等 close。
const waitForClose = (output: fs.WriteStream): Promise<void> =>
  output.closed ? Promise.resolve() : new Promise(resolve => output.once('close', () => resolve()))

const extractBackupEntry = async (
  archiveTool: ArchiveTool,
  archivePath: string,
  entry: string,
  destination: string,
  maxBytes: number,
): Promise<number> => {
  const command = archiveTool === 'unzip' ? ['unzip', '-p', archivePath, entry] : ['tar', '-xOf', archivePath, entry]
  let terminatedForLimit = false
  const child = Bun.spawn(command, {
    stdout: 'pipe',
    stderr: 'pipe',
    timeout: ARCHIVE_COMMAND_TIMEOUT_MS,
    killSignal: 'SIGKILL',
  })
  const stderrPromise = readLimitedStream(child.stderr, 512 * 1024, () => {
    terminatedForLimit = true
    if (!child.killed) child.kill('SIGKILL')
  })
  const output = fs.createWriteStream(destination, { flags: 'wx', mode: 0o600 })
  let outputError: Error | null = null
  const onOutputError = (error: Error) => {
    outputError ||= error
    if (!child.killed) child.kill('SIGKILL')
  }
  output.on('error', onOutputError)
  const reader = child.stdout?.getReader()
  let total = 0
  try {
    if (!reader) throw new Error('备份文件无法读取')
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value)
      total += chunk.byteLength
      if (total > maxBytes) {
        terminatedForLimit = true
        if (!child.killed) child.kill('SIGKILL')
        throw new Error('备份解压后的数据量超出限制')
      }
      if (outputError) throw outputError
      if (!output.write(Buffer.from(chunk))) await waitForDrain(output)
    }
    reader.releaseLock()
    if (outputError) throw outputError
    await finishWrite(output)
    if (outputError) throw outputError
    const [stderrBytes, exitCode] = await Promise.all([stderrPromise, child.exited])
    if (!terminatedForLimit && (child.signalCode === 'SIGKILL' || child.signalCode === 9)) {
      throw new Error('备份条目解压超时')
    }
    if (exitCode !== 0) {
      throw new Error(new TextDecoder().decode(stderrBytes).trim().slice(0, 512) || '备份条目无法读取')
    }
    return total
  } catch (error) {
    if (!child.killed) child.kill('SIGKILL')
    try {
      await reader?.cancel(error)
    } catch {
      // 停止操作尽力而为，流程已在拆解中。
    }
    try {
      reader?.releaseLock()
    } catch {
      // 停止操作尽力而为，流程已在拆解中。
    }
    await Promise.allSettled([stderrPromise, child.exited])
    output.destroy()
    await waitForClose(output)
    try {
      fs.unlinkSync(destination)
    } catch {
      // 临时文件清理尽力而为，残留文件后续回收。
    }
    throw error
  } finally {
    output.removeListener('error', onOutputError)
  }
}

const extractBackupEntries = async (
  archiveTool: ArchiveTool,
  archivePath: string,
  extractDir: string,
  entries: string[],
): Promise<void> => {
  let extractedBytes = 0
  const root = path.resolve(extractDir)
  for (const entry of entries) {
    const normalized = entry.endsWith('/') ? entry.slice(0, -1) : entry
    if (!normalized) continue
    const destination = path.resolve(root, ...normalized.split('/'))
    if (destination !== root && !destination.startsWith(`${root}${path.sep}`)) {
      throw new Error('备份文件包含不允许的路径')
    }
    if (entry.endsWith('/')) {
      fs.mkdirSync(destination, { recursive: true, mode: 0o700 })
      continue
    }
    fs.mkdirSync(path.dirname(destination), { recursive: true, mode: 0o700 })
    extractedBytes += await extractBackupEntry(
      archiveTool,
      archivePath,
      entry,
      destination,
      MAX_LOCAL_BACKUP_EXTRACTED_BYTES - extractedBytes,
    )
    if (extractedBytes > MAX_LOCAL_BACKUP_EXTRACTED_BYTES) {
      throw new Error('备份解压后的数据量超出限制')
    }
  }
}

const scanExtractedTree = (root: string): void => {
  let fileCount = 0
  let totalBytes = 0
  const directories = [root]
  while (directories.length > 0) {
    const directory = directories.pop()!
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const fullPath = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) throw new Error('备份文件不允许包含符号链接')
      if (entry.isDirectory()) {
        directories.push(fullPath)
        continue
      }
      if (!entry.isFile()) throw new Error('备份文件包含不支持的文件类型')
      fileCount++
      if (fileCount > MAX_LOCAL_BACKUP_ENTRIES) throw new Error('备份文件条目数量超出限制')
      totalBytes += fs.statSync(fullPath).size
      if (totalBytes > MAX_LOCAL_BACKUP_EXTRACTED_BYTES) throw new Error('备份解压后的数据量超出限制')
    }
  }
}

const parseBackupConfig = (configPath: string): Record<string, unknown> => {
  if (!fs.existsSync(configPath)) return {}
  const configSize = fs.statSync(configPath).size
  if (configSize > MAX_LOCAL_BACKUP_CONFIG_BYTES) throw new Error('备份配置文件过大')
  const source = fs.readFileSync(configPath, 'utf8').trim()
  const prefix = 'module.exports ='
  if (!source.startsWith(prefix)) throw new Error('备份配置格式不兼容')
  const json = source.slice(prefix.length).trim().replace(/;\s*$/, '').trim()
  const parsed = JSON.parse(json)
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('备份配置格式不兼容')
  return parsed as Record<string, unknown>
}

const createBackupConfig = (): string => {
  const config: Record<string, any> = { ...(getConfig() || {}), users: [] }
  // Backups may be copied outside the host; never package reusable secrets.
  delete config['frontend.password']
  delete config['frontend.passwordHash']
  delete config['player.password']
  delete config['player.passwordHash']
  delete config['proxy.all.address']
  delete config['proxy.all.enabled']
  return `module.exports = ${JSON.stringify(config, null, 2)}\n`
}

/**
 * 创建仅供管理员下载的本地备份。
 * 备份包含 SQLite 一致性副本、运行时配置和用户业务文件，不包含媒体缓存与日志。
 */
export const createLocalBackup = async (maxArchiveBytes = MAX_LOCAL_BACKUP_BYTES): Promise<string> => {
  if (!Number.isSafeInteger(maxArchiveBytes) || maxArchiveBytes <= 0 || maxArchiveBytes > MAX_LOCAL_BACKUP_BYTES) {
    throw new Error('备份压缩文件上限参数无效')
  }
  if (backupInProgress || !tryAcquireDataOperation('backup')) throw new Error('备份或账户变更正在进行，请稍后重试')
  await suspendQueueForBackup()
  const timestamp = new Date().toISOString().replace(/[:.]/g, '-')
  let tempDir: string
  try {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-local-backup-'))
  } catch (error) {
    releaseAll()
    releaseDataOperation('backup')
    throw error
  }
  backupInProgress = true
  const databasePath = path.join(tempDir, 'yun-yin.db')
  const archiveName = `yun-yin-backup-${safeBackupName(timestamp)}.zip`
  const archivePath = path.join(getDataPath(), archiveName)

  try {
    createDatabaseBackupCopy(databasePath)
    const backupConfigPath = path.join(tempDir, 'config.js')
    fs.writeFileSync(backupConfigPath, createBackupConfig(), { mode: 0o600 })
    if (fs.statSync(backupConfigPath).size > MAX_LOCAL_BACKUP_CONFIG_BYTES) {
      throw new Error('备份配置文件过大')
    }
    const files = [
      { filename: databasePath, name: 'database/yun-yin.db' },
      { filename: backupConfigPath, name: 'config.js' },
    ]
    const pendingUsers = fs.existsSync(getUserPath()) ? [{ filename: getUserPath(), name: 'users/' }] : []
    const directories: string[] = []
    while (pendingUsers.length) {
      const entry = pendingUsers.pop()!
      const stat = fs.lstatSync(entry.filename)
      if (stat.isDirectory()) {
        directories.push(entry.name)
        for (const child of fs.readdirSync(entry.filename)) {
          const filename = path.join(entry.filename, child)
          pendingUsers.push({ filename, name: entry.name + child + (fs.lstatSync(filename).isDirectory() ? '/' : '') })
        }
      } else if (stat.isFile()) {
        files.push(entry)
      } else {
        throw new Error('备份文件包含不支持的文件类型')
      }
      if (files.length + directories.length + pendingUsers.length > MAX_LOCAL_BACKUP_ENTRIES) {
        throw new Error('备份文件条目数量超出限制')
      }
    }
    validateBackupEntries([...directories, ...files.map(file => file.name)])
    const sizedFiles = files.map(file => ({ ...file, stats: fs.statSync(file.filename) }))
    if (sizedFiles.reduce((total, file) => total + file.stats.size, 0) > MAX_LOCAL_BACKUP_EXTRACTED_BYTES) {
      throw new Error('备份解压后的数据量超出限制')
    }

    await new Promise<void>((resolve, reject) => {
      const output = fs.createWriteStream(archivePath, { flags: 'wx', mode: 0o600 })
      const archive = new archiver.ZipArchive({ zlib: { level: 9 } })
      let archiveBytes = 0
      let settled = false
      let failure: Error | null = null
      let input: Readable | undefined
      const limiter = new Transform({
        transform(chunk: Buffer, _encoding, callback) {
          archiveBytes += chunk.byteLength
          if (archiveBytes > maxArchiveBytes) {
            callback(new LocalBackupTooLargeError(maxArchiveBytes))
            return
          }
          callback(null, chunk)
        },
      })
      const fail = (error: Error): void => {
        if (failure) return
        failure = error
        archive.unpipe(limiter)
        archive.abort()
        input?.destroy()
        limiter.destroy()
        output.destroy()
        if (output.closed) {
          settled = true
          reject(error)
        }
      }

      output.on('close', () => {
        if (settled) return
        settled = true
        if (failure) reject(failure)
        else if (!output.writableFinished) reject(new Error('备份文件写入失败'))
        else resolve()
      })
      output.on('error', fail)
      limiter.on('error', fail)
      archive.on('error', fail)
      archive.on('warning', fail)
      archive.pipe(limiter).pipe(output)
      for (const name of directories) archive.append(Buffer.alloc(0), { name, type: 'directory' })
      let completedEntries = 0
      let nextFile = 0
      const appendFile = () => {
        if (settled) return
        const file = sizedFiles[nextFile++]
        if (!file) {
          void archive.finalize().catch(fail)
          return
        }
        const { filename, name, stats } = file
        // Archiver starts reading supplied streams as soon as they are appended.
        // Open one at a time so large archives cannot exhaust file descriptors.
        input = Readable.from(
          (async function* () {
            let bytes = 0
            for await (const chunk of fs.createReadStream(filename)) {
              bytes += (chunk as Buffer).byteLength
              if (bytes > stats.size) throw new Error('备份期间文件大小发生变化，请重试')
              yield chunk
            }
            if (bytes !== stats.size) throw new Error('备份期间文件大小发生变化，请重试')
          })(),
        )
        input.on('error', fail)
        archive.append(input, { name, stats })
      }
      archive.on('entry', () => {
        completedEntries++
        if (completedEntries > directories.length) appendFile()
      })
      appendFile()
    })

    return archiveName
  } catch (error) {
    if (fs.existsSync(archivePath)) fs.rmSync(archivePath, { force: true })
    throw error
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true })
    } finally {
      releaseAll()
      backupInProgress = false
      releaseDataOperation('backup')
    }
  }
}

/**
 * 校验并恢复本地全量备份。
 * ZIP 只允许包含本服务生成的 database/config/users 路径；媒体缓存不在
 * 备份范围内，因此恢复后清空 cache_index，避免索引指向不存在的旧文件。
 */
export interface LocalBackupRestoreOptions {
  beforeRestore?: (config: Record<string, unknown>) => void | Promise<void>
  afterRollback?: () => Promise<void>
  /** Run while the restored database/files are installed; a thrown error rolls everything back. */
  onRestored?: (config: Record<string, unknown>) => void | Promise<void>
}

/**
 * Archive source. `filePath` lets a raw upload stream to disk without ever
 * holding the whole zip in memory (see `HttpContext.writeBodyToFile`); the
 * in-memory forms stay for callers that already have the bytes.
 */
export type LocalBackupSource = Uint8Array | Blob | { filePath: string }

export const restoreLocalBackup = async (
  source: LocalBackupSource,
  options: LocalBackupRestoreOptions = {},
): Promise<Record<string, unknown>> => {
  const isPathSource = typeof source === 'object' && source !== null && 'filePath' in source
  if (!isPathSource) {
    const size = source instanceof Blob ? source.size : source.byteLength
    if (size === 0 || size > MAX_LOCAL_BACKUP_BYTES) {
      throw new Error('备份文件大小超出限制')
    }
  }

  if (backupInProgress || !tryAcquireDataOperation('backup')) throw new Error('备份或账户变更正在进行，请稍后重试')
  await suspendQueueForBackup()
  backupInProgress = true
  let tempDir = ''
  let previousDbPath = ''
  let previousUsersPath = ''
  let previousUsersMoved = false
  let restoredUsersInstalled = false
  let databaseRestored = false
  let preserveRecoveryFiles = false
  let resumeRequests: (() => void) | undefined

  try {
    tempDir = fs.mkdtempSync(path.join(getDataPath(), '.lx-backup-'))
    const archivePath = path.join(tempDir, 'upload.zip')
    const extractDir = path.join(tempDir, 'extracted')
    previousDbPath = path.join(tempDir, 'previous.db')
    previousUsersPath = path.join(tempDir, 'previous-users')
    if (isPathSource) {
      const stat = fs.statSync(source.filePath)
      if (stat.size === 0 || stat.size > MAX_LOCAL_BACKUP_BYTES) throw new Error('备份文件大小超出限制')
      try {
        // Same filesystem (both under dataPath): move instead of copying.
        fs.renameSync(source.filePath, archivePath)
      } catch {
        fs.copyFileSync(source.filePath, archivePath)
        fs.rmSync(source.filePath, { force: true })
      }
    } else {
      await Bun.write(archivePath, source)
    }
    const { tool: archiveTool, entries: entriesListing } = await detectArchiveTool(archivePath)
    const detailedListing =
      archiveTool === 'unzip'
        ? await runArchiveCommand(['unzip', '-Z', '-l', archivePath])
        : await runArchiveCommand(['tar', '-tvf', archivePath])
    const entries = validateBackupEntries(entriesListing.split(/\r?\n/).filter(entry => entry.trim()))
    validateBackupEntryTypes(detailedListing)
    fs.mkdirSync(extractDir, { recursive: true, mode: 0o700 })
    await extractBackupEntries(archiveTool, archivePath, extractDir, entries)
    scanExtractedTree(extractDir)

    const databasePath = path.join(extractDir, 'database', 'yun-yin.db')
    if (!fs.existsSync(databasePath) || !fs.statSync(databasePath).isFile()) {
      throw new Error('备份缺少数据库文件')
    }
    const restoredConfig = parseBackupConfig(path.join(extractDir, 'config.js'))

    resumeRequests = await pauseDataRequests()
    await options.beforeRestore?.(restoredConfig)
    createDatabaseBackupCopy(previousDbPath)
    if (fs.existsSync(getUserPath())) {
      fs.renameSync(getUserPath(), previousUsersPath)
      previousUsersMoved = true
    }

    const restoredUsersPath = path.join(extractDir, 'users')
    if (fs.existsSync(restoredUsersPath)) fs.renameSync(restoredUsersPath, getUserPath())
    else fs.mkdirSync(getUserPath(), { recursive: true, mode: 0o700 })
    restoredUsersInstalled = true

    restoreDatabaseBackupCopy(databasePath)
    databaseRestored = true
    getDb().run('DELETE FROM cache_index')
    indexManager.resetMemory()
    cacheListSyncState.clear()
    lyricMissCache.clear()
    invalidateGlobalCacheStats()
    await options.onRestored?.(restoredConfig)
    return restoredConfig
  } catch (error) {
    if (databaseRestored && fs.existsSync(previousDbPath)) {
      try {
        restoreDatabaseBackupCopy(previousDbPath)
      } catch (rollbackError) {
        preserveRecoveryFiles = true
        console.error('[Backup] 数据库恢复回滚失败:', rollbackError)
      }
    }
    if (restoredUsersInstalled && fs.existsSync(getUserPath())) {
      try {
        fs.rmSync(getUserPath(), { recursive: true, force: true })
      } catch {
        // 临时文件清理尽力而为，残留文件后续回收。
      }
    }
    if (previousUsersMoved && fs.existsSync(previousUsersPath)) {
      try {
        fs.renameSync(previousUsersPath, getUserPath())
      } catch (rollbackError) {
        preserveRecoveryFiles = true
        console.error('[Backup] 用户目录恢复回滚失败:', rollbackError)
      }
    }
    if (preserveRecoveryFiles) {
      console.error('[Backup] 备份恢复失败:', error)
      throw new Error(`备份恢复失败且回滚未完成，恢复文件保留在 ${tempDir}，请查看服务端日志`, { cause: error })
    }
    if (databaseRestored) {
      indexManager.resetMemory()
      cacheListSyncState.clear()
      lyricMissCache.clear()
      invalidateGlobalCacheStats()
      try {
        await options.afterRollback?.()
      } catch (rollbackError) {
        console.error('[Backup] 恢复回滚后重新加载失败:', rollbackError)
        throw new Error('数据库已回滚，但运行时重新加载失败，请重启服务', { cause: rollbackError })
      }
    }
    throw error
  } finally {
    try {
      if (tempDir && preserveRecoveryFiles) {
        console.error(`[Backup] 回滚未完成，已保留恢复文件：${tempDir}`)
      } else if (tempDir) {
        fs.rmSync(tempDir, { recursive: true, force: true })
      }
    } finally {
      releaseAll()
      resumeRequests?.()
      backupInProgress = false
      releaseDataOperation('backup')
    }
  }
}
