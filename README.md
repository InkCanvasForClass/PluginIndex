# PluginIndex

InkCanvasForClass 插件索引。插件条目位于 `index/plugins/*.yml`，`index.json` 由 GitHub Actions 自动生成，请勿手动修改。

## PR 自动审批

仓库内置 `.github/workflows/auto-approve.yml`：当 PR 只修改已有插件条目的 `version`（版本号）或 `description`（插件描述）时，工作流会自动批准、合并，并重新生成 `index.json`。

- 只允许修改 `index/plugins/` 下已存在的条目，且条目里的 `id` 必须与文件名一致，`version` 必须是数字版本号（如 `1.4.0`）。
- 以下改动一律转人工审核：下载地址、入口程序、权限、依赖、新增 / 删除插件、修改工作流或其它文件。
- 安全模型：使用 `pull_request_target`，但只 checkout 基线分支，PR 文件按纯文本读取比较，绝不执行 PR 里的代码；批准和合并都会锁定 PR 的 head SHA，检查期间若有新提交则停止自动合并。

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
