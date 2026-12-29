# 做出来（MakeIt）

**把想法做成看得见的成品 —— DeepSeek Harness 插件**

简体中文 | [English](README.en.md) · [详细说明](docs/DETAIL.md) · [更新日志](CHANGELOG.md)

**当前版本**：1.4.13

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
- **需求澄清与联网做功课**：默认多轮澄清（可切换快速模式、单题按推荐、多选 + 自定义补充、删除问题）；按需联网检索并整理带来源的功课单，搜索/模型不可用时降级不阻塞建卡。
- **执行与返工**：支持新会话或子智能体、工作区、权限与模型选择；自动感知会话回合并完成判定；模型/Agent 验收 + 人工签收双签；支持人工覆写、取消确认、一次性返工单与跨进程锁。
- **输入增强**：支持图片/PDF/DOCX/ZIP/TXT 等附件拖入解析、录音或音频文件转写（宿主 STT / faster-whisper / 外部命令）、视觉理解、后台并发做功课队列，以及输入框灰字智能补全。
- **技能与执行模式**：从本机技能目录检索并推荐技能，随提示词下发；可指定 `none` / `goal` / `plan` 执行模式。
- **Token 计数与预览**：按所选模型用 OpenAI 精确分词（`gpt-tokenizer`）、内置 DeepSeek/Qwen 分词器，或按需下载 Llama/Mistral/GLM 分词器；其余模型估算并标注 `≈`。确认页可预览预计 Token 与将发送的提示词。
- **Agent 工具与多种入口**：提供 `makeit` 工具（`list` / `get` / `create` / `start` / `complete` / `reject`）；支持侧边栏、DSH 设置页、原生右侧栏小卡片与对话页悬浮进度卡；界面支持中/英文。

## 安装

**兼容的 DSH 版本**：DSH NEXT `>=0.3.0-rc.3 <0.4.0-0`（`dsh-compat` 矩阵已实测声明范围内全部已发布版本 `0.3.0-rc.3` / `0.3.0-rc.4` / `0.3.0-rc.5`；`0.4.0-rc.1` 作为 npm latest 探测通过，尚未纳入声明范围），Node.js 24。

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
   { "action": "complete", "id": "<card-id>", "summary": "<完成了什么、如何验证>" }
   ```

   不通过时调用 `reject` 并填写 `feedback`。`complete` 只记录机器验收，最终完成仍须人工签收。

数据默认保存在 `$DSH_HOME/makeit/cards.json`（未设置 `DSH_HOME` 时为 `~/.dsh/makeit/cards.json`）；后台做功课队列在同目录 `work-jobs.json`。任务内容与凭据请勿提交到 Git。

## 设置

在面板右上角「设置」中调整以下分组（共 45 个配置字段，完整默认值、范围与校验规则见 [docs/DETAIL.md](docs/DETAIL.md)）：

- **界面与入口**：入口位置（`both` / `sidebar` / `settings`）、界面语言、悬浮进度卡、输入框智能补全
- **需求澄清与技能推荐**：澄清开关/模式/轮数/题数、技能推荐数量
- **辅助模型与视觉理解**：独立的澄清模型与完成判定模型（可跟随 DSH 默认模型）、视觉接口
- **新会话默认值**：Agent 预设、权限预设、工作区
- **自动感知、联网做功课、后台队列、语音与附件**：回合判定、搜索提供方与预算、并发上限、STT/附件参数；附件单文件正文上限 `attachmentMaxSingleChars`（默认 20000，范围 6000–100000）与总预算 `attachmentContextChars` 可分别调整
- **任务与数据**：数据文件路径、模型超时、轮询间隔、分页大小等

设置保存后立即生效并持久化到当前 DSH profile；模型下拉依赖模型目录按需加载，未就绪时仅模型下拉禁用。

## 环境与兼容性

- 兼容 DSH NEXT `>=0.3.0-rc.3 <0.4.0-0`；`dsh-compat` 矩阵（run `52489758596`，功能代码 commit `719c84e`）验证 `0.3.0-rc.3` / `0.3.0-rc.4` / `0.3.0-rc.5` 通过，`0.4.0-rc.1` 作为 npm latest 探测通过但不在声明范围；开发环境 DSH NEXT 0.3.0-rc.3 + Node.js 24。
- npm 运行时依赖：`@huggingface/tokenizers`、`gpt-tokenizer`；宿主包 `@deepseek-ai/dsh-tools`、`@deepseek-ai/dsh-llm`、`@deepseek-ai/schemastery` 由 `peerDependencies` 声明。
- 可选系统依赖：Python 3 + `python-docx` / `pymupdf`（PDF、DOCX 附件解析；DOCX 另有纯 Node 兜底）、`ffmpeg`（非标准 WAV 转码）、`faster-whisper`（本地语音转写）、OpenAI 兼容视觉接口或本机 Ollama（默认 `http://127.0.0.1:11434/v1`、`qwen3.5:4b`）。缺少对应依赖时仅禁用相应功能并给出原因。
- 更多行为边界、并发与安全约束见 [docs/DETAIL.md](docs/DETAIL.md)。

## 开发与测试

```sh
npm install                                 # 或 npm ci
python -m pip install python-docx pymupdf   # 生成附件测试样本
node --test                                 # 运行全部测试（当前 339 条）
```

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
