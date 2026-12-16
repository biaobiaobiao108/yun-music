import path from 'node:path'

/**
 * The process-wide application state still lives on `global.lx` because tests
 * and legacy startup code initialize it as one object. These accessors keep
 * production modules from depending on that detail directly.
 */

const emptyConfig = {} as LX.Config
let configMutationQueue: Promise<void> = Promise.resolve()

export const getConfig = (): LX.Config => global.lx?.config ?? emptyConfig

export const setConfig = (config: LX.Config): void => {
  if (global.lx) global.lx.config = config
}

export const getUserPath = (): string => global.lx?.userPath || path.join(getDataPath(), 'users')

export const getDataPath = (): string =>
  global.lx?.dataPath || process.env.DATA_PATH || path.join(process.cwd(), 'data')

export const getLogPath = (): string => global.lx?.logPath || path.join(getDataPath(), 'logs')

export const getStaticPath = (): string => global.lx?.staticPath || path.join(process.cwd(), 'public')

export const getAppRootPath = (): string =>
  (global.lx as (Lx & { appPath?: string; rootPath?: string }) | undefined)?.appPath ||
  (global.lx as (Lx & { appPath?: string; rootPath?: string }) | undefined)?.rootPath ||
  process.cwd()

export const getManagedCredentials = (): Lx['managedCredentials'] => global.lx?.managedCredentials

export const setManagedCredentials = (credentials: Lx['managedCredentials']): void => {
  if (global.lx) global.lx.managedCredentials = credentials
}

export const saveAppConfig = async (): Promise<void> => {
  if (global.lx?.saveConfig) await global.lx.saveConfig()
}

/** Serialize read-validate-write operations that mutate the shared runtime config. */
export const serializeConfigMutation = <T>(operation: () => Promise<T>): Promise<T> => {
  const result = configMutationQueue.then(operation, operation)
  configMutationQueue = result.then(
    () => undefined,
    () => undefined,
  )
  return result
}

export const getLastCpuSample = (): Lx['lastCpuSample'] => global.lx?.lastCpuSample

export const setLastCpuSample = (sample: Lx['lastCpuSample']): void => {
  if (global.lx) global.lx.lastCpuSample = sample
}

export const getLastProcessSample = (): Lx['lastProcessSample'] => global.lx?.lastProcessSample

export const setLastProcessSample = (sample: Lx['lastProcessSample']): void => {
  if (global.lx) global.lx.lastProcessSample = sample
}
