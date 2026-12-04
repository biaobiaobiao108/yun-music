const config: LX.Config = {
  serverName: 'yun-yin',
  'proxy.enabled': false,
  'proxy.header': 'x-real-ip',
  'proxy.trustedAddresses': ['127.0.0.1', '::1'],
  bindIP: '0.0.0.0',
  port: 9527,
  'user.enablePath': true,
  'user.enableRoot': false,
  'user.enablePublicRestriction': true,
  'user.enablePublicNonAdminLocalMusic': false,
  'user.enablePublicFavorites': false,
  'user.enablePublicNonAdminAccess': false,
  'user.enableLoginCacheRestriction': false,
  'user.enableCacheSizeLimit': false,
  'user.cacheSizeLimit': 2000,

  'list.addMusicLocationType': 'top',
  disableTelemetry: false,

  users: [
    // 用户配置例子
    // {
    //   name: 'user1', // 用户名，必须，不能与其他用户名重复
    //   password: '123.def', // 是连接密码，必须，不能与其他用户密码重复，若在外网，务必增加密码复杂度
    //   'list.addMusicLocationType': 'top', // 可选，添加歌曲到我的列表时的位置 top | bottom，参考客户端的「设置 → 列表设置 → 添加歌曲到列表时的位置」
    // },
  ],

  // 必须由部署者显式设置；禁止使用空密码或示例密码启动。
  'frontend.password': '',
  'frontend.passwordHash': '',

  'player.enableAuth': false,
  'player.password': '',
  'player.passwordHash': '',

  'admin.path': '',
  'player.path': '/music',
  'singer.sourcePriority': ['tx', 'wy'],
  'artist.maxFetchPages': 20,
  serverCacheLocation: 'root',
  'cache.namingPattern': 'simple',
}

export default config
