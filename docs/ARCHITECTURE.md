# Better Swarm v0.7.0 architecture

Better Swarm is an MIT-licensed, clean-room Antigravity plugin for coordinating native subagents and local coding CLIs. It uses official plugin, MCP, skill, rule, and Sidecar surfaces. Runtime modules use Node.js 20+ built-ins. The host supplies `sidecar_sdk` for official Sidecar transport.

## Dependency direction

The import contract is **`L0 <- L1 <- L2 <- L3/sidecars`**. A module can import its own layer or a lower layer. CLI and Sidecar entry points are treated as L3. Architecture gates enforce this direction across runtime modules.

~~~mermaid
flowchart TD
  L3["L3 · MCP, CLI, view model, Sidecar"] --> L2["L2 · Divisions, registry, adapters, runner"]
  L3 --> L1["L1 · Board, waits, Git workspaces"]
  L3 --> L0["L0 · Paths, atomic I/O, redaction, routing helpers"]
  L2 --> L1
  L2 --> L0
  L1 --> L0
~~~

| Layer | Modules | Responsibility |
| --- | --- | --- |
| L0 | `src/l0-foundation/paths.mjs` | Safe IDs, data-root resolution, conversation index paths, filesystem boundaries |
| L0 | `fs-atomic.mjs`, `process-exec.mjs` | Atomic JSON writes, append-only JSONL, directory locks, process-launch helpers |
| L0 | `redact.mjs`, `error-summary.mjs`, `board-routing.mjs` | Redaction, error normalization, shared routing and task-state helpers |
| L1 | `src/l1-board/board.mjs`, `orchestration.mjs`, `channels.mjs`, `batch-store.mjs` | Swarm/member/task state (`state.tasks`, idempotency, peer session lanes), DAG/Scoped Lead/integration lock, O(1) sequence-numbered messages, durable high-fanout batch job store |
| L1 | `waiter.mjs`, `worktree.mjs` | Reactive waits, leased `-L<leaseVersion>` workspace provisioning, quarantine markers, diff inspection, honest cleanup |
| L2 | `src/l2-providers/divisions.mjs` | Multi-Bee slot normalization, deterministic routing, locked department policy, translator preference |
| L2 | `registry.mjs`, `discover.mjs` | Provider catalog, enabled variants, allowlisted local configuration discovery |
| L2 | `adapters/*.mjs`, `runner.mjs`, `runner-worker.mjs`, `batch-runner.mjs`, `batch-worker.mjs` | CLI argument generation, stream parsing, detached turns, single-process bounded batch scheduler, wakeups, translator execution |
| L3 | `src/l3-surfaces/mcp-server.mjs`, `worker-mcp.mjs` | Coordinator and scoped worker MCP surfaces |
| L3 | `board-view-model.mjs`, `bin/bswarm` | UI snapshots, summaries, CLI dispatch |
| L3 | `sidecars/board/main.mjs`, `sentinel.mjs`, `sidecars/board/ui/*` | Official Sidecar transport, standalone HTTP, multi-lane wake bridge, 0-token read-only anti-stall sentinel, offline UI |

## Plugin and process boundaries

`plugin.json` identifies the plugin. `mcp_config.json` launches the coordinator MCP server with `BSWARM_DATA_DIR=${PLUGIN_DATA}`. `skills/bswarm/SKILL.md` defines the coordinator workflow, and `rules/bswarm-routing.md` provides routing guidance. `sidecars/board/sidecar.json` declares the Board & Wake Sidecar.

~~~mermaid
flowchart LR
  Host[Antigravity conversation] --> MCP[Coordinator MCP server]
  Host --> Sidecar[Official Board and Wake Sidecar]
  Sidecar --> Wake[agentapi coordinator wakeup]
  MCP --> Policy[Division policy and provider selection]
  Sidecar --> Policy
  Policy --> Native[Native invoke_subagent handoff]
  Policy --> Worker[Detached external CLI turn]
  Native --> Board[Local board and member state]
  Worker --> Board
  Board --> Sidecar
  Board --> Translator[Optional Antigravity flash translator]
  Translator --> Chat[Separate translation entries]
  Chat --> Sidecar
~~~

Codex and Claude Code have dedicated stream adapters. OpenCode, DSH, Pi, and custom engines use declarative generic templates. Base engines pass through local CLI configuration. Explicit variants carry model, profile, reasoning effort, and additional arguments.

External workers exit after each turn. The runner retains session IDs and launches resumed turns on subsequent wakeups. Worker process state, task state, and the coordinator's acceptance decision are stored independently.

## Single-pass Multi-Bee Division Lock

The business departments are `idea`, `builder`, and `inspector`. Each department can contain several named specialty slots. Existing single-assignment configuration entries normalize into the slot representation so previously saved preferences can be read.

A slot carries an ID, label, keywords, default flag, and provider selection. Public division summaries include `presets` and `slots` alongside the existing `assignment`, `resolved`, and `effectiveMode` fields. Ready-state information accounts for engine availability, enabled status, and variant validity.

`enforceDivisionPolicy` is the shared policy boundary used by worker entry points. Each worker receives one resolved division selection before workspace provisioning and dispatch.

1. Check active locks. When any business department is assigned or unavailable, a request must specify its department.
2. Resolve an explicit `role_slot` or `roleSlot` by exact slot ID or label. Unknown or unavailable slots fail. The selection must agree with any explicit provider fields.
3. Without an explicit slot, filter ready slots by supplied engine, variant, model, profile, and reasoning-effort fields. An empty candidate set fails. Select a unique candidate immediately.
4. When multiple candidates remain, score `specialty + " " + name + " " + brief` against their IDs, labels, and keywords. Select the highest positive score, using configuration order to break equal positive scores.
5. Without a positive keyword match, choose the default slot among the remaining candidates, or the first candidate.
6. Apply the department's locked provider selection and guardrails (`idea`/`inspector` stay locked to `readonly` + `inherit`; `builder` defaults to `workspace` + `share`, rejects `full`, and allows explicit `workspace` overrides or `readonly` narrowing). Persist `slotId` and `slotLabel` with the member before dispatch.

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

Keyword routing is local, deterministic, and case-insensitive. ASCII keywords require word boundaries. Chinese keywords use substring matching. Batch additions run this resolution independently for each worker.

| Department | Enforced capability | Enforced / default workspace |
| --- | --- | --- |
| `idea` | Locked `readonly` (rejects `workspace` / `full`) | Locked `inherit` |
| `builder` | Defaults `workspace` (rejects `full`; allows `readonly`) | Defaults `share` (allows `share` / `branch` / `inherit`) |
| `inspector` | Locked `readonly` (rejects `workspace` / `full`) | Locked `inherit` |

An unassigned department uses `queen` mode, leaving provider choice to the coordinator. Assigned but unusable selections are surfaced as unavailable. Switch operations also enforce the saved department policy.

### Example slot configuration

The following illustrative `divisions.json` gives the builder department two specialists. The `codex` and `claude` engines must be installed and enabled. Omitting named variants uses each engine's configured defaults.

~~~json
{
  "assignments": {
    "builder": {
      "slots": [
        {
          "id": "backend",
          "label": "Backend",
          "keywords": ["backend", "api", "sql", "后端", "接口"],
          "isDefault": true,
          "engine": "codex"
        },
        {
          "id": "frontend",
          "label": "Frontend",
          "keywords": ["frontend", "ui", "css", "前端", "样式"],
          "isDefault": false,
          "engine": "claude"
        }
      ]
    }
  },
  "translator": { "enabled": false }
}
~~~

The user preference file is `~/.gemini/config/better-agy-swarm/divisions.json`. Reads also accept repository-local `.agents/bswarm-divisions.json` and plugin-data `divisions.json`. User assignments take precedence over those sources. Sidecar edits use atomic writes under a directory lock.

## Coordinator MCP contract

`src/l3-surfaces/mcp-server.mjs` advertises **4 flat MCP tools** (3 eager tools strictly `<= 1280 B` each with zero nested object arrays, plus 1 lazy admin tool) while keeping silent internal routing for legacy v0.4 tool names.

| Tool | Loading | Purpose |
| --- | --- | --- |
| `bswarm` | Eager (`1263 B`) | `init`, `add` (flat single, `n` copies, or `tasks` slices composed with shared `brief`), paginated `status`, `switch`, `retry`, `kill`, `task`, `close` (lane-level), `reopen`, `huddle_open`, `huddle_conclude` |
| `bswarm_board` | Eager (`821 B`) | `join`, `post` (with `request_id` idempotency and flat `accept` shorthand), bounded `read`, reactive `wait` |
| `bswarm_batch` | Eager (`1126 B`) | Durable high-fanout 500+ item jobs: `create`, `run`, `claim`, `submit`, `status`, `results`, `retry`, `cancel`, `reduce` |
| `bswarm_admin` | Lazy (0 idle tokens) | `dispatch` (`fork_from`, `depends_on`, `auto_dispatch`, `reuse_idle`), `confirm_dispatch`, `lead_grant`, `lead_revoke`, `force_cleanup`, `close_project`, `plan`, `diff`, `export`, `channel_*`, `providers`, `divisions` |

Codex and Claude Code workers receive a separate scoped MCP surface (`worker-mcp.mjs`) exposing `read_board`, `post_message`, and `swarm_status` for ordinary workers, and conditionally exposing `lead_dispatch`, `lead_accept`, `lead_confirm_dispatch`, and `lead_retry` only when the worker holds an active Depth=1 Scoped Lead grant (`--grant-version`). External Leads cannot dispatch native Antigravity subagents and yield their turn immediately after dispatch to avoid concurrency-pool deadlocks. Native workers auto-bind on their first `bswarm_board(post)` and receive bounded inline context on `add`/`join`.

## Conversation scope and board state

Swarm resolution follows explicit swarm IDs, the scoped worker environment, and conversation-index lookup. Active-conversation lookup uses strict scoping. An unrelated conversation receives an empty board state. Explicit saved-swarm selection supplies a swarm ID.

The Sidecar carries conversation context through snapshot and mutation requests. Native worker conversation IDs bind to individual member records through `bswarm_board` (`action: "join"`). This context determines the member and swarm used for board operations.

Board events are appended to `board.jsonl` with sequence numbers. Atomic roster writes preserve member and task state. The mention parser recognizes names, groups, and channels while excluding code-formatted informational mentions. Reactive waiters use filesystem notifications and a fallback timer.

Process states include `working`, `waiting`, `error`, and `killed`. Task states include `queued`, `active`, `review`, `done`, `blocked`, `failed`, and `cancelled`. A worker's `[done]` submission enters review. The coordinator accepts it into done after checking the deliverable.

## Smoked Obsidian Optical Sidecar

The Sidecar ships local HTML, CSS, and JavaScript. Architecture gates validate the scripts, enforce an asset budget below 600 KiB, and check the offline asset contract. The Smoked Obsidian Optical presentation combines translucent surfaces, restrained accents, and light/dark styling. A host theme bridge synchronizes appearance with Antigravity.

Overview summarizes mission progress, workstreams, and live batch jobs. Message Board enforces strict top-level conversation isolation (with non-destructive `legacy-main` read-only archive fallback, cross-window read-only spectator mode, structured delivery/error evidence cards, collapsed `[checkpoint]` bars, and wide left tree / narrow AUX_PANE single-row switcher). Members manages worker lifecycle including manual DAG `confirm_dispatch`. Hive visualizes the roster, handoffs, and DAG dependency links. Divisions manages engine families, variants, and specialty slots in one view. Raw exposes underlying board data. The responsive worker inspector presents a 3-line evidence card, logs, native transcripts, Git diffs, and worker controls.

`sidecars/board/main.mjs` supplies API routes, server-side spectator read-only enforcement, and the multi-lane `agentapi` coordinator wake bridge (`wake-cursors.json` per swarm). `sidecars/board/sentinel.mjs` runs a 0-token read-only anti-stall sentinel (S1–S4 / D1–D2) persisted in `sentinel-dedup.json`. Official host transport uses `sidecar_sdk`. Standalone mode serves HTTP on `127.0.0.1` with same-origin checks and optional `BSWARM_STANDALONE_TOKEN` verification for mutations.

## Built-in Message Board translator

`BUILTIN_TRANSLATOR` in `divisions.mjs` fixes the service to engine `antigravity`, model `flash`, and reasoning effort `low`. The persisted user setting is an enable flag. It starts disabled unless the saved preference enables it.

Enabling the Message Board capsule prompts for model usage and saves the preference. The runner translates pending board messages through a read-only Antigravity turn. It records sequence-linked translation entries separately from source messages, retains progress and errors, and prevents overlapping translator runs with a lock. The UI can show translated text or original wording.

The translator consumes the host's model allowance when enabled. Disabling it stops automatic translation requests. Its execution uses the shared runner and concurrency machinery.

## Workspaces, data, and trust

`inherit` uses the coordinator checkout, `share` provisions a Git worktree, and `branch` creates a local clone. Path and repository checks constrain provisioning and cleanup. Dirty managed workspaces receive conservative cleanup handling.

The host injects `BSWARM_DATA_DIR` from `${PLUGIN_DATA}`. Standalone fallback is `~/.gemini/antigravity/plugin_data/better-agy-swarm`. The data root contains swarm history, roster files, worker logs, and session metadata. Global provider preferences live in `~/.gemini/config/better-agy-swarm/providers.json`, with optional plugin-data and repository overrides.

Environment helpers strip internal host variables before launching external CLIs and redact recognized secrets from diagnostic data. Provider configuration and extra arguments are trusted executable configuration. Workers use the selected CLI's configured services and permissions. The [security policy](../SECURITY.md) describes private disclosure and relevant trust boundaries.

## Verification

~~~sh
npm run test:gates
npm test
node --test test/gates/architecture-gates.test.mjs
~~~

Gate 1 checks package metadata, dependency constraints, and allowed imports. Gate 2 checks import layering. Gate 3 checks offline UI assets, script syntax, and the size budget. Gate 4 checks IDs, repository boundaries, environment hygiene, official manifests, the logo, MCP launch configuration, and skill/rule headers.

The functional suite covers board semantics, provider discovery and adapters, division policy, mock CLI runs, installation, and standalone Sidecar HTTP. CI runs the same gate and suite commands on Ubuntu and Windows with Node.js 20 and 22.
