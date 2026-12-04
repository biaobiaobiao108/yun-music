declare namespace LX {
  type AddMusicLocationType = 'top' | 'bottom'

  interface User {
    name: string
    password: string
    /** SQLite-only runtime credential; never written to config.js. */
    passwordHash?: string
    'list.addMusicLocationType'?: AddMusicLocationType
  }

  interface UserConfig extends User {
    dataPath: string
  }

  interface Config {
    serverName: string
    'proxy.enabled': boolean
    /** Header carrying the original client IP. */
    'proxy.header': string
    /** Trusted proxy socket addresses; only these may supply forwarding headers. */
    'proxy.trustedAddresses': string[]
    bindIP: string
    port: number
    /** Enable /<userName> paths. */
    'user.enablePath'?: boolean
    /** Enable the root / path. */
    'user.enableRoot'?: boolean
    'user.enablePublicRestriction'?: boolean
    /** Allow non-admin access to local music. */
    'user.enablePublicNonAdminLocalMusic'?: boolean
    'user.enablePublicFavorites'?: boolean
    /** Allow non-admin access to public favorites and songs. */
    'user.enablePublicNonAdminAccess'?: boolean
    'user.enableLoginCacheRestriction'?: boolean
    'user.enableCacheSizeLimit'?: boolean
    /** Cache size limit in MB. */
    'user.cacheSizeLimit'?: number
    /** Default insert position for songs added to lists. */
    'list.addMusicLocationType': AddMusicLocationType
    users: UserConfig[]
    'frontend.password'?: string
    /** Server-generated admin password hash; config.js cannot set it. */
    'frontend.passwordHash'?: string
    'player.enableAuth'?: boolean
    'player.password'?: string
    /** Server-generated player password hash; config.js cannot set it. */
    'player.passwordHash'?: string
    disableTelemetry?: boolean
    /** Empty string means the root path. */
    'admin.path'?: string
    /** Defaults to /music. */
    'player.path'?: string
    'singer.sourcePriority': Array<'tx' | 'wy'>
    'artist.maxFetchPages'?: number
    'cache.namingPattern'?: string
    serverCacheLocation?: string
  }
}
