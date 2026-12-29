# Changelog

本项目的所有重要变更记录在此。格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，版本号遵循语义化版本。

## [1.4.13] - 2026-12-29

### Compatibility

- DSH 兼容性矩阵（`dsh-compat` run `52489758596`，功能代码 commit `719c84e`）：声明范围 `>=0.3.0-rc.3 <0.4.0-0` 内全部已发布版本 `0.3.0-rc.3` / `0.3.0-rc.4` / `0.3.0-rc.5` 通过；npm latest 探测 `0.4.0-rc.1` 通过（尚未纳入 `engines.dsh` 声明范围）。

### Fixed

- **直接点击删除按钮看似失效**：卡片的「删除」/「永久删除」不再把确认块渲染在展开详情的最底部（长详情或详情未加载时会沉到视口外，看起来必须先归档再删除）。确认块现在直接显示在卡片头部菜单下方、`tc-card-detail` 之外，并移除了删除确认对展开详情/详情预取的依赖。
- 新增客户端回归测试：非归档待确认卡片可直接点「删除」→ 出现「移入回收站」确认 → 调用 `delete`，且确认块不在详情容器内。测试总数 338 → 339。

## [1.4.12] - 2026-12-29

### Added

- **附件单文件正文上限可配置**：新增设置 `attachmentMaxSingleChars`（默认 `20000`，范围 6000–100000），与总预算 `attachmentContextChars` 联动；默认单文件正文上限从 6000 提升至 20000 字符，长 Markdown/文本可按需完整送入澄清与提示词。
- **清晰的截断反馈**：附件摘要改为「已提取正文 保留 / 原文 字符（已截断）」或「（上下文预算截断）」；附件项 meta 记录 `originalChars` / `retainedChars`，上下文清单继续标注 `[已截断]`。
- **目标模式默认目标文本**：确认边界页选择「目标」时若目标输入框为空，自动填入确认后的最终需求（最多 2000 字符）并可继续编辑；客户端提交、提示词预览与工作队列均使用该兜底文本，store 创建卡片与旧卡片启动也会在 goal 模式缺少 `directiveText` 时回退到最终需求，避免空目标导致降级警告。
- **持久化与提示词贯通**：卡片附件正文/上下文保存上限提升至 120000 字符；澄清提示词与提示词注入处原有的 12000/30000 字符二次截断放宽到统一 120000 字符硬上限；HTTP `processAttachments` 与后台做功课附件解析均应用当前设置的附件大小、单文件字符与上下文预算。

### Compatibility

- DSH 兼容性矩阵（`dsh-compat` run `52462769645`，commit `b30f46b`）：声明范围 `>=0.3.0-rc.3 <0.4.0-0` 内全部已发布版本 `0.3.0-rc.3` / `0.3.0-rc.4` / `0.3.0-rc.5` 通过；npm latest 探测 `0.4.0-rc.1` 通过（尚未纳入 `engines.dsh` 声明范围）。

### Changed

- 文档同步：README / README.en / docs/DETAIL / docs/attachment-drag 更新 45 个配置字段与附件截断说明；测试总数 332 → 338。

## [1.4.11] - 2026-12-28

### Fixed

- **HF 按需分词器映射**：`HF_FAMILY_REPOS` 的 Llama 仓库由 gated 的 `meta-llama/Llama-3.3-70B-Instruct` 改为公开的 `NousResearch/Meta-Llama-3.1-8B-Instruct`；移除 `kimi`（`moonshotai/Kimi-K2-Instruct` 无 `tokenizer.json`，请求 404），Kimi/Moonshot 路由改为按未知模型估算（`o200k_base × 1.0`，带 `prompt_token_approx`）。
- **分词器失败负缓存**：远端 `tokenizer.json` 下载或加载失败后，按模型族记录 10 分钟失败 TTL，期间直接走 approx 估算且不再发起网络请求；精确计数成功后清除该记录。只缓存「family 远端不可用」，不缓存 approx 计数结果。
- **下载超时**：`downloadFile` 单请求超时从 30 秒调整为 90 秒，适配 Mistral/GLM 等 17–20MB 分词器首次下载。

### Changed

- 文档同步：README / README.en / docs/DETAIL 更新 Llama/Mistral/GLM 首次下载体积（约 7–20MB）、Kimi/Moonshot 与未知模型估算说明、10 分钟失败重试策略；测试总数 331 → 332。

## [1.4.10] - 2026-12-28

### Added

- **多模型分词器**：OpenAI 族使用新运行时依赖 `gpt-tokenizer`（MIT，纯 JS）按模型精确计数（`o200k_base` / `cl100k_base`）；DeepSeek-V4.1 使用内置 `tokenizers/deepseek-v4.1/tokenizer.json`（V3 与 Qwen2.5 保留）；Llama、Mistral、GLM、Kimi/Moonshot 等有公开 HF `tokenizer.json` 的族按需下载并缓存到 `$DSH_HOME/makeit/tokenizers/<family>`（下载/加载失败降级估算）；Claude、Gemini 与未知模型改为估算（`o200k_base` 基础计数 × factor）并写 `prompt_token_approx: true`，界面显示 `≈N（估算）`。
- **确认边界页 Token 预估与提示词预览**：新增 `buildInitialPromptText` 共享正文构造、`index.js` 的 `promptPreviewTokens` 与 HTTP `previewPrompt` 动作（按所选/默认会话模型分词器统计，返回 count/approx/preview/truncated）；客户端确认页 400ms 防抖显示「预计提示词 Token」（估算带 ≈、失败或无数字显示 —），可展开「查看将发送的提示词」。
- **卡片列表 token 数**：卡片头部 meta 行在存在上次提示词元数据时显示「提示词 N tokens」（估算为「提示词 ≈N tokens」）。

### Changed

- Token 计数不再因未知模型报错，改为估算并标注 `prompt_token_approx`；`makeit` 工具文本尾行与卡片详情摘要同步显示「≈N（估算）…」；分类/自计数元数据与 JSON 行保留。

## [1.4.9] - 2026-12-28

### Added

- **输入框智能补全（ghost text）**：原始需求输入框停笔 600ms 后续写想法；返工反馈框空框聚焦时按判定理由、未满足/未勾选验收点与完成说明预测一句具体反馈。灰字覆盖层展示，Tab 接受、Esc 取消并冷却当前前缀，绝不自动提交或创建卡片；支持 IME 组合保护、仅光标在末尾且无选区时显示、过期请求丢弃、同一前缀 LRU 缓存 ≤30 条。只用澄清模型，失败/超时静默隐藏不阻塞输入；设置新增 `inputPredictionEnabled`（默认开启，界面与入口组可关闭）。
- **补全 HTTP 动作与纯 Node 模块**：新增 `POST {action:'predictInput', field, text, title?, cardId?, language?, sessionId?}`（返回 `{ok:true, suggestion}`，缺 predictor 也返回空建议且永不 400）；新增 `lib/predict.js` 负责需求续写提示词、返工反馈预测提示词、`sanitizeSuggestion` 与 `predictInput`；`index.js` 的 `predictor` 统一接入。

### Changed

- 设置配置字段 43 → 44（新增 `inputPredictionEnabled`，默认 `true`；`lib/settings.js`、`Config` schema、客户端设置表单与文档同步）。

## [1.4.8] - 2026-12-28

### Added

- **验收点兜底**：建卡时若功课单没有可用验收点（无 `research.dossier.acceptance` 或为空），由辅助模型从需求派生 `requirementAcceptance`（最多 4 条，`source: requirement`，每条 ≤80 字），经 `acceptanceDeriver` 进入 `acceptanceItems`；派生失败、超时或非数组输出自动降级为空且不阻塞建卡。新增 `lib/acceptance.js`（`buildAcceptanceDerivePrompt` / `parseAcceptanceItemsOutput` / `deriveAcceptanceItems`）；`normalizeRequirementAcceptance` 负责 trim、去重、每条 ≤500 字、最多 4 条；`syncAcceptanceItems` 按 research → requirement → rework 顺序去重并保留先出现来源，改需求清空 `requirementAcceptance`，`reopen`/`attachSession` 保留文本并清空勾选与机器结论。`makeit` 工具的 `create` 同样在无功课验收点时调用派生。
- **卡片成品面与运行说明**：卡片展开详情在验收点区块前展示功课单的「成品面」与「怎么跑起来看」两行（各截断 300 字加省略号，复制使用完整原文），每行右侧带复制按钮；成功提示「已复制」，剪贴板不可用或失败提示「复制失败，请手动选择文本复制」且不抛错。验收点来源标签新增「需求」（`source: requirement`）。
- **返工单覆盖已有验收点**：`TaskCardOperations.revise` 在 `reopen` 前快照卡片已有验收点（`text/source/humanChecked/machineVerdict`）传入 `generateReworkBrief`；提示词在原始需求后新增【卡片已有验收点（返工后仍须全部满足）】，按 `[未满足]`（机器判定 unmet 优先）/ `[人工未勾选]` / `[已确认]` 标注，系统规则要求返工单不得丢掉这些条目。

### Changed

- **需求澄清改回多轮问答并升级问题质量**：默认多轮问答（自动轮数 ≤8、每轮 ≤6 题；`clarifyMode` 默认 `thorough`，设置字段总数 42 → 43）→ 问题质量升级：why/impact/选项 detail/推荐理由；答非所问/含糊只追问 1 个确认题；按推荐/都行直接采纳；非推荐选择不被覆盖；`clarifyMode` 提供可选 `light` 快速模式（1 轮 ≤3 题）。新增 `clarifyPolicy` 统一服务端策略；`clarifyRequirement` / `buildClarifyPrompt` 缺省 `mode='thorough'` 保持直接调用兼容；客户端设置表单默认显示 `thorough` 控件，`light` 下隐藏轮数/题数控件。
- 文档同步：README / README.en / docs/DETAIL 更新澄清默认、43 个配置字段与 `clarifyMode`、验收点来源与成品面复制说明、返工单已有验收点快照以及当前测试数 314。

## [1.4.7] - 2026-12-28

### Added

- **验收点逐条勾选**：卡片新增 `acceptanceItems`，自动来自功课单 `research.dossier.acceptance`（`source: research`）与返工单 `reworkBrief.acceptance`（`source: rework`），按文本去重后重排 `a1..aN`、最多 20 条；每条含 `text`、`source`、`machineVerdict`（`""`/`met`/`unmet`/`uncertain`）、`machineEvidence`、`humanChecked`、`humanCheckedAt`；旧卡/缺省读作 `[]`。同文本旧条目的勾选与机器结论在同步时保留，`reopen` 与新会话 `attachSession` 清空勾选及机器结论，改需求清空清单。
- **判定模型逐条结论**：卡片有验收点时 `buildJudgePrompt` 单独输出【验收点清单（必须逐条核对）】（独立 1200 字预算，每条按预算自适应截短、全部条目都会出现在清单中），要求输出 `acceptance:[{id,verdict,evidence}]`，shadow 段落不再重复验收点；`parseJudgeOutput` 归一 `met/unmet/uncertain` 并截断 evidence，`judgeCompletion` 把缺失条目补为 `uncertain`（`模型未给出该验收点结论`），若总评 `complete` 但存在非 `met` 条目则降级 `incomplete` 并在 `reason` 列出未满足条目；`applyAutoCheck` 只回填逐条机器结论，不改 `humanChecked`，人工确认冻结与 `auto_unchecked` 分支不改清单。
- **人工逐条勾选与签收门禁**：卡片详情新增「验收点（checked/total）」区块（逐条 checkbox、来源小标、机器结论徽标、证据文本；已完成/已归档/回收站只读并说明原因）；新增 HTTP `setAcceptance` 动作与 `store.setAcceptanceCheck`（变更时 `revision+1` 并写 `acceptance_checked` / `acceptance_unchecked` 历史，状态未变不写）；`approve` 在存在未勾选验收点时抛错 `还有 N 个验收点未勾选，请先逐条确认`，`unapprove` 保留逐条勾选；无验收点的旧卡保持原单复选框流程。

### Changed

- `listCard` 与客户端摘要新增紧凑字段 `acceptance: { total, checked }`（不含 text/evidence）；`publicCard` 与 `makeit` 工具输出 schema 新增 `acceptanceItems`/`acceptance`。
- 文档与兼容性同步：0.3.0-rc.3 / rc.4 / rc.5 已由 `dsh-compat` 矩阵实测，0.4.0-rc.1 探测通过（`engines.dsh` 仍保持 `>=0.3.0-rc.3 <0.4.0-0`）。

## [1.4.6] - 2026-12-28

### Added

- **Token 计数可见性修复**（1.4.5 之后的修复，随 1.4.6 正式发布）：卡片展开详情即显示本次提示词 Token 摘要（如「本次提示词 Token：766（含计数元数据 800）」），不再需要逐层展开才能发现计数已生效；「最近一次发送给新会话的提示词」正文下方仍附独立可解析 JSON 行。`makeit` 工具的 `create(start=true)` / `start` / `get` 返回文本最后一行也附同一 JSON 元数据行，绝不拼入提示词正文。

### Changed

- **兼容范围收回至实际验证范围**：`engines.dsh` 与 `@deepseek-ai/dsh-llm` / `@deepseek-ai/dsh-tools` 的 `peerDependencies` 由 11 段并集收窄为 `>=0.3.0-rc.3 <0.4.0-0`，与 README/DETAIL 的「0.3.x，仅 0.3.0-rc.3 实测」对齐；1.2.0 声明的 0.1.2–0.4.0 范围（曾写「覆盖 47 个已发布版本」）没有逐版本验证，0.1/0.2 缺少 `sidebarRightTabs`、`configEditor`、`conversation.session.header.utilities` 等能力，不再对外承诺。
- **工程与依赖保护**：新增 `package-lock.json` 锁定依赖；`@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-llm` / `@deepseek-ai/schemastery` 加入 `devDependencies` 供测试与 CI 使用；GitHub Actions 测试与发布流程从 `npm install --omit=peer --no-package-lock` 改为 `npm ci`。
- **文档与事实对齐**：README / docs/DETAIL 配置字段数由 22 更新为 42（补齐设置表），并补充每任务技能、目标/计划模式、附件解析、语音转写、视觉理解、后台做功课队列、系统依赖与测试说明。
- **发布史标注**：CHANGELOG 的 `[1.1.5]` 明确标注未发布到 npm（npm 上不存在该版本，请使用 1.1.6+）。

### Fixed

- **移除发布包中的开发机绝对路径**：`lib/stt.js` 的本地 Whisper 默认 Python/模型、ffmpeg 候选路径不再指向开发机目录，改为设置项或 PATH（`python` / `small` / `ffmpeg`）；`lib/attachments.js` 的 DOCX 纯 Node 兜底不再引用 `C:/Users/...` 本机 `fflate`，改为基于 `node:zlib` 的内置 ZIP/XML 解析，无 Python 时也能抽取 `word/document.xml`。
- **补充 1.1.1 修复的行为测试**：通过真实 `apply()` + `/makeit/api` 验证「陈旧默认启动项未改动时保存设置返回 200」「改动为无效默认值仍被拒绝」，以及「start 预校验会话模型失败时 `startError` 返回且不创建/关联会话」。

## [1.4.5] - 2026-12-26

### Added

- **提示词 Token 计数元数据**：开始任务与返工生成最终提示词后，返回并随卡片保存独立的 `promptTokenMetadata` / `lastPromptTokenMetadata`，在卡片详情正文下方展示一行可解析 JSON；元数据不进入发送给模型的提示词正文。新增 `lib/token-count.js`，按实际会话模型路由选择 DeepSeek / Qwen 离线 tokenizer；支持空输入、超长与多语言文本；分词失败时降级并在元数据中附原因。`prompt_with_metadata_token_count` 严格按一次性自指口径计算；`model_usage` 在单次生成流程内累加所有模型调用的 `prompt_tokens` / `completion_tokens` / `total_tokens`，缺失时附 `model_usage_error`。`lib/llm.js` 的辅助模型调用现在通过 `onUsage` 上报真实 usage。

## [1.4.0] - 2026-12-25

### Added

- **本机技能评分与推荐（最终提示词阶段）**：读取本机技能 `SKILL.md` 的 frontmatter 与正文做本地 BM25 检索（中文二元组 + 英文词 + 中英同义扩展），再由当前对话模型为相关候选生成理由并重排；本地检索分主导排序（本地 75% + 模型 25%，模型分最多比本地高 15，模型理由明确说“不负责/不支持/不一致”时封顶 45）。全部本机技能保留展示：已安装照常标记，不兼容与高风险只靠后并写明原因。新增设置 `skillRecommendationCount`（1–50，默认 8）控制默认展示数量；确认页支持换一批、搜索、筛选（全部/推荐优先/需注意/已勾选）、查看详情（按需读取正文）与展开全部。勾选的技能与推荐快照写入最终提示词与返工提示词；模型重排失败时降级为本地评分并给出可理解提示。安装流程不自行实现。
- **澄清问题可删除**：每个问题右侧新增「删除问题」按钮；删除只影响当前轮并清除该题已选/补充答案，其余问题答案保留，被删问题不进入本轮提交历史。删光问题后显示空态提示，底部按钮变为「直接生成需求」，点击可继续生成最终需求。

### Changed

- `publish` 工作流兼容 npm staged 异步上架窗口内的重复触发：遇到 409 时轮询确认版本已在 registry 可见，避免误报失败。

## [1.3.0] - 2026-12-25

### Added

- 新增语音转文字适配层（优先宿主 `speechToText`，支持切换本地 `faster-whisper` 与外部命令引擎），提供录音与音频文件入口，转写文本确认前可编辑、确认后才进入需求。
- 新增统一附件解析入口（PNG/JPEG/WebP/GIF、TXT/MD/Markdown、PDF、DOCX、ZIP）：图片视觉理解、文档正文抽取、ZIP 防路径穿越安全解压与嵌套层级限制、扫描件与损坏文件明确提示、结构化清单与上下文预算截断。
- 新增后台多需求并发做功课队列（默认同时 3 个、超出排队、上限可配置），状态持久化到 `work-jobs.json`，页面关闭/刷新后继续运行并可恢复。
- 联网做功课支持多轮补充检索与来源交叉验证预算、超时收敛与失败降级。
- 澄清问题选项支持多选并与自定义补充同时保留，按问题 ID 完整归属整合。
- 修复 `makeit` 工具 `PUBLIC_CARD_SCHEMA` 漏声明 `skills`/`directiveMode` 等字段导致返回校验失败的问题。
- **自动选择澄清轮数**：设置新增 `clarifyAutoRounds`（默认开启），模型根据需求复杂度返回建议轮数 `suggestedMaxRounds`，安全上限 8 轮；不再在第 3 轮强制出结果，问题与历史重复时自动收敛。手动模式仍按「最多澄清轮数」执行（上限放宽到 15）。澄清面板显示「第 N 轮（轮数自动决定）」。
- **技能推荐评分与理由**：把每个技能的描述交给模型，输出最多 15 个带 `score`（0–100）、`tag` 和中文用途理由的结构化推荐；确认页会用整合后的完整需求重新评分并自动勾选 ≥80 分的技能，全部候选可展开查看/搜索（不再截断为 7/8 个），并补扫工作区 `.dsh/skills` 项目技能。
- **中英文界面切换**：设置 →「界面与入口」新增「插件界面语言」（跟随系统 / 中文 / English），保存后整个面板即时切换并持久化 `uiLanguage`；后端提示词、澄清问题与失败原因同步按所选语言输出。

### Changed

- **每轮澄清问题数默认 6（上限 12）**：提示词要求围绕目标、平台、范围与不做、数据权限、交付形态、验收、异常七个边界维度在同一轮主动对齐，不再自我设限为 3 个。
- 设置表单的布尔项统一遍历 `SETTING_BOOLEAN_KEYS` 往返映射，修复 `clarifyAutoRounds` 等开关显示 false、保存丢值的问题。
- `package.json` 的 `files` 加入 `scripts/`（语音与附件辅助脚本）。
- `publish` 工作流的 `workflow_dispatch` 手动补发改为支持 `tag` 输入或按 `package.json` 版本推导，并校验该 tag 在仓库中真实存在；修复手动触发时把分支名 `main` 当版本号校验必然失败的问题。

### Fixed

- **生成式检索偶发失败**：`trae` 模型通道对 `sessionId = null` 的辅助调用会挂起到 30 秒超时取消；未传会话 ID 时自动通过会话查询借用真实会话 ID 路由，实测模型调用从 30 秒取消变为 6–10 秒完成。
- 检索式生成最多重试 3 次（解析容错、紧凑重试提示），全部失败时用关键词兜底继续 `web.search`；功课单整理失败重试一次并保留已搜到的来源，错误提示带出底层原因。
- 新增 JSON 容错（`repairJsonText` / `extractJsonObject` / `extractJsonFlexible`），修复模型输出中字符串内裸换行、未转义引号、尾逗号等导致解析失败的问题；澄清解析失败自动重试一次，不再静默降级成「直接出结果」。

## [1.2.0] - 2026-12-24

### Added

- **任务可指定技能**：新建与编辑卡片时可勾选要优先参考的技能，确认页提供搜索与推荐高亮（最多推荐 5 个）。技能目录由插件只读扫描 `~/.dsh/skills`、`~/.agents/skills` 与 `dsh-next-home/skills`（实测 300 个），因为确认页发生在会话创建之前、拿不到 agent，无法用宿主 `skills` 服务。选中的技能会写进提示词的「本次执行优先参考的技能」段落，执行会话据此加载。
- **目标 / 计划模式**：卡片可指定 `directiveMode`（none / goal / plan）。goal 走 `goals.create`，plan 先试 `planMode.set`，插件作用域看不到该服务时自动退回 `/plan` 指令通道。模式设置失败只记 `directiveStatus: failed` 并在提示词里以文字交代，不影响任务本身执行。
- **回收站多选批量删除**：回收站视图顶部新增批量操作条（已选 N 张 / 全选本页 / 删除所选），卡片勾选框在该视图改为多选语义，二次确认后一次删完。逐张复用现有 purge 接口，因此「会话被其他卡片引用时跳过」的保护逻辑与单张删除完全一致；单张失败不中断整批，最后汇总成功数、失败数与关联会话数。

### Changed

- **兼容范围曾声明下探到 `0.1.2-alpha.2`**：`engines.dsh` 与 `peerDependencies` 曾由 `^0.3.0-rc.3` 放宽为 11 段并集，但未逐版本验证（0.1/0.2 缺少 `sidebarRightTabs`、`configEditor`、`conversation.session.header.utilities` 等能力）；1.4.6 已收回为 `>=0.3.0-rc.3 <0.4.0-0`，仅 DSH NEXT 0.3.0-rc.3 实测。
- 卡片新增 `skills`、`directiveMode`、`directiveText`、`directiveStatus` 字段，列表与详情投影同步带上。

### Fixed

- **过期锁回滚会覆盖第三方的活跃锁**：回滚原先用 `rename`，目标已存在时是静默替换，第三个进程若恰在此窗口建立活跃锁会被覆盖成过期内容，双方同时认为持锁、互斥失效，可导致并发写 `cards.json` 丢数据。改为 `link`（目标存在时返回 EEXIST，正好放弃回滚）。
- **写租约守卫从未真正参与决策**：`assertNoActiveWriter` 的返回值在调用点被丢弃，且无法归类的错误直接 `return false` 放行，守卫实际从未拦过任何东西。改为 `free` / `unavailable` 三态并让调用点消费；无法归类的错误改为抛错拒绝删除。
- **技能与执行模式在列表和详情接口读不回**：`publicCard` 与 `listCard` 漏了新增字段，导致编辑卡片时表单显示为空。
- **plan 模式在插件作用域不可用**：`planMode` 服务在插件作用域看不到，退回 `/plan` 指令通道兜底。
- 示例胶囊去掉在小圆角上收成弧形的粗左边框。

## [1.1.6] - 2026-12-24

### Added

- **悬浮进度卡可开关**：新增设置项 `floatCardEnabled`（默认开启），位于「界面与入口」组，关闭后对话页右上角不再显示悬浮进度卡，任务仍可在完整面板与右侧栏查看。保存后立即生效——直接卸载/重新挂载槽位，不需要重载插件。浮层头部另加「隐藏」按钮，点一下就把该项置为关闭并让浮层立刻消失，随时可回设置重新打开。

### Changed

- **浮层重构为更安静的层次**：收起态改为单行胶囊（状态点 + 标题 + 完成计数 + 徽章 + 箭头），底部用一条 2px 通栏进度线替代原来的小进度条；有待确认时徽章用品牌淡底突出。浮层内减少一层盒子：总览保留为底色块，卡片块改为 1px 顶部分隔线 + 按状态着色的左侧竖条，「需要你处理」改成带右箭头的实心提示条，多卡列表每行用分隔线代替逐个圆角边框、选中行左侧加品牌竖条。字号统一提升（浮层内最小 11px，标题 13px），已完成卡的「完成方式」与「完成时间」合并成一行，返工单问题数改成小徽章。浮层头部改为滚动时固定在顶部。
- **README / docs/DETAIL.md 同步**：浮层段落补充新的收起态结构与开关说明，配置字段数由 21 改为 22。

### Fixed

- **长需求在浮层里重复显示**：自动标题超过 36 字会带尾部省略号，导致 `requirement.startsWith(title)` 永不成立，标题与需求各显示一遍。改为先剥掉标题末尾的 `…` 再比前缀。
- **进行中卡的会话阶段显示两次**：卡片里既有一行「进行中 · 运行中」，会话行后缀又带一次「运行中」；现在阶段只在会话行出现一次。

## [1.1.5] - 2026-12-24

> 未发布到 npm（npm 上不存在 `dsh-makeit@1.1.5`，安装请使用 1.1.6 或更高版本；本版本条目仅保留历史记录）。

### Changed

- **对话区悬浮进度卡补全信息**：浮层改为“看一眼就知道要不要我动手、凭什么动手”。待确认卡直接显示完成说明、判定依据、判定模型与来源（Agent 自报 / 自动判定），并提供「确认完成」与「看详情」；待返工卡显示最近反馈与返工单问题数，提供「去返工」；进行中/待开工卡显示会话运行状态或「还没开始 + 去开始」；已完成卡显示完成说明、完成方式（人工覆写 / Agent 验收 + 你已确认 / 模型验收 + 你已确认）与完成时间。卡片头部新增优先级、截止日期（含已逾期）与更新时间的元信息行；需求与标题重复时不再重复渲染。总览改为四类计数（进行中 / 待确认 / 待返工 / 已完成），有待办时出现「需要你处理」快捷行，点击直接选中第一张待确认卡。触发按钮徽章按待确认 > 待返工 > 当前卡状态取最高优先级。多卡列表新增「只看需要我处理的」过滤与每行更新时间/截止/高优先级/当前会话元信息，超过 24 张时给出入口。空态与加载失败分别提供「新建想法」与「重试」。默认选中顺序改为 上次选中 → 当前会话关联卡 → 第一张待确认 → 第一张待返工 → 第一张进行中。浮层只读列表投影字段，不额外请求详情。
- **浮层跳转定位到具体卡片**：浮层里的「看详情 / 去返工 / 去开始」不再只是打开完整面板，而是同时把面板切到「全部」筛选、清空搜索，并展开目标卡片。
- **列表投影补充完成时间**：卡片列表摘要与公开投影新增 `completedAt`（数值或 `null`），浮层显示完成时间时不需要额外请求详情；数据文件结构未变。
- **新建表单标题占位符换成跨行场景**：中文示例改为「例如：给爸妈做一个记账小网页」，英文同步。
- **会话选项折叠区不再重复声明 `aria-expanded`**：移除 `<details>` 上的那份，只保留 `<summary>` 上随状态同步的一份。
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
