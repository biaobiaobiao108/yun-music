import fs from 'node:fs'
import path from 'node:path'
import { isMissingPathError, isPathInside } from '@/utils/pathSecurity'

/**
 * Walk a cache tree without retaining every path in memory. The root is
 * resolved once; each directory is realpath-checked before traversal, while
 * files are validated by callers with lstat. This avoids a realpath syscall
 * for every file in a large library.
 */
export async function* walkCacheFilesAsync(root: string): AsyncGenerator<string> {
  const resolvedRoot = path.resolve(root)
  let realRoot: string
  try {
    realRoot = await fs.promises.realpath(resolvedRoot)
  } catch (error) {
    if (!isMissingPathError(error)) console.error(`[cacheFileWalker] error resolving ${resolvedRoot}:`, error)
    return
  }
  const pendingDirectories = [resolvedRoot]

  while (pendingDirectories.length > 0) {
    const directoryPath = pendingDirectories.pop()!
    let directory: fs.Dir

    try {
      const realDirectoryPath = await fs.promises.realpath(directoryPath)
      if (!isPathInside(realRoot, realDirectoryPath)) {
        console.warn(`[cacheFileWalker] skipped directory outside cache root: ${directoryPath}`)
        continue
      }
      directory = await fs.promises.opendir(directoryPath)
    } catch (error: any) {
      if (error?.code !== 'ENOENT') console.error(`[cacheFileWalker] error opening ${directoryPath}:`, error)
      continue
    }

    try {
      for await (const entry of directory) {
        if (entry.isSymbolicLink()) continue

        const fullPath = path.join(directoryPath, entry.name)
        if (!isPathInside(resolvedRoot, fullPath)) {
          console.warn(`[cacheFileWalker] skipped path outside cache root: ${fullPath}`)
          continue
        }
        if (entry.isDirectory()) pendingDirectories.push(fullPath)
        else if (entry.isFile()) yield fullPath
      }
    } catch (error: any) {
      if (error?.code !== 'ENOENT') console.error(`[cacheFileWalker] error reading ${directoryPath}:`, error)
    }
  }
}
