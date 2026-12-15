# Changelog

User-facing changes are recorded here. Versions follow semantic versioning.

## [0.7.0]

### Added

- **Reliability Bedrock (L1 Task Table, 3-State Liveness, Circuit Breaker, Durable Idempotency):** Introduced `state.tasks` as the single source of truth with `(taskId, taskVersion, leaseVersion)` version guards, strict `isPoolIdle` reuse rules, leased `-L<leaseVersion>` Git worktrees with quarantine markers and `inheritWriteLock`, 3-state `probePid` (`live`/`exited`/`unverifiable`), honest `kill` dirty-worktree preservation (`bswarm_admin.force_cleanup` for forced cleanup), 30-minute `(memberName, taskId)` infrastructure circuit breaker (`circuit_open` at 3 strikes, immediate `quota_exhausted` at 1 auth strike, business `[failed]` streak reset), and SHA-256 canonical `request_id` idempotency with multi-record JSONL/state crash recovery (`reconcileBoardTail`).
- **Short-Task Speed & Tiered Native CLI Fork:** Compressed native worker onboarding from 3 steps to 1 via implicit auto-join on first `post` and bounded inline context (`<= 5` messages / `<= 1500` chars); added `bswarm_admin(dispatch, fork_from)` supporting native headless CLI fork across Codex (`exec fork`), Claude (`--resume --fork-session`), OpenCode (`--fork`), and Pi (`--fork`) with automatic `summary_fallback` and cross-engine context summary injection; suppressed `[checkpoint]` coordinator wakeups and peer ping-pong; completed Pi 7-level `--thinking` mapping and private temp-file long-prompt argv fallback.
- **Acceptance-Driven Task DAG & Depth=1 Scoped Lead (`src/l1-board/orchestration.mjs`):** Added pure `taskId` dependency graphs with `after: "done" | "review"`, automatic `blocked_upstream -> waiting_deps` recovery on upstream retry, deterministic 3-case `after: "review"` upstream-rework invalidation (`upstreamStale` acceptance gate + `ack_stale`), and `auto_dispatch: false` manual confirmation (`confirm_dispatch`). Added opt-in channel-scoped Depth=1 Leads (`lead_grant` / `lead_revoke`) for both native Antigravity and external Codex/Claude workers (conditional `worker-mcp` tools, turn-yielding deadlock prevention, hard rejection of external Lead -> native subworkers).
- **Cross-Session Peer Coordinator Lanes:** Replaced implicit single-queen hijacking with equal peer `sessionLanes`, atomic idle-pool borrowing with cross-session CLI/native session cleanup, automatic `share` worktree isolation for concurrent writers, repository-level `withRepoIntegrationLock`, lane-scoped `close` ("session-leave, last-one-turns-off-lights") plus `bswarm_admin(close_project)`, per-session concurrency quotas (`BSWARM_MAX_CONCURRENT_PER_SESSION`), and multi-lane `agentapi` wake routing (`wake-cursors.json`).
- **Conversation-First Sidecar Message Board & 0-Token Anti-Stall Sentinel (`sidecars/board/sentinel.mjs`):** Refactored Message Board around strict top-level conversation isolation (wide left tree / narrow AUX_PANE 1-row dropdown, non-destructive `legacy-main` read-only archive fallback, server- and UI-enforced cross-window read-only spectator mode, structured delivery/failure evidence cards, collapsed `[checkpoint]` bars, Member Inspector 3-line evidence card, and Hive DAG dependency edges) while removing regex-based filter misclassifications. Added a pure local 0-token read-only sentinel (S1–S4 / D1–D2) persisted in `sentinel-dedup.json`.

## [0.6.0]

### Added

- **Persistent Cross-Conversation Project Teams:** Bind a persistent team (`persistent: true`) to `repoRoot` via `repo-index.json` so permanent workers retain `sessionId` in 0-token standby across Antigravity conversations. Idle main queens hand over seamlessly (`mode: "handover"`); when another conversation actively holds the queen, incoming sessions attach non-destructively (`mode: "attached_conflict"`) without hijacking wakeups or main execution. Added `reopen` and `reuse_idle: true` (strictly refuses busy workers, protects dirty Git worktrees, and cleanly refreshes merged worktrees to latest `HEAD`).
- **Lightweight Huddles (Sub-Swarm Roundtables):** Added flat `huddle_open` and `huddle_conclude` actions on `bswarm` (keeping 3 eager tools strictly under the 1280 B cap). Huddles prioritize idle permanent workers, auto-expand readonly lightweight guests when needed, temporarily downgrade builders to `readonly` with zero worktree overhead, inject explicit `## Context Boundary` turn prompts, enforce a bounded autonomous peer debate round cap (`max_rounds`), route Sidecar Wake notifications independently to each huddle's `ownerConversationId`, and distill one `[decision]` card back to `#main` while releasing participants to standby.
- **Minimalist Codex-Style English Callsign Honeycomb UI:** Upgraded `hive-view.js`, `styles.css`, `app.js`, and `board-view-model.mjs` with auto-assigned English callsigns (`Queen`, `Turing`, `Lovelace`, `Kepler`, `Curie`, `Euler`, ...), clean hex cells (animated bee sprite + callsign + breathing dot), contiguous spatial session clustering, curated Jewel-Morandi session palettes across Obsidian/Warm/Light themes, interactive session filter pills, double-click Worker Inspector opening, and Overview pinned decision cards.

### Fixed

- **Codex Non-Git Directory Failure:** `codex.mjs` now passes `--skip-git-repo-check` on both first-turn `exec` and `exec resume` (deduplicated against `extraArgs`), resolving `Not inside a trusted directory and --skip-git-repo-check was not specified.` in non-Git folders while keeping all sandbox/approval guardrails intact.
- **Windows Console Flash Elimination:** Added `windowsHide: true` to all remaining synchronous `git` calls in `worktree.mjs` (plus explicit `windowsHide: true` across `discover.mjs` and `runner.mjs`) and enforced a permanent Gate 4 static check across all `src/` and `sidecars/` `child_process` invocations.

## [0.5.0]

### Added

- **Flat Eager MCP Surface (3 Eager + 1 Lazy):** Consolidated 8 repetitive coordinator tools into 3 flat eager tools (`bswarm`, `bswarm_board`, `bswarm_batch`, each strictly `<= 1280 B` with zero nested object arrays) plus 1 lazy `bswarm_admin` tool, eliminating untyped `call_mcp_tool` nested-array corruption / HTTP 400 errors and cutting eager schema footprint below built-in `/swarm`.
- **High-Fanout Batch / Map-Reduce Engine (`src/l1-board/batch-store.mjs`, `src/l2-providers/batch-runner.mjs`, `src/l2-providers/batch-worker.mjs`):** Durable disk-backed job store with `items_file` ingestion, per-item atomic result files, idempotent lease-based shard claims, automatic shard splitting on retry, single-process bounded async scheduler (`cli` and `http` modes) plus disk-backed shard claiming by parallel native subagents (`native` mode), adaptive 429 backoff, deterministic index-ordered reduce, and a live Batch Jobs strip in Sidecar Overview.
- **Hard Compact MCP Response Budgets:** Bounded whole-response byte caps on `bswarm(init)` (`<= 1.2 KB`), `bswarm(add)` (`<= 2 KB` with batch cursor truncation), `bswarm(status)` (`<= 2.5 KB` paginated), and `bswarm_board(read)` (`limit` + `max_chars` pagination) so coordinator calls no longer spill to disk.
- **Host Metadata & Ergonomics:** Strips host-injected `toolSummary` before strict schema validation, composes shared `brief` with every slice in `tasks: string[]` (rejecting empty `tasks: []`), adds flat `accept: string[]` shorthand on `bswarm_board(post)` and flat `goal_title`/`goal_line` on `bswarm_admin(plan)`.

### Fixed

- **O(1) Crash-Safe Board Appends & Batch Member Addition:** Replaced O(N) full-file `board.jsonl` re-parses with backward exponential-chunk tail inspection (`repairJsonlTailAndReadLast`) and atomic single-lock `board.addMembers`.
- **Worker `[checkpoint]` Final-Reply Preservation:** Prevented mid-turn `[checkpoint]` posts (even with `task_state: "review"`) from being marked `done: true` or suppressing the worker's real final `[done]` reply in `runner.mjs`.
- **Concurrency Slot Contention:** Replaced tight 30ms directory-lock polling in `withConcurrencySlot` with `fs.watch` + jittered exponential backoff.
- **Dual Idle/Wall Timeout & Seamless Auto-Resume:** Upgraded `runner.mjs` from a flat 30-minute hard cutoff to a 7-minute no-progress idle timeout (`BSWARM_IDLE_TIMEOUT_MS`) + 60-minute hard ceiling (`BSWARM_TURN_TIMEOUT_MS`), combined prior transient stream errors into timeout messages instead of masking them, and added 1 automatic in-place session `resume` (`BSWARM_AUTO_RESUME_ON_TIMEOUT`) when an active worker with a `sessionId` hits a timeout or stream disconnect.

## [0.4.0]

### Added

- Multi-Bee Divisions with named specialty slots under the `idea`, `builder`, and `inspector` departments, task-keyword routing, and explicit `role_slot` selection.
- A single-pass Division Lock pipeline that resolves each worker's department and specialty selection before provisioning its workspace and dispatching its turn.
- Smoked Obsidian Optical Sidecar styling and a host theme bridge for light and dark appearances.
- A built-in Message Board translator capsule using Antigravity `flash` with low reasoning effort, a remembered opt-in setting, and original-message access.
- Bilingual release documentation, contribution and security guidance, issue and pull request templates, and a Windows/Ubuntu CI matrix for Node.js 20 and 22.

### Preserved and clarified

- Strict per-conversation swarm lookup across the board and worker-facing surfaces. Conversation lookup stays scoped to the active conversation, with an empty state for an unrelated conversation.
- Eight coordinator MCP tools, including `bswarm_join` for binding native Antigravity worker conversations.
- Local CLI defaults, isolated Git worktree support, append-only board history, and coordinator acceptance of worker submissions.
- MIT clean-room architecture using official plugin and Sidecar surfaces, Node.js built-ins, a zero-dependency package, and the `L0 <- L1 <- L2 <- L3/sidecars` layering contract.

[0.7.0]: https://github.com/juedouwang/better_agy_swarm/releases/tag/v0.7.0
[0.6.0]: https://github.com/juedouwang/better_agy_swarm/releases/tag/v0.6.0
[0.5.0]: https://github.com/juedouwang/better_agy_swarm/releases/tag/v0.5.0
[0.4.0]: https://github.com/juedouwang/better_agy_swarm/releases/tag/v0.4.0
