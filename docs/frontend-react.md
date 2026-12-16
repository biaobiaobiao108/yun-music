# 云鹿音乐 React 前端架构

本文记录前端无法从类型或目录结构直接看出的状态、请求、播放和兼容边界。构建与提交命令见 `AGENTS.md`；视觉规范见 `DESIGN.md`。

## 入口

- 播放器：`frontend/player/src/react/index.tsx` → `player_app.tsx` → `shell.tsx`。`shell` 装配页面和弹层，并连接播放运行时、History 与全局快捷键。
- 登录页：`frontend/player/src/react/login.ts`（原生 DOM，无 React，减小未登录首屏体积）。
- 管理后台：`frontend/admin/src/react/index.tsx`。
- 样式源在 `frontend/styles/`；播放器通过 `player.css` 按顺序导入 `player/` 下的样式，调整导入顺序前检查跨页面和主题覆盖。
- `public/` 是构建产物；不要直接编辑其中的 hash JS/CSS 或 HTML。

## 状态边界

- 播放器 store 按领域拆分在 `store/`，`store.ts` 只做兼容导出；新代码直接从领域模块导入。
- `auth` 管理登录和会话失效；`settings` 管理 `lx_settings`、主题和播放质量；`ui` 管理页面、详情、抽屉、对话框和通知，但不直接写 URL。
- `search`、`library`、`media_library` 分别管理搜索、歌单收藏和专辑/歌手媒体库；`playback`、`recent`、`lyric`、`comments`、`cache`、`sleep` 管理播放、历史、歌词、评论、缓存任务和定时器。
- 组件用细粒度 selector；不要调用 `useLibraryStore.getState()` 或订阅整个 store。列表、收藏和歌单优先复用 `selectLoveList`、`selectUserLists` 等稳定 selector。
- 高频播放进度只通过 playback store 的 selector 读取，避免整页重渲染。

## 请求层

`data/request.ts` 是播放器 API 的唯一入口；`api.ts` 只负责类型化接口和响应形状。

- 统一同源 Cookie、JSON 头、204/空响应、`ApiRequestError`/`isAbortError` 和 `AbortSignal` 取消。
- 相同 `cacheKey` 的并发读取合并；消费者全部取消时中止上游请求。
- 内存 TTL 缓存，按 key/前缀失效并同步取消在途请求；不把会话数据写入持久化存储。
- 常见 TTL：搜索/歌单 30 秒，媒体库/实体详情 60 秒，缓存任务 5 秒；写操作后强制刷新。新增请求必须明确 `cacheKey`/TTL 或不缓存。
- 页面级请求用 `useRequestResource` 复用 loading、refreshing、error 和取消语义。
- 登录/退出清空请求缓存；歌单增删改失效歌单缓存。

## 播放边界

- `AudioRuntime` 是唯一接触 `HTMLAudioElement`、MediaSession、预读和浏览器事件的层；它通过 `playback_service.ts` 发出 `play`/`pause`/`progress`/`loaded`/`error` 类型化事件，不直接驱动 React 组件。
- `connectPlaybackServiceStore()` 把事件同步到 playback store；组件只订阅 store。
- `source_resolver.ts` 管理播放 URL 缓存、并发合并、消费者取消、TTL 和 LRU；缓存键包含会话、歌曲、音质和自动切源设置。
- `playback_session.ts` 保存当前解析结果、恢复尝试和按歌曲失效逻辑；不持有 DOM 或定时器。
- 链路：真正播放前只解析一次 URL；播放成功后记录历史，并把同一次解析的 URL 和签名凭证交给服务端缓存队列（服务端只接受绑定确切 URL 的服务器签发凭证）；签名凭证只保存在内存，不写入持久化状态；进度到 80% 时只预取下一首的 URL；切歌时暂停、移除旧源并释放资源。
- 队列删除当前歌曲后走同一套 `playSong` 链路切换，并保留原来的播放/暂停状态；清空队列会暂停音频并清除当前歌曲，避免 React 状态与实际音频脱节。
- 音频元素使用 `preload="metadata"`；不要向 `AudioRuntime` 增加新的隐式全局状态，新逻辑放到 resolver/session/request 层。

## 路由与兼容

- 保留 hash：`#search`、`#songlist`、`#leaderboard`、`#favorites`、`#localmusic`、`#settings`，以及首页、最近、专辑、歌手和音乐库入口。
- `#favorites?listId=<id>` 表示自定义歌单；未知 hash 回退首页；`#genres` 仅兼容解析，不再作为新入口。
- 侧栏只展示 `userList`；`defaultList` 继续保存数据，但不作为可见导航项。
- `route_state.ts` 只做 hash 解析、序列化和路由意图；`player_history.ts` 只管理 History API 的序列号、方向和 payload；`shell` 负责连接两者。
- 保留存储键：`lx_settings`、`lx_playback_state`、`lx_volume`、`lx_play_mode`、`lx_user_name`、`lx_download_tasks`、`play_history`，以及歌词和 IndexedDB 缓存。
- 不改变后端接口、同源 Cookie 或 PWA 路径；歌曲实体和缓存索引统一使用 `albumName`，第三方原始 `album` 只在边界解析处保留。
- 不新增第二套播放、缓存或认证协议。

## 自定义音源

- 管理后台是唯一写入口；播放器只调用 `/api/custom-source/list` 读取公共源和当前账户专属源。
- `_open` 是公共目录，用户名目录是专属目录；管理员转移音源时由服务端加锁、检查 ID 冲突、迁移脚本/元数据并重新加载。
- 所有写接口（包括脚本校验）要求管理员会话；未授权请求在远程下载或文件写入前返回 `403`。
- 历史 `states.json` 仍被读取以兼容；播放器不能修改音源状态、排序或归属。

## UI 与可访问性

- 使用原生 `button`、`a`、`form`、`dialog`；对话框用 `showModal`，保存/恢复焦点，Escape 和点击外部关闭时清理临时状态。
- 歌曲更多菜单 Portal 到 `document.body`，固定定位并限制在视口内。
- 下载链接必须挂到 `document.body` 后再触发；脱离文档的锚点会被浏览器忽略。
- 普通底栏和歌词页底栏保持挂载，通过活动宿主 ID、`aria-hidden` 和 `inert` 切换；交接期间不可见宿主用零尺寸绝对定位，避免布局跳动和重复 ID。
- 图片提供稳定尺寸、懒加载和错误占位；动效遵守 `prefers-reduced-motion`；错误/加载使用页面区域或有限 live region。
- 通用 `Button` 默认 `type="button"`，表单提交按钮显式 `type="submit"`。

## 手动验收

自动化检查之外，至少覆盖桌面和 390×844 移动视口：登录、搜索、播放/暂停、队列、歌词、歌手详情分页、歌单、排行榜、音乐库、自定义源、主题切换、普通底栏菜单和管理后台核心页面。检查控制台无新增异常，并确认 Escape 关闭和焦点恢复。
