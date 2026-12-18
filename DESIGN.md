# 云鹿音乐设计规范

本文定义视觉方向、语义角色和交互约束。颜色、圆角、动效和主要布局尺寸的 token 值以 `frontend/styles/design-tokens.css` 为准；间距和组件局部尺寸使用 `frontend/styles/` 中已有变量。修改视觉时先改 token，再在播放器和管理后台复用，不在页面里复制数值。

## 1. 方向

**温润唱片盒与现代数字声景**：界面是沉静的画布，专辑封面和歌词是焦点。

- 艺术品先行：让封面、歌词和内容本身承担视觉重量。
- 精密排印：等宽数字对齐，歌曲/歌手清晰分级，用发丝线而不是厚边框分隔。
- 克制呼吸：用留白、轴线和自然间距组织层级，不嵌套多层卡片。
- 动作确定：按钮直接说明动作，不写同义反复的说明。

绝对禁忌：

- 英文全大写追踪字符眉标（如 `ACCOUNT`、`DASHBOARD`）。
- 复读标题的空状态废话。
- 多层卡片包裹、夸张弥散光晕。
- 无意义的毛玻璃。模糊只用于模态遮罩和沉浸歌词层。
- 在组件里写死颜色、圆角、阴影或动效时长。

## 2. 排印

- 界面字体使用 `--font-sans`；时长、时间戳、文件大小、比特率等等宽数据使用 `ui-monospace` 栈。
字体栈为系统栈（`"PingFang SC", "Microsoft YaHei", system-ui, …`），不加载网络字体；Inter 不在栈内，不要写回。
- 只用下面的封闭字阶，不新增中间字号：

| 角色 | 字号 / 行高 | 字重 | 用途 |
| --- | --- | --- | --- |
| display | 28px / 1.25 | 700 | 专辑/歌手详情大标题、歌词高光行 |
| display-sm | 40px / 1.2 | 700 | 沉浸歌词中段标题、榜单页头 |
| display-md | 56px / 1.15 | 700 | 沉浸歌词领衔行、首页欢迎标题 |
| display-lg | 72px / 1.1 | 700 | 沉浸歌词播放行（仅此一处） |
| title-lg | 20px / 1.3 | 650 | 页面主标题 |
| title-md | 16px / 1.4 | 600 | 模块标题、歌单名、弹窗标题 |
| body | 14px / 1.45 | 400 / 500 | 歌曲名、表格、表单 |
| caption | 12px / 1.4 | 400 | 歌手、专辑次要信息 |
| micro | 11px / 1.3 | 600 | 音质徽章、角标 |
| mono | 12px / 1.0 | 500 | 播放进度、时间列、存储大小 |

中文标题用自然层级，不用英文标签制造“高级感”。
字阶即上面九个 `--app-font-*` 角色（display-lg 只此一处）；超过 11px 的字号必须命中角色，`tests/design_tokens.test.ts` 会拒绝体系外字面量。

## 3. 色彩

浅色模式是温润纸感，深色模式是曜石声景；通过 `data-appearance` 切换。只使用语义 token：

| 组 | Token | 用途 |
| --- | --- | --- |
| 背景 | `--app-bg`、`--app-bg-raised`、`--app-sidebar` | 页面、次级平面、侧栏 |
| 表面 | `--app-surface`、`--app-surface-solid`、`--app-surface-glass`、`--app-surface-soft` | 内容板、弹窗、透底浮层、输入/次级按钮 |
| 边界 | `--app-border`、`--app-border-strong` | 发丝线、控件边缘 |
| 文本 | `--app-text`、`--app-text-muted`、`--app-text-dim` | 主文字、次要文字、占位 |
| 强调 | `--app-accent`、`--app-accent-soft`、`--app-on-accent` | 主操作、选中、播放进度 |
| 阴影 | `--app-shadow`、`--app-shadow-soft` | 浮层、轻量抬升 |

- 正文对比度保持 12:1 以上，次要文字 4.8:1 以上。
- 强调色只用于主操作、选中态和进度，不大面积铺底。
- 深色模式不是浅色反相：保持表面层级和边界可见性。
- 强调红分三个角色：`--app-accent`（填充、非文字）、`--app-accent-text`（文字色，两主题值见 token 文件）、`--app-accent-fill`（带白字按钮底，白字 5.05:1）。文字色不得用 `--app-accent` 原值（白字 3.90:1 不达 AA）。
- `--app-text-dim` 在 `--app-surface-soft` 上浅色 4.69:1、深色 5.00:1，两主题普通文字均达 4.5:1（具体值以 token 文件为准）。

## 4. 空间与组件

- 间距按 4 / 8 / 12 / 16 / 24 / 32 的节奏；组件内优先 4 / 8 / 12，模块之间用 24 / 32。
- 圆角按角色使用：`--app-radius-sm` 徽章/小标签，`--app-radius-md` 按钮/输入/菜单，`--app-radius-lg` 卡片/弹窗，`--app-radius-xl` 大面板，胶囊控件用 `9999px`。
- 侧栏、顶栏、底栏和标准控制项使用 `--app-sidebar-width`、`--app-topbar-height`、`--app-control-height` 等现有 token；歌曲行使用现有稳定行高与封面尺寸，不在页面内单独改。
- 优先用留白、对齐和发丝线分组；不要用多层卡片或重阴影代替层级。
- 模糊只用于：模态遮罩、沉浸歌词层、移动端底栏与悬浮播放条、抽屉和顶栏。`backdrop-filter` 半径上限 12px（token 测试强制）。页面背景允许两处径向 accent 光晕（首页与沉浸歌词），其余表面用实色分层，不用光球填充。

## 5. 动效

- 微交互使用 `--app-motion-fast`（140ms），布局/弹窗使用 `--app-motion`（220ms），缓动统一为 `--app-motion-ease: cubic-bezier(0.2, 0, 0, 1)`，禁止写 `ease` 关键字和其他曲线。
- 主要按钮（`.react-player-button`、`.react-secondary-button`、`.react-text-button`、`.react-icon-button`、`.admin-react-button`）在 `:active` 时 `scale(0.97)`，140ms 内回应；减少动态时只保留背景变化。
- 只动画 `opacity`、`transform` 等合成属性；密集歌曲列表保持稳定，不做位移动画。
- `prefers-reduced-motion: reduce` 下所有过渡归零。

## 6. 文案

- 按钮和操作直接说明动作：“搜索音乐”“创建歌单”“进入播放器”。
- 有内容直接展示；空状态只写“暂无记录”，不解释“这里会显示什么”。
- 不写英文眉标装饰，不用重复标题的副标题。
