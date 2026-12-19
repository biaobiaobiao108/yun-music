const fs = require('fs')
const path = require('path')
const os = require('os')
const crypto = require('crypto')

const TARGET_DIR = path.join(__dirname, '../public/music/bin')

// Pinned release plus per-asset SHA-256 digests: the downloaded fpcalc binary
// is executed by the server, so a mutable "latest" URL with no integrity
// check would turn a compromised release page into local code execution.
// Refresh both together when bumping the version.
const PINNED_VERSION = '1.6.2'
const RELEASE_BASE_URL = `https://github.com/acoustid/chromaprint/releases/download/v${PINNED_VERSION}`
const MAX_ASSET_BYTES = 64 * 1024 * 1024

const PLATFORMS = [
  {
    id: 'win-x64',
    platform: 'win32',
    arch: 'x64',
    fileNamePart: 'windows-x86_64.zip',
    target: 'fpcalc-win-x64.exe',
    sha256: 'b74369726676670af3ab0eadff45f960cf969fdf4a87a971ba37eaf8d530e874',
  },
  {
    id: 'linux-x64',
    platform: 'linux',
    arch: 'x64',
    fileNamePart: 'linux-x86_64.tar.gz',
    target: 'fpcalc-linux-x64',
    sha256: 'c968ad4a0821592a79b158fb2e1f46cbe0a22a0a1dbc0743c67d68e75d15d2bb',
  },
  {
    id: 'linux-arm64',
    platform: 'linux',
    arch: 'arm64',
    fileNamePart: 'linux-arm64.tar.gz',
    target: 'fpcalc-linux-arm64',
    sha256: '3aa1498126ed272d805bc9d081c77965c9e1e1a0891bb112c13b56ef2ad47bad',
  },
  {
    id: 'macos',
    platform: 'darwin',
    arch: 'any',
    fileNamePart: 'macos-universal.tar.gz',
    target: 'fpcalc-macos',
    sha256: '53d9368f96017fb288d74f6ed4d928f7bbbfb2ff81e69b4ef67b6ceeb217d9b2',
  },
]

async function downloadFile(url, dest, expectedSha256) {
  const res = await fetch(url, { redirect: 'follow' })
  if (!res.ok) {
    throw new Error(`下载失败，状态码: ${res.status}`)
  }
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (bytes.byteLength > MAX_ASSET_BYTES) {
    throw new Error(`下载文件超过 ${MAX_ASSET_BYTES} 字节上限`)
  }
  const actual = crypto.createHash('sha256').update(bytes).digest('hex')
  if (actual !== expectedSha256) {
    throw new Error(`SHA-256 校验失败: 期望 ${expectedSha256}，实际 ${actual}`)
  }
  await Bun.write(dest, bytes)
}

function extractZip(filePath, destDir) {
  const result = Bun.spawnSync(['tar', '-xf', filePath, '-C', destDir])
  if (result.exitCode !== 0) {
    throw new Error(`解压 zip 失败: ${result.stderr.toString()}`)
  }
}

function findFile(dir, fileName) {
  const files = fs.readdirSync(dir)
  for (const file of files) {
    const fullPath = path.join(dir, file)
    const stat = fs.statSync(fullPath)
    if (stat.isDirectory()) {
      const found = findFile(fullPath, fileName)
      if (found) return found
    } else if (file === fileName || (file === 'fpcalc.exe' && fileName === 'fpcalc')) {
      return fullPath
    }
  }
  return null
}

async function downloadPlatform(platformInfo, customTargetName) {
  const fileName = `chromaprint-fpcalc-${PINNED_VERSION}-${platformInfo.fileNamePart}`
  const downloadUrl = `${RELEASE_BASE_URL}/${fileName}`
  const tempFilePath = path.join(TARGET_DIR, `temp-${platformInfo.id}-${fileName}`)

  console.log(`正在下载 [${platformInfo.id}]: ${fileName}...`)
  await downloadFile(downloadUrl, tempFilePath, platformInfo.sha256)

  const tempDir = path.join(TARGET_DIR, `extract-${platformInfo.id}`)
  if (!fs.existsSync(tempDir)) fs.mkdirSync(tempDir)

  try {
    if (fileName.endsWith('.zip')) {
      extractZip(tempFilePath, tempDir)
    } else {
      const tarResult = Bun.spawnSync(['tar', '-xzf', tempFilePath, '-C', tempDir])
      if (tarResult.exitCode !== 0) {
        throw new Error(`tar 解压失败: ${tarResult.stderr.toString()}`)
      }
    }

    const binaryBaseName = platformInfo.platform === 'win32' ? 'fpcalc.exe' : 'fpcalc'
    const fpcalcPath = findFile(tempDir, binaryBaseName)

    if (fpcalcPath) {
      const targetName = customTargetName || platformInfo.target
      const finalPath = path.join(TARGET_DIR, targetName)
      fs.renameSync(fpcalcPath, finalPath)
      if (platformInfo.platform !== 'win32') {
        fs.chmodSync(finalPath, '755')
      }
      console.log(`成功安装: ${targetName}`)
    } else {
      throw new Error(`在解压后的文件中未找到 ${binaryBaseName}`)
    }
  } finally {
    if (fs.existsSync(tempFilePath)) fs.unlinkSync(tempFilePath)
    if (fs.existsSync(tempDir)) fs.rmSync(tempDir, { recursive: true, force: true })
  }
}

async function main() {
  const isAll = process.argv.includes('--all')

  try {
    if (!isAll) {
      const platform = os.platform()
      const genericName = platform === 'win32' ? 'fpcalc.exe' : 'fpcalc'
      const targetPath = path.join(TARGET_DIR, genericName)
      if (fs.existsSync(targetPath)) {
        console.log(`已检测到目标文件 ${genericName}，跳过下载。`)
        return
      }

      // 环境检查：如果系统中已有 fpcalc，直接复用
      const checkGlobal = Bun.spawnSync([os.platform() === 'win32' ? 'where' : 'which', 'fpcalc'])
      if (checkGlobal.exitCode === 0) {
        console.log('检测到系统环境中已安装 fpcalc，跳过外部下载。')
        return
      }
    }

    if (!fs.existsSync(TARGET_DIR)) {
      fs.mkdirSync(TARGET_DIR, { recursive: true })
    }

    console.log(`使用固定版本: v${PINNED_VERSION}`)

    if (isAll) {
      console.log('模式: 下载所有平台二进制文件')
      for (const p of PLATFORMS) {
        try {
          await downloadPlatform(p)
        } catch (err) {
          console.error(`下载 ${p.id} 失败: ${err.message}`)
        }
      }
    } else {
      const platform = os.platform()
      const arch = os.arch()
      const p = PLATFORMS.find(item => item.platform === platform && (item.arch === 'any' || item.arch === arch))
      if (p) {
        const genericName = platform === 'win32' ? 'fpcalc.exe' : 'fpcalc'
        await downloadPlatform(p, genericName)
      } else {
        console.log(`未找到匹配当前平台 (${platform}-${arch}) 的预编译文件。`)
      }
    }

    console.log('任务完成！')
  } catch (error) {
    console.error('任务失败:', error.message)
    process.exit(1)
  }
}

main()
