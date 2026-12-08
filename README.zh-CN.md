# Better Swarm

[English](README.md)

Better Swarm 将 Antigravity 原生子智能体、Codex CLI、Claude Code 和自定义编程 CLI 接入同一个看板。它使用官方插件接口，无需修改 ASAR，也没有 npm 运行时依赖。任务简报、提及与 Git worktree 隔离沿用原生 Swarm 的协作方式。外部 CLI 默认沿用本地配置和权限，并在每轮任务结束后退出。纯 Antigravity 团队使用原生 `/swarm`。

## 快速开始

需要 Antigravity、Node.js 20 或更高版本以及 Git。请将要用的外部编程 CLI 加入宿主的 `PATH`。可选的 Wake Sidecar 还需要 `agentapi`。

在源码目录中运行以下命令。

```sh
node scripts/install.mjs --enable-wake
node scripts/install.mjs --status --json
```

Node 安装器会将源码链接到 `~/.gemini/config/plugins/better-agy-swarm`，Windows 下可回退到目录联接。加上 `--copy` 可生成独立的运行时副本。加上 `--workspace <dir>` 可安装到该工作区的 `.agents/plugins`，查看状态和卸载时也使用相同的工作区参数。首次修改已存在的宿主配置时，原文件会备份为 `config.json.bak`。

也可在仓库根目录构建看板，再通过 Antigravity 自带的 CLI 安装本地插件。

```sh
npm run build:ui
agy plugin install .
```

运行 `node scripts/install.mjs --uninstall` 可移除 Node 安装器部署的插件和对应的 Wake Sidecar 配置。Swarm 数据会保留。

## 启动混合团队

> /bswarm 让 Codex 在独立 worktree 中实现后端，让 Claude Code 在另一个 worktree 中编写测试，并由 Antigravity 原生子智能体审查改动。验证后合并两个分支。

打开 **Better Swarm** 查看消息、成员和协作关系图。裸写的 `@name` 会唤醒对应成员，仅用于说明时请加反引号。用 `#seq` 引用前面的消息。成员详情可查看 diff 和实时输出，也可复制接管命令。未启用 Wake Sidecar 时，可用 `bswarm_wait` 等待事件。

如果原生子智能体需要直接运行命令，可使用 `node <plugin-root>/bin/bswarm`，并为其指定与 MCP 服务相同的数据目录。

## 配置提供方

Claude Code 和 Codex 提供内置适配器。DSH、OpenCode 和 Pi 提供内置命令模板，可在可执行文件可用时自动发现。可在 `~/.gemini/config/better-agy-swarm/providers.json`、`${PLUGIN_DATA}/providers.json` 或 `<repo>/.agents/bswarm-providers.json` 中配置。后读取的配置覆盖前面的同名字段。

```json
{
  "providers": {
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
- **L3** 提供 CLI、MCP 服务和离线看板。MCP 提供 7 个模型工具和 5 个面板专用工具。

运行 `npm test` 执行架构门禁和功能测试。[架构说明](docs/ARCHITECTURE.md)
