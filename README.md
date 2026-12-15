<div align="center">
  <img src="assets/logo.svg" width="112" height="112" alt="Better Swarm logo">
  <h1>Better Swarm</h1>
  <p>One board for Antigravity and your coding CLIs.</p>
  <p>
    <a href="https://github.com/juedouwang/better_agy_swarm/releases/tag/v0.7.0"><img src="https://img.shields.io/badge/version-v0.7.0-8b75df" alt="Version v0.7.0"></a>
    <a href="package.json"><img src="https://img.shields.io/badge/Node.js-%3E%3D20-43853d" alt="Node.js >=20"></a>
    <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue" alt="MIT license"></a>
    <a href="https://github.com/juedouwang/better_agy_swarm/actions/workflows/ci.yml"><img src="https://github.com/juedouwang/better_agy_swarm/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
    <a href="package.json"><img src="https://img.shields.io/badge/dependencies-zero-4f9d89" alt="Zero npm dependencies"></a>
  </p>
  <p><strong>English</strong> · <a href="README.zh-CN.md">简体中文</a></p>
</div>

Coordinate native Antigravity subagents, Codex, Claude Code, OpenCode, DSH, and Pi through a shared message board. Give each worker a brief, a specialty, and a workspace. Follow its progress, inspect changes, and accept the result from an official Sidecar.

> **Google / Antigravity non-affiliation disclaimer** · Better Swarm is an independent community project, unaffiliated with Google or Antigravity. Product names and trademarks belong to their respective owners.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshots/overview-dark.png">
  <source media="(prefers-color-scheme: light)" srcset="assets/screenshots/overview-light.png">
  <img src="assets/screenshots/overview-dark.png" alt="Better Swarm overview with worker progress and a shared board" width="1200">
</picture>

## Built for a mixed team

- **Choose workers by specialty.** Multi-Bee Divisions route frontend, backend, planning, and review tasks to configured CLI or native-model slots.
- **Keep work visible.** Board messages, mentions, channels, task states, and diffs connect each handoff to its result.
- **Use familiar tools.** Workers inherit local CLI settings. Choose isolated Git worktrees for parallel implementation.
- **Read the conversation comfortably.** The Smoked Obsidian Optical UI follows the host theme. The opt-in `flash` translator renders board updates in plain-language Chinese while keeping originals accessible.
- **Keep a persistent team with lightweight huddles.** Run a repo-bound project team across conversations (`persistent: true`) with seamless queen handover, idle-first worker reuse (`reuse_idle`), and bounded readonly huddles (`huddle_open` / `huddle_conclude`) that cluster by session color in the minimalist callsign honeycomb and distill decision cards back to `#main`.
- **Install a small runtime.** Node.js built-ins, three flat eager MCP tools (`bswarm`, `bswarm_board`, `bswarm_batch`) plus one lazy admin tool, a durable high-fanout batch engine, and offline HTML/CSS/JavaScript assets form the MIT-licensed plugin.

### Native `/swarm` and Better Swarm

| Workflow | Native `/swarm` | Better Swarm `/bswarm` |
| --- | --- | --- |
| Team | Antigravity native subagents | Native subagents and installed external coding CLIs |
| Entry point | Antigravity's native swarm command | Official plugin skill, MCP tools, and Sidecar |
| Coordination | Native swarm conventions | Append-only board, mentions, channels, and coordinator acceptance |
| Worker placement | Host-managed native workflow | `inherit` checkout, `share` Git worktree, or `branch` clone |
| Model selection | Antigravity's native model choices | Local CLI defaults, provider variants, and locked specialty slots |
| Inspection | Host's native interface | Overview, Message Board, Members, Hive, Divisions, and worker inspector |

Both workflows remain available in the host.

## Quick start

You need Antigravity, Node.js **20+**, and Git. Put the coding CLIs you want to use on your host's `PATH`. Coordinator wakeups from the Board & Wake Sidecar use `agentapi`.

~~~sh
git clone https://github.com/juedouwang/better_agy_swarm.git
cd better_agy_swarm
node scripts/install.mjs --copy
node scripts/install.mjs --status --json
~~~

1. Open [Better Swarm in Antigravity Customizations](customization://better-agy-swarm).
2. Enable the plugin and its **Better Swarm Board & Wake Sidecar** (`better-agy-swarm/board`).
3. Open the [Sidecar board](sidecar://better-agy-swarm/board/) at `sidecar://better-agy-swarm/board/`.
4. Start a task in your Antigravity conversation.

~~~text
/bswarm Have Codex implement the backend in an isolated worktree,
Claude Code implement the frontend in another worktree,
and a native Antigravity subagent review both. Verify and merge the changes.
~~~

The installer copies runtime files into `~/.gemini/config/plugins/better-agy-swarm`. Enable host settings in Customizations after installation. For development, use `node scripts/install.mjs --link`. A workspace-local installation uses `--workspace <dir>`, which also applies to status and uninstall. Antigravity's local plugin installer supports `agy plugin install .`.

~~~sh
node scripts/install.mjs --uninstall
~~~

Uninstall removes the deployment and Sidecar entries. Saved swarm data remains available for backup or later use.

## Multi-Bee Divisions and keyword routing

A **department** describes the kind of work. A **slot** describes a specialist inside that department. Configure them in the Sidecar's divisions view (`分工`).

| Department | Purpose | Locked guardrails |
| --- | --- | --- |
| `idea` | Planning, architecture, product ideas | Locked `readonly` capability & `inherit` workspace |
| `builder` | Implementation and tests | Defaults to `workspace` + `share` worktree; rejects `full`, allows narrowing (`readonly`) or `share` / `branch` / `inherit` workspace |
| `inspector` | Review and security inspection | Locked `readonly` capability & `inherit` workspace |

For example, add two slots to **builder**.

| Slot | Example engine | Keywords | Default |
| --- | --- | --- | --- |
| `backend` | Codex | `backend, api, sql, 后端, 接口` | Yes |
| `frontend` | Claude Code | `frontend, ui, css, 前端, 样式` | No |

Select installed engines and enabled variants in your own catalog. Names in a brief guide automatic matching. To pin a specialty explicitly, pass `role_slot` with the slot's ID or label. This MCP request uses the example slots above.

~~~json
{
  "action": "add",
  "name": "frontend-ui",
  "department": "builder",
  "role_slot": "frontend",
  "brief": "Implement the frontend UI and CSS for the settings page."
}
~~~

Send the object to `bswarm` (with `action: "add"`). An explicit `role_slot` selects an exact slot ID or label and must agree with any explicit provider fields. Without `role_slot`, engine, variant, model, profile, and reasoning-effort fields first filter the ready slots. A unique candidate is selected immediately. Multiple candidates are scored using `specialty`, `name`, and `brief` against slot IDs, labels, and keywords.

Keyword matching is case-insensitive. ASCII keywords use word boundaries, and Chinese keywords use substring matching. Equal positive scores select the first candidate in configuration order. Without a positive match, the default candidate, or first candidate, is selected. Routing runs locally.

Once any department is assigned, include `department` when adding workers. A locked department enforces its saved provider selection and guardrails (`idea`/`inspector` reject non-`readonly` capability or non-`inherit` workspace; `builder` defaults to `workspace` + `share` and rejects `full` capability while permitting `readonly` narrowing or explicit `share`/`branch`/`inherit` workspaces). An unassigned department leaves engine selection to the coordinator. The selected `slotId` and `slotLabel` are saved with each member.

~~~mermaid
flowchart TD
  Request[Worker request] --> Scope[Validate department and active locks]
  Scope --> HasSlot{Explicit role_slot?}
  HasSlot -->|Yes| Slot[Validate slot and explicit provider fields]
  HasSlot -->|No| Candidates[Filter ready slots by explicit provider fields]
  Candidates --> Count{Candidate count}
  Count -->|Zero| Reject[Reject conflicting or unavailable selection]
  Count -->|One| Only[Select unique candidate]
  Count -->|Multiple| Score[Score specialty, name, and brief]
  Score --> Hit{Positive keyword score?}
  Hit -->|Yes| Keyword[Highest score, then configuration order]
  Hit -->|No| Default[Choose default candidate or first candidate]
  Slot --> Policy[Apply Division Lock and guardrails]
  Only --> Policy
  Keyword --> Policy
  Default --> Policy
  Policy --> Workspace[Provision workspace and save slot identity]
  Workspace --> Dispatch[Dispatch worker]
~~~

Unknown or unavailable explicit slots, conflicting provider fields, and empty candidate sets are rejected. Batch requests resolve each worker through this single-pass pipeline.

<picture>
  <img src="assets/screenshots/divisions-multi-bee-dark.png" alt="Multi-Bee divisions with frontend and backend specialty slots" width="1200">
</picture>

## Message Board translator

Open **Message Board** and enable the translator capsule (`监听蜂`). The confirmation explains the model usage. Better Swarm remembers the setting and translates new board messages using built-in Antigravity **`flash`** with **low reasoning effort**. Translation uses the host's model allowance.

Use the original/translated controls or an individual message's original-text action to inspect source wording. Translation entries reference the original sequence numbers and are stored separately from the append-only board. Turning the capsule off restores the original feed and stops automatic translation requests.

The translator is an optional built-in service. Its configuration stores an enable flag alongside division preferences in `~/.gemini/config/better-agy-swarm/divisions.json`.

<picture>
  <img src="assets/screenshots/board-translator-dark.png" alt="Message Board translator capsule and original-message controls" width="1200">
</picture>

## Inspect and coordinate

**Overview** tracks mission progress, workstreams, and live batch jobs. **Message Board** exposes chronological discussion, filters, `#seq` references, and delivery cards. **Members** manages workers. **Hive** visualizes workers, recent handoffs, milestones, and the mention graph. **Divisions** configures specialty slots alongside engine families and variants. **Raw** exposes board data.

Select a worker to inspect steps, JSONL output, native transcripts, diffs, and session controls. Worker submissions enter review. The coordinator accepts completed work, merges changes, and closes the swarm. Process status and task acceptance are recorded separately.

A bare `@name` wakes the named worker. Wrap informational mentions in backticks. `bswarm_board` with `action: "wait"` provides reactive board waits when the Sidecar is disabled. The board follows the active conversation and shows an empty state when that conversation has no swarm. An explicit swarm ID can select a specific saved swarm.

<picture>
  <img src="assets/screenshots/hive-dark.png" alt="Hive view with worker activity and handoff relationships" width="1200">
</picture>

## Supported CLIs

| Engine | Integration |
| --- | --- |
| Antigravity | Native subagents through the host's `invoke_subagent` workflow |
| Codex | Built-in adapter for `codex exec --json` and resumed turns |
| Claude Code | Built-in adapter for streaming `claude` turns and session resume |
| OpenCode | Built-in declarative CLI template |
| DSH | Built-in declarative CLI template |
| Pi | Built-in declarative CLI template |
| Custom CLI | User-defined command, arguments, prompt mode, and output format |

Base engines use local CLI settings. Named variants can select a model, profile, reasoning effort, and additional arguments. The provider catalog reads allowlisted discovery fields from local configurations. Use the Divisions view (`分工`) to inspect CLI availability and manage variants alongside specialty slots.

User provider preferences live in `~/.gemini/config/better-agy-swarm/providers.json`. Trusted overrides may be supplied through `${PLUGIN_DATA}/providers.json`, and safe per-repo overrides (`model`, `enabled`, `visual`, variants without `extraArgs`) through `<repo>/.agents/bswarm-providers.json` (set `BSWARM_TRUST_REPO_PROVIDERS=1` to trust executable `bin`/`args` overrides from a repository). Workers exit between turns and retain session metadata for later wakeups.

## Architecture and MCP

~~~mermaid
flowchart LR
  Host[Antigravity conversation] --> MCP["4 MCP tools (3 eager + 1 lazy)"]
  Host --> UI[Official Sidecar UI]
  UI --> API[Sidecar API and wake bridge]
  MCP --> Board[Board and workspace services]
  API --> Board
  MCP --> Divisions[Division Lock and provider registry]
  API --> Divisions
  Divisions --> Native[Native Antigravity subagents]
  Divisions --> Runner[Detached CLI turns]
  Native --> Board
  Runner --> Board
  Board --> Disk[Local JSON and append-only JSONL]
  Board --> Translator[Optional flash translator]
  Translator --> UI
~~~

The import contract is `L0 <- L1 <- L2 <- L3/sidecars`. Foundation helpers support the board, provider adapters, and public surfaces. The UI ships directly as local HTML, CSS, and JavaScript.

Better Swarm exposes **4 public coordinator MCP tools** (3 eager flat tools + 1 lazy admin tool) from `src/l3-surfaces/mcp-server.mjs`. Legacy v0.4 tool names (`bswarm_init`, `bswarm_join`, `bswarm_add`, `bswarm_post`, `bswarm_read`, `bswarm_status`, `bswarm_wait`, `bswarm_manage`) remain available as hidden compatibility aliases.

| Tool | Loading | Responsibility |
| --- | --- | --- |
| `bswarm` | Eager (`<= 1280 B`) | `init` (persistent handover / conflict attach), `add` (`reuse_idle`, `callsign`, `n` copies, or `tasks` slices), `huddle_open`, `huddle_conclude`, paginated `status`, `switch`, `retry`, `kill`, `task`, `close`, and `reopen` |
| `bswarm_board` | Eager (`<= 1280 B`) | `join` native conversations, `post` (with flat `accept` shorthand), bounded `read`, and reactive `wait` |
| `bswarm_batch` | Eager (`<= 1280 B`) | Durable high-fanout batch jobs: `create`, `run`, `claim`, `submit`, `status`, `results`, `retry`, `cancel`, and `reduce` |
| `bswarm_admin` | Lazy | Low-frequency `plan`, `diff`, `export`, `channel_*`, `providers`, and `divisions` |

Codex and Claude Code workers receive a scoped worker MCP surface with `read_board`, `post_message`, and `swarm_status`. Their final replies are automatically published to the board.

## Verification

~~~sh
npm run test:gates
npm test
# Direct architecture gate entry point
node --test test/gates/architecture-gates.test.mjs
~~~

CI runs the gates and full suite on **Ubuntu and Windows × Node.js 20 and 22**. Tests cover board semantics, provider adapters, mock CLI turns, installer behavior, and standalone Sidecar HTTP. Host integration and real CLI availability depend on your installation.

## Data, contribution, and license

The host sets `BSWARM_DATA_DIR` from `${PLUGIN_DATA}`. Standalone tools fall back to `~/.gemini/antigravity/plugin_data/better-agy-swarm`. Use the same data root when reading host-created swarms from standalone tools. Back it up to retain board history, member records, worker logs, and session metadata. `bswarm_admin` with `action: "export"` returns a portable Markdown archive.

See the [architecture guide](docs/ARCHITECTURE.md), [changelog](CHANGELOG.md), [contribution guide](CONTRIBUTING.md), and [security policy](SECURITY.md). Better Swarm is released under the [MIT license](LICENSE).
