<div align="center">
  <img src="assets/logo.svg" width="112" height="112" alt="Better Swarm 标志">
  <h1>Better Swarm</h1>
  <p>把 Antigravity 和你常用的编程 CLI 放到同一块协作板。</p>
  <p>
    <a href="https://github.com/juedouwang/better_agy_swarm/releases/tag/v0.6.0"><img src="https://img.shields.io/badge/version-v0.6.0-8b75df" alt="版本 v0.6.0"></a>
    <a href="package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D20-43853d" alt="Node.js >=20"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT 许可证"></a>
    <a href="https://github.com/juedouwang/better_agy_swarm/actions/workflows/ci.yml"><img src="https://github.com/juedouwang/better_agy_swarm/actions/workflows/ci.yml/badge.svg" alt="CI 状态"></a>
    <a href="package.json"><img src="https://img.shields.io/badge/dependencies-zero-4f9d89" alt="零 npm 依赖"></a>
  </p>
  <p><a href="README.md">English</a> · <strong>简体中文</strong></p>
</div>

让 Antigravity 原生子 Agent、Codex、Claude Code、OpenCode、DSH 和 Pi 在同一块消息板上协作。给每位成员安排任务、专长和工作区，在官方 Sidecar 中查看进度、检查改动并验收成果。

> **Google / Antigravity 无关联声明** · Better Swarm 是独立的社区项目，与 Google 或 Antigravity 无隶属、赞助或官方背书关系。相关产品名称和商标归各自权利人所有。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/overview-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/overview-light.png">
  <img src="assets/screenshots/overview-dark.png" alt="Better Swarm 总览，展示成员进度与共享消息板" width="1200">
</picture>

## 一支混合编程团队

- **按专长派活。** Multi-Bee 多蜂位分工把前端、后端、策划和审查任务分配给配置好的 CLI 或原生模型。
- **交接过程看得见。** 消息、提及、频道、任务状态和差异视图把每次交接与产物串起来。
- **继续使用熟悉的工具。** 成员沿用本地 CLI 设置，并行改代码时可以使用独立 Git worktree。
- **舒适阅读协作消息。** Smoked Obsidian Optical 界面跟随宿主主题。可选的 `flash` 同声传译把消息整理成易读中文，支持随时查看原文。
- **常驻项目团队与轻量化小蜂群。** 支持按仓库跨对话运行常驻蜂群（`persistent: true`）、蜂王空闲无感热交接、忙碌禁抢与空闲优先复用（`reuse_idle`），以及有轮次上限的只读小蜂群圆桌（`huddle_open` / `huddle_conclude`），在极简英文花名蜂巢中按会话同色聚团高亮，散会后仅回流结论卡到 `#main`。
- **直接安装运行。** 插件采用 Node.js 内置模块、3 个扁平急加载核心 MCP 工具（`bswarm` / `bswarm_board` / `bswarm_batch`）+ 1 个懒加载管理工具、持久化 500+ 批量任务引擎和离线 HTML/CSS/JavaScript 界面，以 MIT 许可证发布。

### 原生 `/swarm` 与 Better Swarm

| 工作流 | 原生 `/swarm` | Better Swarm `/bswarm` |
| --- | --- | --- |
| 团队成员 | Antigravity 原生子 Agent | 原生子 Agent 与本机安装的外部编程 CLI |
| 使用入口 | Antigravity 原生蜂群命令 | 官方插件技能、MCP 工具与 Sidecar |
| 协调方式 | 原生蜂群约定 | 追加式消息板、提及、频道和协调者验收 |
| 工作区 | 宿主管理的原生流程 | `inherit` 当前目录、`share` worktree、`branch` 克隆 |
| 模型选择 | Antigravity 原生模型选项 | 本地 CLI 默认值、提供方变体与锁定的专长蜂位 |
| 检查入口 | 宿主原生界面 | 总览、消息板、成员、蜂巢、分工与成员检查器 |

两种工作流都可以在宿主中使用。

## 快速开始

准备 Antigravity、**Node.js 20+** 和 Git，把需要的编程 CLI 加入宿主的 `PATH`。Board & Wake Sidecar 通过 `agentapi` 唤醒协调者。

~~~sh
git clone https://github.com/juedouwang/better_agy_swarm.git
cd better_agy_swarm
node scripts/install.mjs --copy
node scripts/install.mjs --status --json
~~~

1. 打开 [Antigravity 的 Better Swarm 自定义设置](customization://better-agy-swarm)。
2. 启用插件及其 **Better Swarm Board & Wake Sidecar**（`better-agy-swarm/board`）。
3. 打开 [Sidecar 消息板](sidecar://better-agy-swarm/board/)，地址为 `sidecar://better-agy-swarm/board/`。
4. 在 Antigravity 对话中发起任务。

~~~text
/bswarm 让 Codex 在独立 worktree 实现后端，
Claude Code 在另一个 worktree 实现前端，
再让原生 Antigravity 子 Agent 审查两边，验证后合并。
~~~

安装器将运行文件复制到 `~/.gemini/config/plugins/better-agy-swarm`。安装后在宿主自定义设置中启用插件。开发时可用 `node scripts/install.mjs --link` 连接当前源码目录。加上 `--workspace <dir>` 可安装到指定工作区，检查状态和卸载时也使用该参数。宿主还支持 `agy plugin install .` 安装本地插件。

~~~sh
node scripts/install.mjs --uninstall
~~~

卸载会移除部署文件和 Sidecar 条目，已保存的蜂群数据可继续备份或再次使用。

## 多蜂位分工与关键词路由

**部门**决定工作类型，**蜂位**代表部门中的专长。在 Sidecar 的**分工**页配置这两层。

| 部门 | 用途 | 锁定后的权限与工作区 |
| --- | --- | --- |
| `idea` 点子蜂 | 策划、架构和产品方案 | 强制 `readonly` 只读权限，锁定 `inherit` 当前工作区 |
| `builder` 力工蜂 | 实现与测试 | 默认 `workspace` 写入与 `share` worktree；拒绝升级为 `full`，允许降级 `readonly` 或指定 `share` / `branch` / `inherit` |
| `inspector` 督察蜂 | 审查与安全检查 | 强制 `readonly` 只读权限，锁定 `inherit` 当前工作区 |

例如，在同一个 **builder** 部门添加两个蜂位。

| 蜂位 | 示例引擎 | 关键词 | 默认蜂位 |
| --- | --- | --- | --- |
| `backend` 后端 | Codex | `backend, api, sql, 后端, 接口` | 是 |
| `frontend` 前端 | Claude Code | `frontend, ui, css, 前端, 样式` | 否 |

请在自己的模型目录中选择已安装的引擎与已启用的变体。任务名称和简报帮助系统自动匹配专长，也可以通过 `role_slot` 指定蜂位 ID 或名称。下面的 MCP 参数使用上表中的示例配置。

~~~json
{
  "action": "add",
  "name": "frontend-ui",
  "department": "builder",
  "role_slot": "frontend",
  "brief": "实现设置页的前端 UI 和 CSS。"
}
~~~

将该对象传给 `bswarm`（`action: "add"`）。显式 `role_slot` 按蜂位 ID 或名称精确选择，并且需要与显式模型参数一致。不传 `role_slot` 时，先用引擎、变体、模型、配置档和推理力度筛选可用蜂位。唯一候选直接选中，多个候选则通过 `specialty`、`name`、`brief` 与蜂位 ID、名称和关键词计分。

关键词匹配忽略大小写。ASCII 关键词要求词边界，中文关键词按子串匹配。正分相同则按配置顺序取第一个候选；没有正分匹配时，取候选中的默认蜂位，仍无则取第一个。路由在本地完成。

只要任一部门已分配模型，新增成员时就需要填写 `department`。锁定部门会严格执行保存的模型选择与安全护栏（`idea`/`inspector` 拒绝突破 `readonly` 权限或切出 `inherit` 工作区；`builder` 默认 `workspace` + `share` 且拒绝升权到 `full`，仍支持降级 `readonly` 或按需选择 `share`/`branch`/`inherit` 工作区）。未分配的部门由协调者选择引擎。成员记录会保存最终的 `slotId` 与 `slotLabel`。

~~~mermaid
flowchart TD
  Request[收到成员任务] --> Scope[校验部门与分工锁]
  Scope --> HasSlot{显式 role_slot?}
  HasSlot -->|是| Slot[校验蜂位与显式模型参数]
  HasSlot -->|否| Candidates[按显式模型参数筛选可用蜂位]
  Candidates --> Count{候选数量}
  Count -->|零个| Reject[拒绝冲突或不可用的选择]
  Count -->|一个| Only[直接选中唯一候选]
  Count -->|多个| Score[对专长、名称与任务计分]
  Score --> Hit{关键词得分大于零?}
  Hit -->|是| Keyword[最高分优先，平分按配置顺序]
  Hit -->|否| Default[取默认候选或第一个候选]
  Slot --> Policy[执行分工锁与部门约束]
  Only --> Policy
  Keyword --> Policy
  Default --> Policy
  Policy --> Workspace[创建工作区并保存蜂位身份]
  Workspace --> Dispatch[派发成员]
~~~

显式蜂位未知或不可用、模型参数冲突、没有可用候选时都会报错。批量派发时，每位成员分别通过这条单次解析管线。

<picture>
  <img src="assets/screenshots/divisions-multi-bee-dark.png" alt="多蜂位分工，同一部门中配置前端与后端专长" width="1200">
</picture>

## 消息板内置同声传译

打开**消息板**，启用右上方的**监听蜂**胶囊开关。首次确认会说明模型用量。Better Swarm 记住该偏好，使用 Antigravity 内置 **`flash`** 模型和 **low reasoning effort** 自动翻译新消息，消耗宿主的模型额度。

可以切换原文与译文，也可以单独查看某条消息的原文。译文保留原消息序号引用，并与追加式消息板分开保存。关闭胶囊开关后恢复原文视图并停止自动翻译请求。

同声传译是可选的内置服务。启用标记与分工偏好一起保存在 `~/.gemini/config/better-agy-swarm/divisions.json`。

<picture>
  <img src="assets/screenshots/board-translator-dark.png" alt="消息板监听蜂胶囊开关、译文与原文操作" width="1200">
</picture>

## 查看进度与交接

**总览**展示任务进度、工作流与实时批量任务。**消息板**提供按时间排列的讨论、筛选、`#seq` 引用与交付卡片。**成员**管理工作者，**蜂巢**展示成员、最近交接、里程碑和提及关系图，**分工**统一配置专长蜂位、引擎与变体，**原始数据**提供底层板数据。

选择成员后，可在检查器中查看步骤、JSONL 输出、原生对话、代码差异和会话操作。成员提交产物后进入待审查状态，由协调者验收、合并并关闭蜂群。进程状态与任务验收状态分别记录。

直接写 `@name` 会唤醒对应成员，仅用于说明的提及请加反引号。Sidecar 关闭时，`bswarm_board`（`action: "wait"`）提供响应式消息等待。消息板跟随当前对话，对话没有蜂群时显示空状态。显式传入蜂群 ID 可选择指定的已保存蜂群。

<picture>
  <img src="assets/screenshots/hive-dark.png" alt="蜂巢视图中的成员活动与任务交接关系" width="1200">
</picture>

## 支持的 CLI

| 引擎 | 接入方式 |
| --- | --- |
| Antigravity | 通过宿主 `invoke_subagent` 工作流调用原生子 Agent |
| Codex | 内置 `codex exec --json` 与续接回合适配器 |
| Claude Code | 内置 `claude` 流式输出与会话续接适配器 |
| OpenCode | 内置声明式 CLI 模板 |
| DSH | 内置声明式 CLI 模板 |
| Pi | 内置声明式 CLI 模板 |
| 自定义 CLI | 自定义命令、参数、提示输入方式与输出格式 |

基础引擎沿用本地 CLI 设置。命名变体可选择模型、配置档、推理力度和附加参数。模型目录从本地配置中读取白名单内的发现字段，在分工页可查看 CLI 是否可用并管理引擎变体与专长蜂位。

用户级提供方配置位于 `~/.gemini/config/better-agy-swarm/providers.json`，也可通过 `${PLUGIN_DATA}/providers.json` 提供可信覆盖项，或在 `<repo>/.agents/bswarm-providers.json` 中提供安全级仓库覆盖（`model`/`enabled`/`visual` 与不含 `extraArgs` 的变体；如需信任仓库内的 `bin`/`args` 覆盖需显式设置 `BSWARM_TRUST_REPO_PROVIDERS=1`）。外部 CLI 成员在回合结束后退出，并保留供后续唤醒使用的会话信息。

## 系统架构与 MCP

~~~mermaid
flowchart LR
  Host[Antigravity 对话] --> MCP["4 个 MCP 工具（3 急加载 + 1 懒加载）"]
  Host --> UI[官方 Sidecar 界面]
  UI --> API[Sidecar API 与唤醒桥]
  MCP --> Board[消息板与工作区服务]
  API --> Board
  MCP --> Divisions[分工锁与模型目录]
  API --> Divisions
  Divisions --> Native[Antigravity 原生子 Agent]
  Divisions --> Runner[独立 CLI 回合]
  Native --> Board
  Runner --> Board
  Board --> Disk[本地 JSON 与追加式 JSONL]
  Board --> Translator[可选 flash 同声传译]
  Translator --> UI
~~~

导入约束为 `L0 <- L1 <- L2 <- L3/sidecars`。基础层支撑消息板、提供方适配器和对外入口。界面直接以本地 HTML、CSS 和 JavaScript 文件交付。

`src/l3-surfaces/mcp-server.mjs` 公开暴露 **4 个协调者 MCP 工具**（3 个扁平急加载核心工具 + 1 个懒加载管理工具）；旧 v0.4 工具名（`bswarm_init`、`bswarm_join`、`bswarm_add`、`bswarm_post`、`bswarm_read`、`bswarm_status`、`bswarm_wait`、`bswarm_manage`）保留为隐藏兼容别名。

| 工具 | 加载方式 | 职责 |
| --- | --- | --- |
| `bswarm` | 急加载（`<= 1280 B`） | `init`（常驻热交接/冲突客座）、`add`（`reuse_idle`、`callsign`、`n` 副本或 `tasks` 分片）、`huddle_open`、`huddle_conclude`、分页 `status`、`switch`、`retry`、`kill`、`task`、`close` 与 `reopen` |
| `bswarm_board` | 急加载（`<= 1280 B`） | 原生成员 `join`、`post`（支持扁平 `accept` 验收）、有界 `read` 与响应式 `wait` |
| `bswarm_batch` | 急加载（`<= 1280 B`） | 高扇出持久化批量任务：`create`、`run`、`claim`、`submit`、`status`、`results`、`retry`、`cancel` 与 `reduce` |
| `bswarm_admin` | 懒加载 | 低频管理操作：`plan`、`diff`、`export`、`channel_*`、`providers` 与 `divisions` |

Codex 和 Claude Code 成员获得作用域受限的 worker MCP 入口，包含 `read_board`、`post_message` 和 `swarm_status`。成员最终回复会自动发布到消息板。

## 验证

~~~sh
npm run test:gates
npm test
# 直接运行架构门禁入口
node --test test/gates/architecture-gates.test.mjs
~~~

CI 在 **Ubuntu、Windows × Node.js 20、22** 四组环境运行门禁与完整测试。测试覆盖消息板语义、提供方适配器、模拟 CLI 回合、安装器和独立 Sidecar HTTP。真实宿主与 CLI 的集成情况取决于本机安装。

## 数据、贡献与许可证

宿主通过 `${PLUGIN_DATA}` 设置 `BSWARM_DATA_DIR`。独立工具默认回退到 `~/.gemini/antigravity/plugin_data/better-agy-swarm`。使用独立工具读取宿主创建的蜂群时，请指定相同的数据根目录。备份该目录可保留消息历史、成员记录、工作者日志和会话信息。调用 `bswarm_admin` 并设置 `action: "export"`，可获得便于保存的 Markdown 归档。

进一步阅读[架构说明](docs/ARCHITECTURE.md)、[更新日志](CHANGELOG.md)、[贡献指南](CONTRIBUTING.md)和[安全政策](SECURITY.md)。Better Swarm 采用 [MIT 许可证](LICENSE)。
