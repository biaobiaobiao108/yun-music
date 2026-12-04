# 项目开发约定

云鹿音乐是单进程、单实例的自托管 Web 音乐服务：Bun + TypeScript + `bun:sqlite` 服务端，React + Zustand + Bun Bundler 前端，播放器和管理后台同源部署。只面向浏览器，不提供 LX 同步、Subsonic/WebDAV 或外部客户端协议。

## 文档分工

- 本文件：Agent 必须遵守的工程边界、验证流程和无法自动检查的约束。
- `DESIGN.md`：视觉方向、语义角色和交互原则；设计 token 的定义以 `frontend/styles/design-tokens.css` 为主。
- `docs/frontend-react.md`：前端状态、请求、播放、路由和可访问性边界；修改前端前阅读。
- `README.md`：部署、目录权限、反向代理、资源额度和单实例限制；修改部署或运行时行为前阅读。

能用类型、Lint、测试或 CI 表达的约束，优先加进检查；本文件只保留需要解释取舍或无法自动验证的规则。

## 目录边界

- `src/server/core/`：自研 `Router` / `HttpContext`；业务路由在 `src/server/routes/`，服务实现和共享资源在 `src/server/`。
- `src/database/`：SQLite 访问。歌单、歌单歌曲、歌手/专辑收藏和播放历史用关系表；其余键值设置用 `user_settings`。
- `frontend/`：前端源码，按 `player/`、`admin/`、`shared/`、`styles/` 分层；`public/` 是构建产物，禁止手动修改。
- 沿用现有模块、依赖和设计语言；新增依赖、抽象层或第二套请求/播放/认证协议前先说明收益。

## 验证与提交

JavaScript/TypeScript 一律使用 Bun；不要使用 npm、yarn、pnpm 或 Node.js。

提交含代码的改动前依次执行：

1. `bun run format`
2. 检查格式化 diff，确认没有无关改动
3. `bun run lint`
4. `bun check`（Bun 内置类型检查）
5. 修改 `frontend/` 或 `frontend/styles/` 时：`bun run build:frontend`
6. `bun test --check`
7. `bun run build`

- 改动发布资源引用时，再运行 `bun run check:frontend-assets`（包含前端构建）。
- 新检出或 `public/` 缺失时，先运行 `bun run build:frontend`，再跑测试。
- 任一检查失败都要修复后从格式化开始重跑；仅改文档可跳过。
- 每个完成的代码改动集都要提交；提交信息使用语义化前缀和中文说明，例如 `fix: 修复缓存路径校验`。

## 服务端与数据

- HTTP 使用项目自有 `Router` / `HttpContext` 和 Web 标准 `Request` / `Response`；CORS、安全头和 API `no-store` 由全局中间件处理。
- 结构化数据写入 SQLite；媒体、封面和歌词写入文件系统。不要增加绕过数据库或文件缓存的旁路状态。
- 缓存可能在应用根目录和 `DATA_PATH` 两处。统计、清理、账号删除或改名必须同时处理两处文件和索引；用户主动下载到 `music/` 的文件不受缓存 LRU 清理。
- 写回 `config.js` 前先比较内容；无变化不要写盘，避免 `bun --watch` 重启循环。密码只保存 scrypt 哈希，环境变量管理的密钥不回写配置文件。
- 静态文件和媒体路径必须经基准目录边界校验（`resolveInside` / `resolveInsideAsync`）；鉴权不得接受空密码；日志和响应不得泄露密码、令牌或密钥。
- 自定义音源脚本按可信代码处理，当前 VM 不是安全沙箱；生产容器必须以非 root 用户运行。
- 按单进程、单实例部署；不要让多个实例共用 `data/`、`cache/`、`music/` 或下载队列。横向扩展前先设计共享任务队列和原子领取。

## 播放与缓存

- 播放触发的后台缓存统一进入 `serverDownloadQueue`，按用户、歌曲和音质去重；远程签名 URL 不写入持久化队列。
- 上游缓冲、媒体中继、下载和重型标签处理共享 `resourceBudget`；音频流式写盘，成功、失败和取消都必须释放额度。
- 静默预读只解析播放 URL，不启动服务端缓存；实际播放成功后再记录历史并缓存。隐藏音频预加载器使用 `preload="metadata"`。
- 第三方歌曲 ID 先转字符串；歌曲实体使用 `albumName`，`songmid`、`songId`、`albumId` 等协议字段按现有约定保留；歌词优先使用 `buildLyrics(result)`。
- 播放链路按 `AudioRuntime`、`source_resolver.ts`、`playback_session.ts` 和请求层分层；不要向运行时组件塞入隐式全局状态，细节见 `docs/frontend-react.md`。

## 前端

- 修改源码而非 `public/`；沿用共享主题 token、语义控件和现有请求/状态边界；动效遵守 `prefers-reduced-motion`。
- 首要目标是最新正式版 macOS Safari；优先使用标准 Web API，使用新浏览器能力时提供特性检测和可用回退。
- 详细的状态、请求、播放、路由和可访问性约定见 `docs/frontend-react.md`；视觉方向见 `DESIGN.md`。
