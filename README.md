# PluginIndex

InkCanvasForClass 插件索引。插件条目位于 `index/plugins/*.yml`，`index.json` 由 GitHub Actions 自动生成，请勿手动修改。

## PR 自动审批

仓库内置「两段式」自动审批：

1. `.github/workflows/auto-approve-classifier.yml`：在 PR 事件上运行（`opened` / `reopened` / `synchronize` / `ready_for_review`），只有只读权限、不执行 PR 代码，只负责在完成时触发下一个工作流；
2. `.github/workflows/auto-approve.yml`：由分类工作流的 `workflow_run` 事件触发，拥有写权限，通过 GitHub API 读取 PR 文件并分类——当 PR 只修改已有插件条目的 `version`（版本号）或 `description`（插件描述）时，自动批准、合并，并重新生成 `index.json`。

之所以拆成两个工作流，是因为 GitHub 默认禁止公开仓库的 PR 事件直接使用带写权限的 `pull_request_target`；`workflow_run` 方式不依赖该策略，也不需要在仓库里额外开放事件权限。

- 只允许修改 `index/plugins/` 下已存在的条目，且条目里的 `id` 必须与文件名一致，`version` 必须是数字版本号（如 `1.4.0`）。
- 以下改动一律转人工审核：下载地址、入口程序、权限、依赖、新增 / 删除插件、修改工作流或其它文件。
- 安全模型：带写权限的工作流只 checkout 默认分支，PR 文件按纯文本读取比较，绝不执行 PR 代码；批准和合并都会锁定 PR 的 head SHA，检查期间若有新提交则中止本次自动审批，由下一次 push 触发重新检查。
- 来自 fork 的 PR 在 `workflow_run` 里可能拿不到 PR 列表，脚本会按 head 提交在开放 PR 中查找。
- 首次贡献者的 PR 需要维护者先批准运行只读分类工作流，批准后自动审批才会继续。

可通过 **Settings → Secrets and variables → Actions → Variables** 调整：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `AUTO_APPROVE_ENABLED` | `true` | 设为 `false` 关闭自动审批 |
| `AUTO_APPROVE_MERGE` | `true` | 设为 `false` 时只自动批准，不自动合并 |
| `AUTO_APPROVE_FIELDS` | `version,description` | 允许自动通过的字段（逗号分隔） |

部署前提：在 **Settings → Actions → General → Workflow permissions** 勾选 **Allow GitHub Actions to create and approve pull requests**，否则工作流无法批准 PR（会在 PR 里留言提示）。如果分支保护要求维护者本人批准，可添加 `AUTO_APPROVE_TOKEN` secret（Fine-grained PAT，需要 Contents / Pull requests / Issues / Actions 读写）并在工作流中引用，具体见工作流注释。

本工作流合入 `main` 后才生效；对工作流自身的修改同样需要人工审核。

### 对已存在的 PR 补跑

工作流上线前就已经打开的 PR 不会被自动检查。可以在 **Actions → Auto Approve Plugin Updates → Run workflow** 中填入 PR 编号手动补跑，也可以关闭后重新打开该 PR。

### 本地测试

```bash
node --test .github/scripts/auto-approve.test.js
```
