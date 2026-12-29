# 输入区拖入附件（dsh-makeit）

在「做出来」面板的新建任务输入区（`.tc-compose`，展开后的整个新建表单）中，可以把系统文件管理器里的文件直接拖进来；与「添加附件」点击选择进入同一个附件队列，随澄清、建卡或后台做功课一起发送。

## 在哪里看

- 打开「做出来」→「新建任务」展开输入区；把文件拖到输入区上方，整个输入区出现虚线遮罩与提示；松开后附件按顺序进入「附件处理状态与清单」。
- 图片显示缩略图，非图片显示扩展名文件卡片；每项有名称、大小、状态与「✕」移除按钮；工具栏有「清空附件」。
- 截图与真机日志见 [`evidence/drag-attachments/`](../evidence/drag-attachments/)。

## 宿主规则与复用接口

宿主侧参照了以下现有实现（均来自运行中 DSH NEXT 的 `app.asar` 源码）：

| 宿主包 | 复用的行为/规则 |
|---|---|
| `@deepseek-ai/dsh-attachment` | 图片白名单 `image/png`、`image/jpeg`、`image/webp`、`image/gif`；默认图片限额 `50 MiB/张`、`20 张/消息`、`200 MiB/消息总量`；`ctx.attachments.saveImages` 按内容（sha256）保存并返回 `ImageAttachmentRef`；通用文件原样保存、宿主不设类型/大小限制。 |
| `@deepseek-ai/dsh-client-ui-attachment` | 草稿附件栏的展示思路（缩略图/文件卡/移除）与拖放遮罩；`drop-events.ts` 的 document 级拖放监听和 `dragDepth` 嵌套计数。 |
| `@deepseek-ai/dsh-client-ui-conversation` | 输入框附件准入与发送链路：`addFiles` 入队、`createDrafts`、上传/移除/粘贴、`sendSession` 携带附件；本插件没有另建上传协议。 |

插件内的实际链路保持既有接口：

- 读取：`FileReader.readAsDataURL` → base64。
- 解析：`POST /makeit/api { action: 'processAttachments', attachments }` → 后端 `createAttachmentRegistry().processBatch`（`lib/attachments.js`）。图片在 `handleImage` 中调用宿主 `hostAttachments.saveImages`，返回 `attachmentId`（`sha256:…`）、`attachmentRef` 与 `preview`；文本/PDF/DOCX/ZIP 走既有解析器。
- 发送：澄清 `action: 'clarify'` 带 `attachmentContext`；建卡 `action: 'create'` 带 `attachments`（`{items, contextText, counts}`）；后台做功课 `action: 'createWorkJob'` 带 `attachmentResult`（不再重传原始 base64，后端不重复解析）。
- 移除/清空只改当前队列；发送时由 `buildAttachmentResult` 按当前队列重新组装 `items` 与 `contextText`，被移除项不会残留在消息里。

## 类型、大小、数量规则

- **图片**：仅 PNG/JPEG/WebP/GIF（按 MIME 或扩展名判定，与后端 `classify` 一致）。单张 > 宿主 `maxImageBytes`、累计图片数 > `maxImagesPerMessage`、累计图片字节 > `maxMessageImageBytes` 时逐项提示并跳过。
- **非图片**：沿用插件既有解析范围（TXT/MD/Markdown 等文本、PDF、DOCX、ZIP）。其他类型（如 `.exe`、`.bmp`、`.svg`、`.heic`、`.mp4`）由后端返回 `unsupported`，前端明确提示原因并跳过，不进入消息。
- **宿主未定义的限制（实际采用）**：非图片单文件默认 `25 MB`、单条消息附件总量默认 `100 MB`（沿用插件设置 `attachmentMaxFileMB` / `attachmentMaxTotalMB`，可在设置面板调整）；单批最多处理 100 个文件（前端按批切分，后端单批上限 100）；单附件正文上限 `attachmentMaxSingleChars` 默认 20000 字符（6000–100000），附件上下文总预算 `attachmentContextChars` 默认 24000 字符（2000–100000），超出时摘要显示保留/原文字符数并标注已截断。
- 前端按「已有队列 + 本批」累计校验，避免连续拖入绕过单条消息的图片数量/总量上限；后端 `processBatch` 再按批兜底，并把合并宿主规则后的真实限额通过 `limitsApplied` 返回前端。

## 在设置面板修改图片识别模型

打开「做出来」→「设置」→「辅助模型」→「图片识别（视觉理解）」，可直接修改三个字段（保存后立即生效，不需要重启）：

- **图片识别接口地址（OpenAI 兼容）**：默认 `http://127.0.0.1:11434/v1`（本机 Ollama）；云端接口通常以 `/v1` 结尾。
- **图片识别模型**：默认 `qwen3.5:4b`；也可填 `qwen-vl-plus` 等支持图片输入的模型，留空恢复默认。
- **图片识别 API Key**：密码框，默认 `ollama`（本机 Ollama 用）；云端填对应 API Key（保存在本机插件配置中）。

图片会优先交给上方「需求澄清使用的模型」——前提是该模型声明支持 `image` 输入且宿主附件服务可用；否则调用这里配置的 OpenAI 兼容视觉接口。截图见 [`evidence/drag-attachments/vision-settings.png`](../evidence/drag-attachments/vision-settings.png)。

## 去重与失败策略

- **去重**：对读取到的文件内容（base64 解码后的字节）计算 SHA-256（`crypto.subtle.digest`），与已有队列和同批文件比对；不可用时退化为 base64 全量比较键。内容完全相同（与文件名无关）→ 跳过并提示「内容与已添加的『xxx』完全相同，已跳过」；同名但内容不同 → 允许同时进入队列。队列项保存 `_contentHash` 供后续拖入/点击选择比对。
- **读取/校验失败**：逐项读取与校验，失败项（读取失败、超限、重复、后端不支持/解析失败）只跳过该项并给出逐项提示，不影响同批其他合法附件，不清空已输入文字。
- **发送失败**：保留输入文字与全部附件，错误提示在表单错误区；重试时使用当前队列重新组装发送，不重复追加附件。发送成功后清空文字、附件队列与提示。

## 验证记录（2026-12-25）

- 单元测试：`node --check client.js` 通过；`node --test` 共 252 项全部通过（新增 5 项客户端行为测试与 4 项后端测试）。
- 热重载：`include:task-cards` disable/enable 均 HTTP 200、`ok:true`；首页 `rev=56a20dd71710` 的服务端 bundle 200，新增符号计数与本地一致。
- 真机 E2E（Chrome 1280×950，真实 DSH 页面）：44 项断言全部通过，`pageErrors=0`、`consoleErrors=0`。覆盖：拖入高亮/拖离清除/嵌套子元素移动不闪烁、CDP 原生文件拖拽单拖图片、多拖图片+文本、连续拖入保序、完全相同去重、同名不同内容允许、部分失败（不支持类型/超限文件）逐项提示且合法同批文件照常加入、单个移除、清空、点击选择与拖拽混用、发送失败保留文字与附件、重试成功且不重复追加、成功后清空。
- 后端数据核验：隔离作业的 `attachments.items` 正确保存 `photo-a.png` / `photo-b.png`（带宿主 `attachmentId`）与 `contextText`；修复了 `lib/jobs.js` 中 `attachmentResult` 参数名不匹配导致后台作业丢失附件的问题。
- 宿主贴图混用：在宿主聊天输入框粘贴 PNG，宿主草稿缩略图正常出现（blob 预览），无控制台错误；插件拖入图片走宿主 `ctx.attachments` 保存并返回 `sha256:` 引用。
- 隔离与恢复：验收前备份设置与 6 张真实卡片；`dataFile` 切到临时目录后通过真实 API 验证只写临时文件；结束后恢复 `dataFile: ""`，独立新进程回查基线卡片字段无差异、真实 `work-jobs.json` 未变。验证期间另一并发会话在隔离目录创建了卡片「dsh-makeit的演示用图」，已按原 id/字段合并回真实库保留（真实库 7 张 = 基线 6 张 + 该并发卡片 1 张）。
- 设置面板：新增「图片识别（视觉理解）」三个字段后，单元测试共 253 项全部通过；真机验证设置面板渲染出 `http://127.0.0.1:11434/v1`、`qwen3.5:4b` 与密码框形式的 API Key，修改模型并保存后接口回读为新值，再改回原值保存后恢复原值、其他设置不变，`pageErrors=0`、`consoleErrors=0`。

## 已知边界

- 拖入文件夹不会被展开为目录内文件（`dataTransfer.files` 不递归）；文件夹项按普通文件处理，通常因 0 字节/不支持类型被跳过。
- 宿主附件存储按内容寻址、不提供删除接口；验证用的几张测试 PNG 会留在宿主 `<DSH_HOME>/attachments/v1` 中（内容寻址，相同内容只存一份）。
- 真实 E2E 的成功发送走「后台做功课」真实后端并已取消隔离作业；主建卡/澄清的真实模型调用未在真机中触发（避免在真实实例调用模型），其附件透传由单元测试与后端路由测试覆盖。
- 读取失败（FileReader error）与图片数量上限的逐项提示由单元测试覆盖；真机 E2E 覆盖了不支持类型、超限文件、完全重复三种部分失败。
