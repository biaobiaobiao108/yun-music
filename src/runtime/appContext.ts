/**
 * The process-wide application state still lives on `global.lx` because tests
 * and legacy startup code initialize it as one object. These accessors keep
 * production modules from depending on that detail directly.
 */

const emptyConfig = {} as LX.Config

export const getConfig = (): LX.Config => global.lx?.config ?? emptyConfig

export const setConfig = (config: LX.Config): void => {
  global.lx.config = config
}

export const getUserPath = (): string => global.lx.userPath

export const getDataPath = (): string => global.lx.dataPath

export const getLogPath = (): string => global.lx.logPath

export const getStaticPath = (): string => global.lx.staticPath

export const getAppRootPath = (): string =>
  (global.lx as Lx & { appPath?: string; rootPath?: string }).appPath ||
  (global.lx as Lx & { appPath?: string; rootPath?: string }).rootPath ||
  process.cwd()

export const getManagedCredentials = (): Lx['managedCredentials'] => global.lx.managedCredentials

export const setManagedCredentials = (credentials: Lx['managedCredentials']): void => {
  global.lx.managedCredentials = credentials
}

export const saveAppConfig = async (): Promise<void> => {
  if (global.lx.saveConfig) await global.lx.saveConfig()
}

export const getLastCpuSample = (): Lx['lastCpuSample'] => global.lx.lastCpuSample

export const setLastCpuSample = (sample: Lx['lastCpuSample']): void => {
  global.lx.lastCpuSample = sample
}

export const getLastProcessSample = (): Lx['lastProcessSample'] => global.lx.lastProcessSample

export const setLastProcessSample = (sample: Lx['lastProcessSample']): void => {
  global.lx.lastProcessSample = sample
}
