---
name: bswarm
description: Coordinate /bswarm and explicitly requested parallel multi-agent tasks combining Antigravity with external coding CLIs such as Claude Code, Codex CLI, DSH, OpenCode, or Pi.
compatibility: Node.js >= 20, git
---

# Better Swarm v0.7

Use three flat eager tools (`bswarm`, `bswarm_board`, `bswarm_batch`, 3210 B total) for daily work. Advanced orchestration (`dispatch` with DAG/`fork_from`, `confirm_dispatch`, `lead_grant`/`lead_revoke`, `force_cleanup`, `close_project`) lives in the lazy `bswarm_admin` tool (0 idle tokens).

## Persistent project team & peer session lanes

1. Initialize with `bswarm({action:"init",conversation_id,repo_root})`. Each project has ONE fixed persistent team derived from the project folder name (never pass a custom per-task `title` or `fresh:true`). Incoming conversations attach as equal peer coordinator lanes (`mode:"lane_attached"`) without hijacking wakeups or downgrading to guest; a closed team reopens automatically. Use `takeover:true` only when explicitly transferring primary ownership.
2. Assign small tasks with `bswarm({action:"add",name,brief,department,reuse_idle:true})`. Omit `callsign` so Better Swarm automatically assigns a unique English scientist callsign from its pool (only pass `callsign` when the user explicitly requests a custom nickname). Departments are `idea`, `builder`, and `inspector`. Division Lock selects configured engines and guardrails; `role_slot` or `specialty` picks a specialist. Idle reuse strictly requires `isPoolIdle` (never borrows `review`/`blocked`/`failed` workers), clears CLI session/native bindings across sessions, and skips dirty managed worktrees. Concurrent writable workers across sessions automatically isolate to `share` worktrees.
3. Native workers receive `nativePrompt` (with bounded recent context) and auto-bind on their first `bswarm_board(post)` (no extra `join` round-trip needed). External CLI workers start automatically. Never run swarm CLI commands from workers.
4. Workers post `[checkpoint]` with `task_state:"active"` during work (`[checkpoint]` never wakes the coordinator). Final `[done]` deliveries enter `review`. Accept verified work with `bswarm_board({action:"post",text,accept:[name]})` or `bswarm({action:"task",names:[name],task_state:"done"})`.
5. After acceptance, summarize the result and leave the team open (0 idle tokens). `bswarm({action:"close"})` closes only your session lane (stopping only your lane's processes while preserving dirty worktrees) and shuts down the project team only when the last active lane leaves; use `bswarm_admin({action:"close_project"})` to end all lanes at once.

## Advanced orchestration (lazy `bswarm_admin`)

- **Fork (`fork_from`)**: Use `bswarm_admin({action:"dispatch",name,brief,fork_from:"<member>|coordinator"})` to inherit context into a fresh isolated worktree. Matching resumable Codex/Claude/OpenCode/Pi sessions use native CLI fork with automatic `summary_fallback`; cross-engine forks inject a structured context summary file.
- **Acceptance-driven DAG (`depends_on`, `auto_dispatch`)**: Pass `depends_on:[{upstream_member:"<a>",after:"done"|"review"}]` (normalized to pure `taskId` edges). Upstream `retry` preserves `taskId` and automatically recovers `blocked_upstream` dependents; upstream rework (`review -> active`) marks in-flight `after:"review"` dependents `upstreamStale` (requiring rework or explicit `ack_stale:true`). Use `auto_dispatch:false` to hold a ready dependent in `ready_manual` until `bswarm_admin({action:"confirm_dispatch",name,task_id,request_id})`.
- **Scoped Lead (strict Depth=1)**: Default to flat single-coordinator orchestration for simple tasks. Only for complex multi-stream work (`>= 2` independently verifiable workstreams or `>= 5` parallel workers with multi-round test/fix loops), explicitly grant a channel-scoped Lead via `bswarm_admin({action:"lead_grant",name,channel,max_subworkers})`. Both native and external (Codex/Claude) Leads operate strictly inside their granted channel; external Leads yield their turn after dispatch and cannot spawn native subagents. Revoke via `lead_revoke` (blocks new spawns first, stops subtree, preserves dirty worktrees).

## Lightweight huddles

Open a roundtable with `bswarm({action:"huddle_open",topic,count:2,max_rounds:3})`. Optional `channel`, `members`, and `department` select its name, idle participants, and division. Missing participants are added as readonly lightweight workers. At the round cap, conclude with `bswarm({action:"huddle_conclude",channel,summary})` to publish a decision card and release participants.

## Compact tool reference

- `bswarm`: `init`, `add`, `status`, `switch`, `retry`, `kill` (honest dirty-worktree preservation), `task`, `close` (lane-level), `reopen`, `huddle_open`, `huddle_conclude`.
- `bswarm_board`: `join`, `post` (supports `request_id` idempotency and `accept`), `read` (`since_seq`, `limit`, `max_chars`), `wait`.
- `bswarm_batch`: `create`, `run`, `claim`, `submit`, `status`, `results`, `retry`, `cancel`, `reduce` (durable 500+ item pools).
- `bswarm_admin`: `dispatch`, `confirm_dispatch`, `lead_grant`, `lead_revoke`, `force_cleanup`, `close_project`, `plan`, `diff`, `export`, `channel_*`, `providers`, `divisions`.

## Autonomous recovery & halt ladder

1. Resolve code/test ambiguities internally inside the channel or via a short huddle without interrupting the user.
2. Halt deterministically on permission loops (3 denials -> `blocked`), out-of-scope destructive operations, `quota_exhausted` (1 strike), `circuit_open` (3 consecutive infra failures within 30 min), or an active `inheritWriteLock` (`unverifiable` live process; resolve via `force_cleanup`).
3. Report quota exhaustion before switching engines and permission failures before widening capability. Do not interrupt the user mid-run; pause only blocked branches while healthy branches finish, then summarize concrete findings with file/board links.
