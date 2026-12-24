# Changelog

本项目的所有重要变更记录在此。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [1.1.0] - 2026-12-24

### Added

- **原生右侧栏小卡片**：向 DSH 原生右侧栏注册「做出来」引导小卡片与标签页（`sidebarRightTabs` + `sidebar.right.pane.tab`），点击后以 `tc-root-rightbar` 紧凑面板管理任务；该入口始终可用，不受 `entryLocation` 控制。
- **新会话模型选择**：新建任务与编辑卡片的「会话选项」新增模型下拉（跟随 DSH 默认模型或目录中的具体提供方/模型）；卡片持久化 `sessionModelProvider` / `sessionModelName`，创建会话后调用宿主 `sessionController.selectModel` 应用，返工沿用，子智能体沿用父会话模型。
- **联网搜索提供方多选项**：设置新增 `researchSearchProvider`（默认跟随 DSH 宿主 web 搜索设置）；下拉动态列出宿主 `ctx.web` 已注册的全部搜索提供方，包括其他搜索插件注册的引擎；保存时校验注册表并提供明确降级/错误原因。
- **每题「其他」兜底回答框**：澄清问题在选项下方提供「其他」输入框，可自行填写该题答案并与选项互斥；底部保留整体补充说明，提交时作为该题结构化答案发送。

### Changed

- 设置读取/保存与模型目录解耦：`settings` 动作立即返回缓存，模型目录由独立 `modelCatalog` 动作加载与刷新；打开设置直接使用缓存，模型目录未就绪时不再阻塞其他字段保存。
- 功课与澄清提示词明确不读取本机/工作区、不索要本地路径或 IDE 截图、不输出「无权限」自我限制说明；本地项目现状核对留给创建后的执行会话。
- README 整理为「已知限制与边界」，移除历史缺陷修复与本机验收流水账；补充隔离 DSH 安装冒烟步骤。

### Fixed

- `resolveResearch` 不再信任客户端回传的 research：服务端按标题/需求/提供方/上限在进程内缓存自己生成的结果（成功/skipped 10 分钟、error 1 分钟，最多 64 条），创建卡片只从该缓存取值并再次按当前 `researchMaxQueries`/`researchMaxSources` 归一化。
- 归档卡片现在拒绝 `operations.start`，与 `revise`/`complete`/`reject`/`approve`/`unapprove` 的归档守卫一致。
- 旧默认数据首次迁移改为「同目录临时文件 + 硬链接原子发布」，并发首次读取不会读到半拷 JSON。
- 列表摘要与客户端摘要投影补充 `completionSource`，详情到达前不再把自动判断完成说明误标为 Agent 完成说明。
- `package.json` 增加宿主 `peerDependencies`（`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery`），修复 linked 插件在真实 DSH 中无法解析宿主包的问题。

### Verification

- `node --check client.js index.js lib/*.js` 通过。
- `node --test`：**171 通过 / 0 失败**（含真实子进程并发、迁移原子性、宿主搜索提供方兼容、归档 start 守卫、完成来源列表投影、模型目录缓存、设置与模型目录解耦、右侧栏引导卡片注册、新会话模型选择传递与无浏览器客户端渲染行为测试）。
- 在隔离 DSH 0.3.0-rc.3 Web profile 完成真实安装冒烟：`dsh plugin add link:...` 成功、`--dump-config` 解析到 `dsh-makeit`、启动无导入警告、`/makeit/api` 返回 200、侧栏面板、会话选项模型下拉、卡片会话模型持久化、搜索提供方目录/校验与原生右侧栏引导小卡片/紧凑面板可见。
- 真实 DSH 页面的首屏几何、主题、可访问性、动效与入口位置验收记录保存在本地，不随公开仓库分发。

## [1.0.0] - 2026-12-24

首个公开版本：MakeIt（做出来，`dsh-makeit`）——把分散在多个会话里的想法做成看得见的成品。

- 跨会话任务卡片、进度总览、搜索/筛选/排序、编辑、归档、回收站与每卡历史。
- 创建前需求澄清（选项、推荐项与提问理由）、联网功课、Agent 工具与 HTTP API。
- 跨会话执行、双签完成与人工终审、一次性返工、单任务单活跃会话与跨进程锁。
- 现有会话感知与导入、20 项面板设置、数据文件 `makeit/cards.json` 与旧 `task-cards/cards.json` 自动迁移。
