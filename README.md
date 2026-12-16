<div align="center">
  <img src="assets/logo.svg" width="104" height="104" alt="Better Swarm logo">
  <h1>Better Swarm</h1>
  <p><strong>Orchestrate Antigravity, Codex, Claude Code, OpenCode, DSH &amp; Pi as one persistent engineering team.</strong></p>
  <p>
    <a href="CHANGELOG.md"><img src="https://img.shields.io/badge/version-v0.7.0-8b75df?style=flat-square" alt="Version v0.7.0"></a>
    <a href="package.json"><img src="https://img.shields.io/badge/node-%3E%3D20-43853d?style=flat-square" alt="Node.js >=20"></a>
    <a href="package.json"><img src="https://img.shields.io/badge/dependencies-zero-2f9e84?style=flat-square" alt="Zero npm dependencies"></a>
    <a href="https://github.com/juedouwang/better_agy_swarm/actions/workflows/ci.yml"><img src="https://img.shields.io/badge/tests-211%2B%20passing-3b82f6?style=flat-square" alt="211+ tests passing"></a>
    <a href="https://github.com/juedouwang/better_agy_swarm/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/juedouwang/better_agy_swarm/ci.yml?style=flat-square&label=CI" alt="CI status"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-64748b?style=flat-square" alt="MIT license"></a>
  </p>
  <p>
    <a href="#visual-tour">Visual Tour</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#how-a-sprint-runs">How It Works</a> ·
    <a href="#whats-in-v070">v0.7 Highlights</a> ·
    <a href="#supported-clis">CLI Matrix</a> ·
    <a href="README.zh-CN.md"><strong>简体中文</strong></a>
  </p>
</div>

<br>

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/overview-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/overview-light.png">
    <img src="assets/screenshots/overview-dark.png" alt="Better Swarm v0.7.0 Overview — mission progress, persistent team, pinned decisions, and 500-item batch jobs" width="100%">
  </picture>
</p>

> **Disclaimer** · Better Swarm is an independent, MIT-licensed community plugin and is not affiliated with Google or Antigravity.

---

## Why Better Swarm?

Running a single coding agent hits a wall on real repositories. Running five agents in separate terminals turns *you* into the copy-paste router.

**Better Swarm (`/bswarm`)** brings Antigravity native subagents and your local coding CLIs onto **one shared board, one persistent repo team, and one offline Sidecar command center**—with real Git worktree isolation, acceptance-driven task DAGs, and **zero npm dependencies**.

| Capability | Native `/swarm` | Better Swarm `/bswarm` v0.7 |
| :--- | :---: | :---: |
| Mixed engines (`Antigravity` + `Codex` + `Claude` + `OpenCode` + `DSH` + `Pi`) | Native only | **All local CLIs + Native** |
| Persistent project team across conversations (0 idle tokens) | Per-session | **Persistent + Peer Lanes** |
| Parallel chats on one repo without hijacking the coordinator | Single lane | **Equal Peer Session Lanes** |
| Acceptance-driven Task DAG (`after: "done" \| "review"`) + rework guard | — | **Built-in** |
| Channel-scoped Depth=1 Leads (native & external Codex/Claude) | — | **Built-in** |
| Tiered headless CLI Fork (`exec fork` / `--fork-session` / `--fork`) | Native fork | **4 CLIs + Cross-Engine Fallback** |
| Specialty Division Lock (`idea` / `builder` / `inspector` guardrails) | — | **Enforced** |
| High-fanout durable batch engine (500+ items) | — | **Built-in (`bswarm_batch`)** |
| Conversation-isolated Sidecar UI + Honeycomb DAG + Live Inspector | Basic overview | **Offline `< 600 KB` UI (3 themes)** |

---

## Visual Tour

### Conversation-First Message Board & Live Translator

Every Antigravity conversation gets its own isolated lane in the left rail (and a single-row switcher on narrow panes). Pin task DAGs at the top of a workstream, collapse noisy `[checkpoint]` updates into 1-line bars, review structured delivery evidence cards, and toggle the opt-in **bilingual `flash` translator** whenever you want plain-language updates.

<p align="center">
  <img src="assets/screenshots/board-translator-dark.png" alt="Better Swarm v0.7.0 Conversation-First Message Board with left session tree, pinned DAG bar, collapsed checkpoints, delivery evidence card, and live translator" width="100%">
</p>

### Minimalist Callsign Honeycomb & Directed DAG Topology

Every worker gets a deterministic scientist callsign (`Newton`, `Gauss`, `Lovelace`, `Ramanujan`, `Curie`, `Euler`). Active sessions cluster spatially by color aura, Scoped Leads wear a lead badge, and directed SVG curves trace live DAG dependencies across your team.

<p align="center">
  <img src="assets/screenshots/hive-dark.png" alt="Better Swarm v0.7.0 Minimalist Callsign Honeycomb Hive with spatial session clustering and directed DAG dependency curves" width="100%">
</p>

### 3-Line Evidence Inspector & Multi-Bee Divisions

<table>
  <tr>
    <td width="50%" valign="top">
      <a href="assets/screenshots/inspector-dark.png"><img src="assets/screenshots/inspector-dark.png" alt="Members grid and Worker Inspector drawer with 3-line evidence card and live paired steps" width="100%"></a>
      <p align="center"><strong>Members &amp; Worker Inspector</strong><br>3-line evidence card (files, status, path), native Fork badge, live paired steps, Git diffs, and one-click accept or manual dispatch confirmation.</p>
    </td>
    <td width="50%" valign="top">
      <a href="assets/screenshots/divisions-multi-bee-dark.png"><img src="assets/screenshots/divisions-multi-bee-dark.png" alt="Multi-Bee Divisions configuration with locked idea, builder, and inspector specialty slots" width="100%"></a>
      <p align="center"><strong>Multi-Bee Divisions</strong><br>Pin Codex to architecture &amp; backend, Antigravity to frontend &amp; visual review, or Claude to systems—enforced automatically on every dispatch.</p>
    </td>
  </tr>
</table>

---

## Quick Start

**Prerequisites:** Antigravity, **Node.js 20+**, Git, and whichever coding CLIs you want on `PATH`.

```sh
git clone https://github.com/juedouwang/better_agy_swarm.git
cd better_agy_swarm
npm run install:plugin
```

1. Open [Better Swarm in Antigravity Customizations](customization://better-agy-swarm) and enable the plugin plus **Better Swarm Board & Wake Sidecar**.
2. Open the board anytime at [`sidecar://better-agy-swarm/board/`](sidecar://better-agy-swarm/board/).
3. Run `/bswarm` right in your Antigravity chat:

**Everyday fast track** *(parallel worktrees, zero extra ceremony)*

```text
/bswarm Have Codex implement the rate-limiter middleware in an isolated worktree,
Antigravity build the settings UI in another worktree, and verify both before merging.
```

**Complex full-stack sprint** *(roundtable -> DAG pipeline -> audit -> merge)*

```text
/bswarm Run a 2-round readonly huddle to lock the API contract, then implement backend
and frontend in parallel worktrees, gate the logic audit on backend acceptance,
and merge only after all tests pass.
```

---

## How a Sprint Runs

```mermaid
flowchart LR
  User["Your /bswarm Prompt"] --> Huddle["Optional 2-Round Huddle"]
  Huddle --> Decision["Pinned Decision Card"]
  Decision --> Build["Parallel Isolated Worktrees"]
  Build --> DAG["Task DAG & Scoped Lead"]
  DAG --> Review["Review Gate & Host Tests"]
  Review --> Merge["Serialized Merge & 0-Token Standby"]
```

1. **Align fast (optional):** Open a bounded readonly huddle (`huddle_open`, default 3 rounds). Participants debate inside one channel and distill a single pinned decision card back to `#main`.
2. **Build in isolation:** Every writer gets a leased `-L<n>` Git worktree so parallel agents never clobber each other's files. Mid-turn `[checkpoint]` updates stay silent on the board without interrupting the coordinator.
3. **Verify before merge:** Worker `[done]` submissions always land in **`review`**, never self-accepted. Only the coordinator (or a channel Scoped Lead inside its lane) runs checks, accepts **`done`**, and merges cleanly under a repo-level integration lock.
4. **Zero-token standby:** External CLI processes exit as soon as their turn ends. Leave the project team open—reusing idle teammates in your next chat costs **0 idle tokens**.

---

## What's in v0.7.0

### Acceptance-Driven Task DAG & Depth=1 Scoped Leads
- **Pure `taskId` dependency edges** supporting `after: "done"` (wait for verified acceptance) and `after: "review"` (optimistic pipeline).
- **Deterministic rework safety:** If an `after: "review"` upstream task gets sent back for rework, in-flight downstream tasks are flagged **`upstreamStale`** and hard-blocked from premature acceptance until synced or explicitly signed off.
- **Manual gates (`auto_dispatch: false`):** Hold sensitive downstream steps in `ready_manual` until confirmed via MCP or the Sidecar button.
- **Opt-in Depth=1 Scoped Leads:** Delegate large sub-streams to a native Antigravity or external Codex/Claude Lead restricted strictly to one channel—external Leads yield turns after dispatch to prevent concurrency deadlocks and cannot spawn native subagents.

### Peer Multi-Session Lanes
- Open **multiple Antigravity chats on the same repository** simultaneously. Each chat attaches as an equal peer coordinator lane (`lane_attached`) with its own messages, workers, and wakeups—never hijacking another window's coordinator.
- Borrowing an idle worker across sessions automatically clears old CLI/native session memory and provisions a clean leased worktree.
- Closing one chat (`close`) stops only that chat's workers and leaves peer lanes untouched; the project closes only when the last active lane leaves (or via `close_project`).
- Switching to another window's lane in the Sidecar enforces **read-only spectator mode** on both UI and server (`403`).

### Multi-Bee Divisions & Guardrails

Configure departments and specialty slots once in the **Divisions (`分工`)** tab—keyword routing and safety guardrails run locally on every dispatch:

| Department | Role | Enforced Guardrails |
| :--- | :--- | :--- |
| **`idea`** | Architecture, planning, product design | Locked `readonly` · `inherit` workspace |
| **`builder`** | Implementation, refactors, tests | Defaults `workspace` + `share` worktree · blocks `full` escalation |
| **`inspector`** | Code review, security, visual QA | Locked `readonly` · `inherit` workspace |

### Reliability Bedrock

| Guardrail | What It Prevents |
| :--- | :--- |
| **3-State PID Liveness & Honest `kill`** | Distinguishes `live` / `exited` / `unverifiable`; never deletes dirty worktrees or quarantined workspaces unless `force_cleanup` is explicitly invoked. |
| **3-Strike Circuit Breaker** | Trips on 3 consecutive infra failures within 30 min (1 strike on auth/quota exhaustion); business `[failed]` replies reset infra streaks instead of tripping false alarms. |
| **Recoverable `request_id` Idempotency** | SHA-256 canonical payload hashing + multi-record JSONL/state tail reconciliation prevents duplicate posts or double-dispatches after crashes. |
| **0-Token Read-Only Sentinel** | Local Sidecar rule engine watches stalled processes, overdue reviews, unconfirmed DAG nodes, and paused huddles with durable dedup—no polling LLM tokens burned. |
| **500+ Item Batch Engine** | Durable shard leases, adaptive 429 backoff, and deterministic reduce in `cli`, `http`, or `native` modes via `bswarm_batch`. |

---

## Supported CLIs

| Engine | Streaming & Resume | Native Headless Fork | Scoped Worker MCP | Worktree Isolation |
| :--- | :---: | :---: | :---: | :---: |
| **Antigravity (Native)** | Native subagent | Context summary | Coordinator MCP (auto-join) | `inherit` / `share` / `branch` |
| **Codex CLI** | `codex exec --json` | `codex exec fork` | 3 tools (+4 Lead tools) | `inherit` / `share` / `branch` |
| **Claude Code** | `claude` stream-json | `--resume --fork-session` | 3 tools (+4 Lead tools) | `inherit` / `share` / `branch` |
| **OpenCode** | Built-in template | `--fork` | Board CLI / auto-post | `inherit` / `share` / `branch` |
| **Pi** | Built-in template + 7-level `--thinking` | `--fork` | Board CLI / auto-post | `inherit` / `share` / `branch` |
| **DSH** | Built-in template | Summary fallback | Board CLI / auto-post | `inherit` / `share` / `branch` |
| **Custom CLI** | Declarative JSON config | Summary fallback | Auto-post | `inherit` / `share` / `branch` |

> Cross-engine forks (e.g. Coordinator → Codex or Claude → Antigravity) automatically pack decisions, recent context, and changed-file metadata into a structured context file—and native CLI forks gracefully fall back to summary mode on any CLI error.

---

## Lean MCP Footprint

Better Swarm keeps everyday context overhead smaller than native `/swarm`: **3 flat eager tools totaling `3,210 B`** plus **1 lazy admin tool at `0` idle tokens**.

| Tool | Mode | Size | Scope |
| :--- | :--- | :---: | :--- |
| `bswarm` | Eager | `1,263 B` | `init`, `add`, `status`, `switch`, `retry`, `kill`, `task`, `close`, `reopen`, `huddle_open`, `huddle_conclude` |
| `bswarm_board` | Eager | `821 B` | `join`, `post` (with `request_id` & `accept`), bounded `read`, reactive `wait` |
| `bswarm_batch` | Eager | `1,126 B` | `create`, `run`, `claim`, `submit`, `status`, `results`, `retry`, `cancel`, `reduce` |
| `bswarm_admin` | Lazy | `0 B` idle | `dispatch` (`fork_from` / `depends_on`), `confirm_dispatch`, `lead_grant`, `lead_revoke`, `force_cleanup`, `close_project`, `plan`, `diff`, `export`, `channel_*`, `providers`, `divisions` |

---

<details>
<summary><strong>Architecture, Dev Install, Verification &amp; Data Paths</strong></summary>

### Layered Architecture (`L0 <- L1 <- L2 <- L3/sidecars`)

```mermaid
flowchart LR
  Host["Antigravity Host"] --> MCP["L3 MCP Surface (3 Eager + 1 Lazy)"]
  Host --> UI["L3 Offline Sidecar UI"]
  UI --> Sidecar["Sidecar API, Wake Bridge & 0-Token Sentinel"]
  MCP --> Board["L1 Board, Task DAG & Leased Worktrees"]
  Sidecar --> Board
  MCP --> Runner["L2 Divisions, Adapters & Detached Runner"]
  Sidecar --> Runner
  Runner --> Board
  Board --> Disk["L0 Atomic JSON & Append-Only JSONL"]
```

### Install Modes & Uninstall

```sh
# Standard copy install (recommended on Windows & daily use)
node scripts/install.mjs --copy

# Symlink install for local plugin development
node scripts/install.mjs --link

# Workspace-scoped install / status / uninstall
node scripts/install.mjs --workspace /path/to/repo
node scripts/install.mjs --status --json
node scripts/install.mjs --uninstall
```

*(Uninstalling removes plugin files and Sidecar config while keeping your saved swarm history intact.)*

### Local Verification

```sh
npm run test:gates   # 8 architecture, dependency, schema-budget & asset-budget gates
npm test             # 211+ unit, integration, mock-CLI & standalone Sidecar HTTP tests
```

CI verifies all gates and tests on **Ubuntu & Windows × Node.js 20 & 22**.

### Data & Configuration Paths

- **Swarm data:** `${PLUGIN_DATA}` (standalone default: `~/.gemini/antigravity/plugin_data/better-agy-swarm`)
- **Divisions & translator settings:** `~/.gemini/config/better-agy-swarm/divisions.json`
- **Provider overrides:** `~/.gemini/config/better-agy-swarm/providers.json` (plus safe repo overrides in `<repo>/.agents/bswarm-providers.json`)

</details>

---

## Documentation & License

[Architecture Guide](docs/ARCHITECTURE.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Security Policy](SECURITY.md)

Released under the [MIT License](LICENSE).
