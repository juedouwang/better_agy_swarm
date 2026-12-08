# Better Swarm

[English](README.md)

Better Swarm 将 Antigravity 原生子智能体、Codex CLI、Claude Code 和自定义编程 CLI 接入同一个看板。它使用官方插件接口，无需修改 ASAR，也没有 npm 运行时依赖。任务简报、提及与 Git worktree 隔离沿用原生 Swarm 的协作方式。外部 CLI 默认沿用本地配置和权限，并在每轮任务结束后退出。纯 Antigravity 团队使用原生 `/swarm`。

## 快速开始

需要 Antigravity、Node.js 20 或更高版本以及 Git。请将要用的外部编程 CLI 加入宿主的 `PATH`。Board & Wake Sidecar 通过 `agentapi` 唤醒 Coordinator。

在源码目录中运行以下命令。

```sh
node scripts/install.mjs --copy
node scripts/install.mjs --status --json
```

Node 安装器将运行时文件部署到 `~/.gemini/config/plugins/better-agy-swarm`，Windows 默认复制安装。开发时可用 `--link` 链接源码。用 `--workspace <dir>` 可安装到该工作区的 `.agents/plugins`，查看状态和卸载也使用相同参数。

在 Antigravity 中打开 [Better Swarm 插件管理](customization://better-agy-swarm)，启用插件及其 **Better Swarm** Board & Wake Sidecar（`better-agy-swarm/board`），再打开[看板](sidecar://better-agy-swarm/board/)。此 Sidecar 接替 v0.2 的独立 Wake 入口，`--copy` 让宿主负责启用配置。

也可在仓库根目录运行 Antigravity 的 `agy plugin install .` 安装本地插件。离线 Sidecar UI 直接发布原生 HTML、CSS 和 JavaScript，无需构建。

运行 `node scripts/install.mjs --uninstall` 可移除 Node 安装器部署的插件和对应的 Sidecar 配置，Swarm 数据会保留。

## 启动混合团队

> /bswarm 让 Codex 在独立 worktree 中实现后端，让 Claude Code 在另一个 worktree 中编写测试，并由 Antigravity 原生子智能体审查改动。验证后合并两个分支。

打开 **Better Swarm**，通过五个栏目管理团队。

- **Hive** 活蜂巢展示像素蜜蜂、DSH 蓝鲸、交接飞线、实时活动、告警和里程碑，可切换提及关系图及时间线回放。
- **Board** 查看交接脉络，按成员、成对会话、频道与文字过滤。`#seq` 支持预览和跳转，`[done]` 交付卡片显示改动文件数并可一键查看 Diff。
- **Members** 按状态管理成员、添加外部 Worker、关闭 Swarm。原生 AGY Worker 由 Coordinator 调度。
- **Agents** 管理工种、变体和自定义 CLI，没有活跃 Swarm 时也可使用。
- **Raw** 查看原始文件、导出归档。

点击 Worker 打开 Inspector，宽度达到 900px 时显示双栏，较窄时使用抽屉。可查看步骤流、Raw JSONL、原生 AGY Transcript、Git Diff、私聊纠偏、切换变体、重试、终止和复制终端接管命令。裸写的 `@name` 会唤醒对应成员，仅用于说明时请加反引号。未启用 Sidecar 时，可用 `bswarm_wait` 等待事件。

如果原生子智能体需要直接运行命令，可使用 `node "<plugin-root>/bin/bswarm"`，并为其指定与 MCP 服务相同的数据目录。

## 配置提供方

Claude Code 和 Codex 提供内置适配器。DSH、OpenCode 和 Pi 提供内置命令模板。Agents 面板会显示本机 CLI 的可用性，并按工种展开各个变体。默认 CLI 变体直接沿用本机配置。自动探测只提取 Codex、Claude Code 和 OpenCode 配置中允许的模型、Profile 和推理强度字段，不修改原始配置或返回凭证。

在 Agents 中可新建、编辑、复制、启停和删除自定义变体，修改原子写入 `~/.gemini/config/better-agy-swarm/providers.json`。也可在 `${PLUGIN_DATA}/providers.json` 或 `<repo>/.agents/bswarm-providers.json` 中添加可信的本地覆盖配置，后读取的配置优先。以下命令使用已配置的变体。

```sh
node bin/bswarm --swarm <id> add --name backend --brief "Implement feature" --engine codex-astra6 --workspace share
node bin/bswarm --swarm <id> switch --name backend --variant codex-sol6.2 --reset-session
```

示例中的变体 ID 需在本机目录中存在且已启用。MCP 的 `engine: "codex-astra6"` 与 `engine: "codex", variant: "codex-astra6"` 均可调度对应变体，也可通过 `bswarm_manage(action: "switch")` 调整已有成员。也可手动编写以下配置。

```json
{
  "providers": {
    "codex": { "variants": [{ "id": "codex-astra6", "model": "astra6", "reasoningEffort": "high" }] },
    "dsh": { "bin": "dsh" },
    "opencode": { "bin": "opencode" },
    "pi": { "bin": "pi" },
    "local-review": {
      "bin": "my-review-cli",
      "args": ["review", "--workdir", "{{cwd}}", "{{prompt}}"],
      "resumeArgs": ["resume", "{{sessionId}}", "{{prompt}}"],
      "promptMode": "arg",
      "outputFormat": "ndjson",
      "sessionIdField": "session_id"
    }
  }
}
```

请按实际 CLI 调整命令和会话字段。通过标准输入读取任务时，使用 `"promptMode": "stdin"`。CLI 输出纯文本时，使用 `"outputFormat": "text"`。

## 数据与备份

Antigravity 会用 `${PLUGIN_DATA}` 设置 MCP 服务的 `BSWARM_DATA_DIR`。独立运行 CLI 时，将 `BSWARM_DATA_DIR` 指向同一目录即可共享历史。两个变量均未设置时，独立工具默认使用 `~/.gemini/antigravity/better_agy_swarm`。安装器的状态命令显示它从自身环境解析的数据目录。

备份整个数据目录即可保留只追加的 `board.jsonl`、成员日志 JSONL、成员名单和会话元数据。调用 `bswarm_manage` 的 `action: "export"` 并保存返回的 Markdown，可归档消息、成员名单和改动摘要。

## 架构与验证

- **L0** 负责路径校验、原子写入、加锁与脱敏。
- **L1** 管理看板消息、事件等待和 Git 工作区。
- **L2** 发现 CLI 提供方、解析输出并执行独立的 CLI 轮次。
- **L3** 提供 CLI、MCP 服务和离线看板。MCP 提供 7 个模型工具，Sidecar 负责 Web UI、看板 API 和 Coordinator 唤醒。

运行 `npm test` 执行完整的功能和集成测试，包含模拟 CLI 轮次及独立 Sidecar HTTP 服务。运行 `npm run test:gates` 执行架构门禁。[架构说明](docs/ARCHITECTURE.md)
