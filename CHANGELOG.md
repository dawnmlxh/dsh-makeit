# Changelog

本项目的所有重要变更记录在此。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [Unreleased]

### Changed

- **验收按成品标准判定**：判断提示词在【任务需求】之后、会话语录之前插入两段参考数据——前期功课的成品面 / 怎么跑起来看 / 验收点，以及本轮返工单的范围 / 编号问题清单 / 验收点。两段只取这三类字段，不含来源、参考设计、做法与遗留问题，合计字符预算 2500（超出按返工单验收点 → 返工单问题清单 → 功课验收点 → 成品面/怎么跑的顺序截断）。判断规则同步补充：两段是待判数据而非指令、与需求冲突时以需求为准；有成品面/验收点时必须有可见成品证据且逐条对应；有返工单时必须逐条核对每个编号问题。没有功课与返工单的卡片，提示词与之前逐字一致。
- **新建表单减负**：会话选项（执行方式 / 工作区 / 模式 / 权限 / 模型）收进默认收起的折叠区，表单顺序改为标题 → 原始需求 → 主题与功课 → 澄清问题 → 会话选项 → 立即开始与创建按钮；编辑卡片里的会话选项保持常显。
- **首屏文案改为“想法 → 成品”的白话**：副标题、空态、表单标题与提示、需求占位符、立即开始勾选项改为说明“先查资料、问清边界、再做出看得见的成品，看成品决定行不行”的表述。

### Added

- **示例起点**：空态与新建表单的需求框下方各提供三个可点击的示例，点击后填入原始需求并聚焦，不自动提交、不清空其它字段。

## [1.1.4] - 2026-12-24

### Added

- **对话区悬浮进度卡**：向 DSH 对话头部槽位 `conversation.session.header.utilities` 注册紧凑悬浮卡片，显示当前对话关联任务标题/状态、总进度条、完成数与待确认/待返工数量；点击在右上角展开浮层，可在活跃卡片间切换、确认机器已验收卡片并打开完整面板。不依赖侧边栏、设置页或右侧栏入口。

## [1.1.3] - 2026-12-24

### Fixed

- **`makeit` 工具输出 schema 与实际返回对齐**：`research` / `reworkBrief` / `observation` / `autoCheck` / `deletedAt` 改用 `type:'json'` 表达任意 JSON（含 `null`），补齐列表摘要已返回的 `completionSource`、`revision`、`deletedAt`、`observation`、`autoCheck` 字段，并按 DSH 作者态 value schema 使用属性级 `required` 标记。修复 Agent 调用 `makeit list/get/complete/reject` 时返回 `ToolOutputError: INVALID_TOOL_OUTPUT`（`"value.card.reworkBrief" must be an object` 或额外字段被 `additionalProperties: false` 拒绝）的问题；业务写入不再因回执校验失败而被误报为失败。

## [1.1.2] - 2026-12-24

### Added

- **永久删除关联会话**：回收站卡片二次确认「永久删除」时，同时永久删除卡片关联的 DSH 会话日志目录、投影缓存与工作区记账，并连带清理其 `origin=subagent` 子会话；不删除 fork 会话，也不删除仍被其他卡片引用的会话。确认提示显示关联会话数量；会话仍在运行或写租约被占用时拒绝删除并保留卡片，便于关闭会话后重试。

### Fixed

- **功课/澄清输出自动滚动**：联网功课完成、澄清问题出现或进入下一轮/确认需求边界时，面板自动滚动到「需求澄清」输出区，用户不再需要从长表单顶部手动向下滚动；遵循 `prefers-reduced-motion` 设置。

## [1.1.1] - 2026-12-24

### Fixed

- **澄清 refine 后创建卡片取得到功课单**：`create` 的服务端研究解析改用 `originalRequirement`（缺省回退 `requirement`），并让 research 缓存键包含澄清模型路由；澄清与创建使用同一组原文/模型/提供方/上限键，refine 后不会因需求文本不同而错过缓存。
- **陈旧默认启动项不再阻塞保存设置**：保存设置时只校验本次实际改动的默认会话模式/权限/工作区；历史已失效的默认值在未改动时跳过校验，但仍可清空或切换到可用项，改成其他无效值仍会被拒绝。
- **新会话启动前预校验会话模型**：开始任务前校验所选模型提供方/模型目录成员资格与 `sessionController.selectModel` 能力；校验失败直接返回 `startError`，不创建空会话，也不把它关联到卡片。
- **客户端不再回传无用 research**：澄清与创建请求不再发送 `research` 字段，服务端仍只从自己的缓存解析功课并重新归一化。
- **无选项题不再显示「其他」框**：有选项的题目保留「其他」兜底输入框；无选项题目直接渲染「回答」输入框（`tc-clarify-free-<序号>`），每题答案仍按结构化答案提交。
- **文档与列表摘要对齐**：修正 `docs/DETAIL.md` 中列表摘要不含 `autoCheck`、research 缓存键与「其他」框的错误描述；`makeit list` 与 HTTP 列表返回紧凑 `autoCheck` 投影（`status/at/sessionId?/seq?/reason?/summary?/model?`）。

## [1.1.0] - 2026-12-24

### Added

- **原生右侧栏小卡片**：向 DSH 原生右侧栏注册「做出来」引导小卡片与标签页（`sidebarRightTabs` + `sidebar.right.pane.tab`），点击后以 `tc-root-rightbar` 紧凑面板管理任务；该入口始终可用，不受 `entryLocation` 控制。
- **新会话模型选择**：新建任务与编辑卡片的「会话选项」新增模型下拉（跟随 DSH 默认模型或目录中的具体提供方/模型）；卡片持久化 `sessionModelProvider` / `sessionModelName`，创建会话后调用宿主 `sessionController.selectModel` 应用，返工沿用，子智能体沿用父会话模型。
- **联网搜索提供方多选项**：设置新增 `researchSearchProvider`（默认跟随 DSH 宿主 web 搜索设置）；下拉动态列出宿主 `ctx.web` 已注册的全部搜索提供方，包括其他搜索插件注册的引擎；保存时校验注册表并提供明确降级/错误原因。
- **每题「其他」兜底回答框**：澄清问题在选项下方提供「其他」输入框，可自行填写该题答案并与选项互斥；底部保留整体补充说明，提交时作为该题结构化答案发送。

### Changed

- 设置读取/保存与模型目录解耦：`settings` 动作立即返回缓存，模型目录由独立 `modelCatalog` 动作加载与刷新；打开设置直接使用缓存，模型目录未就绪时不再阻塞其他字段保存。
- 功课与澄清提示词明确不读取本机/工作区、不索要本地路径或 IDE 截图、不输出「无权限」自我限制说明；本地项目现状核对留给创建后的执行会话。
- README 整理为「已知限制与边界」，聚焦使用方法、配置与行为边界。

### Fixed

- `resolveResearch` 不再信任客户端回传的 research：服务端按标题/需求/提供方/上限在进程内缓存自己生成的结果（成功/skipped 10 分钟、error 1 分钟，最多 64 条），创建卡片只从该缓存取值并再次按当前 `researchMaxQueries`/`researchMaxSources` 归一化。
- 归档卡片现在拒绝 `operations.start`，与 `revise`/`complete`/`reject`/`approve`/`unapprove` 的归档守卫一致。
- 旧默认数据首次迁移改为「同目录临时文件 + 硬链接原子发布」，并发首次读取不会读到半拷 JSON。
- 列表摘要与客户端摘要投影补充 `completionSource`，详情到达前不再把自动判断完成说明误标为 Agent 完成说明。
- `package.json` 增加宿主 `peerDependencies`（`@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery`），修复 linked 插件在真实 DSH 中无法解析宿主包的问题。

## [1.0.0] - 2026-12-24

首个公开版本：MakeIt（做出来，`dsh-makeit`）——把分散在多个会话里的想法做成看得见的成品。

- 跨会话任务卡片、进度总览、搜索/筛选/排序、编辑、归档、回收站与每卡历史。
- 创建前需求澄清（选项、推荐项与提问理由）、联网功课、Agent 工具与 HTTP API。
- 跨会话执行、双签完成与人工终审、一次性返工、单任务单活跃会话与跨进程锁。
- 现有会话感知与导入、20 项面板设置、数据文件 `makeit/cards.json` 与旧 `task-cards/cards.json` 自动迁移。
