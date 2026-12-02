import { getConfig } from '@/runtime/appContext'
import type { Server } from 'bun'
import { createRootRouter } from './routes'
import { initMusicServices } from './services/musicService'
import { serverStatus, getServerStatus } from './state'
import { getAddress } from '@/utils/tools'
import { startupLog } from '@/utils/log4js'
import { memoryMaintenance } from './memoryMaintenance'
import { MAX_BACKUP_UPLOAD_BYTES } from './localBackupService'

let bunServerInstance: Server<Record<string, never>> | null = null

/**
 * 现代全栈 Bun 原生极简 HTTP 组装入口。
 */
const startHttp = async (port = 9527, bindIp = '127.0.0.1'): Promise<void> => {
  const rootRouter = createRootRouter()
  // A TLS-terminating reverse proxy rewrites the peer address, so without
  // trusted forwarding every client shares one rate-limit bucket. The default
  // trusted list is never empty, so check the actual auth mode as well.
  const exposed = bindIp === '0.0.0.0' || bindIp === '::'
  const proxyEnabled = Boolean(getConfig()['proxy.enabled'])
  const trustedProxies = (getConfig()['proxy.trustedAddresses'] as string[] | undefined) ?? []
  if (exposed && (!proxyEnabled || trustedProxies.length === 0)) {
    startupLog.warn(
      'BIND_IP 监听所有网卡。若前方有反向代理，请启用 proxy.enabled 并把代理地址加入 proxy.trustedAddresses；' +
        '否则所有客户端共用代理 IP，登录限流会互相牵连，HTTPS 反代下的客户端 IP 也无法还原。',
    )
  }
  bunServerInstance = Bun.serve({
    port,
    hostname: bindIp,
    maxRequestBodySize: MAX_BACKUP_UPLOAD_BYTES,
    // SSE progress channels send a heartbeat every 15 seconds; keep the
    // connection alive beyond Bun's 10-second default idle timeout.
    idleTimeout: 60,
    async fetch(req, server) {
      const remoteAddress = server.requestIP(req)?.address || '127.0.0.1'
      const webRes = await rootRouter.handle(req, { remoteAddress })
      if (webRes instanceof Response) return webRes

      return new Response('Not Found', {
        status: 404,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      })
    },
  })

  startupLog.info(`Listening on ${bindIp} port ${bunServerInstance.port}`)

  const browserUrl = new URL(bunServerInstance.url)
  if (exposed || bindIp === '127.0.0.1') browserUrl.hostname = 'localhost'
  const config = getConfig()
  browserUrl.pathname = config?.['player.path'] ?? '/music'
  console.log(`播放器 ${browserUrl.href}`)
  browserUrl.pathname = config?.['admin.path'] || '/'
  console.log(`管理后台 ${browserUrl.href}`)
}

export const startServer = async (port: number, ip: string): Promise<void> => {
  startupLog.info(`Starting 云鹿音乐 in ${process.env.NODE_ENV === 'production' ? 'production' : 'development'}`)
  await initMusicServices()
  try {
    await startHttp(port, ip)
    serverStatus.status = true
    serverStatus.message = ''
    serverStatus.address = ip === '0.0.0.0' ? getAddress() : [ip]
  } catch (err: any) {
    console.error('[StartServer Fatal]:', err)
    serverStatus.status = false
    serverStatus.message = err.message
    serverStatus.address = []
    throw err
  }
}

export const stopServer = async (closeActiveConnections = false): Promise<void> => {
  memoryMaintenance.cancel()
  if (bunServerInstance) {
    startupLog.info('Stopping HTTP server...')
    bunServerInstance.stop(closeActiveConnections)
    bunServerInstance = null
    serverStatus.status = false
    serverStatus.message = 'Server stopped'
    serverStatus.address = []
  }
}

export const getStatus = () => getServerStatus()
