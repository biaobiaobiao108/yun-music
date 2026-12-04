import { Router } from '../core'
import { createUserAccountRouter } from './userAccountRoutes'
import { createUserLibraryRouter } from './userLibraryRoutes'
import { createUserSettingsRouter } from './userSettingsRoutes'

export const createUserRouter = (): Router => {
  const router = new Router()
  router.mount('/', createUserAccountRouter())
  router.mount('/', createUserLibraryRouter())
  router.mount('/', createUserSettingsRouter())
  return router
}
