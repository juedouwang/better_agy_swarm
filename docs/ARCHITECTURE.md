# `better_agy_swarm` — Architecture & Engineering Specification

> Zero-ASAR, zero-runtime-dependency Google Antigravity (AGY) plugin that preserves native `/swarm` organization, board semantics, and restrained visual fidelity while seamlessly spawning external coding CLIs (**Claude Code** & **Codex CLI** as MVP first-class adapters, plus **DSH / OpenCode / Pi / custom CLIs** via declarative `providers.json`) alongside **AGY native subagents** on one shared message board.

## 1. Core Design Charter

1. **Zero-ASAR & Stock-First Deference**: Pure official Antigravity plugin (`plugin.json`, `mcp_config.json`, `skills/`, `rules/`, `sidecars/`). Zero CDP injection, zero host binary/signature edits, zero credential touching. Coexists cleanly with native `/swarm` and Obsidian Prism themes.
2. **Layered Microkernel & Zero-Cost When Idle/Off**: Strict L0–L3 unidirectional dependency layering in pure Node.js (`>= 20`) ESM with zero third-party runtime npm dependencies. Uninstalled external CLIs stay hidden with zero overhead; external CLI workers exit immediately at turn end (0 RAM / 0 CPU / 0 tokens while `waiting`).
3. **1:1 Native Swarm Fidelity**: Shared append-only `board.jsonl` + atomic `members.json` + `@name`/`@prefix`/`@all`/`@#channel` routing + `inherit`/`share` (`git worktree`)/`branch` (`git clone`) workspaces. Official MCP App side-pane UI (`aux_pane` + `global`) matches native Swarm Board's restrained **Board / Members / Graph** layout, automatically inheriting host light/dark theme tokens; live terminal stream, git diff preview, direct follow-up message, and one-click `resume` terminal takeover live cleanly inside the Worker Detail Drawer.
4. **Pure Adapter, Passthrough Permissions**: Never re-invent or override user CLI configs (`~/.claude/settings.json`, `~/.codex/config.toml`). Pass through user defaults transparently unless optional override args are explicitly given; surface permission-denied errors verbatim on the board for easy terminal takeover; inject `BSWARM_WORKER=1` to prevent recursive swarm nesting.
5. **Defense-in-Depth & Verification Gates**: Strict path/ID sanitization, fail-closed git repository & worktree boundaries, no credential leakage in logs/outputs, automated zero-dep / layering / UI-budget / security / unit / E2E test gates.

## 2. Layered Module Map (Strict Unidirectional Imports: L3 -> L2 -> L1 -> L0)

- **L0 (`src/l0-foundation/`)**:
  - `paths.mjs`: Safe ID validation, data root resolution (`BSWARM_DATA_DIR` / `PLUGIN_DATA` / `~/.gemini/antigravity/better_agy_swarm`), conversation-to-swarm index lookup, `realpath` boundary checks.
  - `fs-atomic.mjs`: Atomic temp-file + rename JSON writes (`0600` for sensitive config), append-only JSONL writes, stale-recovering directory lockfile (`.lock`).
  - `redact.mjs`: Environment secret redaction & internal Antigravity env var stripping before spawning child CLIs.
- **L1 (`src/l1-board/`)**:
  - `channels.mjs`: Pure `@name`, `@prefix` numbered group, `@all`, `@#channel` mention parser, channel membership, unread visibility, and `[done]`/`#seq` parsing.
  - `board.mjs`: Swarm creation (`title`, `repoRoot`, `conversationId`), `members.json` roster lifecycle (`working` / `waiting` / `killed` / `error`), `board.jsonl` posting, incremental `read --since <seq>`, `join` (binding AGY native subagent `conversationId`), `close`, and `kill`.
  - `waiter.mjs`: Reactive zero-polling `fs.watch` waiter with lightweight fallback timer; supports waiting for `@mention` or `--all`, cleanly exits on `closed` / `killed`.
  - `worktree.mjs`: Safe Git repo checks, `inherit` / `share` (`git worktree add` on `bswarm/<shortId>/<name>`) / `branch` (local `git clone`), worker diff summary (`git status --short` + bounded `git diff`), and safe cleanup on `kill`.
- **L2 (`src/l2-providers/`)**:
  - `registry.mjs`: Declarative provider catalog & cached `PATH` auto-detection.
    - First-class built-in adapters: `antigravity` (native `invoke_subagent`), `claude` (`claude -p --output-format stream-json --verbose` / `--resume`), `codex` (`codex exec --json` / `codex exec resume`).
    - Built-in declarative templates in `providers.json` schema for `dsh`, `opencode`, `pi`, and arbitrary custom CLIs (loaded from `${PLUGIN_DATA}/providers.json`, `~/.gemini/config/better-agy-swarm/providers.json`, and `<repo>/.agents/bswarm-providers.json`).
  - `adapters/claude.mjs`: Builds Turn-1 & Resume CLI args (passthrough user config by default, optional `--model` / `extraArgs`), parses Claude `stream-json` events into unified step summaries, captures `session_id`, generates one-click `claude --resume <id>` takeover command.
  - `adapters/codex.mjs`: Builds Turn-1 (`codex exec --json -C <ws>`) & Resume (`codex exec resume --json <tid>`) args (passthrough user `~/.codex/config.toml` by default, optional `-m` / `extraArgs`), parses Codex JSONL events (`thread.started`, `command_execution`, `file_change`, `reasoning`, `agent_message`, `turn.failed`), captures `thread_id`, generates one-click `codex resume <tid>` takeover command.
  - `adapters/generic.mjs`: Template interpolation (`{{prompt}}`, `{{cwd}}`, `{{sessionId}}`, `{{model}}`, conditional `{{?model:--flag}}`) for `dsh`, `opencode`, `pi`, and custom CLIs (NDJSON or plain text output).
  - `runner.mjs`: Detached per-worker serialized turn executor (`locks/<name>.lock` + `.wakeup` queue). Runs Turn 1 or Resume, writes live event stream to `logs/<name>.jsonl` + normalized summary to `logs/<name>.summary.json`, updates member state atomically, auto-posts final reply if worker didn't call `bswarm post`, and chains wakeups to any `@mentioned` external peers.
- **L3 (`src/l3-surfaces/`)**:
  - `bin/bswarm`: Fast zero-dependency CLI (`init`, `title`, `add`, `join`, `post`, `read`, `wait`, `status`, `switch`, `kill`, `close`, `providers`, `channel`, `diff`). Auto-resolves active swarm via `BSWARM_SWARM_ID` or `ANTIGRAVITY_CONVERSATION_ID`.
  - `src/l3-surfaces/mcp-server.mjs`: Zero-dependency Stdio JSON-RPC 2.0 MCP Server + MCP Apps (`io.modelcontextprotocol/ui` + `com.google.antigravity/ui` `aux_pane` & `global` entrypoints).
    - **7 Model Tools**: `bswarm_init`, `bswarm_add`, `bswarm_post`, `bswarm_read`, `bswarm_status`, `bswarm_wait`, `bswarm_manage`.
    - **App-Only UI Tools** (`visibility: ["app"]`): `ui_snapshot` (ETag/seq incremental board + members + graph edges + detected providers), `ui_worker_detail` (live stream events + git diff + takeover command + native transcript tail), `ui_direct_message` (follow-up directly to a worker without posting publicly), `ui_worker_action` (`kill` / `retry` / `switch` / `close`), `ui_post_coordinator`.
  - `src/l3-surfaces/ui/`: Clean modular HTML/CSS/JS compiled by `scripts/build-ui.mjs` into a zero-external-link single-file `dist/board.html` (`< 150 KB` budget), rendering **Board / Members / Graph** (+ collapsible Raw/Settings) and **Worker Detail Drawer** (Live Stream / Diff / Direct Message / Quick Actions), inheriting host light/dark CSS theme tokens with 0fps idle sleep.
  - `sidecars/wake/`: Official Antigravity Sidecar (`sidecar.json` + `main.mjs`) watching active `board.jsonl` files and invoking `agentapi send-message <convId>` with debouncing/dedup when `@coordinator` is mentioned or a worker errors/completes.

## 3. Plugin Manifest, Skill & Routing

- `plugin.json`: Official Antigravity v1 schema (`name: "better-agy-swarm"`, `displayName: "Better Swarm"`).
- `mcp_config.json`: Launches `node ${PLUGIN_ROOT}/src/l3-surfaces/mcp-server.mjs` with `${PLUGIN_DATA}`.
- `skills/bswarm/SKILL.md`: Concise `/bswarm` coordinator skill mirroring native `/swarm` discipline (split non-colliding tracks, public briefs, verifiers, `[done]`/`#seq`, double-track AGY + external CLI dispatch).
- `rules/bswarm-routing.md`: Ultra-short `trigger: model_decision` rule that triggers ONLY when the user explicitly asks to run a swarm involving external coding CLIs (`claude`, `codex`, `dsh`, `opencode`, `pi`); stays completely silent on normal chats and native `/swarm`.

## 4. Engineering & Verification Gates (`npm test`)

1. **Gate 1 — Zero Runtime Dependencies**: `package.json` has no `dependencies`; no non-`node:` third-party imports in `src/`, `bin/`, `sidecars/`, `scripts/`.
2. **Gate 2 — Strict L0–L3 Layering**: Automated AST/regex import check enforcing `L0` imports nothing upward, `L1` only `L0`, `L2` only `L0–L1`, `L3` only `L0–L2`.
3. **Gate 3 — UI Bundle Budget & Offline Integrity**: `dist/board.html` `< 150 KB`, zero external `http://` / `https://` `<script>` or `<link>` refs.
4. **Gate 4 — Security & Manifest Hygiene**: Safe ID validation, path traversal / git-boundary tests, secret redaction tests, recursion guard (`BSWARM_WORKER=1`), `plugin.json` / `mcp_config.json` / `sidecar.json` schema validation.
5. **Gate 5 — Functional & E2E Tests**: Board concurrency + `@mention` + `waiter`, Git worktree isolation + cleanup, Claude/Codex stream parsers & mock CLI end-to-end multi-turn `exec` -> `resume` -> peer handoff, MCP JSON-RPC Stdio + MCP App `ui://` resource & snapshot tests.
