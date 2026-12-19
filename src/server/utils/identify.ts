import path from 'path'
import os from 'os'
import fs from 'fs'
import { execFile } from 'node:child_process'

const API_URL = 'https://api.acoustid.org/v2/lookup'

function getFpcalcPath(): string | null {
  // Prefer a system install (e.g. chromaprint in Docker).
  const globalPath = Bun.which('fpcalc')
  if (globalPath) return globalPath

  const platform = os.platform()
  const arch = os.arch()

  let platformBinaryName = ''
  if (platform === 'win32') {
    platformBinaryName = `fpcalc-win-${arch === 'arm64' ? 'arm64' : 'x64'}.exe`
  } else if (platform === 'linux') {
    if (arch === 'arm64') platformBinaryName = 'fpcalc-linux-arm64'
    else if (arch === 'arm') platformBinaryName = 'fpcalc-linux-arm'
    else platformBinaryName = 'fpcalc-linux-x64'
  } else if (platform === 'darwin') {
    platformBinaryName = 'fpcalc-macos'
  }

  const binDir = path.join(process.cwd(), 'public/music/bin')

  // Prefer the platform-specific binary, then the generic fallback.
  if (platformBinaryName) {
    const platformPath = path.join(binDir, platformBinaryName)
    if (fs.existsSync(platformPath)) return platformPath
  }

  const genericName = platform === 'win32' ? 'fpcalc.exe' : 'fpcalc'
  const genericPath = path.join(binDir, genericName)
  if (fs.existsSync(genericPath)) return genericPath

  return null
}

export async function getFingerprint(filePath: string): Promise<{ fingerprint: string; duration: number }> {
  const fpcalcPath = getFpcalcPath()
  if (!fpcalcPath) {
    throw new Error('未找到 fpcalc 二进制文件。Docker 环境请安装 chromaprint (apk add chromaprint)')
  }

  try {
    const stdout = await new Promise<string>((resolve, reject) => {
      execFile(
        fpcalcPath,
        ['-json', filePath],
        {
          timeout: 30_000,
          maxBuffer: 1024 * 1024,
          windowsHide: true,
        },
        (error, output) => (error ? reject(error) : resolve(output)),
      )
    })
    const result = JSON.parse(stdout)
    if (
      typeof result.fingerprint !== 'string' ||
      !result.fingerprint ||
      !Number.isFinite(result.duration) ||
      result.duration <= 0
    ) {
      throw new Error('无效的音频指纹结果')
    }
    return result
  } catch (error: any) {
    throw new Error(error.killed ? '音频指纹提取超时' : `fpcalc 报错: ${error.message}`, { cause: error })
  }
}

export async function lookupSong(fingerprint: string, duration: number): Promise<any> {
  const apiKey = process.env.ACOUSTID_API_KEY?.trim()
  if (!apiKey) throw new Error('未配置 AcoustID API Key，请设置环境变量 ACOUSTID_API_KEY')
  const params = new URLSearchParams({
    format: 'json',
    client: apiKey,
    duration: String(Math.floor(duration)),
    fingerprint: fingerprint,
    meta: 'recordings releasegroups releases tracks',
  })

  try {
    const response = await fetch(API_URL, {
      method: 'POST',
      body: params,
      signal: AbortSignal.timeout(10000),
    })

    if (!response.ok) {
      throw new Error(`AcoustID API 返回状态码 ${response.status}`)
    }

    return await response.json()
  } catch (error: any) {
    throw new Error(`AcoustID 查询失败: ${error.message}`, { cause: error })
  }
}

export async function identifyLocalSong(filePath: string) {
  const { fingerprint, duration } = await getFingerprint(filePath)
  const data = await lookupSong(fingerprint, duration)

  if (!data.results || data.results.length === 0) {
    return []
  }

  const formattedResults = data.results
    .map((result: any) => {
      if (!result.recordings || result.recordings.length === 0) {
        return null
      }

      const rec = result.recordings[0]
      const artists = rec.artists ? rec.artists.map((a: any) => a.name).join(', ') : '未知歌手'
      const album = rec.releasegroups && rec.releasegroups.length > 0 ? rec.releasegroups[0].title : ''

      return {
        name: rec.title,
        singer: artists,
        album: album,
        score: result.score,
      }
    })
    .filter(Boolean)

  return formattedResults.sort((a: any, b: any) => b.score - a.score)
}
