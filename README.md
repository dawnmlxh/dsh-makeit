# 做出来（MakeIt）

**把想法做成看得见的成品 —— DeepSeek Harness 插件**

简体中文 | [English](README.en.md) · [详细说明](docs/DETAIL.md) · [更新日志](CHANGELOG.md)

**当前版本** 1.4.15

> 想法 → 需求澄清 → 联网做功课 → 跨会话执行 → 模型/Agent 验收 → 人工签收 → 一次性返工

`dsh-makeit` 把每件事做成一张本地任务卡：创建前澄清需求并按需联网做功课，执行时关联 DSH 会话，回合结束后由完成判定模型按需求与执行轨迹验收，最终由人工签收。人工签署后完成状态冻结；不满意可发起一次性返工。

## 快速安装

已发布到 [npm](https://www.npmjs.com/package/dsh-makeit)：

```sh
dsh plugin --profile web add dsh-makeit
```

DSH Desktop 在 **Plugins → Add plugin** 搜索 `dsh-makeit`，或使用 `--profile desktop`。源码安装与完整依赖说明见下文及 [docs/DETAIL.md](docs/DETAIL.md)。

## 功能概览

- **任务卡**：本地持久化原始需求、澄清结果、关联会话、优先级、截止日期、完成说明、历史与回收站；支持搜索、筛选、排序、归档、恢复与永久删除。
- **大卡拆成分步子卡（to-tickets）**：卡片详情「拆成几步」调用 `splitPlan`（当前会话模型生成 2–5 条候选步骤，含标题、交付、验收），弹窗内可改标题、删除、上下移动，确认后由 `splitAccept` 一次保存整组子卡，重复提交同一方案会复用原组（`parentId` + `stepIndex`、`clarified:true`，标题为「父卡标题 · 第 k 步：…」，需求附「【分步：第 k/N 步】…只做本步，不要做后面的步骤」）。父卡有子卡后不能再开始或返工（`这张卡已经拆成 N 步，请从子卡按顺序做`）；子卡开始或返工前会逐层检查父链，各层的前序步骤均须通过人工终审（前序未完成报 `第 N 步还没完成（标题），先把前一步做完再开始这一步。`，已归档/删除的兄弟不影响）。父卡详情展示子卡清单（第 k 步 · 标题 · 未开始/等第 N 步/待确认/已完成，点击跳转展开）；未解锁子卡与已拆父卡的开始/返工按钮禁用并显示原因。旧卡 `parentId` 默认 `''`、`stepIndex` 默认 `0`，通过 `normalizeCard`/`publicCard`/`listCard`/`PUBLIC_CARD_SCHEMA` 兼容读取。
- **快速开始**：空首屏显示三步引导与「所有卡片与数据都保存在本机」，空首屏和输入区提供 8 个想法模板胶囊（个人记账、每周课程表、一页简历、家庭菜谱、CSV 小看板、纪念日倒计时、待办清单、批量改文件名），点击填入标题与需求并聚焦需求框，不自动提交。
- **设置常用/高级折叠**：设置表单默认只显示常用项（界面与入口、澄清开关/模式、自动判断、澄清与判定模型等），顶部「显示高级设置」展开澄清轮数/题数、做功课细节、并发队列、语音与附件、视觉、默认启动项、超时、数据文件等高级字段；状态不持久化，配置字段仍为 45 个。「自动感知与刷新」组提供「检测本机能力」按钮，点击后通过 `environmentCheck` 动作检测 Python 文档解析（python-docx/pymupdf）、ffmpeg、本地 faster-whisper 与视觉接口并显示 4 行 ✓/✗ 与说明。
- **需求澄清与联网做功课**：默认多轮澄清（可切换快速模式、单题按推荐、多选 + 自定义补充、删除问题）；提示词按前置依赖排序问题、选择题以「是」即采纳推荐的方式提问，并规定能用最小试验定下来的选择（选库、配色、布局细节、实现方式）不问用户、留给执行会话自己试并推荐，只问产品、偏好或验收取舍；输出 `intent`（目标/问题/交付物/明确不做）与 `assumptions`，确认边界页展示「我理解的是」卡片，`notDoing` 写入卡片与最终提示词，确认创建时写入澄清统计 `clarifyStats`（`{rounds, questions}`：澄清轮数与总题数）；澄清问卷与确认边界面板提供「换个说法」按钮：调用 `reframe` 动作（带当前需求、已有功课单摘要与当前会话 ID），展示候选说法、行话（含白话释义/可提要求/真实来源外链）、邻域类比（借用点与失效点）、盲区与重写描述，并可「采用这段描述」填回需求输入框继续编辑；按需联网检索并整理带来源的功课单（验收点只写用户可见的外部行为；优先引用官方文档、官方仓库源码、原始论文/规范等一手来源；新增 `expertExtras` 专家加分项：非验收、最多 4 条、每条 ≤160 字，进入最终提示词的「专家加分项（非验收，量力而行）」小节与卡片展示），搜索/模型不可用时降级不阻塞建卡。
- **功课单的「换个说法」四组字段**：`framings`（候选用法：需求可能指不止一种问题时，列候选说法、各自指什么问题、怎么区分）、`terms`（行家术语：一句白话释义 + 对应需求哪句话 + 学会后能提什么要求，来源可核实）、`analogies`（邻近领域类比：能借什么、比喻到哪不成立）、`blindSpots`（你可能没想到的点：数据存哪、隐私、离线、导出、多端、刷新后还在不在等）；只有「换个说法会改变最终做出什么」的内容才收，来源确认不了就不写 `sourceUrl`。澄清提问、最终提示词与卡片「做功课」展示都会用上它们，提问与提示词仍以大白话为主（术语可括号标注）。
- **执行与返工**：支持新会话或子智能体、工作区、权限与模型选择；初始提示词要求先做一条从头到尾能跑通、能演示的最小链路，再往上加（不要先铺架子/模块最后才组装），能用小实验定下来的选择自己先试并按结果选更好的（纯偏好遵循已确认边界）；可自动检查的验收点先写会失败的检查（红）→ 最小实现让它通过（绿）→ 完整复跑相关检查并写入验证记录，无法自动检查的验收点（文档/设计/图片等）写可照着执行的核对步骤并记录实际结果；自动感知会话回合并完成判定；模型/Agent 验收 + 人工签收双签；支持人工覆写、取消确认、一次性返工单与跨进程锁；返工提示词要求先复现问题再修复，并在完成说明里附复跑结果；返工单每条问题带固定 8 类 `category`（需求理解错 / 没验证或没说清怎么验 / 返工没修全 / 界面或体验 / 范围跑偏 / 数据没存住 / 性能 / 其他），卡片累计 `reworkCategoryCounts`；面板顶部「复盘」行显示一次通过率、平均返工次数与计数 ≥2 的常见返工类别 Top 3；存在 `clarifyStats.rounds > 0` 的未归档未删除卡片时追加「澄清 平均 {avgRounds} 轮 / 每轮 {avgQ} 题」（平均轮数按这些卡计数、平均每轮题数=questions 之和/rounds 之和，均四舍五入 1 位小数），无此类卡片不显示。
- **本地自进化（复盘 → 提案 → 规则）**：头部「复盘与改进」弹窗读取复盘类别（累计 ≥2 次），按需调用澄清模型生成改进提案，用户可采纳或忽略；规则保存在 `$DSH_HOME/makeit/evolution/`（未设置 `DSH_HOME` 时为 `~/.dsh/makeit/evolution/`）的 `rules.json` / `proposals.json`，不新增设置字段、不改插件源码或提示词模板。采纳后的 `acceptance` 硬规则自动给新建与返工卡片追加 `source:'rule'` 验收点（去重、≤20 条、每次追加 `hits+1`，停用跳过）；`prompt` 软规则按 `promptTargets` 在 `clarify` / `research` / `judge` / `rework` 提示词末尾注入「【项目规则（用户确认，来自复盘，必须遵守）】」（无规则时输出逐字不变）。每张卡在人工终审通过（`approve`）以及提交返工（`revise`/`reject`）后会经当前会话模型生成轻量 `retroNote`（`{at, items:[{area, text}]}`，`area` 为 `navigation` 导航 / `checks` 自动检查 / `standards` 编码标准 / `info` 信息获取，最多 6 条、每条 ≤120 字，只沉淀环境/提示词/流程改进，生成失败不阻塞主流程）；弹窗新增「最近回顾」区展示最近 ≤10 张卡的回顾（卡标题 + 类别 + 文字）。HTTP 提供 `evolutionState` / `evolutionGenerateProposals` / `evolutionAcceptProposal` / `evolutionDismissProposal` / `evolutionUpdateRule` / `evolutionDeleteRule` 六个动作，打开弹窗只读取状态、不自动生成，规则可启停/删除。
- **输入增强**：支持图片/PDF/DOCX/ZIP/TXT 等附件拖入解析、录音或音频文件转写（宿主 STT / faster-whisper / 外部命令）、视觉理解、后台并发做功课队列，以及输入框灰字智能补全。
- **技能与执行模式**：从本机技能目录检索并推荐技能，随提示词下发；可指定 `none` / `goal` / `plan` 执行模式。
- **Token 计数与预览**：按所选模型用 OpenAI 精确分词（`gpt-tokenizer`）、内置 DeepSeek/Qwen 分词器，或按需下载 Llama/Mistral/GLM 分词器；其余模型估算并标注 `≈`。确认页可预览预计 Token 与将发送的提示词。
- **Agent 工具与多种入口**：提供 `makeit` 工具（`list` / `get` / `create` / `start` / `evidence` / `complete` / `reject`）；支持侧边栏、DSH 设置页、原生右侧栏小卡片与对话页悬浮进度卡；界面支持中/英文。

## 安装

MakeIt 1.4.15 支持 DSH `0.2.0-rc.2`、`0.2.1-rc.5`、`0.2.2-rc.5`、`>=0.3.0-rc.3 <0.4.0-0` 和 `0.4.0-rc.2`。推荐使用 Node.js 24 的最新维护版。

仓库主分支还支持 DSH `0.4.0-rc.1`。使用该版本的 Desktop 用户可从源码目录加载插件。npm 上的 `dsh-makeit@1.4.15` 缺少这项声明，Desktop 会跳过加载。

### 从 npm 安装（推荐）

```sh
dsh plugin --profile web add dsh-makeit
```

- DSH Desktop：在应用内 **Plugins → Add plugin** 搜索 `dsh-makeit`，或运行 `dsh plugin --profile desktop add dsh-makeit`。
- 发布不足 24 小时的版本 pnpm 不会自动选中，可写明确版本号：`dsh plugin --profile web add dsh-makeit@<版本>`。
- 确认插件列表中 `dsh-makeit` 已启用，然后刷新页面；侧栏出现「做出来」图标即加载成功。

### 从源码安装

1. 克隆本仓库到本机任意目录（路径建议不含空格）。
2. 在 DSH Desktop 打开 **Plugins → Add plugin** 选择该目录，或在 Agent 会话中调用插件管理器的 `install_bundle` 指向该目录绝对路径。
3. 确认插件列表中 `dsh-makeit` 已启用，然后刷新页面。
4. 源码链接方式更新文件后，需要在插件管理器重新启用该 bundle 或重启宿主；设置通过 `configEditor` 保存，无需重启。

## 使用

1. **新建任务**：填写标题（可选）与原始需求，按需回答澄清问题，在「确认需求边界」修改最终需求并创建。可勾选创建后立即开新会话。
2. **感知已有会话**：在「感知现有会话」中分页搜索未关联会话，点击「纳入感知」；运行中的会话会在回合结束后自动判断。
3. **验收与返工**：模型/Agent 验收通过后卡片进入「待确认」，由人工勾选完成（模型未验收时需确认人工覆写）；不满意时填写反馈发起返工，或取消完成不返工。归档与回收站卡片按界面提示确认。
4. **Agent 验收**：在会话中调用 `makeit` 工具：

   ```json
   { "action": "evidence", "id": "<card-id>", "itemId": "a1", "evidence": "<命令输出摘要/截图路径/页面现象>" }
   { "action": "complete", "id": "<card-id>", "summary": "<完成了什么、如何验证；附验证记录>" }
   ```

   完成前对每条验收点调用 `evidence` 挂上可核对证据；不通过时调用 `reject` 并填写 `feedback`。`complete` 只记录机器验收，最终完成仍须人工签收。判定逐条核对证据：没有证据、只有口头声明或证据不匹配时判 `uncertain`（不能 `met`），确定不满足才 `unmet`；初始与返工提示词都要求逐条挂证据并在 `summary` 附验证/复跑记录。

数据默认保存在 `$DSH_HOME/makeit/cards.json`（未设置 `DSH_HOME` 时为 `~/.dsh/makeit/cards.json`）；后台做功课队列在同目录 `work-jobs.json`；自进化规则与提案在同目录 `evolution/rules.json` 与 `evolution/proposals.json`（锁文件 `evolution/evolution.lock`）。任务内容、规则、提案与凭据请勿提交到 Git。

## 设置

在面板右上角「设置」中调整以下分组（共 45 个配置字段，完整默认值、范围与校验规则见 [docs/DETAIL.md](docs/DETAIL.md)）：

- **界面与入口**：入口位置（`both` / `sidebar` / `settings`）、界面语言、悬浮进度卡、输入框智能补全
- **需求澄清与技能推荐**：澄清开关/模式/轮数/题数、技能推荐数量
- **辅助模型与视觉理解**：独立的澄清模型与完成判定模型（默认跟随当前会话模型，取不到时回退 DSH 默认模型）、视觉接口
- **新会话默认值**：Agent 预设、权限预设、工作区
- **自动感知、联网做功课、后台队列、语音与附件**：回合判定、搜索提供方与预算、并发上限、STT/附件参数；附件单文件正文上限 `attachmentMaxSingleChars`（默认 20000，范围 6000–100000）与总预算 `attachmentContextChars` 可分别调整
- **任务与数据**：数据文件路径、模型超时、轮询间隔、分页大小等

设置保存后立即生效并持久化到当前 DSH profile；模型下拉依赖模型目录按需加载，未就绪时仅模型下拉禁用。辅助模型（需求澄清、完成判定、技能重排、功课整理、输入预测、附件视觉、自进化提案等）默认改为**跟随当前会话模型**：客户端在请求中携带当前会话 `sessionId`，服务端从宿主 live Agent 的 `agent.model.current()`、`sessionProjections` 的 `modelSelection` 投影、`sessionController.resolveAgent()` 或 `sessionQuery` 会话事件读取当前会话的 provider/model。回退链为「显式设置模型 → 当前会话模型 → 宿主默认模型（用 `llm.listProviders()` 校验并兼容 `dsh-opencode-go` / `opencode-go` 别名）→ 模型目录兜底 → 可操作中文提示」；全部不可用时提示「当前会话模型和默认模型均不可用，请到设置里选择需求澄清模型」（或判定模型），不再透出底层 403/adapter 报错。设置页两个辅助模型下拉默认选项显示「跟随当前会话模型（当前：…）」；手选具体模型仍优先，新会话启动模型选择仍跟随 DSH 默认模型。

## 环境与兼容性

- 以当前插件包的 `engines.dsh` 和两个 DSH peer 范围为准。[兼容性报告](https://github.com/dawnmlxh/dsh-makeit/actions/workflows/dsh-compat.yml) 区分原声明范围与临时探测包。探测通过不自动扩大范围。参阅[矩阵说明与手动回测](https://github.com/dawnmlxh/dsh-makeit/blob/main/.github/DSH-COMPAT.md)。
- npm 运行时依赖：`@huggingface/tokenizers`、`gpt-tokenizer`；宿主包 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery` 由 `peerDependencies` 声明。
- 可选系统依赖：Python 3 + `python-docx` / `pymupdf`（PDF、DOCX 附件解析；DOCX 另有纯 Node 兜底）、`ffmpeg`（非标准 WAV 转码）、`faster-whisper`（本地语音转写）、OpenAI 兼容视觉接口或本机 Ollama（默认 `http://127.0.0.1:11434/v1`、`qwen3.5:4b`）。缺少对应依赖时仅禁用相应功能并给出原因。
- 更多行为边界、并发与安全约束见 [docs/DETAIL.md](docs/DETAIL.md)。

## 开发与测试

```sh
npm install                                 # 或 npm ci
python -m pip install python-docx pymupdf   # 生成附件测试样本
node --test                                 # 运行全部测试（当前 460 条）
```

提示词条款 no-prose 审计见 [docs/prompt-audit-1.4.14.md](docs/prompt-audit-1.4.14.md)：逐条列出 4 个提示词模块与【执行要求】的现有测试/校验执行者，删除 1 条重复无主条款并新增 5 条钉住测试。

- 测试不连接真实 DSH profile，也不需要模型 API Key。
- CI 使用 Node 24 与 Python 3.12，覆盖依赖安装、测试与发布流程。
- 改动请保证 `node --test` 通过；详细架构与行为契约见 [docs/DETAIL.md](docs/DETAIL.md) 与 [docs/DESIGN.md](docs/DESIGN.md)。

## 贡献

欢迎通过 Issue 反馈问题或提交 Pull Request。提交前请确认改动可正常加载运行并跑通 `node --test`；不要提交 `cards.json`、真实会话内容或任何凭据。

## 致谢

输入框智能补全的交互契约参考 [r13v/use-prediction](https://github.com/r13v/use-prediction)（MIT）；OpenAI 族精确 Token 计数使用 [gpt-tokenizer](https://github.com/niieani/gpt-tokenizer)（MIT）。

## 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 许可证

[MITNC-1.0](LICENSE)（MIT + No Claude）© 2026 dawnmlxh

本仓库当前采用 MITNC-1.0（source-available，非 OSI 开源）；此前已发布的 MIT 版本仍按 MIT 许可证分发。
