# DSH 兼容性矩阵

[工作流](workflows/dsh-compat.yml)读取 npm 已发布版本和插件的 `engines.dsh`。支持范围内的版本标为 `in-range`。范围外的 `probe` 只在临时检出目录里把目标版本追加到插件声明，保留原开发依赖版本，测试结果不会自动修改仓库或发布插件。

## 触发方式

| 场景 | 选择规则 | Web 实测 |
| --- | --- | --- |
| PR | 每条主次版本线最多 5 个版本时全测，超过后测首尾和指定回归点 | 跳过 |
| 每 6 小时 | 支持范围、`latest`、`next` 及不低于支持下限的所有 RC 和正式版，按版本号去重 | 执行 |
| 每日 | `alpha` 标签指向的版本，已由支持范围或 `latest`、`next` 覆盖时跳过 | 执行 |
| 每周和发布前 | 支持范围内的全部已发布版本，忽略历史成功记录 | 执行 |
| 手动 | 仅测指定列表，留空时测支持范围和 `latest`、`next` | 执行 |

计划任务运行于默认分支。按北京时间，增量扫描计划在每天 02:17、08:17、14:17、20:17，Alpha 在每天 10:17，周检在周日 11:47。GitHub 可能延迟调度。可在仓库 Actions 变量 `DSH_COMPAT_PINS` 中填写以逗号分隔的已支持版本，指定 PR 的额外回归点。

## 手动回测

在 **Actions → dsh-compat → Run workflow** 中选择分支，填写 `probe_version`。例如 `0.2.x,0.3.x,0.4.0-rc.2` 会展开两条版本线的全部已发布版本（包括 Alpha 和 RC），再加入指定 RC。也可以使用 GitHub CLI。

```sh
gh workflow run dsh-compat.yml --ref main -f probe_version='0.2.x,0.3.x,0.4.0-rc.2'
```

本地安装开发依赖后，可用 Node.js 24 预览选择结果和运行规划器测试。

```sh
npm ci
DSH_PROBE_VERSION='0.2.x,0.3.x,0.4.0-rc.2' node .github/scripts/dsh-compat.mjs resolve manual
node --test .github/scripts/dsh-compat.test.mjs
```

## 阅读报告和重试

打开运行摘要，先看 `resolve` 的版本表，再看每个版本的依赖安装、Schemastery 版本及 peer 匹配、测试与 Web 状态。Web 检查把插件打成 tarball，用目标 DSH CLI 在独立配置目录安装，启动 Web，调用 API 创建、读取、编辑卡片，重启后检查持久化、删除及恢复。它不覆盖浏览器交互或真实模型执行。

- 只有每 6 小时的扫描会复用历史结果。成功任务的 `result.md` 保留 7 天，扫描在仓库最近 100 个 Actions 产物中匹配同一仓库、分支、提交、系统、架构、Node 版本及 DSH 版本。记录缺失、过期或查询失败时重测。
- 若 CLI、Tools、LLM、Web App、App Boot 或所需 Schemastery 尚未发布齐全，该版本显示 `pending`。缺失的候选依赖不会阻止其余任务运行。没有成功记录的版本会在下一次符合选择规则的扫描中重试。只通过手动指定的旧版本需要再次手动触发。
- 候选失败会在当次运行中报告，其他版本继续执行。[发布工作流](workflows/publish.yml)仅检查已声明支持的版本。支持范围内缺包、peer 规则冲突或必测任务失败都会阻止发布。发布时还会核对标签指向的提交、矩阵测试的提交和实际检出的提交。

## 如何正式加入候选版本

1. 在目标提交上手动实测精确版本。核对依赖与 Web 结果，并补验浏览器入口、会话执行、验收和返工。
2. 在 PR 中同步修改 `engines.dsh`、`@deepseek-ai/dsh-tools` 和 `@deepseek-ai/dsh-llm` 的 peer 范围。例如仅追加 ` || 0.4.0-rc.2`。DSH 启用 `includePrerelease`，npm 的默认规则更严格，扩大整段范围可能引入额外预发布版。保留仍受支持的开发基线，确认 Schemastery 的 peer 范围匹配。
3. 运行 `npm install --package-lock-only --ignore-scripts`，检查锁文件变化，并更新兼容性说明。再次手动运行该版本，确认它以 `in-range` 通过。矩阵不会自动创建 PR 或扩大支持范围。

兼容性任务仅需读取仓库内容，规划任务还需读取 Actions 历史。发布工作流只在实际发布任务中授予写入仓库和签发 OIDC 令牌的权限。兼容性测试不需要 npm 发布令牌或模型凭据。
