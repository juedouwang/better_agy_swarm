# `better_agy_swarm` — Architecture & Engineering Specification

> Zero-ASAR, zero-runtime-dependency Google Antigravity (AGY) plugin that preserves native `/swarm` organization, board semantics, and restrained visual fidelity while seamlessly spawning external coding CLIs (**Claude Code** & **Codex CLI** as MVP first-class adapters, plus **DSH / OpenCode / Pi / custom CLIs** via declarative `providers.json`) alongside **AGY native subagents** on one shared message board.

## 1. Core Design Charter

1. **Zero-ASAR & Stock-First Deference**: Pure official Antigravity plugin (`plugin.json`, `mcp_config.json`, `skills/`, `rules/`, `sidecars/`). Zero CDP injection, zero host binary/signature edits, zero credential touching. Coexists cleanly with native `/swarm` and Obsidian Prism themes.
2. **Layered Microkernel & Zero-Cost When Idle/Off**: Strict L0–L3 unidirectional dependency layering in pure Node.js (`>= 20`) ESM with zero third-party runtime npm dependencies. Uninstalled external CLIs stay hidden with zero overhead; external CLI workers exit immediately at turn end (0 RAM / 0 CPU / 0 tokens while `waiting`).
3. **Shared board and isolated workspaces**. The `/bswarm` workflow uses append-only `board.jsonl`, atomic `members.json`, mention routing, and `inherit` / `share` (Git worktree) / `branch` (Git clone) workspaces. The Board & Wake Sidecar serves the English Hive, Board, Members, Agents, and Raw tabs. Native `/swarm` remains available for Antigravity-only teams.
4. **Local CLI defaults**. Base engines use local CLI settings and permissions. An explicitly chosen variant can override model, profile, reasoning effort, and arguments. Workers exit between turns. Permission failures appear on the board. `BSWARM_WORKER=1` blocks recursive swarm creation.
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
  - `discover.mjs` extracts allowlisted model names and Codex profiles/reasoning effort from local CLI configs. It caches the extracted fields by size and mtime, and degrades silently when files are missing, oversized, or unreadable.
  - `registry.mjs` combines built-in variants, detected models, and custom overrides. The base engine uses its default variant. Each named variant supplies its persisted dispatch fields and shares the engine's visual family.
    - First-class built-in adapters: `antigravity` (native `invoke_subagent`), `claude` (`claude -p --output-format stream-json --verbose` / `--resume`), `codex` (`codex exec --json` / `codex exec resume`).
    - Built-in declarative templates in `providers.json` schema for `dsh`, `opencode`, `pi`, and arbitrary custom CLIs (loaded in order from `~/.gemini/config/better-agy-swarm/providers.json`, `${PLUGIN_DATA}/providers.json`, and `<repo>/.agents/bswarm-providers.json`).
  - `adapters/claude.mjs`: Builds Turn-1 & Resume CLI args (passthrough user config by default, optional `--model` / `extraArgs`), parses Claude `stream-json` events into unified step summaries, captures `session_id`, generates one-click `claude --resume <id>` takeover command.
  - `adapters/codex.mjs`: Builds Turn-1 (`codex exec --json -C <ws>`) & Resume (`codex exec resume --json <tid>`) args (passthrough user `~/.codex/config.toml` by default, optional `-p <profile>`, `-m <model>`, `-c model_reasoning_effort=…`, and `extraArgs`), parses Codex JSONL events (`thread.started`, `command_execution`, `file_change`, `reasoning`, `agent_message`, `turn.failed`), captures `thread_id`, generates one-click `codex resume <tid>` takeover command.
  - `adapters/generic.mjs`: Template interpolation (`{{prompt}}`, `{{cwd}}`, `{{sessionId}}`, `{{model}}`, conditional `{{?model:--flag}}`) for `dsh`, `opencode`, `pi`, and custom CLIs (NDJSON or plain text output).
  - `runner.mjs`: Detached per-worker serialized turn executor (`locks/<name>.lock` + `wakeups/<name>/` queue). Runs Turn 1 or Resume, writes live event stream to `logs/<name>.jsonl` + normalized summary to `logs/<name>.summary.json`, updates member state atomically, auto-posts final reply if worker didn't call `bswarm post`, and chains wakeups to any `@mentioned` external peers.
- **L3 (`src/l3-surfaces/`)**:
  - `bin/bswarm`: Fast zero-dependency CLI (`init`, `title`, `add`, `join`, `post`, `read`, `wait`, `status`, `switch`, `kill`, `close`, `providers`, `channel`, `diff`). Auto-resolves active swarm via `BSWARM_SWARM_ID` or `ANTIGRAVITY_CONVERSATION_ID`.
  - `src/l3-surfaces/mcp-server.mjs` serves seven JSON-RPC stdio tools: `bswarm_init`, `bswarm_add`, `bswarm_post`, `bswarm_read`, `bswarm_status`, `bswarm_wait`, and `bswarm_manage`. The init and status results provide the Sidecar link and provider variant summaries. Add and switch resolve both engine IDs and variant IDs.
  - `src/l3-surfaces/board-view-model.mjs` reads snapshots and worker detail. The view model supplies ETags, sequenced messages, graph edges, family colors, cached changed-file counts, log tails, native transcript, diff, and takeover commands.
  - `sidecars/board/main.mjs` uses the host-provided `sidecar_sdk` during normal use. `BSWARM_STANDALONE_PORT` enables the localhost HTTP mode for testing. Both entry points share route handlers and request validation. Provider writes from Agents use a directory lock and atomic replacement with mode `0600`. This process also watches active swarms, deduplicates alerts, and calls `agentapi send-message` for coordinator mentions, worker errors, and external team completion.
  - `sidecars/board/ui/` ships vanilla HTML/CSS/JavaScript and original MIT pixel SVGs. Hive links to filtered handoffs on Board. Inspector shows steps, native transcript, diff, and direct controls in a split pane at 900px or wider and in a drawer below that width. The client stores messages by sequence, merges `since_seq` increments, and suspends polling when hidden. Agents loads independently of the active swarm.

## 3. Plugin Manifest, Skill & Routing

- `plugin.json`: Official Antigravity v1 schema (`name: "better-agy-swarm"`, `displayName: "Better Swarm"`).
- `mcp_config.json`: Launches `node ${PLUGIN_ROOT}/src/l3-surfaces/mcp-server.mjs` with `${PLUGIN_DATA}`.
- `skills/bswarm/SKILL.md`: Concise `/bswarm` coordinator skill mirroring native `/swarm` discipline (split non-colliding tracks, public briefs, verifiers, `[done]`/`#seq`, native AGY dispatch and named external variants).
- `rules/bswarm-routing.md`: Ultra-short `trigger: model_decision` rule that triggers ONLY when the user explicitly asks to run a swarm involving external coding CLIs (`claude`, `codex`, `dsh`, `opencode`, `pi`); stays completely silent on normal chats and native `/swarm`.

## 4. Engineering and verification

1. **Gate 1 — Runtime dependencies**. The package has zero runtime npm dependencies. The Antigravity host supplies `sidecar_sdk`.
2. **Gate 2 — L0–L3 layering**. Imports stay in the same layer or point down.
3. **Gate 3 — Offline UI**. Valid Sidecar scripts, no external assets or dynamic code evaluation, and a total asset budget under 180 KiB.
4. **Gate 4 — Security and manifests**. ID validation, Git/path boundaries, environment hygiene, and plugin, MCP, Sidecar, skill, and routing contract checks.
5. **Gate 5 — Functional and integration tests**. Board concurrency, cleanup of real Git worktrees, Windows and POSIX mock CLI turns, MCP stdio, model discovery, variant dispatch, Wake, and Sidecar HTTP.

Run `npm run test:gates` for the architecture checks and `npm test` for the complete suite.
