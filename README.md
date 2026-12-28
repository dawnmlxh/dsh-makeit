# 做出来（MakeIt）

**把想法做成看得见的成品 —— DeepSeek Harness 插件**

简体中文 | [English](README.en.md) · [详细说明](docs/DETAIL.md) · [更新日志](CHANGELOG.md)

**当前版本**：1.4.10（详见 [CHANGELOG](CHANGELOG.md)）

**做出来（dsh-makeit）** 把「探索一个东西」的过程变成一条能收尾的工作流：

> 想法 → 需求澄清 → 联网做功课 → 跨会话执行 → 模型/Agent 验收 → 人工签收 → 不满意一次性返工

每个想法是一张本地持久化的任务卡。创建前，插件用所选**澄清模型**（或跟随 DSH 默认模型）把需求边界问清，并按需联网做功课；创建后开新会话执行，关联会话回合结束时由独立的**完成判定模型**按「需求 + 用户消息 + 执行轨迹」自动判断完成度；模型/Agent 验收通过后进入「待确认」，由你勾选签收（模型 + 人双签）。人工签署后完成状态冻结，不会被后续模型判断静默撤销；模型尚未验收时你也能勾选，但须在卡片内再次确认，记为人工覆写并留痕。不满意时一次列清全部问题，插件整理返工单、取消确认、重新生成提示词并开启返工新会话。

面板提供进度总览与状态分布（含「待确认」筛选与计数）、搜索/筛选/排序、编辑、优先级/截止日期、归档/恢复、回收站（恢复或永久删除）与每张卡片的操作历史；入口可放在侧边栏、DSH 设置页或两处同时显示，也可以从原生右侧栏的小卡片进入。写入与按卡操作带跨进程文件锁，多个 store 实例共享同一数据文件时不会丢写或并发启动同一卡片；面板右上角「设置」中的位置、模型等参数修改即时生效并持久化。

**快速安装（已发布到 npm）**

```sh
dsh plugin --profile web add dsh-makeit
```

Desktop 在 **Plugins → Add plugin** 搜索 `dsh-makeit`；源码安装与更多说明见[安装](#安装)。

## 功能

- **任务卡片**：记录标题、原始需求、澄清后需求、完成说明、最近反馈、关联会话、优先级、截止日期与归档状态，数据跨会话保存在本地。卡片支持搜索（标题、需求、完成说明、反馈、ID）、状态筛选（全部 / 进行中 / 待确认 / 待返工 / 已完成 / 已归档 / 回收站）、排序（最近更新 / 最新创建 / 截止日期 / 标题）、编辑标题与需求、归档/恢复、移入回收站/从回收站恢复/二次确认永久删除，以及展开查看任务历史。
- **每任务技能与目标/计划模式**：新建与编辑卡片时可从本机技能目录（`~/.dsh/skills`、`~/.agents/skills`、`dsh-next-home/skills` 与工作区 `.dsh/skills`）勾选优先参考的技能；确认页提供本地 BM25 检索 + 当前对话模型重排推荐（`skillRecommendationCount` 默认 8）、搜索、全部/推荐/需注意/已勾选筛选与按需详情，安装流程不自行实现。卡片可指定 `directiveMode`（`none` / `goal` / `plan`）：goal 走宿主 `goals.create`，plan 走 `planMode.set`，作用域不可用时退回 `/plan` 指令通道并在 `directiveStatus` 记失败原因，不影响任务执行。选中技能与执行模式写入提示词并随卡片持久化。
- **附件解析与拖入**：输入区支持从系统文件管理器拖入 PNG/JPEG/WebP/GIF、TXT/MD/常见文本、PDF、DOCX、ZIP；按内容去重、超限/不支持/读取失败逐项提示。图片优先交给支持视觉输入的澄清模型或视觉接口；PDF/DOCX/ZIP 通过 Python 3 与 `python-docx`、`pymupdf`（ZIP 用标准库 `zipfile`）解析，DOCX 在无 Python 时由内置纯 Node ZIP/XML 解析兜底；ZIP 防路径穿越/符号链接/加密/损坏/嵌套层级与解压总量限制，扫描件 PDF 明确提示不做 OCR，上下文按字符预算截断。
- **语音转写**：需求输入区支持录音与选择音频文件转写；默认优先宿主 `speechToText`，可切换本地 `faster-whisper`（需 Python 与 `faster-whisper`）或外部命令引擎（`sttCommand`，`{input}` 替换为音频路径）；非标准 WAV 由 `ffmpeg` 转码为 16kHz 单声道 PCM16（已是标准 WAV 时直接规范头部，不强依赖 ffmpeg）。转写文本先进入可编辑确认框，确认后才追加到需求。
- **视觉理解与本地视觉模型**：图片附件先用所选澄清模型的多模态能力；不支持或不可用时调用 OpenAI 兼容视觉接口（`visionBaseUrl` 默认 `http://127.0.0.1:11434/v1`，`visionModel` 默认 `qwen3.5:4b`，`visionApiKey` 默认 `ollama`，可对接本机 Ollama 或云端兼容接口）。
- **后台并发做功课队列**：建卡前可把点子、附件与已确认转写投入后台队列（`maxConcurrentJobs` 默认 3，范围 1–12，超出排队），状态持久化到与数据文件同目录的 `work-jobs.json`；页面刷新或关闭后继续运行并可恢复，支持逐项查看进度、多选澄清、确认建卡、取消与重试。
- **进度总览**：面板顶部显示未归档任务的总进度条（已完成 / 总数与百分比，保留 ARIA progressbar 语义）以及「进行中 · 待确认 · 待返工 · 已完成」数量与同名筛选计数；归档卡片不计入总进度，可在「已归档」筛选里查看或恢复。
- **输入框智能补全（ghost text）**：原始需求输入框停笔 600ms 后续写想法；返工反馈框空框聚焦时按判定理由、未满足/未勾选验收点与完成说明预测一句具体反馈。灰字覆盖层显示，Tab 接受、Esc 取消并冷却当前前缀，绝不自动提交或创建卡片；支持 IME 组合保护、仅光标在末尾且无选区时显示、过期请求丢弃与同一前缀 LRU 缓存（≤30 条）。默认开启（`inputPredictionEnabled`），只使用澄清模型；关闭后不发送任何预测请求，失败/超时静默隐藏不阻塞输入。
- **创建前需求澄清**：默认「多轮问答」（`clarifyMode` 默认 `thorough`）：`clarifyAutoRounds` 默认开启，由模型按需求复杂度自动决定澄清轮数（安全上限 8 轮，不按固定第 3 轮强停），每轮最多 `clarifyMaxQuestions` 个问题（1–12 可配，默认 6；`clarifyMaxRounds` 在关闭自动轮数时控制手动上限 1–15，默认 3）；只问「不回答就会做错或返工」且需求/功课回答不了、会改变成品面或验收的取舍，按影响从高到低排序，没有关键问题就 `clear=true` 收敛。每题带 `why`/`impact`、2–4 个互斥选项（可带 `detail`）、显式推荐项 `recommended` 与推荐理由 `recommendReason`；新一轮基于上一轮回答续接，回答含糊/答非所问/矛盾时只追问 1 个具体确认题；用户选「按推荐继续」或回答「都行 / 随便 / 你决定 / 都可以」时直接采纳推荐并把假设写入 `summary`；`refinedRequirement` 逐条保留用户实际选择，非推荐选择不被默认值或推荐覆盖。设置中可选「快速模式」（`clarifyMode: light`：最多 1 轮、每轮 ≤3 题，用户明显不耐烦时可直接 0 题收敛）。选项支持多选并与自定义补充同时保留；有选项的题目在选项下方提供「其他」兜底回答框，无选项题目直接提供「回答」输入框；底部保留整体补充说明；每个问题可单独删除，删除只影响当前轮并清除该题答案。联网功课完成或进入新一轮/确认需求边界时，面板自动滚动到「需求澄清」输出区。模型不可用时保留当前需求，不阻塞创建。
- **联网做功课**：建卡前按需检索（`researchEnabled/researchMaxQueries/researchMaxSources/researchSearchProvider`），由模型整理来源可核对的功课单，含通常做法、参考设计与来源外链、成品面、怎么跑起来看/怎么验、验收点；无支撑说法标注未核实或删除。搜索/模型不可用时以 `skipped`/`error` 降级并展示原因，不阻塞创建；`ctx.web` 缺失时全程不报错。`researchSearchProvider` 默认跟随 DSH 宿主当前 web 搜索设置，也可选择宿主已注册的搜索提供方（含其他搜索插件注册的引擎）。客户端回传的 research 不被信任：服务端按原始需求（create 使用 originalRequirement）、标题、搜索提供方、澄清模型路由与上限缓存自己生成的结果，创建卡片只取该缓存并应用当前上限；澄清 refine 后仍按原文命中。
- **澄清升级**：问题支持选项、`why`/`impact`、选项 `detail`、推荐项与推荐理由 `recommendReason`；只问功课查不到的取舍，回答含糊/答非所问/矛盾时只追问 1 个确认题；每题有合法推荐且未作答时可单题「按推荐」，「按推荐继续」「跳过提问，直接按推荐生成」一键提交，非推荐选择不被覆盖，自由文本框保留。
- **独立模型选择**：设置里的「辅助模型」分组提供「需求澄清使用的模型」与「完成判定使用的模型」两个独立下拉，均列出 DSH 已注册提供方公开的全部模型以及「跟随 DSH 默认模型（当前…）」。澄清使用 `modelProvider / modelName`，判定使用 `judgeModelProvider / judgeModelName`，可以选不同模型；某一用途留空时只有该用途回退 DSH 默认模型。保存前分别校验两对提供方与模型 ID：成对填写、提供方已注册且模型在当前目录中；选择即时生效。
- **回合感知与双签完成**：监听 `session/event` 的 `turn/start` 与 `turn/end`；仅在最近回合以 `completed` 结束、且卡片未归档/未完成时读取会话事件，用所选完成判定模型（或 DSH 默认模型）按「任务需求 + 用户消息 + 执行轨迹」判断完成度。只有 `complete` 才记录模型/Agent 验收通过（`machineVerified=true`，卡片显示「待确认」），**不会**直接最终完成；用户点击/勾选复选框后 `approve` 才写入 `humanApproved=true` 与 `completed=true`。待确认卡会显示完成说明、模型判定理由（`autoCheck.reason`）与判定模型。失败、超时、输出截断、`incomplete`、`uncertain` 都不会通过模型验收。**归档卡不读会话、不调用判定模型、不更新 `autoCheck`/验收**（归档前已在途的结果也会被丢弃）；恢复归档后的下一次回合或启动补偿再按正常流程判断。**返工窗口**：`reopen` 标记 `reworkPending`，新会话真正关联前旧会话的迟到自动判定会被 store 与感知器双双丢弃；`attachSession` 新增会话时清空上一轮的机器验收、完成说明、来源与 `autoCheck`，旧判定不能把卡片挂成「待确认」。重复 `complete` 更改完成说明会递增 `revision` 并追加历史；`setLastPrompt` 修改提示词也递增 `revision`。插件启动时会对历史卡片补偿评估一次。旧版已完成卡片按双签已通过读取以保持兼容。**验收点逐条核对**：卡片验收点自动来自功课单、需求兜底与返工单（`acceptanceItems`，顺序 research → requirement → rework，同文本去重保留先出现来源、最多 20 条，旧卡为空）；功课单没有验收点时由辅助模型从需求派生 `requirementAcceptance`（最多 4 条、`source: requirement`），派生失败自动降级为空且不阻塞建卡。判定模型对每条输出 `met`/`unmet`/`uncertain` 与证据，总评 `complete` 但存在非 `met` 或缺结论条目时会降级为 `incomplete` 并在理由列出；人工签收时在展开区逐条勾选验收点（`setAcceptance`，写入 `acceptance_checked`/`acceptance_unchecked` 历史），全部勾选前 `approve` 返回「还有 N 个验收点未勾选，请先逐条确认」，取消完成（`unapprove`）不清空逐条勾选。没有验收点的旧卡仍保持单复选框流程。展开详情同时展示功课单的「成品面」与「怎么跑起来看」两行（各截断 300 字，原文用于复制）及各自复制按钮。
- **人工确认冻结**：人工签署后卡片视为最终完成，后续回合不再触发自动判断；若签署时已有在途判断返回 `incomplete`/`uncertain`，只更新 `autoCheck` 并追加 `auto_dissent` 历史，同时在卡片上以「模型后续异议（仅供参考）」提示，不撤销 `humanApproved`/`completed`。需要返工时由用户先取消勾选并填写反馈。
- **模型未验收时的人工覆写**：`approve` 不再要求 `machineVerified=true`。自动判断关闭、模型超时/失败或 Agent 未调用 `complete` 时，用户勾选复选框会先在卡片内展开「确认人工覆写完成？」提示，点击确认后才提交：写入 `completed=true`、`humanApproved=true`、`overridden=true`，历史记录 `human_overridden`。若确认框打开期间轮询带回机器验收/完成/归档状态，确认区立即消失，不会继续显示「尚未验收」。已完成卡不参与自动判定，因此自动判断不会回来清零 `overridden`；只有 Agent 随后显式调用 `makeit complete` 验收通过时，`overridden` 才清零并追加 `machine_verified` 历史。取消确认回到未完成。这样卡片不会因模型没判而永远无法完成，覆写也始终留痕。
- **取消完成（不返工）**：已完成卡片再次点击复选框调用 `unapprove`，只撤销人工确认并回到「待确认」（保留机器验收记录），不启动返工；若本来即人工覆写（无机器验收），取消后回到进行中/待返工。归档卡受前端禁用与服务端双重守卫，`unapprove` 返回 400 且状态不变，须先恢复归档。修改需求会使旧机器验收失效，须重新等待模型/Agent 验收。编辑已完成卡片的需求被禁止时，先取消完成确认即可修改，无需提交返工反馈。
- **感知现有会话**：分页浏览尚未关联的普通会话（默认每页 10 个，可配置），支持按标题、工作目录、会话 ID 搜索。已归档会话、子代理/侧边会话以及**被回收站卡片占用的会话**不会进入列表或读取日志；标题优先读取宿主投影缓存。`sessionQuery` / `sessionProjections` 每次使用时解析，晚于插件就绪也能恢复读取。
- **Agent 工具 `makeit`**：`list` / `get` / `create` / `start` / `complete` / `reject`。`complete` 只记录机器验收与完成说明，最终完成必须由用户在面板人工确认；面板 HTTP 提供 `approve` / `unapprove` 人工终审动作，模型尚未验收时 `approve` 记为人工覆写（`overridden=true`）并留痕。同一回合里针对一张卡片的显式 `complete` / `reject` 以最后一次为准，自动判断不会覆盖显式动作。
- **返工**：填写不满意反馈后立即取消勾选并标记返工中，由原始需求、本次反馈、历史反馈和上一轮完成说明生成新提示词，新建会话并发送，再把页面切到新会话。返工窗口内旧会话的迟到自动判定会被丢弃；新会话关联后，旧会话的自动判定与显式 `complete` 都会被最新会话校验拒绝。启动中途失败时已创建但未关联的会话会停止并归档；宿主无清理能力时改为关联回卡片，清理与补挂都失败则在 `startError` 中给出会话 ID。会话关联失败会先重试一次，仍失败再按上述规则兜底。
- **一次性返工单**：返工前读取上一轮会话、反馈、原始需求、功课单与卡片已有验收点（`reopen` 前快照，含 `[未满足]` / `[人工未勾选]` / `[已确认]` 标记），由判定模型输出 `issues`（blocker/major/minor 排序去重）、范围与验收点，存入 `reworkBrief` 并在 UI 折叠展示；提示词要求返工单不得丢掉已有验收点，并一次修完清单全部问题；读会话/模型失败自动退回仅用反馈的旧提示词。
- **成品优先交付规则**：初始与返工提示词共用 `DELIVERY_RULES`，要求第一交付物是用户看得见的成品、交付前自己跑一遍用户路径、交付说明只写在哪看/看到什么/怎么验，没做到如实写明。
- **提示词 Token 计数与预览**：按实际会话模型选择分词器分三档：OpenAI 族用 `gpt-tokenizer` 精确计数（`gpt-4o`/`gpt-5`/`o3` 等 `o200k_base`，`gpt-4`/`gpt-3.5-turbo`/`davinci`/`text-embedding-3-small` 等 `cl100k_base`）；DeepSeek-V4.1（内置 `tokenizers/deepseek-v4.1/tokenizer.json`）、DeepSeek V3 与 Qwen2.5 用内置 tokenizer；Llama、Mistral、GLM、Kimi/Moonshot 等有公开 HF `tokenizer.json` 的族按需下载并缓存到 `$DSH_HOME/makeit/tokenizers/<family>`（失败降级估算）；Claude（`o200k_base × 1.15`）、Gemini（`× 1.0`）与未知模型（`× 1.0`）用估算并写 `prompt_token_approx: true`，界面显示 `≈N（估算）`，不再因模型不认识而报错；`gpt-tokenizer` 不可用时回退 CJK 0.6 字/其他 0.3 字向上取整。确认边界页实时显示「预计提示词 Token」（400ms 防抖，估算带 ≈，无数字显示 —）并可展开「查看将发送的提示词」；卡片列表直接显示「提示词 N tokens」（估算为「提示词 ≈N tokens」）。每次开始任务或返工生成最终提示词后，卡片展开详情仍显示 Token 摘要与独立可解析 JSON 行，`makeit` 工具的 `create(start=true)` / `start` / `get` 文本尾行保留 JSON（估算时附「提示词 Token：≈N（估算）」）。`prompt_token_count` 是最终正文 token 数；`prompt_with_metadata_token_count` 按“正文 + 不含该字段的元数据行”一次性计算；`model_usage` 累加本次流程模型调用的 `prompt_tokens` / `completion_tokens` / `total_tokens`；没有模型调用或未返回 usage 时 `model_usage` 缺失并附 `model_usage_error`。
- **启动配置**：新建任务与编辑卡片时可自选执行方式（新会话 / 在当前或所选父会话下派发子智能体）、工作区（跟随当前会话 / 未指定 / 具体工作区）、模式（DSH Agent 预设）、会话权限（权限预设）与新会话使用的模型（跟随 DSH 默认模型或目录中的具体提供方/模型）；卡片持久化这些字段，开始/返工沿用，旧卡片缺省兼容。启动新会话前会在宿主模型目录中预校验所选模型与选择能力，校验失败直接返回 `startError`，不创建或挂上空会话；模型在会话创建后通过宿主 `sessionController.selectModel` 应用；子智能体沿用父会话模型。设置新增「新会话默认值」三项，只预填新卡片。子智能体权限由宿主继承父会话：仅父会话为完全访问（`danger-full-access`，或 `auto`）时子智能体继承完全权限，审批策略固定为 `never`，插件不单独提权。
- **设置**：面板内编辑界面与入口、需求澄清与技能推荐、辅助模型与视觉理解、新会话默认值、自动感知/联网做功课/后台并发队列/语音与附件、任务与数据参数（44 个配置字段）；保存、校验报错、取消回滚、恢复默认值均在面板内完成，保存后立即生效且刷新页面后保留。设置读取不等待模型目录：打开设置直接使用已加载缓存，模型目录通过独立 `modelCatalog` 动作加载，未就绪时只禁用模型下拉，其他设置可以先保存。
- **单任务单活跃会话**：开始/返工新会话前先停止该卡片上一轮仍在运行的会话并等待空闲（最多 5 秒）；停止失败或超时会取消启动并保留提示词与未勾选状态。本进程能取消自己的会话；若旧会话不在本进程，会读取共享会话日志，发现仍有未结束回合（会话仍在另一个 DSH 进程中运行）时拒绝启动/返工，不会接管或并行启动（本插件仍不能远程取消另一个实例的会话，需等它结束或到那个窗口停止）。同一卡片的 start/revise/complete/approve/reject/update/archive/delete 等操作除了进程内互斥，还通过按卡片 ID 的跨进程锁互斥，并在锁内重新读取数据文件校验；跨实例 start/revise 在等待锁前记录卡片 revision，拿到锁后若版本已变则拒绝过期请求。两个 store 实例或两个真实 OS 子进程同时 start/revise 同一卡片只会启动一个会话。
- **界面**：左侧栏「做出来」入口与主面板，中文/英文文案，沿用 DSH 主题 token；已有卡片时新建任务表单与感知区不再占据首屏（头部按钮打开），1280×950 首卡顶部 **281.58px**、600×950 首卡 **298.38px**；卡片默认摘要显示复选框/标题/状态胶囊/优先级/截止/两行需求，待确认默认展开，编辑/归档/删除收进「⋯」；新增「待开工」徽标、可折叠功课单与一次性返工单；桌面与 600 px 窄屏均可用。展开区摘要先行：启动配置、原始需求、完成说明、最近反馈、判定依据/模型、关联会话立即显示；列表摘要带 `autoCheck` 且后台按 revision 预取详情（展开/确认 → 待确认 → 可见前 24 张，并发 3、按 `${id}:${revision}` 去重缓存、最多 100 条），重字段未到达时只显示一处「正在加载更多详情…」局部占位，失败仅在局部显示错误+重试且不阻断摘要。视觉契约见 [docs/DESIGN.md](docs/DESIGN.md)。
- **悬浮卡开关**：设置 →「界面与入口」里可以关闭「在对话页右上角显示悬浮进度卡」。关闭后对话页右上角不再显示进度悬浮卡，任务仍可在完整面板与右侧栏查看；开关保存后立即生效（挂载/卸载槽位），不需要重载插件。浮层头部的「隐藏」按钮可以直接关闭并回到这里重新打开。
- **入口位置**：设置里的「做出来入口显示位置」支持 `both`（侧边栏 + DSH 设置页，默认）、`sidebar`（仅侧边栏）、`settings`（仅设置页）。`settings` 模式下，完整面板渲染在 **DSH 设置 → 做出来**；保存后入口槽位即时挂载/注销，刷新页面仍按已保存位置显示。**原生右侧栏的「做出来」小卡片始终注册，不受此项控制。**
- **原生右侧栏小卡片**：同时向 DSH 原生右侧栏注册「做出来」引导小卡片与标签页（`sidebarRightTabs` + `sidebar.right.pane.tab`）；从右侧栏引导页点击卡片后，以紧凑的 `tc-root-rightbar` 面板管理任务、进度、搜索、筛选、设置与返工。宿主没有右侧栏服务时静默跳过，不影响侧边栏与设置页入口。
- **对话区悬浮进度卡**：对话页右上角（`conversation.session.header.utilities`）常驻紧凑进度卡，显示当前对话关联任务标题/状态、总进度条、完成数与待确认/待返工计数，收起态是单行胶囊（状态点 + 标题 + 完成计数 + 徽章 + 箭头）并带一条底部通栏进度线。徽章按「待确认 > 待返工 > 当前卡状态」取最高优先级，有待确认时用品牌淡底突出。点击在右上角展开浮层，看一眼就知道要不要你动手、凭什么动手：总览给进行中 / 待确认 / 待返工 / 已完成四类计数，有待办时出现「需要你处理」快捷行；选中卡按状态展示——待确认卡显示完成说明、判定依据、判定模型与来源（Agent 自报 / 自动判定）并提供「确认完成」与「看详情」，待返工卡显示最近反馈与返工单问题数并提供「去返工」，进行中卡显示会话运行状态或「还没开始 + 去开始」，已完成卡显示完成说明、完成方式（人工覆写 / Agent 验收 / 模型验收）与完成时间；卡片头部另有优先级、截止日期（含已逾期）与更新时间。多卡时可「只看需要我处理的」，每行带更新时间/截止/高优先级/当前会话元信息，超过 24 张给出完整面板入口。浮层里的跳转会把完整面板切到「全部」并展开目标卡。浮层只读列表投影字段（含 `completedAt`），不额外请求详情；每 5 秒刷新，展开时 Esc 或点击外部关闭。不依赖侧边栏或右侧栏。

## 环境与兼容性

- 在 **DSH NEXT 0.3.0-rc.3**（Windows、Node.js v24.20.0）上开发。
- **兼容范围**：`package.json` 的 `engines.dsh` 与 `@deepseek-ai/dsh-tools` / `@deepseek-ai/dsh-llm` 的 `peerDependencies` 声明为 `>=0.3.0-rc.3 <0.4.0-0`；0.3.0-rc.3 / 0.3.0-rc.4 / 0.3.0-rc.5 已由 `dsh-compat` 兼容矩阵实测通过，0.4.0-rc.1 作为 npm latest 探测通过（尚未纳入声明范围）。其他未列出的版本请先在独立 DSH profile 中试用确认（0.1/0.2 缺少 `sidebarRightTabs`、`configEditor`、`conversation.session.header.utilities` 等能力，不在支持范围内）。
- npm 运行时依赖为 `@huggingface/tokenizers`（DeepSeek/Qwen/按需 HF 分词器）与 `gpt-tokenizer`（MIT，纯 JS OpenAI 精确计数，随插件安装，无需构建步骤）；宿主提供的 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery` 由 `peerDependencies` 声明并由 DSH 运行时模块路由解析（linked 插件缺这层声明会报 `ERR_MODULE_NOT_FOUND`）；同时使用宿主服务（`tools`、`webServer`、`configEditor`、`sessionController`、`sessionQuery`、`sessionProjections`、`workspaceRegistry`、`agentDefaultModel`、`llm`，以及附件/视觉/语音相关的可选服务）。
- 可选系统依赖（按功能启用，缺省时对应功能给出明确报错，不影响文本任务、澄清、联网功课与宿主图片链路）：Python 3 + `pip install python-docx pymupdf`（PDF/DOCX/ZIP 附件解析；ZIP 只用标准库，DOCX 另有纯 Node 兜底）；`ffmpeg`（非标准 WAV 音频转码，可用 `MAKEIT_FFMPEG` 指定路径）与 Python `faster-whisper`（本地语音转写）；OpenAI 兼容视觉接口或本机 Ollama（视觉理解，默认 `http://127.0.0.1:11434/v1`、`qwen3.5:4b`）。
- 包名是 `dsh-makeit`（显示名「做出来」/ MakeIt），仓库为 `dawnmlxh/dsh-makeit`；已发布到 npm，也可从本仓库源码链接安装。DSH 的插件 API 仍在演进，其他版本请先在独立的 DSH profile 中试用确认。

## 安装

**要求**：DSH NEXT `>=0.3.0-rc.3 <0.4.0-0`（0.3.x；0.3.0-rc.3 / rc.4 / rc.5 已实测，0.4.0-rc.1 探测通过但不在声明范围内），Node.js 24。支持 `web`（CLI）与 `desktop`（DSH Desktop）两种 profile，两者互相独立，装进哪个 profile 只在哪个生效。附件/语音/视觉的可选系统依赖见上文「环境与兼容性」。

### 从 npm 安装（推荐）

```sh
dsh plugin --profile web add dsh-makeit
```

- DSH Desktop：在应用内 **Plugins → Add plugin** 搜索 `dsh-makeit`，或运行 `dsh plugin --profile desktop add dsh-makeit`。
- 发布不足 24 小时的版本 pnpm 不会自动选中，可写明确版本号：`dsh plugin --profile web add dsh-makeit@<版本>`。
- 确认插件列表中 `dsh-makeit` 已启用，然后刷新页面。侧栏出现「做出来」图标即加载成功。

### 从源码安装

1. 克隆本仓库到本机任意目录（建议路径不含空格）。
2. 在 DSH Desktop 打开 **Plugins → Add plugin**，选择本目录；或在 Agent 会话中调用插件管理器的 `install_bundle`，把 `target` 指向本目录绝对路径。
3. 确认插件列表中 `dsh-makeit` 已启用，然后刷新页面。侧栏出现「做出来」图标即加载成功。
4. 如果是从源码链接安装，修改本目录文件后，需要在插件管理器重新启用该 bundle（重组 profile）或重启宿主才会加载新代码。设置值通过 `configEditor` 写入当前 profile 配置，保存时不需要重启。

> 手动链接方式（等价原理）：在 DSH profile 的 `package.json` 依赖里加入 `"dsh-makeit": "link:<本目录绝对路径>"`，并把 `dsh-makeit` 加入 `dsh.profile.bundles`，随后由宿主重组或重启加载。推荐优先使用插件管理器完成这一步。

## 使用

- **新建任务**：在面板填写标题（可选）与原始需求，点击「创建任务卡片」。需求模糊时按提示回答澄清问题，在「确认需求边界」里可直接修改最终需求，再确认创建。勾选「创建后立即开新会话开始任务」会立刻新建会话并发送首轮提示词（复选框初始状态受设置控制）。
- **纳入已有会话**：在「感知现有会话」里搜索或翻页，点击「纳入感知」。首条人类用户消息会成为原始需求，最近已结束的回合会立即评估；运行中的会话等回合结束后自动判断。
- **查看进度与查找卡片**：面板顶部「任务进度」显示总完成度与四类状态数量（进行中 / 待确认 / 待返工 / 已完成），回收站卡片不计入；下方筛选条可按状态筛选（全部 / 进行中 / 待确认 / 待返工 / 已完成 / 已归档 / 回收站，各带计数），搜索框按标题、需求、完成说明、反馈或 ID 即时过滤，排序支持最近更新、最新创建、截止日期和标题。筛选条件没有结果时可一键「清除筛选」；存在归档卡片时可直接跳转「已归档」。
- **编辑卡片**：点击卡片上的「编辑」可修改标题、需求、优先级（高 / 普通 / 低）与截止日期（YYYY-MM-DD，可留空）；逾期未完成且未归档的卡片会标出「已逾期」。已完成卡片的需求字段只读，可先点击复选框取消人工确认（不返工）后修改，修改需求会失效旧的模型验收；标题、优先级与截止日期仍可修改。可展开「任务历史」查看创建、模型验收、人工确认/撤销/覆写、模型后续异议、返工、编辑、归档、移入回收站与恢复等操作记录。
- **归档与删除**：「归档」把卡片移出默认列表与总进度，可在「已归档」中「恢复」；归档不改变完成状态或历史，但归档即停止自动感知（不读会话、不调判定模型、不更新 `autoCheck`/验收），归档卡也不能人工确认完成（复选框禁用，HTTP `approve` 返回 400），须先恢复归档。「删除」需要再次点击确认，把卡片移入回收站并完整保留字段与历史，可在「回收站」筛选里查看、恢复或再次确认「永久删除」。「永久删除」除卡片本身外，还会删除其关联的 DSH 会话日志、投影缓存与工作区记账，并连带清理 `origin=subagent` 子会话（不删 fork，也不删其他卡片仍引用的会话）；确认框会显示关联会话数量，会话仍在运行或写租约被占用时会拒绝删除并保留卡片。
- **Agent 验收**：执行会话里的 Agent 可在完成后调用：

  ```json
  { "action": "complete", "id": "<card-id>", "summary": "<完成了什么、如何验证>" }
  ```

  检查不通过时调用 `reject` 并写明 `feedback`。`complete` 只记录模型/Agent 验收通过，卡片显示「待确认」并展示完成说明与判定依据；用户在面板勾选复选框（`approve`）后才最终完成，取消确认无需返工。若模型未验收，用户勾选后需在卡片内再次确认，才记为人工覆写（`overridden=true`）。

- **面板设置**：点击面板右上角「设置」直接使用已加载缓存渲染表单，不再每次打开都重新请求；首次加载或失败时才读取设置，必要时显示「正在读取设置…」/「正在刷新设置…」。模型目录通过独立请求加载与刷新；未就绪时模型下拉禁用并提示加载中，其它字段可编辑且可保存。用户已改动（dirty）时刷新响应不会覆盖正在编辑的字段；手动刷新或重试同时刷新设置与模型目录。「保存设置」立即生效并写入当前 DSH profile，「取消」丢弃未保存草稿，「恢复默认值」只填入默认值、仍需保存才生效。范围外、类型错误或模型不在目录中的输入会在面板内报错，且不会写入配置。
- **调整入口位置**：在面板「设置 → 界面与入口 → 做出来入口显示位置」选择：
  - `both`：侧边栏和 **DSH 设置**页同时出现「做出来」；
  - `sidebar`：仅保留侧边栏入口（当前行为）；
  - `settings`：移除侧边栏入口，从 **DSH 设置 → 做出来** 打开完整面板；若切换时正在查看做出来主面板，会自动退回默认会话区，避免空白页。
  DSH 设置页可通过左下角账号菜单 →「设置」（或 `Ctrl + Alt + ,`）打开；在设置页内同样能打开「设置」继续调整模型、位置等全部参数。
  > 原生右侧栏里的「做出来」引导小卡片始终可用，不受 `entryLocation` 控制。

| 设置项 | 默认 | 允许值 | 作用 |
|---|---|---|---|
| `clarifyEnabled` | `true` | 布尔 | 创建前是否用模型澄清需求；关闭后直接进入需求确认，仍保留空需求校验与已填写回答 |
| `clarifyMode` | `thorough` | `light` / `thorough` | 需求澄清方式：`thorough` 多轮问答（自动选择轮数，安全上限 8 轮，每轮最多 6 题，默认）；`light` 快速模式（最多 1 轮、每轮 ≤3 题） |
| `clarifyAutoRounds` | `true` | 布尔 | 自动选择澄清轮数：模型按复杂度建议轮数，安全上限 8 轮；关闭时按 `clarifyMaxRounds`；仅在 `thorough` 下生效 |
| `clarifyMaxRounds` | `3` | 1–15 的整数 | 手动/最大澄清轮数，到达上限或模型判断收敛时结束 |
| `clarifyMaxQuestions` | `6` | 1–12 的整数 | 每轮最多追问的问题数 |
| `autoJudgeEnabled` | `true` | 布尔 | 回合结束和启动补偿时是否调用模型自动判断；关闭后仍可由 Agent 调用 `makeit` 验收 |
| `existingPageSize` | `10` | 1–50 的整数 | 「感知现有会话」每页条数与分页总数 |
| `pollIntervalMs` | `3500` | 1000–60000 的整数 | 任务列表轮询间隔（毫秒） |
| `modelTimeoutMs` | `30000` | 5000–300000 的整数 | 单次辅助模型调用超时（毫秒），用于澄清、判定与检索式生成 |
| `defaultStartNewSession` | `true` | 布尔 | 新建任务表单中「立即开新会话」复选框的初始勾选状态 |
| `dataFile` | `""` | 空字符串或绝对路径 | 空值使用默认位置；更改后新读写立即改用新文件，**不迁移**原数据文件；`work-jobs.json` 放在同目录 |
| `modelProvider` / `modelName` | `""` / `""` | 成对留空，或已注册提供方 + 当前目录中的模型 ID | 需求澄清模型路由；留空跟随 DSH 默认模型；界面上是独立的澄清模型下拉（选项按提供方分组，含「跟随 DSH 默认模型」） |
| `judgeModelProvider` / `judgeModelName` | `""` / `""` | 成对留空，或已注册提供方 + 当前目录中的模型 ID | 独立的完成判定模型；留空跟随 DSH 默认模型，不与澄清模型共用选择 |
| `researchEnabled` | `true` | 布尔 | 建卡前是否自动联网做功课（生成检索式、搜索并整理功课单）；关闭或失败时降级继续，不阻塞创建 |
| `researchMaxQueries` | `3` | 1–5 的整数 | 每轮做功课最多生成并执行的检索式数量 |
| `researchMaxSources` | `5` | 1–10 的整数 | 做功课最多保留的来源数量（按 URL 去重） |
| `researchSearchProvider` | `""` | 空或 DSH 宿主已注册的搜索提供方 ID | 做功课使用的搜索提供方；留空跟随 DSH 宿主当前 web 设置，下拉列出宿主全部已注册搜索提供方（含其他搜索插件注册的引擎） |
| `researchMaxRounds` | `2` | 1–4 的整数 | 做功课多轮补充检索的轮次预算 |
| `researchTimeoutMs` | `45000` | 10000–300000 的整数 | 单轮做功课检索总超时（毫秒） |
| `entryLocation` | `both` | `both` / `sidebar` / `settings` | 入口显示位置：侧边栏与 DSH 设置页、仅侧边栏、仅设置页；保存后即注销/挂载对应槽位，持久化到 profile |
| `uiLanguage` | `auto` | `auto` / `zh` / `en` | 插件界面语言；后端提示词、澄清问题与失败原因同步按所选语言输出 |
| `floatCardEnabled` | `true` | 布尔 | 对话页右上角是否显示悬浮进度卡 |
| `inputPredictionEnabled` | `true` | 布尔 | 输入框智能补全：在原始需求与返工反馈输入框用灰字预测下一句（Tab 接受 / Esc 取消）；关闭后不发送任何预测请求 |
| `defaultAgentPreset` | `""` | 空或当前健康的 Agent 预设 ID | 新会话默认模式（预填新建卡片） |
| `defaultPermissionPreset` | `""` | 空或 `permissionPresets.catalog()` 中的选项 | 新会话默认权限（预填新建卡片） |
| `defaultWorkspaceId` | `auto` | `auto` / `none` / 具体工作区 ID | 新会话默认工作区；`none` 即不指定/宿主默认（未指定工作区） |
| `maxConcurrentJobs` | `3` | 1–12 的整数 | 后台做功课队列并发上限，超出自动排队 |
| `sttEngine` | `auto` | `auto` / `host` / `local-whisper` / `external-command` | 语音转写引擎；`auto` 优先宿主 `speechToText`，缺失时回退本地 faster-whisper |
| `sttProviderId` | `""` | 空或宿主 `speechToText` 提供方 ID | 宿主语音服务提供方；留空自动选择 |
| `sttLanguage` | `auto` | 语言代码或 `auto` | 转写语言；`auto` 自动检测 |
| `sttCommand` | `""` | 命令字符串（≤1000 字符） | 外部 STT 命令，`{input}` 替换为临时音频路径，stdout 为文本或含 `text` 的 JSON |
| `sttPythonPath` | `""` | Python 路径 | 本地 faster-whisper 使用的 Python；留空走 PATH 的 `python` |
| `sttModelDir` | `""` | 模型目录或模型名 | faster-whisper 模型；留空使用 `small` |
| `sttTimeoutMs` | `120000` | 5000–600000 的整数 | 语音识别超时（毫秒） |
| `visionBaseUrl` | `http://127.0.0.1:11434/v1` | OpenAI 兼容接口地址 | 图片视觉理解接口；默认本机 Ollama |
| `visionModel` | `qwen3.5:4b` | 模型名 | 视觉理解模型 |
| `visionApiKey` | `ollama` | 字符串 | 视觉接口 Bearer Token；本机 Ollama 可保持默认 |
| `attachmentPython` | `""` | Python 路径 | 附件解析（PDF/DOCX/ZIP）使用的 Python；留空走 PATH 的 `python` |
| `attachmentMaxFileMB` | `25` | 1–500 的整数 | 单个附件文件上限（MB） |
| `attachmentMaxTotalMB` | `100` | 5–2000 的整数 | 单批附件总量上限（MB） |
| `attachmentContextChars` | `24000` | 2000–100000 的整数 | 附件抽取内容注入提示词的上下文预算（字符） |
| `skillRecommendationCount` | `8` | 1–50 的整数 | 技能推荐默认展示数量 |

这些字段在宿主插件中通过 `Config`（Schemastery schema）声明为 `.volatile()`，`lib/settings.js` 提供纯函数校验与合并，`lib/model-catalog.js` 读取并校验模型目录；面板通过同源 JSON API 的 `settings` / `saveSettings` 动作调用宿主配置编辑器（`configEditor`）保存。没有配置编辑器时设置面板只读并显示原因。模型选择仅接受 DSH 当前目录中的文本生成模型；个别提供方目录读取失败或超时会在表单内提示该提供方，不阻塞其它提供方展示。

- **数据位置**：默认 `$DSH_HOME/makeit/cards.json`（未设置 `DSH_HOME` 时为 `~/.dsh/makeit/cards.json`）。首次读取新默认路径且旧版默认数据文件存在时，会先复制到同目录临时文件再用硬链接原子发布到新路径，旧文件保留作备份，新路径已存在时绝不覆盖，并发首次读取也不会读到半拷 JSON；显式配置的 `dataFile` 不受迁移影响。内容是本地的原始需求、反馈与提示词，属于私人数据，请勿提交到 Git。

## 架构与目录

```text
index.js              Host 插件入口：Config schema、makeit 工具、/makeit/api、设置服务与感知器接线
client.js             Web 客户端：进度总览、卡片筛选/搜索/排序/编辑/归档/删除、摘要先行展开与按 revision 后台预取详情（并发 3、局部 loading/重试）、澄清问答、现有会话搜索分页、设置表单（缓存即时渲染 + dirty 保护 + 模型目录加载态）、按 entryLocation 动态挂载侧栏/主面板/设置页入口
lib/settings.js       设置默认值、读取、校验、数据文件路径解析（纯 Node）
lib/model-catalog.js  读取 DSH 模型目录、校验所选模型、解析所选路由（超时与单项失败隔离，内存缓存成功 60 秒/失败 5 秒）
lib/store.js          卡片持久化（串行写 + 原子替换，数据文件可随设置切换，旧默认数据一次性复制迁移）、编辑/归档/删除与初始/返工提示词模板
lib/operations.js     面板与工具共有的卡片操作（创建、启动、编辑、归档、删除、完成、人工确认/覆写、取消确认、拒绝、返工），按卡片互斥
lib/file-lock.js      跨进程 O_EXCL 锁文件（数据文件锁 + 按卡片操作锁、过期锁回收、token 释放）
lib/session-delete.js 永久删除卡片时清理 DSH 会话日志、投影缓存、工作区记账与 subagent 子会话（写租约占用时拒绝）
lib/http.js           同源 JSON API：create / start / revise / update / archive / delete / restoreDeleted / purge / approve / unapprove / detail / clarify / existingSessions / importSession / settings / saveSettings / modelCatalog / predictInput / previewPrompt，以及 sttCapabilities / transcribeAudio / processAttachments / workJobs* / skillCatalog / rankSkills / skillDetail / launchOptions 等；GET 与 `makeit list` 返回轻量列表摘要（含 `?includeDeleted=1` 的回收站摘要），`detail` 返回完整卡片（含回收站）
lib/web-providers.js  宿主 ctx.web 搜索提供方兼容层：列出其他搜索插件注册的引擎、按提供方 id 搜索并截断结果
lib/llm.js            通过 DSH llm.stream 调用所选辅助模型或默认模型，并选最低支持推理等级
lib/clarify.js        需求澄清提示词、输出解析与收敛规则（轮数/问题数可配置）
lib/predict.js        输入框智能补全（需求续写 / 返工反馈预测提示词、输出清洗与降级，纯 Node）
lib/acceptance.js     验收点兜底派生提示词、容错解析与降级（纯 Node）
lib/judge.js          会话事件分析、完成判断提示词/解析、显式工具动作提取
lib/perception.js     会话感知器：回合事件、评估队列、启动补偿、现有会话导入与分页（页大小可配置）
lib/stt.js            语音转文字适配层（宿主 speechToText / 本地 faster-whisper / 外部命令、ffmpeg 转码）
lib/attachments.js    附件解析注册表（图片视觉、文本、PDF、DOCX 内置 ZIP/XML 兜底、ZIP 安全解压、限额与上下文预算）
lib/jobs.js           后台做功课队列（work-jobs.json 持久化、并发上限、取消/重试/多选澄清/确认建卡）
lib/skills-scan.js    本机技能目录扫描（SKILL.md frontmatter 与正文、兼容性标记）
lib/skill-rank.js     技能本地 BM25 检索与模型重排推荐
lib/token-count.js    提示词 Token 计数与模型 usage 累加（gpt-tokenizer OpenAI 精确、内置 DeepSeek/Qwen、HF 按需下载、估算降级与 prompt_token_approx）
lib/rework.js         一次性返工单 issues 整理与提示词引用
lib/session-start.js  会话创建后的模型/权限设置、提示词发送与失败时携带 sessionId
locale/               插件管理器的中英文元数据
docs/                 功能细节与设计文档
```

流程概览：`turn/end(old.completed)` → 读取该会话事件 → 找到关联卡片 → 若同一回合没有显式 `complete`/`reject` → 所选辅助模型（或 DSH 默认模型）判断 → 原子更新卡片。感知器按卡片串行评估，并在写回时再次确认仍是该卡片的最新关联会话，避免旧会话的迟到结果覆盖返工结果。运行时每次需要设置与模型路由都读取 `Config` 活引用，因此保存后各模块无需重启即可使用新值。

## 已知限制与边界

当前行为、配置与限制以本 README、[docs/DETAIL.md](docs/DETAIL.md) 与 [CHANGELOG.md](CHANGELOG.md) 为准。本节只列平台/产品边界与并发/模型目录约束。

### 行为与平台边界

  - 存储读写与按卡片操作带跨进程 `O_EXCL` 锁文件（数据文件 `.lock`、按卡片 ID `.card-<hash>.lock`），锁内写入 pid/host/token，持有期间心跳刷新 mtime。活跃进程或心跳未超过 `lockStaleMs`（默认 300 秒）的锁不会被回收；只有持有进程已退出或心跳长期停止且超过 `lockStaleMs` 才按重命名方式回收。Windows 上 `open('wx')` 与 `stat` 之间锁恰好被释放时会出现 `EPERM/EBUSY + ENOENT`，锁实现对这种瞬时形态做最多 5 次快速重试，真实权限错误仍原样抛出。数据文件锁等待上限默认 60 秒，按卡片操作锁等待上限默认 120 秒；这两个等待值、`lockStaleMs` 与 `lockPollMs` 只在代码层 store/operations 构造函数参数中可调，设置面板没有对应开关。等待超时才报 busy，start/revise 等慢操作完成后另一实例会因 revision 已变收到冲突提示而不会重复启动。跨进程并发写同一 `cards.json` 与并发 start 同一卡片由数据文件锁与按卡操作锁互斥。
  - 宿主没有公开的会话删除 API；启动失败清理使用 `workspaceRegistry.archiveSession(..., {stopActivity:true})` 停止并归档新会话，它在普通会话列表中隐藏而非物理删除。若清理不可用/失败则把会话关联到卡片；只有在关联也失败时才会留下无法自动处理的会话，此时 `startError` 会明确给出该会话 ID，需人工归档。`attachSession` 本身失败的重试与归档兜底无法覆盖进程在请求中途被强杀的情况。回收站卡片的「永久删除」通过停止并 detach 活会话、校验持久化写租约、删除 `$DSH_HOME/sessions` 会话目录与 `$DSH_HOME/storages/*/sessions` 投影缓存并清理工作区记账来完成真正删除；当前进程或其他进程仍持有会话写租约时会拒绝删除，不会与活跃写者竞争。
  - `stopSession` 仍只能取消当前 DSH 进程内的会话，不能远程取消另一个宿主实例正在运行的旧会话；当前实现会在启动/返工前读取共享会话日志，如果旧会话仍有未结束回合则拒绝启动并返回 `startError`，避免被另一实例的返工流程接管。该守卫依赖会话日志已记录 `turn/start` 且对另一进程可见；若日志不可读或尚未出现未结束回合，仍不能提供强保证，此时跨进程锁只防止同时启动。
  - 自动判定依赖所选辅助模型或 DSH 默认模型路由；需求与会话轨迹摘要会发送给对应模型提供方。使用前请确认数据边界。模型下拉列出适配器目录中的全部条目，需选择支持文本生成的对话模型；不支持文本生成的条目调用会失败（澄清降级为保留原需求，自动判断记录错误且不勾选）。
  - 模型目录在宿主内存缓存：成功（含部分提供方失败）默认 60 秒、失败结果 5 秒内不重复拉取全部提供方（单个提供方查询仍超时 4 秒）；模型目录通过 `modelCatalog` 动作独立加载与刷新，设置读取和保存不等待它。保存设置时只重新校验发生变化的模型选择与实际改动的默认启动项；未变更模型对或未改动的陈旧默认 preset/workspace/permission 不阻塞保存其他设置。若已保存的模型从目录消失或提供方暂不可用，需改回默认或选中可用模型后才能更新模型选择。
  - 联网功课的搜索提供方列表来自宿主 `ctx.web`；默认跟随宿主全局搜索设置。显式选择其他插件注册的引擎依赖当前 dsh-web 运行时的已注册提供方表；若宿主未来移除该表，仅当所选提供方与宿主当前 `web.searchProvider` 一致时回退 `ctx.web.search`，其余会明确报未注册/不可用。服务端 research 缓存按原始需求（create 使用 `originalRequirement`）、标题、搜索提供方、澄清模型路由与上限键控，成功与 skipped 10 分钟、error 1 分钟，最多 64 条；客户端回传的 research 一律忽略，重启插件后下一轮澄清会重新联网。
  - 需求澄清（`modelProvider/modelName`）与完成判定（`judgeModelProvider/judgeModelName`）已拆成两对独立设置，各有独立下拉与保存校验；两者可分别跟随 DSH 默认模型或选择不同目录模型。
  - `settings` 模式与原生右侧栏小卡片使用 `settings.section`、`sidebarRightTabs` 与 `sidebar.right.pane.tab` 槽位，兼容 DSH 0.3.0-rc.3；原生右侧栏卡片始终注册，不受 `entryLocation` 控制；缺少右侧栏服务时卡片静默跳过。入口位置切换会注销/重注册当前客户端槽位（不重启插件、不改任务数据）。
  - 关闭自动判断不会取消正在进行的模型调用；重新开启后不会立即补跑关闭期间的历史回合，需等该会话下一次回合结束或重载插件。人工确认后的卡片不再自动评估。
  - 完成状态常规路径采用模型/Agent 机器验收 + 人工终审的双签规则：模型不能替用户终审，人也不能静默推翻机器验收——模型未验收时人工勾选会明确记为覆写（`overridden=true` 与 `human_overridden` 历史）；人工签署后完成状态冻结，后续模型异议只记录为 `auto_dissent`。卡片管理目前不包含看板拖拽、标签、子任务/依赖或多人协作；删除为软删除到回收站，永久删除需在回收站二次确认。
  - 归档即隐藏并停止自动感知：归档卡不读会话、不调用判定模型、不更新 `autoCheck`/验收，且需先恢复才能人工确认完成；恢复归档后，在该会话下一次回合结束或插件启动补偿时继续自动判断。优先级与截止日期是计划信息，不参与自动完成判断。
  - 子智能体权限不能超过父会话：父会话非完全访问时，子智能体只继承其沙箱范围且审批策略固定为 `never`；需要完全权限时请把父会话切到「完全访问」。子智能体共用父会话工作区，不能单独指定工作区。
  - 新会话语义中的「未指定工作区」即 `workspaceId=none`（不加入具名工作区、走宿主默认目录）；如果该承载目录还用于 omp MCP 与 DSH 通信，请在创建/编辑卡片时明确选择目标工作区，或在设置中配置默认工作区。
  - 错误响应统一为 HTTP 400（本地插件语义），未细分 500 等服务器错误码。

## 开发与测试

```sh
npm install                                 # 或 npm ci；安装 @huggingface/tokenizers 与测试用 devDependencies
python -m pip install python-docx pymupdf   # tests/enhancements.test.mjs 生成 DOCX / PDF 测试样本
node --test                                 # 运行全部测试（当前 331 条）
```

- CI 使用 Node 24 + `npm ci`（依赖由 `package-lock.json` 锁定）与 Python 3.12 + `python-docx` / `pymupdf`；修改依赖后请同步提交 lockfile。
- 测试不连接真实 DSH profile，也不需要模型 API Key；STT/附件用例依赖本机 `python`（可用 `MAKEIT_TEST_PYTHON` 覆盖）与生成的标准 WAV 样本。`ffmpeg`、`faster-whisper` 与真实视觉模型仅用于手动验证对应可选功能。
- 裸跑前请先执行上面的 `npm install`（或 `npm ci`）与 `pip install`；否则依赖 `@huggingface/tokenizers`、`python-docx`、`pymupdf` 的用例会失败。

## 贡献

欢迎通过 Issue 反馈问题或提出改进，也欢迎提交 Pull Request。提交前请确认改动可正常加载运行并跑通 `node --test`，不要提交 `cards.json`、真实会话内容或任何凭据。

## 致谢

输入框智能补全（ghost text）的交互契约参考 [r13v/use-prediction](https://github.com/r13v/use-prediction)（MIT），客户端为内联实现，未新增运行时依赖。OpenAI 族精确 Token 计数使用 [gpt-tokenizer](https://github.com/niieani/gpt-tokenizer)（MIT）。

## 收录声明

本项目授权 [DSH Plugin](https://dsh-plugin.org/) 收录本仓库，并在该站展示插件信息。

## 许可证

[MITNC-1.0](LICENSE)（MIT + No Claude）© 2026 dawnmlxh

本仓库当前采用 MITNC-1.0（source-available，非 OSI 开源）；此前已发布的 MIT 版本仍按 MIT 许可证分发。
