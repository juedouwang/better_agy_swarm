---
name: bswarm
description: Coordinate /bswarm and explicitly requested parallel multi-agent tasks combining Antigravity with external coding CLIs such as Claude Code, Codex CLI, DSH, OpenCode, or Pi.
compatibility: Node.js >= 20, git
---

# Better Swarm v0.6

Use three flat eager tools, `bswarm`, `bswarm_board`, and `bswarm_batch`. Low-frequency administration lives in the lazy `bswarm_admin` tool.

## Persistent project team

1. Initialize with `bswarm({action:"init",conversation_id,repo_root})`. Each project has ONE fixed persistent team whose ID and title are automatically derived from the project folder name (never pass a custom per-task `title` or `fresh:true`). An idle queen hands over automatically; a closed project team reopens automatically; when another queen is active, init attaches your session as a guest (`huddle_open`). Use `takeover:true` only for an intentional handover.
2. Assign a small, bounded brief with `bswarm({action:"add",name,callsign,brief,department,reuse_idle:true})`. Departments are `idea`, `builder`, and `inspector`. Division Lock selects configured engines and guardrails. `role_slot` or `specialty` selects a specialist. Reuse skips dirty managed builder worktrees.
3. Native workers return `nativePrompt`. Dispatch it immediately with the host's native subagent tool. External CLI workers start automatically. Workers join and use board tools directly. Never run swarm CLI commands from workers.
4. Workers post `[checkpoint]` with `task_state:"active"` during work. Final `[done]` deliveries enter `review`. Accept verified work using `bswarm_board({action:"post",text,accept:[name]})` or `bswarm({action:"task",names:[name],task_state:"done"})`.
5. After acceptance, summarize the result and leave the team open. Idle employees consume zero model tokens until assigned again. Use `close` only when the project team should end. Use `reopen` to restore a closed team.

## Lightweight huddles

Open a roundtable with `bswarm({action:"huddle_open",topic,count:2,max_rounds:3})`. Optional `channel`, `members`, and `department` select its name, idle participants, and division. Missing participants are added as readonly lightweight workers. Dispatch returned `nativePrompts` through the native subagent tool.

Guest sessions own their huddle and receive its wake messages independently. Read or post using `bswarm_board({action:"read",channel})` and `bswarm_board({action:"post",channel,text})`. At the round cap, review the discussion. Finish with `bswarm({action:"huddle_conclude",channel,summary})` to publish a decision card and release participants.

## Compact tool reference

- `bswarm` supports `init`, `add`, `status`, `switch`, `retry`, `kill`, `task`, `close`, `reopen`, `huddle_open`, and `huddle_conclude`.
- `bswarm_board` supports `join`, `post`, `read`, and `wait`. Use `since_seq`, `limit`, and `max_chars` for bounded reads.
- `bswarm_batch` supports `create`, `run`, `claim`, `submit`, `status`, `results`, `retry`, `cancel`, and `reduce`. For hundreds of items, write an `items_file` manifest and use a bounded batch pool. `cli`, `native`, and `http` modes retain durable shard results.
- `bswarm_admin` supports `plan`, `diff`, `export`, `channel_create`, `channel_join`, `channel_leave`, `channel_archive`, `providers`, and `divisions`.

## Recovery

Inspect `status` and the worker's `stopReason`. Retry transient failures once. Report quota exhaustion before switching engines. Report permission failures before changing capability. Keep user updates short and link to concrete artifacts or the board.
