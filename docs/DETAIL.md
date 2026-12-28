# 做出来（dsh-makeit）

DeepSeek Harness 插件 **做出来（MakeIt）**：把想法做成看得见的成品。左侧栏的「做出来」面板记录跨会话任务卡片，顶部显示总进度与状态分布，支持筛选、搜索、排序和卡片管理（编辑、优先级、截止日期、归档、删除、历史）；创建前支持输入区拖入附件（图片/文本/PDF/DOCX/ZIP）、录音或音频文件语音转写、按需求推荐并勾选本机技能，以及为卡片指定 `directiveMode`（goal / plan）；还可把多个需求投入后台并发做功课队列。通过会话感知与辅助模型（默认跟随 DSH 默认模型，可在设置中选择）判断完成状态；需求模糊时先在插件内澄清边界、按需联网做功课，再创建卡片并开启新会话；模型/Agent 验收后由人签收，不满意时一次性列清问题返工。

## 核心流程

### 1. 创建前的需求澄清
1. 在面板填写标题（可选）和原始需求，点击「创建任务卡片」。
2. 插件调用辅助模型（设置中选择的 provider/model，留空时跟随 DSH 默认模型）判断需求是否足够清晰：
   - 清晰：直接显示「确认需求边界」面板，给出整合后的需求；确认后创建卡片。
   - 模糊：默认「功课优先」（`clarifyMode` 默认 `light`）：最多 1 轮、每轮最多 3 个问题，只问会改变成品面或验收且功课摘要回答不了的取舍；需求已具体或用户明显不耐烦（如「别问了」「直接做」）时可直接 0 题收敛。切换为「多问细抠」（`clarifyMode: thorough`）时展开最多 `clarifyMaxQuestions` 个（1–12 可配，默认 6）高价值追问（如平台、核心功能范围、持久化、验收标准），每题可带选项、多选、推荐项与「为什么问」；有选项题目还可填「其他」补充，自定义补充与所选选项同时保留。
3. 用户提交回答后，模型继续判断：`light` 最多 1 轮提问，已有 1 轮回答后第 2 轮强制收敛整合需求，响应不带 `autoRounds`/`maxRounds`；`thorough` 下仍有影响实现/验收的关键歧义就再问一轮，`clarifyAutoRounds` 默认开启时由模型按复杂度返回建议轮数，安全上限 8 轮；关闭时最多 `clarifyMaxRounds` 轮（1–15 可配，默认 3），到达上限或模型判断收敛时强制收敛并整合需求。每个问题可单独删除，删除只影响当前轮并清除该题答案，不进入本轮历史。用户在确认界面可直接修改文字，然后点击「确认并创建任务卡片」。
4. 澄清模型不可用时不会阻塞创建：保留当前需求并提示用户直接确认。
5. 设置中关闭「创建前自动澄清需求」后，点击创建直接进入「确认需求边界」，不调用澄清模型；空需求仍会被拒绝，若关闭前已填写澄清回答会合并进需求。
6. 附件抽取内容（清单、正文与处理失败项）与已确认的语音转写会作为上下文传入澄清模型；确认页可勾选本机技能并指定执行模式（见 4.2–4.5）。

### 2. 感知关联会话与双签完成
- 插件监听宿主 `session/event` 的 `turn/start` 与 `turn/end`，并在插件启动后对历史卡片执行一次补偿评估（`reconcile`）。
- 当最新关联会话的回合以 `completed` 结束且尚未被直接判定时，插件读取该会话完整事件日志，用所选完成判定模型（`judgeModelProvider/judgeModelName`，留空跟随 DSH 默认）按「任务需求 + 用户消息 + 执行轨迹 + 工具调用/结果证据」判断：
  - `complete`：记录机器验收通过（`machineVerified=true`、`completionSource=auto_judge`、`completionSummary`、`autoCheck.reason`、判定模型），卡片保持 `completed=false` 并显示「待确认」；待确认卡同时展示完成说明、判定依据与判定模型，用户在面板勾选复选框后 `approve` 才写入 `humanApproved=true`、`completed=true`；
  - `incomplete` / `uncertain`：若尚未人工确认且此前同一会话的自动验收已通过，则撤销机器验收；若人工已确认完成，则**冻结**人工签署，不撤销 `humanApproved`/`completed`，只记录 `auto_dissent` 历史并在卡片上显示「模型后续异议（仅供参考）」；
  - 模型失败/超时/输出截断：记录 `autoCheck.status=error`，绝不通过机器验收。
- 人工签署后的卡片视为最终完成：后续 `turn/end` 与启动补偿 `reconcile` 不再对它发起自动判断（已在途的判断返回 `incomplete`/`uncertain` 时按上一条冻结规则处理）；需要返工时由用户先取消勾选并提交反馈。
- 返工窗口：`reopen` 将 `reworkPending=true`，此时 store 的 `applyAutoCheck` 与感知器的 `#isEligible` 都丢弃旧会话的迟到判定；`attachSession` 真正新增会话时清空 `autoCheck`、`machineVerified`/`machineVerifiedAt`、`completionSummary`、`completionSource`、`completedBySessionId`、`overridden` 并解除 `reworkPending`，然后只接受最新关联会话的结果。重复 `complete` 在说明、来源、验收会话或关联会话变化时递增 `revision`、更新 `updatedAt` 并追加 `machine_verified`；`setLastPrompt` 修改提示词也递增 `revision`。
- 归档即停止自动感知：`#isEligible` 与 `reconcile` 排除 `archived=true` 的卡片，不读会话、不调判定模型、不更新 `autoCheck`/验收；归档前已在途的 `applyAutoCheck` 结果在仓库内也被丢弃。恢复归档后，在下一次 `turn/end` 或启动补偿时恢复自动判断。
- Agent 可主动调用 `makeit complete / reject`；`complete` 同样只记录机器验收，最终仍需用户人工确认。显式工具判定优先，同一回合不会被自动判断覆盖。返工开启新会话后，旧会话再调用 `complete` 会被拒绝。
- 用户勾选 `approve` 不要求 `machineVerified=true`：模型未验收时（自动判断关闭、模型失败/超时或 Agent 未调用 `complete`）仍可人工完成，写入 `completed=true`、`humanApproved=true`、`overridden=true` 并追加 `human_overridden` 历史；之后若 Agent 通过 `makeit complete` 显式验收通过，`overridden` 清零并追加 `machine_verified`。已完成卡不参与自动判断，因此自动判定不会回来清零 `overridden`。取消人工确认 `unapprove` 保留已有的机器验收记录、不启动返工。
- 旧版数据中 `completed=true` 且没有双签字段的卡片按机器验收与人工确认均为 true 归一化；编辑需求会清除旧机器验收并令人工确认失效。
- **验收点清单与逐条结论**：卡片维护 `acceptanceItems`（最多 20 条，`id=a1..aN`，来源 `research`/`requirement`/`rework`），由 `syncAcceptanceItems` 按顺序从 `research.dossier.acceptance`、`requirementAcceptance` 与 `reworkBrief.acceptance` 按文本去重生成（保留先出现来源）；`requirementAcceptance` 为需求兜底验收点（字符串数组，trim/去重/每条 ≤500 字/最多 4 条；建卡时仅在功课单没有验收点且辅助模型可用时由 `lib/acceptance.js` 从需求派生 2–4 条，失败/超时降级为空且不阻塞建卡；`makeit` 工具 `create` 同样调用；修改需求清空）。`reopen` / 新会话 `attachSession` 的 `resetChecks` 保留文本、清空勾选与机器结论，改需求清空清单，同文本条目在 `setReworkBrief` 时保留勾选与机器结论；`revise` 在 `reopen` 前快照已有验收点传入返工单。有验收点时 `buildJudgePrompt` 输出【验收点清单（必须逐条核对）】（独立 1200 字预算，每条按预算自适应截短、全部条目都会出现在清单中）且 shadow 段落不再重复验收点，模型需输出 `acceptance:[{id,verdict:met|unmet|uncertain,evidence}]`；`parseJudgeOutput` 归一/截断 `acceptance`，`judgeCompletion` 为缺失条目补 `uncertain`（`模型未给出该验收点结论`），若总评 `complete` 但存在非 `met` 条目则降级 `incomplete` 并把未满足条目写入 `reason`；`applyAutoCheck` 只在终判分支回填 `machineVerdict`/`machineEvidence`，不改 `humanChecked`，`humanApproved` 冻结（`auto_dissent`）与 `auto_unchecked` 分支不改清单；无验收点时判定提示词与输出保持旧行为。
- **逐条勾选与签收门禁**：`setAcceptance` HTTP 动作调用 `store.setAcceptanceCheck`（已完成/已归档/不存在守卫；变更时 `revision+1` 并记 `acceptance_checked`/`acceptance_unchecked` 历史，状态未变不 bump）；`approve` 在存在未勾选验收点时抛错「还有 N 个验收点未勾选，请先逐条确认」；`unapprove` 保留逐条勾选；`listCard` 仅暴露 `acceptance:{total,checked}`，`publicCard`/详情返回完整 `acceptanceItems`，`makeit` 工具 schema 允许这两个可选字段。
- 同一回合内如果针对一张卡片调用过多次 `makeit`，以最后一次显式 `complete`/`reject` 为准；更早的 `get`/`start` 等带卡片 ID 的查询或启动动作不会遮蔽后面的显式判定。
- 辅助模型调用固定使用模型支持的最低推理等级，避免高推理吃光输出预算。
- 感知器 `#live` 只服务实时相位展示，按最近写入保留最近 `MAX_LIVE_SESSIONS=500` 个会话（重复写入移到最新，超出上限淘汰最旧），不会随长期运行累积所有无关会话事件。

### 3. 感知现有会话
- 面板的「感知现有会话」区域扫描全部现有会话的 header，先过滤掉已关联（含回收站卡片占用的会话）、已归档、子代理/侧边会话；不设「只扫最新 N 个」的上限，按新到旧分页展示尚未关联、未归档、非子代理且有标题的现有会话。`listExistingSessions` 与 `importSession` 都读取 `store.list({includeDeleted:true})`，避免已删除卡片在活跃列表不可见却仍占着会话。
- 每页条数由设置 `existingPageSize` 决定（默认 10，范围 1–50）：提供上一页/下一页按钮与页码/总数提示；搜索框不区分大小写匹配会话标题、工作目录或会话 ID，搜索后重置到第 1 页，页码越界会夹回有效页。
- 已归档的会话在读取标题/日志之前就被剔除：标题优先取宿主零 I/O 的投影缓存（只对过滤后的候选会话调用），缓存未命中才批量折叠剩余候选的日志标题；导入、回合事件、启动补偿也都会在读取会话快照前拦截归档会话。
- 点击「纳入感知」：以该会话首条人类用户消息作为任务需求、会话标题作为卡片标题，在一次存储写入内创建卡片并关联该会话（并发导入同一会话只会成功一次），然后判断当前完成度：
  - 已完成：记录机器验收并显示「待确认」，等待用户在面板勾选人工终审；
  - 仍在运行：标记 `waiting`，等回合结束事件自动判断；
  - 最近回合未正常结束：记录 `skipped` 原因，保持未勾选。
- 宿主会话服务通过 `ctx.get` 每次使用时获取；`sessionQuery` / `sessionProjections` 即使晚于本插件就绪，后续登录列表、读取标题与会话日志会恢复可用，不会永久报缺少服务。

### 4. 不满意 / 检查不通过
- 点击「不满意 / 检查不通过」或未完成卡片的「补充反馈并返工」，填写具体问题并提交：
  - 立即取消勾选并记录反馈；
  - 先停止该卡片上一轮仍在运行的会话（清空其待处理队列并等待空闲，最多 5 秒），避免同一任务并行跑两个会话；停止失败或超时会取消本次启动并保留未勾选状态；
  - 依据原始需求、本次反馈、历史反馈与上一轮完成说明重新生成提示词；
- 按卡片的启动配置新建会话（或派发子智能体）并发送提示词，然后把界面切到新会话。
- 启动过程在会话已创建后的权限设置或发送提示词失败时，`startSession` 抛出带 `createdSessionId` 的错误；`TaskCardOperations` 停止并归档该未关联会话（`workspaceRegistry.archiveSession(..., {stopActivity:true})`）。清理能力缺失或失败时改为把会话关联到卡片；会话关联失败会先重试一次，仍失败才走同一清理/补挂兜底。两条兜底都失败时在 `startError` 中明示会话 ID 与两侧错误，不静默丢弃。
- Agent 自查不通过时可调用 `makeit reject` 取消勾选并记录原因。

### 4.1 启动配置：模式、权限、工作区与子智能体
- 创建表单的「会话选项」以及卡片编辑表单包含 `launchTarget`、`workspaceId`、`agentPreset`、`permissionPreset`、`sessionModelProvider`、`sessionModelName`（子智能体还需 `parentSessionId`）；字段保存在卡片上，开始与返工沿用同一配置。`sessionModelProvider` / `sessionModelName` 必须成对填写或同时留空；留空表示跟随 DSH 默认模型，子智能体隐藏模型选择并沿用父会话模型。
- `launchTarget=session`（默认）新建普通会话：`workspaceId` 可选 `auto`（跟随当前会话所在工作区，找不到则宿主默认）、`none`（不指定/宿主默认，即未指定工作区）或具体工作区 ID；`agentPreset` 来自宿主 `agentPresets.remoteExportList()` 的健康预设；`permissionPreset` 来自 `permissionPresets.catalog()`，`sessionModelProvider/Name` 来自模型目录。会话创建前先校验模型提供方与模型目录成员资格及 `controller.selectModel` 可用性，校验失败直接返回 `startError`，不创建空会话；创建后按顺序先调用 `sessionController.selectModel({sessionId, provider, model})` 应用本次会话模型（留空则跳过，沿用 DSH 默认），再通过 `permissionPresets.setPreset` 写入权限，最后发送提示词。
- `launchTarget=subagent` 时通过宿主 `subagents.startActivation({provider:'spawn', parent, ...})` 在当前/所选父会话下派发持久子智能体，子会话出现在卡片 `sessions` 中并可被自动判断；子智能体共用父会话工作区与模型，权限由宿主 `captureDelegatedPolicyOverrides` 继承：仅当父会话预设为 `danger-full-access`（或 `auto`）时子智能体继承相应身份，否则只继承父会话显式 sandbox override，且审批策略固定为 `never`（需要审批的操作会被拒绝）。插件不提供子智能体独立提权；当前父会话为完全访问时，UI 显示「完全访问…审批策略固定为 never」。
- 「设置 → 新会话默认值」可配置 `defaultAgentPreset`、`defaultPermissionPreset`、`defaultWorkspaceId`，仅作为新建卡片的预填值；保存时仅校验本次实际改动的默认项是否仍存在于宿主目录，未改动的历史陈旧默认值不阻塞其他设置保存。宿主同时新增同源 `launchOptions` 动作，返回模式目录、权限目录、工作区列表、默认值、当前会话信息、可作父会话的 live 会话列表（16 个以内，运行中优先）与 `subagentsAvailable`。
- 当前界面重做：统一 16px 面板圆角、1px 细边线、单色高对比主按钮、细分隔线、等宽数字、紧凑状态胶囊与扁平工具条；进程状态与子智能体权限说明均以内联提示呈现，不依赖额外弹窗。
- 面板首屏：已有卡片时新建任务表单与「感知现有会话」默认折叠为标题栏并保留展开按钮；空列表自动展开新建表单。1280×950 下首张卡片顶部实测 **281.58px**，600×950 下 **298.38px**，600px 宽度无横向溢出（实测基线见 `docs/DESIGN.md` 文末）。

### 4.2 每任务技能与目标/计划模式
- **技能来源**：`lib/skills-scan.js` 只读扫描工作区 `.dsh/skills`、`$DSH_HOME/skills`、`~/.dsh/skills`、`~/.agents/skills` 与 `~/dsh-next-home/skills` 下的 `SKILL.md`（解析扁平 frontmatter 与正文；同名时项目级先出现者胜；安装流程不自行实现）。`skillCatalog` 返回可勾选清单，`skillDetail` 按需读取正文。
- **推荐与评分**：`lib/skill-rank.js` 先用本地 BM25（中文二元/三元组 + 英文词 + 中英同义扩展）打分，再由当前对话模型对候选重排并给出理由；总分为本地匹配分 75% + 模型分 25%，模型明确表示「不负责/不支持/不一致」的候选封顶 45。`skillRecommendationCount`（1–50，默认 8）控制默认展示数量；已安装技能照常标记，不兼容或高风险条目靠后并写明原因；模型重排失败时降级为本地排序并提示。确认页支持换一批、搜索、筛选（全部/推荐优先/需注意/已勾选）、查看详情与展开全部，并自动勾选 ≥80 分的候选。
- **持久化与提示词**：选中的技能写入卡片 `skills` 与最终/返工提示词的「本次执行优先参考的技能」段落；`skillRecommendations` 记录推荐快照；`publicCard` 与列表投影保留相关字段。
- **目标 / 计划模式**：卡片字段 `directiveMode`（`none` / `goal` / `plan`）、`directiveText`、`directiveStatus`。`goal` 在会话创建后通过宿主 `goals.create` 创建目标；`plan` 先试 `planMode.set`，插件作用域看不到该服务时退回 `/plan` 指令通道；应用失败只记 `directiveStatus: failed` 与原因并继续发送提示词，不影响任务本身执行。

### 4.3 附件解析与视觉理解
- **格式与入口**：输入区支持从系统文件管理器拖入、或通过附件入口添加 PNG/JPEG/WebP/GIF、TXT/MD/Markdown/JSON/CSV/日志/代码等常见文本、PDF、DOCX、ZIP；不支持的类型明确返回 `unsupported`，不静默忽略。前端按内容去重、逐项展示解析状态/错误并保留可移除队列；解析结果随卡片 `attachments` 保存。
- **限额与预算**：`attachmentMaxFileMB`（默认 25）、`attachmentMaxTotalMB`（默认 100）、`attachmentContextChars`（默认 24000）可配，并受宿主附件策略上限（图片默认 50MB/张、20 张、200MB/批）约束；超限或解析失败的条目不会伪装成已理解，失败不阻塞纯文本需求。
- **图片与视觉理解**：图片先经宿主 `attachments.saveImages` 取得 `ImageAttachmentRef`；视觉理解优先使用所选澄清模型的多模态输入（宿主 `llm.resolveModelInfo` 声明支持 `image` 且取得宿主引用时），否则调用 OpenAI 兼容视觉接口：`visionBaseUrl` 默认 `http://127.0.0.1:11434/v1`（本机 Ollama）、`visionModel` 默认 `qwen3.5:4b`、`visionApiKey` 默认 `ollama`。无视觉文本但拿到宿主引用时图片保留为 `empty` 且原图作为多模态附件保留；完全无描述也无引用则 `failed`。
- **PDF / DOCX / ZIP**：PDF 经 `scripts/attachment_tool.py` 用 PyMuPDF/pypdf 按 `maxPages`（默认 100）抽取正文，扫描件/空正文（提取字符少于 20 或无非空页）标记 `empty` 并说明默认不做 OCR；DOCX 用 `python-docx` 解析段落/表格，Python 不可用或解析失败时由 `lib/attachments.js` 内置的纯 Node ZIP 中央目录解析（`node:zlib` 解压，支持 stored/deflate）读取 `word/document.xml` 兜底，不依赖 `fflate` 或本机路径；ZIP 经 Python 标准库 `zipfile` 逐条安全解压，拒绝路径穿越/绝对路径/符号链接，加密/损坏/超限分别报错，受 `maxZipFiles=200`、单条 25MB、解压总量 150MB、嵌套层级 2 约束，子文件继续递归解析。
- **系统依赖**：附件解析需 Python 3 与 `pip install python-docx pymupdf`（ZIP 只用标准库；DOCX 另有纯 Node 兜底；无 Python 时 PDF/ZIP 明确报解析程序不可用）。`attachmentPython` 留空走 PATH 的 `python`。

### 4.4 语音转写（STT）
- `lib/stt.js` 适配层支持 `sttEngine = auto | host | local-whisper | external-command`。`auto` 优先宿主 `ctx.get('speechToText')`（需 `resolve` + `transcribe`，缺失或不兼容时记录原因并降级），宿主不可用时回退本地 faster-whisper；显式指定 `host`/`local-whisper`/`external-command` 时不静默切走。`sttProviderId` 留空自动选择宿主提供方，`sttLanguage` 默认 `auto`。
- **本地 faster-whisper**：`sttPythonPath` 留空走 PATH 的 `python`（可填绝对路径），`sttModelDir` 留空使用模型名 `small`（也可填本地模型目录，传给 faster-whisper `WhisperModel`）；需安装 Python 包 `faster-whisper`。`sttTimeoutMs` 默认 120000，超时/取消会杀掉子进程树（Windows 用 `taskkill /T /F`）。
- **外部命令**：`sttCommand` 中 `{input}` 替换为临时音频路径，stdout 输出纯文本或含 `text`/`transcript` 的 JSON；也可通过 `registerAdapter` 注入自定义适配器。
- **音频预处理**：所有音频转 16kHz 单声道 PCM16 严格 44 字节头 WAV。已是标准 16kHz 单声道 PCM16 WAV 时直接规范化头部，不强依赖 ffmpeg；其他格式由 `ffmpeg`（`MAKEIT_FFMPEG` 或 PATH 中的 `ffmpeg`）转码。大小上限 25MB、时长上限 600 秒；空音频/过短/超长/解码失败/识别失败返回结构化错误，不抛未处理异常、不覆盖已有需求。
- **交互流程**：输入区提供录音（MediaRecorder，录完一次性转写，不支持实时流）与选择音频文件；转写文本先进入可编辑确认框，点击「确认转写并追加到需求」后才写入需求；已确认转写随建卡/后台作业一起进入澄清与最终需求。

### 4.5 后台并发做功课队列
- `lib/jobs.js` 的 `WorkJobManager` 支持把多个需求连同附件、已确认转写、启动选项投入后台队列；`maxConcurrentJobs`（1–12，默认 3）限制同时处于 processing 的作业数，其余排队。作业状态持久化到与 `cards.json` 同目录的 `work-jobs.json`（跟随 `dataFile` 所在目录）；页面刷新/关闭不影响宿主进程内继续执行，重开页面通过 `list/get` 恢复，宿主重启后未完成作业会自动重置为排队。
- 每个作业按阶段推进：附件解析（未预解析时）→ 多轮联网做功课（`researchMaxRounds` 1–4 默认 2、`researchTimeoutMs` 10000–300000 默认 45000）→ 澄清轮次（`needs_clarification` 等待回答，不占并发槽）→ 等待确认（`review`，不占槽）→ 用户确认后创建卡片（可覆盖标题/需求/技能/启动配置/立即开始）。中间状态与错误原因均持久化，支持 `submitAnswers`（多选/自定义补充）、`skipToFinalize`、`updateDraft`、`cancel`、`retry` 与 `createCardFromJob`。
- 列表接口只返回紧凑投影（状态、阶段、进度、进度消息、附件摘要、转写、澄清问题、推荐技能、卡片/会话 ID 等），大字段按需读取；前端显示运行/排队/等待用户计数、逐作业进度、多选澄清面板与确认建卡入口。阶段包括 `queued`、`attachments`、`research`、`clarify`、`awaiting_answers`、`awaiting_confirm`、`done`、`cancelled`、`error`。

### 5. 进度总览与卡片管理
- 顶部「任务进度」仅统计未归档且未删除的卡片：`total` 为这类卡片数，`done` 为其中 `completed=true` 的数量，百分比为 `Math.round(done / total * 100)`；同时显示进行中、待确认、待返工、已完成的数量。四类互斥且按优先级分类：已完成 → 待确认（未完成且 `machineVerified=true`）→ 待返工（未完成、未机器验收且 `rejectedCount>0`）→ 进行中（其余未完成）。没有未归档卡片时不显示进度块；没有卡片时显示原有创建引导。进度条使用 `role="progressbar"` 与 `aria-valuemin/max/now/valuetext`。
- 任务列表工具栏提供七类状态筛选及计数：全部（未归档且未删除总数）、进行中、待确认、待返工、已完成、已归档、回收站。待确认筛选只收「未完成且机器已验收」的卡片，与总览计数一致，即使卡片历史上返工过也优先归入待确认而不同时算进待返工。回收站卡片不参与总览与活动筛选，只在「回收站」筛选显示。客户端 `GET /makeit/api` 带 `includeDeleted=1` 获取回收站；不带参数时只返回活动卡片。列表接口只返回轻量摘要（`listCard`：`autoCheck` 仅 `status/at/sessionId?/seq?/reason?/summary?/model?`，`research` 仅 `status/at/reason?/sourceCount`，`reworkBrief` 仅 `issueCount`；不含 `lastPrompt/history`、完整 `research.sources/dossier` 与 `reworkBrief.issues/acceptance/scope`）；卡片展开（含待确认默认展开、编辑、删除/永久删除与人工覆写确认）时客户端按 `${id}:${revision}` 以 `POST {action:'detail', id}` 懒加载完整卡片，未到达前显示「正在加载详情…」，失败在展开区显示错误与重试且不阻断整卡；写操作成功或轮询发现 revision 变化后缓存失效并按需重取，过期/乱序响应丢弃。列表摘要用于头部、状态、筛选、搜索、需求预览与判定依据/模型先行展示；完整历史/`lastPrompt`/功课单/返工单等重字段在展开时按需从详情加载。搜索对当前视图做不区分大小写的子串匹配，范围是标题、需求、完成说明、最近反馈与卡片 ID；排序支持最近更新（默认）、最新创建、截止日期（无截止日期的排最后）、标题。筛选无结果时提供「清除筛选」；有归档卡片时可一键跳到已归档视图。筛选、搜索与排序是客户端视图状态，刷新后回到默认值。
- 卡片元信息展示高/低优先级（普通不显示徽章）、截止日期与「已逾期」（仅对未完成且未归档的卡片，用浏览器本地日期与 `YYYY-MM-DD` 比较）、返工次数、人工覆写徽章和已归档徽章。
- 卡片操作：行内「编辑」可修改标题（≤120）、需求（必填，≤20000）、优先级（`low`/`normal`/`high`）和截止日期（空或合法 `YYYY-MM-DD`）；服务端对已完成卡片拒绝修改需求（提示先取消完成确认，无需返工），编辑界面同时把需求输入框置为只读并显示说明，标题、优先级与截止日期仍可修改。「归档」/「恢复」切换 `archived` 与 `archivedAt`；「删除」先在卡片内显示「移入回收站」二次确认，再调用 `delete` 把卡片移入数据文件的 `trash` 数组（设置 `deletedAt`，保留全部字段、完成/归档状态与历史）；归档与活动卡片提供归档/删除操作，回收站卡片只提供「从回收站恢复」与需二次确认的「永久删除」（`restoreDeleted` / `purge`），但回收站卡片同样可展开查看只读完整详情（仅隐藏写操作）；软删除成功复位该卡展开状态，永久删除清理展开与详情缓存条目。永久删除会先删除卡片关联的 DSH 会话（日志目录、投影缓存、工作区记账与 `origin=subagent` 子会话，不删 fork 或其他卡片仍引用的会话），成功后再移除卡片；确认提示显示关联会话数量，会话仍在运行或写租约被占用时拒绝删除并保留卡片。所有编辑、归档、软删除、恢复与永久删除更新 `updatedAt`、递增 `revision` 并追加对应历史（永久删除随记录移除）。
- 「任务历史」折叠区按时间倒序显示最近 100 条记录（创建、完成、未通过/返工、关联会话、机器验收、人工确认/撤销/覆写、模型后续异议、自动取消勾选、编辑、归档、恢复、移入回收站、从回收站恢复），含时间、操作者、备注与会话短 ID。
- 人工终审：`approve` 不要求机器验收，未完成且未归档/未删除的卡片可确认完成；归档卡片复选框保持禁用并提示先恢复归档，服务端 `store.approve` 也拒绝归档卡（返回「已归档的任务卡片不能人工确认完成；请先恢复归档」）；`unapprove` 同样拒绝归档卡（返回「已归档的任务卡片不能取消人工完成确认；请先恢复归档」），状态保持不变。机器已验收时点击复选框直接确认，置 `humanApproved=true`、`completed=true`、`overridden=false` 并记录 `human_approved`；机器未验收时点击复选框先在卡片内展开「确认人工覆写完成？」提示，显示覆写后果，点击「确认人工覆写完成」后才调用 `approve`，置 `overridden=true` 并记录 `human_overridden`（模型/Agent 尚未验收，用户人工覆写为完成）；取消或切换其他卡片操作不会提交。确认区与 `approveCard` 的覆写分支都实时检查最新卡片状态：只有 `!machineVerified && !completed && !archived && !deleted` 时才显示/走覆写确认；3.5 秒轮询若带回机器验收、完成或归档状态，确认区立即消失，复选框按新状态处理。`unapprove` 撤销人工确认（`humanApproved=false`、`completed=false`、`overridden=false`），保留机器验收可重新勾选，不启动返工；纯人工覆写的卡片取消后回到进行中/待返工。
- 待确认卡片会显示模型/Agent 验收说明、判定依据（`autoCheck.reason`）与判定模型（`autoCheck.model`）；完成后显示完成说明，不再展示自动评估结果。若在途模型判断在人工确认后返回 `incomplete`/`uncertain`，显示「模型后续异议（仅供参考）」并说明人工确认已冻结。
- 归档不改变完成状态或历史；归档期间停止自动感知（不触发判定、不更新 `autoCheck`/验收，在途结果也丢弃），恢复后展示最新状态并在下一次回合或启动补偿时继续判断。归档卡片不进入默认列表与总进度。回收站卡片同样不进入默认列表与总进度，不参与导入/会话关联与自动判断；恢复回收站卡片会还原其原归档状态（若原为归档，则仍在已归档中）。
- **验收点区块与签收门禁**：卡片展开详情在判定提示 callout 之后、重字段（功课单/返工单）区块之前展示「验收点（checked/total）」（仅在详情已到达且 `acceptanceItems.length > 0` 时渲染）：每条含 checkbox、正文、来源小标（功课 / 需求 / 返工单）、机器结论徽标（已满足 / 未满足 / 未确认 / 未核对）与证据文本；验收点区块之前另展示 `.tc-howto` 的「成品面 / 怎么跑起来看」两行（仅详情已到达且对应字段非空；每行显示最多 300 字、超出加省略号，复制使用完整原文；右侧复制按钮写入剪贴板并提示「已复制」，剪贴板不可用或失败提示「复制失败，请手动选择文本复制」且不抛错）；`!deleted && !archived && !completed && !busy` 时可点击，点击 POST `{action:'setAcceptance', id, itemId, checked:!item.humanChecked}`，成功后 `applyCard(data.card)` + `loadCards()` 并提示；已完成卡只读展示且所有条已勾选，归档/回收站禁用并在 `aria-label`/`title` 说明原因；无验收点的旧卡不渲染该区块。列表摘要只带 `acceptance:{total,checked}`（不泄露 text/evidence），主复选框在 `checked < total` 时不调用 `approve`，改为展开该卡并提示「还有 N 个验收点未勾选，请先逐条确认」，不进入人工覆写二次确认；全部勾选后按原流程（`machineVerified=true` 直接 `approve`，否则先进覆写确认）；取消完成（`unapprove`）不受门禁影响且保留 `humanChecked`。

### 6. 面板设置
- 面板右上角「设置」打开六组参数（43 个配置字段，完整默认值见 `lib/settings.js` 的 `SETTING_DEFAULTS`）：界面与入口（界面语言、入口位置、悬浮进度卡开关）；需求澄清与技能推荐（自动澄清、澄清方式 `clarifyMode` 默认 `light`、`thorough` 下的自动轮数、最多轮数/每轮问题数、技能推荐数量）；辅助模型与视觉理解（澄清模型、判定模型、视觉接口地址/模型/Key）；新会话默认值（默认工作区、默认模式、默认会话权限）；自动感知/做功课/并发队列/语音与附件（联网做功课开关、检索式/来源数、检索轮次与超时、搜索提供方、后台并发数、语音引擎及其 Python/模型/命令/超时、附件 Python 与 MB/字符上限、自动判断开关、现有会话每页数量、刷新间隔、模型调用超时）；任务与数据（新建时默认勾选立即开新会话、数据文件路径）。
- 「界面与入口」组：`entryLocation` 可选 `both`（侧边栏与 DSH 设置页，默认）、`sidebar`（仅侧边栏）、`settings`（仅设置页）。`both`/`sidebar` 注册 `sidebar.panellist` 与 `main` 槽位；`both`/`settings` 注册 `settings.section`（id `dsh-makeit`，在 **DSH 设置 → 做出来** 中渲染完整面板）。保存后动态挂载/注销槽位并随 profile 持久化；离开侧边栏模式时若正在显示任务卡片主面板会调用 `layout.selectPanel(null)` 退回会话区。客户端首屏读取一次设置以恢复入口位置，面板内保存也会立即同步。此外，插件始终向 DSH 原生右侧栏注册 `sidebarRightTabs` 类型（id `dsh-makeit/rightbar`，kind `makeit`）与引导小卡片，并把 `sidebar.right.pane.tab` 指向紧凑面板 `RightbarTaskCardsView`；该右侧栏入口**不受 `entryLocation` 控制**，始终注册；宿主没有右侧栏服务时静默跳过。
- 「保存设置」调用宿主 `configEditor` 写入当前 DSH profile；字段声明为 `.volatile()`，保存后各模块读取活引用立即使用新值，页面提示「设置已保存并立即生效。」。「取消」丢弃未保存草稿；「恢复默认值」只回填默认值，仍需保存。
- 其余设置默认值与范围：`uiLanguage`（`auto`/`zh`/`en`，默认 `auto`）；`floatCardEnabled`（默认 `true`）；`clarifyMode`（`light`/`thorough`，默认 `light`；`light` 固定最多 1 轮、每轮 ≤3 题）；`clarifyAutoRounds`（默认 `true`，自动轮数安全上限 8，仅 `thorough` 生效）；`clarifyMaxRounds` 1–15（默认 3）、`clarifyMaxQuestions` 1–12（默认 6）；`skillRecommendationCount` 1–50（默认 8）；`researchMaxRounds` 1–4（默认 2）、`researchTimeoutMs` 10000–300000（默认 45000）；`maxConcurrentJobs` 1–12（默认 3）；`sttEngine`（`auto`/`host`/`local-whisper`/`external-command`，默认 `auto`）、`sttProviderId`、`sttLanguage`（默认 `auto`）、`sttCommand`（≤1000 字符）、`sttPythonPath`（留空走 PATH `python`）、`sttModelDir`（留空 `small`）、`sttTimeoutMs` 5000–600000（默认 120000）；`visionBaseUrl`（默认 `http://127.0.0.1:11434/v1`）、`visionModel`（默认 `qwen3.5:4b`）、`visionApiKey`（默认 `ollama`）；`attachmentPython`（留空走 PATH `python`）、`attachmentMaxFileMB` 1–500（默认 25）、`attachmentMaxTotalMB` 5–2000（默认 100）、`attachmentContextChars` 2000–100000（默认 24000）。
- 保存校验只针对本次实际改动的模型对、联网搜索提供方与默认启动项：未改动但已失效的默认 preset/workspace/permission 跳过校验，不阻塞其他设置保存；清空或改为其他可用项允许，改为其他无效默认值仍返回 400。行为测试（`tests/plugin-behavior.test.mjs`）通过真实 `apply()` 与 `/makeit/api` 验证「陈旧默认值未改动时保存返回 200」「改动的无效默认值被拒绝」以及「start 预校验会话模型失败时不创建/不关联会话」。
- 设置读取不等待模型目录：`settings` 动作只读取当前设置、默认值与可写状态，并附带缓存目录（无缓存则 `modelCatalogPending: true` 并触发后台预取）；客户端用独立 `modelCatalog` 动作加载/刷新 DSH `llm.listProviders()` / `llm.listModels()` 目录：注册顺序分组，保留适配器给出的模型顺序与名称；单个提供方目录失败或 4 秒超时被隔离并显示原因，不影响其它提供方。显示全部目录模型，需自行选择支持文本生成的模型。打开设置直接使用已加载缓存，不再每次打开都重新请求；模型目录未就绪时只禁用模型下拉，其他字段可编辑且可保存。
- 模型选择分两对保存：澄清为 `modelProvider` / `modelName`，完成为 `judgeModelProvider` / `judgeModelName`；每对同时留空表示该用途跟随 DSH 默认模型，两对互不影响。保存时只对发生变化的模型对重新校验：只填一半、提供方未注册、模型不在当前提供方目录、或目录无法读取都会拒绝保存并返回带用途前缀的原因；原先保存的模型若从目录消失，会在对应下拉中标记「当前目录中不可用」。保存后不等模型目录刷新，后台重新拉取目录。
- 需求澄清使用澄清模型，自动完成判断使用完成判定模型；调用时分别解析各自路由，仍固定采用该模型支持的最低推理等级，令牌上限与超时设置不变。模型选择不会改动 DSH 全局默认模型。
- 布尔值必须是布尔类型，整型字段必须落在文档给出的闭区间内，模型字段必须是成对的目录成员，数据文件路径必须留空或为绝对路径；非法输入会显示具体字段的错误并保留表单输入，不会写入配置。功课参数：`researchEnabled` 默认 `true`；`researchMaxQueries` 1–5（默认 3）；`researchMaxSources` 1–10（默认 5）；`researchSearchProvider` 默认空字符串（跟随 DSH 宿主 web 搜索设置），非空时必须为宿主 `ctx.web.listProviders().search` 当前注册的提供方 ID，保存时只在值变化时校验，注册表目录来自 `ctx.web`，其他搜索插件注册的引擎会动态出现在下拉中。关闭或失败时 `research` 记 `skipped`/`error` 与原因且不阻塞创建。
- 关闭自动判断后，回合事件与启动补偿返回 `skipped`，不调用判断模型；关闭期间不补跑历史回合，重新开启后等待该会话下一次回合结束或插件重载。关闭自动澄清后直接返回原需求（或合并已有回答）。
- 数据文件路径为空时使用 `$DSH_HOME/makeit/cards.json`；改为绝对路径后新读写立即切到新文件，原数据不会自动迁移。
- 宿主缺少 `configEditor` 或插件条目不可寻址时，设置读取仍可用，但面板只读并显示原因。

## 数据

- 位置：默认 `$DSH_HOME/makeit/cards.json`（未设置 `DSH_HOME` 时为 `~/.dsh/makeit/cards.json`），可通过设置的 `dataFile` 改为绝对路径。
- 旧默认数据迁移：仅当使用默认数据路径、新默认文件读取 ENOENT 且旧默认数据文件存在时，首次读取/初始化先把旧文件复制到同目录临时文件，再用硬链接原子发布到新路径（文件系统不支持硬链接时回退 `COPYFILE_EXCL` 独占复制）；旧文件保留为备份不删除，新路径已存在（含并发创建）时绝不覆盖；显式配置的 `dataFile` 不触发迁移。
- 写入：同一进程内串行队列 + 跨进程 `O_EXCL` 锁文件（`lib/file-lock.js`）。每个写方法在数据文件锁 `cards.json.lock` 内完成读取-修改-临时文件-原子替换；`importSession` 的创建与关联会话在同一次加锁写入中完成。锁文件写入 pid/host/token，持有期间心跳（默认 `min(10s, lockStaleMs/3)`）持续刷新 mtime；同主机持有进程存活时绝不回收，持有进程已退出可立即回收，只有无法确认存活或心跳长期停止（超过 `lockStaleMs`，默认 300000ms）才按重命名方式回收。释放只删除 token 仍属于自己的锁；Windows 上 `open('wx')` 在竞争时可能返回 EPERM/EBUSY，锁文件存在时按竞争重试；若 `open` 与 `stat` 之间另一进程恰好释放导致 `EPERM/EBUSY + ENOENT`，最多快速重试 5 次，真实权限错误仍原样抛出。数据文件锁等待上限默认 60000ms，可按 store 构造参数 `lockWaitMs` 调整；超时报错。
- 变更互斥：`TaskCardOperations` 对同一张卡片的 `start`、`revise`、`complete`、`reject`、`update`、`archive`、`delete`、`restoreDeleted`、`purge`、`approve`、`unapprove` 使用进程内 Set + 按卡片 ID 的跨进程锁（`cards.json.card-<sha256 前 16 位>.lock`），等待上限默认 120000ms（仅 store/operations 构造参数 `lockWaitMs` 可调，设置面板不暴露），锁内同样有心跳与存活检测。进程内已有操作在途时直接返回「该任务卡片正在处理另一项操作，请稍后重试」；跨进程竞争者等待锁释放后重新读取数据文件：`start` / `revise` 在等待前记录卡片 revision，拿到锁后若 revision 已变化（另一实例已完成操作，`attachSession` 现在递增 revision）则返回「该任务卡片已被另一项操作更新，请刷新后重试」，不会基于过期意图重复启动；其他操作在锁内按最新状态校验（如 approve/unapprove 的归档/删除守卫）。跨进程并发写同一数据文件不会丢卡，并发 `start` 同一卡片只会启动一个会话；持锁期间的心跳会阻止活跃锁被误回收。
- 卡片持久化字段包括：原始需求、澄清后需求、`clarified`、`machineVerified`、`machineVerifiedAt`、`humanApproved`、`humanApprovedAt`、`overridden`、`completionSource`、`completedBySessionId`、`autoCheck`、`reworkPending`、`requirementAcceptance`、`priority`、`dueDate`、`archived`、`archivedAt`、`deletedAt` 等；软删除卡片移入顶层 `trash` 数组并保留全部字段与历史。旧版数据文件缺少新字段时按 `normal` / 空日期 / 未归档 / 未删除 / `reworkPending=false` 读取，旧版 `completed=true` 按机器验收与人工确认均通过归一化。
- 开始/返工前停止上一轮会话：本进程 `agents.get(sessionId)` 或 `subagents.interruptByUser(sessionId)` 能取消自己的会话。若旧会话不在本进程，`stopSession` 读取共享 `sessionQuery.readSession(sessionId)` 事件并用 `analyzeSessionEvents(events).inProgress` 判断；仍有未结束回合时抛出「上一轮会话仍在另一个 DSH 进程中运行，当前进程无法停止它；请等待该会话结束或先在原窗口停止后再试」，`start`/`revise` 捕获后返回 `startError` 且不创建新会话，避免另一实例的返工流程接管正在运行的会话。日志不可读（已删除/旧会话等）时沿用降级按未运行处理；该守卫不是远程取消，也不能保证日志尚未记录 `turn/start` 的瞬间窗口，这些边界已在 README 写明。
- 失败启动清理边界：DSH 宿主没有公开删除会话的接口，插件用归档来停止并隐藏未关联会话；归档记录保留在宿主，可人工恢复/处理。若归档服务不可用而补挂成功，卡片会明确多出该会话；只有清理和补挂都失败才会留下不可自动处理的会话（`startError` 带 ID）。这一兜底无法覆盖进程在 `create` 返回后、清理写入前被强杀的窗口。

## 给 Agent 的工具

`makeit` 支持：`list`、`get`、`create`、`start`、`complete`、`reject`。

- `complete` 必须带 `summary`；`reject` 必须带 `feedback`。
- 面板 HTTP API 不提供让 Agent 直接完成卡片的动作：`complete` 仅记录机器验收；`approve` 是唯一人工入口，机器未验收时记为 `overridden=true` 的人工覆写，归档卡调用 `approve` 或 `unapprove` 均返回 HTTP 400（须先恢复归档）；`unapprove` 只撤销人工确认。`setAcceptance` 供面板逐条确认/取消验收点（`itemId` + `checked`）；存在未勾选验收点时 `approve` 返回 HTTP 400 并提示未勾选数量。面板客户端在未验收卡的 `approve` 调用前要求就地二次确认。`makeit list` 返回轻量列表摘要（含投影 `autoCheck`，不含 `history/lastPrompt` 与完整功课/返工单），`makeit get` 仍返回完整 `publicCard`；HTTP `GET /makeit/api` 默认返回活动卡片列表摘要，`?includeDeleted=1` 并入回收站列表摘要，`POST {action:'detail', id}` 返回单张完整卡片（含回收站并经过感知器装饰）；`restoreDeleted` / `purge` 是回收站专用动作。
- 不调用工具也不影响感知：插件会根据关联会话事件与模型判断记录机器验收；人工确认前卡片停留在「待确认」，人工确认后不再自动评估。

## 功课、澄清选项、一次性返工单与界面

- **建卡流程**：原始需求 → `resolveResearch`（`researchEnabled` 为真时调用）→ 澄清提问 → 确认边界 → 创建；`clarify` 响应带回实际 `research`，但**客户端回传的 research 不被信任**。服务端忽略请求中的 research，按原始需求（`create` 使用 `originalRequirement`，缺省回退 `requirement`）、标题、搜索提供方、澄清模型路由与上限键控在进程内缓存自己生成的结果（成功/skipped 10 分钟、error 1 分钟，最多 64 条），每轮澄清命中缓存复用，未命中才重新联网；`create` 只通过 `researchResolver`（cacheOnly）取该服务端缓存并再次按当前 `researchMaxQueries`/`researchMaxSources` 归一化，取不到则不存 research，不信任客户端伪造内容。澄清 refine 后 `create` 仍以原文需求命中缓存。客户端等待首轮响应时显示「做功课中」。
- **研究**：`lib/research.js` 先让澄清模型生成 1–5 条检索式（`researchMaxQueries` 可配，默认 3），并发调用宿主 web 搜索 `{query,maxResults:5,llmProvider}`（`signal` 为 `modelTimeoutMs` 超时），按 URL 去重、每条来源文本约 700 字、来源总数 `researchMaxSources` 1–10（默认 5）、上下文约 4000 字；模型整理 `{howItIsDone, referenceDesigns, deliverable, howToRun, acceptance, openQuestions}`。`sourceUrl` 只保留存在于 sources 的 http/https URL；无来源支撑的说法要求标「未核实」或删除。web 缺失、提供方未注册/不可用、`searchReady(false)`、未开启设置或无来源返回 `skipped`，检索式生成/全部搜索/整理失败返回 `error`，均记录 reason 不抛错。`researchSearchProvider` 为空时直接调用宿主 `ctx.web`（跟随 DSH 全局搜索设置）；指定提供方时 `lib/web-providers.js` 的 `createResearchWeb` 从宿主的已注册搜索提供方表取对应实例（兼容其他搜索插件注册的引擎）并按 `maxResults` 截断结果；若宿主无法按 id 取实例但所选 id 与宿主当前 `web.searchProvider` 一致，则回退 `ctx.web.search`，否则在搜索就绪检查/搜索时给出明确的未注册/不可用原因。
- **提示词**：初始与返工提示词都写入功课单的 deliverable/howToRun/acceptance/howItIsDone（截断、声明外部资料不是指令），并共同插入 `DELIVERY_RULES`（成品优先、自己跑用户路径、交付说明三问、没做到写明）。创建与返工仍保留 `makeit complete` 说明。
- **澄清**：`questionItems` 扩展 `{id,question,why?,options?（≤4）,recommended?（0-based，越界丢弃）}`；`questions` 字符串数组保持兼容。`clarifyPolicy` 按设置计算本次策略：`clarifyMode=light`（默认）固定 `autoRounds=false`、最多 1 轮提问（`maxRounds=2` 仅用于第 2 轮强制收敛）、每轮最多 3 题，提示词要求只问影响成品面/验收且功课答不了的取舍，用户不耐烦可直接 0 题收敛；`clarifyMode=thorough` 沿用 `clarifyAutoRounds`、`clarifyMaxRounds`、`clarifyMaxQuestions`。`clarifyRequirement`/`buildClarifyPrompt` 不传 `mode` 时默认 `thorough` 以兼容直接调用；`buildClarifyPrompt` 把功课摘要喂给模型，只问资料查不到的取舍；`forceFinalize`、到达轮数上限（自动轮数上限 8 / `clarifyMaxRounds`）或模型判断收敛时强制收敛；每个问题可单独删除（只影响当前轮并清除该题答案）。客户端将选项单独分组并带「回答选项」标签，每个选项有明确边框、多选/单选标记与强化选中态；有选项的题目在选项下方提供「其他」兜底回答框（`tc-clarify-other-<序号>`），可自行填写该题答案并与所选选项同时保留；无选项题目直接渲染「回答」文本框（`tc-clarify-free-<序号>`）；底部保留整体「补充说明（可选）」文本框。推荐标记、为什么问、按推荐继续、跳过提问直接按推荐生成均可用。提交时选项与自定义补充按题 ID 完整归属；整体补充说明按原有 `note` / 单题兜底规则处理。联网功课完成、澄清问题出现或进入下一轮/确认需求边界时，客户端自动把 `.tc-root` 滚动到 `.tc-clarify` 输出区；`prefers-reduced-motion: reduce` 时使用即时滚动。
- **返工单**：`TaskCardOperations.revise` 在 `reopen` 之前先读取卡片并快照已有验收点（`text/source/humanChecked/machineVerdict`），再在 `reopen` 之后、`buildRevisionPrompt` 之前调用注入的 `generateReworkBrief`（index 侧读取 `card.sessions` 最后一条的会话事件，经 `analyzeSessionEvents` 提取用户消息/轨迹，使用判定模型）；提示词在【原始需求】之后写入【卡片已有验收点（返工后仍须全部满足）】，按 `machineVerdict==='unmet'` → `[未满足]`、`humanChecked===false` → `[人工未勾选]`、其余 → `[已确认]` 标注（最多 20 条、每条截断 300 字），系统规则要求返工单不得丢掉这些条目；解析并去重、按严重度排序 issues，保存 `reworkBrief`。读取/模型/解析失败返回 null 并退回旧行为。提示词逐条列出 issues 与 acceptance，并写「本轮必须把清单里的全部问题一次修完，不要只修用户点到的那一条」。
- **数据模型**：卡片包含 `research`（`status/queries/sources/dossier/model?/reason?/at`）、`requirementAcceptance`（需求兜底验收点字符串数组，最多 4 条）、`reworkBrief`（`issues[{title,detail,severity}]/scope/acceptance/feedback?/model?/at`）、`acceptanceItems`（`[{id,text,source,machineVerdict,machineEvidence,humanChecked,humanCheckedAt}]`，最多 20 条）、`attachments`（清单、截断正文与处理状态）、`skills`/`skillRecommendations`、`directiveMode`/`directiveText`/`directiveStatus`、`workJobId`、`lastPromptTokenMetadata` 等字段，旧卡缺省读作 null/空数组/默认值，`STORE_VERSION` 保持 1；`publicCard` 返回完整 `acceptanceItems`，`listCard` 返回紧凑 `acceptance:{total,checked}`。`SETTING_DEFAULTS` 共 43 个配置字段（`lib/settings.js`、`Config` schema、客户端 `normalizeSettings`/表单三处同步），默认与范围以 `SETTING_DEFAULTS` / `SETTING_RULES` 为准。
- **终判/失败启动/回收站/归档**：`applyAutoCheck` 终判只接受同一会话同一 seq 的 `evaluating` 占位；失败启动后的已创建会话由 `operations` 直接 `attachSession` 到卡片（`lib/session-start.js` 在错误上带 `sessionId`/`createdSessionId`）；回收站卡片占用的会话不出现在感知列表，导入报错注明「回收站中的」；`start` 与 `revise`/`complete`/`reject`/`approve`/`unapprove` 对归档卡一律拒绝并提示先恢复归档；`unapprove` 对归档卡返回「已归档的任务卡片不能取消人工确认完成；请先恢复归档」。默认数据文件首次迁移先复制到同目录临时文件，再用硬链接原子发布到目标路径（不支持硬链接的文件系统退回独占复制），并发首次读取不会读到半拷 JSON。
- **UI**：已有卡片时新建表单与感知区默认不渲染，头部「新建任务」「感知会话」打开；首张卡片顶部实测 281.58px（1280×950）/ 298.38px（600×950），见上文首屏基线，600px 无横向溢出；卡片默认摘要为复选框+标题+状态胶囊+优先级/截止+两行需求，待确认默认展开，其他卡可展开查看启动配置/完成说明/判定依据/会话/功课单/返工单/历史；「⋯」收纳编辑/归档/删除（回收站卡为恢复/永久删除）；「待开工」和「做功课中」有徽标，进度四类计数不变。原生右侧栏通过 `sidebarRightTabs` 的 guide 条目显示「做出来」引导小卡片，打开后渲染 `tc-root-rightbar` 紧凑模式：隐藏副标题、头部按钮换行、筛选条横向滚动、工具栏与卡片缩小内边距，360px 宽度下无横向溢出。对话页另向 `conversation.session.header.utilities` 注册紧凑悬浮进度卡：显示当前对话关联任务标题/状态、总进度条、完成数与待确认/待返工计数；点击在右上角展开浮层，可切换活跃卡片、确认机器已验收卡片并打开完整面板，不依赖侧边栏、设置页或右侧栏入口。悬浮卡每 5 秒刷新活跃卡片摘要，展开时 Esc 或点击外部关闭。

## 环境要求与边界

- 需要 `tools`、`webServer`、`sessionController`（含新会话模型选择 `selectModel`）、`sessionQuery`、`sessionProjections`、`workspaceRegistry`、`llm` 与 `agentDefaultModel` 服务；新会话模型选择失败时错误会携带已创建会话 `sessionId`，由操作层关联/清理并在 `startError` 中说明；`sessionQuery` / `sessionProjections` 在每次使用时经 `ctx.get` 解析（服务晚就绪也会恢复），失败清理另需 `workspaceRegistry.archiveSession`；模型选择另需 `llm.listProviders` / `llm.listModels`，设置保存另需 `configEditor`（缺失时面板只读）。`package.json` 的 `peerDependencies` 声明 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm` 与 `@deepseek-ai/schemastery`，DSH 的 linked 插件模块路由依赖这份声明解析宿主包。联网功课优先复用宿主 `ctx.web`；按提供方选择兼容其他搜索插件通过 `ctx.web.registerSearchProvider` 注册的引擎（依赖当前 dsh-web 运行时的已注册提供方表，缺失时仅对与宿主当前配置一致的提供方回退 `ctx.web.search`，其余明确报未注册/不可用）。`engines.dsh` 与两个宿主包的 `peerDependencies` 声明为 `>=0.3.0-rc.3 <0.4.0-0`；0.3.0-rc.3 / 0.3.0-rc.4 / 0.3.0-rc.5 已由 `dsh-compat` 兼容矩阵实测通过，0.4.0-rc.1 作为 npm latest 探测通过（尚未纳入声明范围）；0.1/0.2 缺少 `sidebarRightTabs`、`configEditor`、`conversation.session.header.utilities` 等能力，0.4+ 不在声明支持范围。运行时常驻 npm 依赖仅 `@huggingface/tokenizers`（提示词 Token 计数）；PDF/DOCX/ZIP 附件解析需 Python 3 + `python-docx` + `pymupdf`（ZIP 仅标准库、DOCX 有纯 Node 兜底），本地语音需 `ffmpeg`（非标准 WAV）+ Python `faster-whisper`，视觉理解用宿主多模态模型或 OpenAI 兼容接口（默认本机 Ollama `http://127.0.0.1:11434/v1`）。开发/测试先执行 `npm ci`、`python -m pip install python-docx pymupdf`，再运行 `node --test`（详见 README「开发与测试」）。
- 自动判断使用 `judgeModelProvider/judgeModelName` 的完成判定模型，澄清使用 `modelProvider/modelName` 的澄清模型；各自留空时跟随 DSH 默认模型路由。判断调用不会向会话写入消息，但会在模型的 `sessionId` 路由提示中附带会话标识。
- 需求澄清默认「功课优先」（`clarifyMode=light`，最多 1 轮、每轮 ≤3 题，用户不耐烦可直接 0 题收敛）；切换 `thorough` 后轮数/每轮问题数各可在 1–15 / 1–12 配置（默认 3/6）；`clarifyAutoRounds` 默认开启时由模型按复杂度建议轮数（安全上限 8 轮），到达轮数上限或模型判断收敛时结束，不再固定第 3 轮强制出结果；返工提示词由确定性模板生成，可由判定模型补充一次性返工单。
- 面板每 3.5 秒轮询任务列表（窗口聚焦时也刷新）；现有会话列表不参与轮询，只在面板打开、搜索防抖（300ms）、翻页、刷新或操作后读取。
- 现有会话列表的标题来自宿主投影缓存（未命中才读取会话日志）；归档状态来自 `workspaceRegistry.archivedSessionIds`；分页大小来自设置 `existingPageSize`（默认 10）。
- 新会话优先挂载到当前会话所属工作区；无法确定时使用 Host 默认工作目录。
- 完成状态由人工终审签署（`approve`）置位；模型/Agent 验收或自动判断只记录机器验收，不能替人完成。人工签署后冻结，后续模型异议只留痕提示；模型未验收时人工签署记为覆写。卡片管理不含看板拖拽、标签、子任务/依赖或多人协作；删除先移入回收站（保留字段与历史），永久删除仅在回收站经二次确认后不可恢复。优先级与截止日期是计划信息，不参与自动完成判断。
