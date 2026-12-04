import { Router } from '../core'
import { handleDownloadProxy } from './mediaRelayHandler'

export const createDownloadProxyRouter = (): Router => {
  const router = new Router()
  router.get('/api/music/download', handleDownloadProxy)
  return router
}
