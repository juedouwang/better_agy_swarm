<div align="center">
  <img src="assets/logo.svg" width="104" height="104" alt="Better Swarm 标志">
  <h1>Better Swarm</h1>
  <p><strong>把 Antigravity 与 Codex、Claude Code、OpenCode、DSH、Pi 编成一支会分工、懂验收的常驻工程团队。</strong></p>
  <p>
    <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/version-v0.7.0-8b75df?style=flat-square" alt="版本 v0.7.0"></a>
    <a href="package.json"><img src="https://img.shields.io/badge/node-%3E%3D20-43853d?style=flat-square" alt="Node.js >=20"></a>
    <a href="package.json"><img src="https://img.shields.io/badge/dependencies-zero-2f9e84?style=flat-square" alt="零 npm 依赖"></a>
    <a href="https://github.com/juedouwang/better_agy_swarm/actions/workflows/ci.yml"><img src="https://img.shields.io/badge/tests-211%2B%20passing-3b82f6?style=flat-square" alt="211+ 自动化测试通过"></a>
    <a href="https://github.com/juedouwang/better_agy_swarm/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/juedouwang/better_agy_swarm/ci.yml?style=flat-square&label=CI" alt="CI 状态"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" alt="MIT 许可证"></a>
  </p>
  <p>
    <a href="#界面一览">界面一览</a> ·
    <a href="#30-秒快速上手">快速上手</a> ·
    <a href="#一个真实任务怎么跑">运行流程</a> ·
    <a href="#v070-核心亮点">v0.7 亮点</a> ·
    <a href="#支持的编程-cli">CLI 矩阵</a> ·
    <a href="README.md"><strong>English</strong></a>
  </p>
</div>

<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/overview-light.png">
    <img src="assets/screenshots/overview-dark.png" alt="Better Swarm v0.7.0 总览视图：任务进度、常驻团队、置顶决议卡与 500 条目批量任务" width="100%">
  </picture>
</p>

> **无关联声明** · Better Swarm 是独立的 MIT 开源社区插件，与 Google 或 Antigravity 无隶属、赞助或官方背书关系。

---

## 为什么做 Better Swarm？

大型项目里，单个 Agent 容易上下文过载；但手动开五六个 CLI 终端，又会让你自己变成“人肉复制粘贴路由器”。

**Better Swarm（`/bswarm`）** 把 Antigravity 原生子 Agent 和你本机的编程 CLI 统一到 **同一块消息板、同一支跨对话常驻团队、同一个离线 Sidecar 指挥台**——自带独立 Git worktree 写隔离、验收驱动任务 DAG 与 **零 npm 第三方依赖**。

| 能力维度 | 原生 `/swarm` | Better Swarm `/bswarm` v0.7 |
| :--- | :---: | :---: |
| 混合多引擎（`Antigravity` + `Codex` + `Claude` + `OpenCode` + `DSH` + `Pi`） | 仅原生子 Agent | **全本地 CLI + 原生混编** |
| 跨对话常驻项目团队（闲置 0 Token 消耗） | 单次会话 | **单仓常驻 + 闲置优先复用** |
| 同仓库多窗口并行协作（不抢 Coordinator、消息不串台） | 单主线 | **平级多会话车道 + 围观只读** |
| 验收驱动任务 DAG（`after: "done" \| "review"`）与上游返工拦截 | — | **内置** |
| 单频道工头 Scoped Lead（Depth=1，支持原生 & Codex/Claude） | — | **内置** |
| 原生无头 CLI Fork（`exec fork` / `--fork-session` / `--fork`） | 仅原生分叉 | **4 大 CLI + 跨引擎摘要兜底** |
| 多蜂位分工锁（`点子` / `力工` / `督察` 权限与专长路由） | — | **强制执行** |
| 500+ 条目高扇出耐久批处理引擎 | — | **内置（`bswarm_batch`）** |
| 按会话隔离的 Sidecar 指挥台 + 蜂巢 DAG + 实时检查器 | 基础总览 | **离线 `< 600 KB`（深/暖/浅三主题）** |

---

## 界面一览

### 按会话隔离的新版消息板 & 同声传译

每个 Antigravity 对话都在左侧独立分栏（窄栏自动切为顶部单行下拉切换器），互不串台。子频道顶部可置顶 **任务 DAG 链** 和 **圆桌决议卡**，`[checkpoint]` 自动折叠为单行进度条，交付与异常直接渲染结构化证据卡；右上角一键开启 **监听蜂** 即可把英文过程实时翻成易读中文并随时对照原文。

<p align="center">
  <img src="assets/screenshots/board-translator-dark.png" alt="Better Swarm v0.7.0 消息板：左侧会话树、顶部 DAG 进度条、折叠 checkpoint、结构化交付证据卡与监听蜂同声传译" width="100%">
</p>

### 极简科学家花名蜂巢 & 有向 DAG 依赖连线

每位成员自动分配唯一科学家花名（`Newton`、`Gauss`、`Lovelace`、`Ramanujan`、`Curie`、`Euler`），按所属会话同色聚团高亮；子频道工头佩戴 `工头` 徽标，有向曲线直观标出任务上下游依赖与状态。

<p align="center">
  <img src="assets/screenshots/hive-dark.png" alt="Better Swarm v0.7.0 极简科学家花名蜂巢：按会话同色聚团、工头标识与有向 DAG 依赖连线" width="100%">
</p>

### 3 行证据卡检查器 & 多蜂位分工台

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="assets/screenshots/inspector-dark.png"><img src="assets/screenshots/inspector-dark.png" alt="成员列表与右侧检查器抽屉：3 行结构化证据卡、Fork 标记与配对执行步骤" width="100%"></a>
      <p align="center"><strong>成员列表与检查器</strong><br>顶部 3 行证据卡（变更 / 状态 / 路径）+ Native Fork 标签，支持实时步骤、Git 差异审查与一键验收 / 确认派发。</p>
    </td>
    <td width="50%" valign="top">
      <a href="assets/screenshots/divisions-multi-bee-dark.png"><img src="assets/screenshots/divisions-multi-bee-dark.png" alt="多蜂位分工页：点子蜂、力工蜂、督察蜂三大部门与专长模型锁定" width="100%"></a>
      <p align="center"><strong>多蜂位分工（Division Lock）</strong><br>把 Codex 锁给架构/后端、Antigravity 锁给前端/视觉、Claude 锁给底层性能，每次派活自动按专长路由并守住权限红线。</p>
    </td>
  </tr>
</table>

---

## 30 秒快速上手

**环境要求：** Antigravity、**Node.js 20+**、Git，以及你准备调用的本机编程 CLI（位于 `PATH`）。

```sh
git clone https://github.com/juedouwang/better_agy_swarm.git
cd better_agy_swarm
npm run install:plugin
```

1. 打开 [Antigravity 自定义设置 · Better Swarm](customization://better-agy-swarm)，启用插件与 **Better Swarm Board & Wake Sidecar**。
2. 随时访问 [`sidecar://better-agy-swarm/board/`](sidecar://better-agy-swarm/board/) 打开协作面板。
3. 在 Antigravity 对话里直接发一句 `/bswarm`：

**日常小任务（快车道，零多余步骤）**

```text
/bswarm 让 Codex 在独立 worktree 实现限流中间件，
原生 Antigravity 在另一份 worktree 写配置页 UI，跑通测试后合并。
```

**复杂全栈开发（圆桌拍板 → DAG 流水线 → 审计验收）**

```text
/bswarm 先拉一个 2 轮只读圆桌定死接口契约，再并行开独立 worktree 做前后端，
后端验收通过后自动解锁逻辑督察审计，全绿后再合入主分支。
```

---

## 一个真实任务怎么跑

```mermaid
flowchart LR
  User["一句话发起 /bswarm"] --> Huddle["可选 2~3 轮只读圆桌"]
  Huddle --> Decision["提炼置顶决议卡"]
  Decision --> Build["并行独立 Worktree 施工"]
  Build --> DAG["任务 DAG 与单频道工头"]
  DAG --> Review["待验收门禁与宿主机跑测"]
  Review --> Merge["串行合入主分支 · 0 Token 待命"]
```

1. **快速对齐（按需）**：方案未定时开有限只读圆桌（`huddle_open`，默认最多 3 轮），在专属频道辩论收口后提炼一张置顶决议卡发回主群。
2. **隔离施工**：写代码的力工自动分配带租约版本号的独立 Git worktree（`-L1`），互不覆盖；干活中途的 `[checkpoint]` 自动折叠进消息板，不打断主协调者。
3. **先验后合**：工蜂交活发 `[done]` 只进入 **`review`（待验收）**，绝不自己签字通关；由主协调者（或频道工头在授权范围内）核查跑测、点验收 `done`，经仓库级集成锁安全合入主分支。
4. **闲置零消耗**：外部 CLI 干完一轮自动退出进程；任务结束保留常驻团队，下次新开对话直接复用老队员，空闲期间 **0 Token 消耗**。

---

## v0.7.0 核心亮点

### 验收驱动任务 DAG & 单频道工头（Depth=1）
- **纯 `taskId` 依赖边**：支持 `after: "done"`（等验收通过再解锁）和 `after: "review"`（上游提审即并行推进）。
- **上游返工防污染**：若 `after: "review"` 上游被打回返工，在途下游自动标记 **`上游已返工`** 并硬锁禁止直接验收，必须同步返工或显式签字放行。
- **手工确认门控（`auto_dispatch: false`）**：关键下游依赖满足后先停在 `ready_manual`，由所属协调者在 MCP 或 Sidecar 点一次「确认派发」再启动。
- **按需授予 Depth=1 工头**：大需求可把单条子频道授权给原生或 Codex/Claude 工头管线内小弟；外部工头派完自动退回合防并发池死锁，且服务端硬禁止外部工头拉起原生子 Agent。

### 跨会话平级调度（彻底告别抢 Coordinator）
- **同一仓库同时开多个 Antigravity 窗口**：新窗口自动挂为平级协调车道（`lane_attached`），各自拥有独立消息流、队员归属与精准唤醒，绝不抢占原窗口。
- **跨会话借人防串味**：复用其他会话闲置队员时，自动清空旧 CLI/原生会话记忆并分配全新隔离 worktree。
- **会话离场、末位关灯**：单窗口 `close` 只停本窗口进程并保护脏目录，不影响并发窗口；仅最后一条活跃车道离开（或显式 `close_project`）才关闭全仓团队。
- **Sidecar 只读围观**：切看其他并发窗口或旧版历史归档时，UI 与服务端双重拦截写入（`403`）。

### 多蜂位分工与权限护栏

在 Sidecar **分工** 页配好三大部门的专长蜂位后，所有路由和护栏都在本地自动强制生效：

| 部门 | 职责 | 强制护栏 |
| :--- | :--- | :--- |
| **`idea` 点子蜂** | 架构设计、方案策划 | 锁定 `readonly` 只读 · `inherit` 工作区 |
| **`builder` 力工蜂** | 编码实现、重构、测试 | 默认 `workspace` + `share` worktree · 禁止越权升到 `full` |
| **`inspector` 督察蜂** | 逻辑审计、并发排雷、视觉核查 | 锁定 `readonly` 只读 · `inherit` 工作区 |

### 工程可靠性底座

| 机制 | 解决什么痛点 |
| :--- | :--- |
| **三态探活与诚实 `kill`** | 严格区分 `live` / `exited` / `unverifiable`；绝不误删未提交的脏 worktree 或隔离目录（强删须显式调用 `force_cleanup`）。 |
| **跨轮 3 击熔断器** | 30 分钟内基建连崩 3 次自动熔断（鉴权/余额不足 1 次即止损）；工蜂正常回报业务 `[failed]` 不计入基建熔断。 |
| **崩溃可恢复 `request_id` 幂等** | SHA-256 规范载荷哈希 + JSONL/state 多条尾记录崩溃对账，超时重发绝不重复发帖或重复派单。 |
| **0-Token 只读卡死哨兵** | Sidecar 纯本地规则引擎定时巡检僵死进程、超时未验收、久未确认 DAG 与满轮圆桌，去重持久化，不烧模型 Token、不弹窗打扰。 |
| **500+ 条目批处理引擎** | `bswarm_batch` 支持持久分片租约、429 自适应退避与确定性汇总（`cli` / `http` / `native` 三模式）。 |

---

## 支持的编程 CLI

| 引擎 | 流式执行与续跑 | 原生无头 Fork | 受限 Worker MCP | Worktree 隔离 |
| :--- | :---: | :---: | :---: | :---: |
| **Antigravity（原生）** | 原生子 Agent | 上下文摘要 | 协调者 MCP（首帖自动入队） | `inherit` / `share` / `branch` |
| **Codex CLI** | `codex exec --json` | `codex exec fork` | 3 工具（工头条件 +4 工具） | `inherit` / `share` / `branch` |
| **Claude Code** | `claude` stream-json | `--resume --fork-session` | 3 工具（工头条件 +4 工具） | `inherit` / `share` / `branch` |
| **OpenCode** | 内置模板 | `--fork` | Board CLI / 自动发帖 | `inherit` / `share` / `branch` |
| **Pi** | 内置模板 + 7 档 `--thinking` | `--fork` | Board CLI / 自动发帖 | `inherit` / `share` / `branch` |
| **DSH** | 内置模板 | 摘要兜底 | Board CLI / 自动发帖 | `inherit` / `share` / `branch` |
| **自定义 CLI** | 声明式 JSON 配置 | 摘要兜底 | 自动发帖 | `inherit` / `share` / `branch` |

> 跨引擎分叉（如原生协调者分叉给 Codex）会自动把近期决策、改动文件与上下文打成结构化摘要注入；原生 CLI 分叉失败时也会自动降级到摘要兜底。

---

## 极轻 MCP 上下文开销

日常工具体积严格控制在原生 `/swarm` 以下：**3 个扁平急加载核心工具合计仅 `3,210 B`**，高级编排全部收进 **0 空闲 Token 的懒加载管理工具**。

| 工具 | 加载方式 | 体积 | 职责 |
| :--- | :--- | :---: | :--- |
| `bswarm` | 急加载 | `1,263 B` | `init`、`add`、`status`、`switch`、`retry`、`kill`、`task`、`close`、`reopen`、`huddle_open`、`huddle_conclude` |
| `bswarm_board` | 急加载 | `821 B` | `join`、`post`（支持 `request_id` 幂等与 `accept`）、有界 `read`、响应式 `wait` |
| `bswarm_batch` | 急加载 | `1,126 B` | `create`、`run`、`claim`、`submit`、`status`、`results`、`retry`、`cancel`、`reduce` |
| `bswarm_admin` | 懒加载 | `0 B` 空闲 | `dispatch`（`fork_from` / `depends_on`）、`confirm_dispatch`、`lead_grant`、`lead_revoke`、`force_cleanup`、`close_project`、`plan`、`diff`、`export`、`channel_*`、`providers`、`divisions` |

---

<details>
<summary><strong>架构分层、开发安装方式、本地测试与数据目录</strong></summary>

### 严格四层架构（`L0 <- L1 <- L2 <- L3/sidecars`）

```mermaid
flowchart LR
  Host["Antigravity 宿主"] --> MCP["L3 MCP 表面 (3 急加载 + 1 懒加载)"]
  Host --> UI["L3 离线 Sidecar 界面"]
  UI --> Sidecar["Sidecar API、多窗唤醒与 0-Token 哨兵"]
  MCP --> Board["L1 消息板、任务 DAG 与租约 Worktree"]
  Sidecar --> Board
  MCP --> Runner["L2 分工锁、适配器与无头执行器"]
  Sidecar --> Runner
  Runner --> Board
  Board --> Disk["L0 原子 JSON 与追加式 JSONL"]
```

### 安装选项与卸载

```sh
# 标准副本安装（Windows 与日常使用推荐）
node scripts/install.mjs --copy

# 软链接安装（本地源码开发调试）
node scripts/install.mjs --link

# 工作区级安装 / 状态核查 / 卸载
node scripts/install.mjs --workspace /path/to/repo
node scripts/install.mjs --status --json
node scripts/install.mjs --uninstall
```

*（卸载仅移除插件部署与 Sidecar 条目，完整保留已保存的团队数据。）*

### 本地验证

```sh
npm run test:gates   # 8 项架构、分层、MCP 体积与 UI 离线资产门禁
npm test             # 211+ 单元、集成、模拟 CLI 与独立 Sidecar HTTP 测试
```

CI 在 **Ubuntu、Windows × Node.js 20、22** 四组环境持续运行全部门禁与测试。

### 数据与配置文件路径

- **蜂群数据根目录**：`${PLUGIN_DATA}`（独立模式默认 `~/.gemini/antigravity/plugin_data/better-agy-swarm`）
- **分工与同声传译配置**：`~/.gemini/config/better-agy-swarm/divisions.json`
- **引擎覆盖配置**：`~/.gemini/config/better-agy-swarm/providers.json`（及仓库级安全覆盖 `<repo>/.agents/bswarm-providers.json`）

</details>

---

## 更多文档与开源协议

[架构说明](docs/ARCHITECTURE.md) · [更新日志](CHANGELOG.md) · [贡献指南](CONTRIBUTING.md) · [安全政策](SECURITY.md)

本项目采用 [MIT 许可证](LICENSE) 发布。
