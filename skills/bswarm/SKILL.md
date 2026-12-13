---
name: bswarm
description: Coordinate /bswarm and explicitly requested parallel multi-agent tasks combining Antigravity with external coding CLIs such as Claude Code, Codex CLI, DSH, OpenCode, or Pi.
compatibility: Node.js >= 20, git
---

# Coordinate Better Swarm (v0.5)

## Fast launch (flat, native-grade, zero nested arrays)

Call the 3 eager flat MCP tools directly (`bswarm`, `bswarm_board`, `bswarm_batch`); `bswarm_admin` stays lazy for low-frequency tasks.

1. **Initialize in 1 flat call:** `bswarm({ action: "init", title, repo_root, conversation_id })` — always pass your current `conversation_id` from `<user_information>`. Response is compact (`swarm_id`, `open_board`, locked `divisions`, `ready_engines`). End your creation reply with `[Better Swarm](sidecar://better-agy-swarm/board/)` on its own line.
2. **Spawn workers cleanly (NEVER pass nested `workers: [...]` object arrays):**
   - **Homogeneous / sharded tasks (same brief + per-slice targets):** 1 flat call `bswarm({ action: "add", swarm_id, name, brief, tasks: ["slice 1", "slice 2", ...], department })` — `brief` is automatically combined with each item in `tasks` (or use `n: 3` for identical copies).
   - **Heterogeneous workers (different roles/briefs):** emit parallel flat single-worker `bswarm({ action: "add", swarm_id, name, brief, department, role_slot })` calls in the same turn (3–6 per turn).
   - **Division Lock (`divisions` returned by `init`):** whenever any business department (`idea` | `builder` | `inspector`) is locked, pass `department` on every `add` call and omit `engine`/`variant`/`model` so the locked strain and guardrails apply automatically (`idea`/`inspector`: `readonly` + `inherit`; `builder`: `workspace` + `share`, rejects `full`). Use `role_slot` or `specialty` to pick a named specialist slot.
3. **High-fanout workloads (50–500+ papers, files, or items): use `bswarm_batch` instead of spawning 500 actors:**
   - Write the manifest to disk (`.jsonl`, `.json` array, or one-per-line `.txt`) — never paste 500 items into a tool call.
   - `bswarm_batch({ action: "create", swarm_id, title, prompt, items_file, mode, engine, model, concurrency, batch_size, out_file })`:
     - `mode: "cli"`: single Node scheduler runs a bounded pool of CLI workers (`agy` / `codex` / `claude`), each processing `batch_size` items per turn with adaptive 429 backoff and automatic shard-splitting on retry. Start immediately via `bswarm_batch({ action: "run", swarm_id, job_id })`.
     - `mode: "native"`: prepares durable shards on disk; fan out parallel native `invoke_subagent` workers (`Model: "flash"` / `"inherit"`) that call `bswarm_batch({ action: "claim", ... })`, read `items_path`, write structured JSONL to `results_path`, and call `bswarm_batch({ action: "submit", ... })`.
     - `mode: "http"`: single Node async `fetch()` pool with RPM throttling when an API key env var is configured.
   - Track progress with compact `bswarm_batch({ action: "status", swarm_id, job_id })`, retry any failures with `action: "retry"`, and merge deterministically with `bswarm_batch({ action: "reduce", swarm_id, job_id })`.

## Tool cheat-sheet

- **`bswarm` (eager):** `action`: `init | add | status | switch | retry | kill | close | task`.
  - Flat fields: `swarm_id`, `conversation_id`, `title`, `repo_root`, `name`, `names`, `brief`, `tasks`, `n`, `department`, `role_slot`, `specialty`, `engine`, `variant`, `model`, `reasoning_effort`, `workspace`, `capability`, `channel`, `task_state`, `note`, `reset_session`, `cursor`, `limit`.
- **`bswarm_board` (eager):** `action`: `join | post | read | wait`.
  - Flat fields: `swarm_id`, `conversation_id`, `name`, `sender`, `text`, `channel`, `task_state`, `blocked_on`, `accept` (worker names to accept as `done`), `task_updates`, `since_seq`, `limit`, `max_chars`, `timeout_ms`, `all`.
- **`bswarm_batch` (eager):** `action`: `create | run | claim | submit | status | results | retry | cancel | reduce`.
  - Flat fields: `swarm_id`, `conversation_id`, `job_id`, `title`, `prompt`, `items_file`, `items`, `out_file`, `mode`, `engine`, `model`, `reasoning_effort`, `concurrency`, `batch_size`, `max_retries`, `shard_id`, `results_file`, `results_json`, `worker`, `offset`, `limit`, `status`, `api_endpoint`, `api_key_env`.
- **`bswarm_admin` (lazy):** `action`: `plan | diff | export | channel_create | channel_join | channel_leave | channel_archive | providers | divisions`.
  - Overview auto-renders workstreams from roster/briefs; call `plan` only when you want custom grouping (`goal_title`, `goal_line`, or `plan` object).

## Coordination & lifecycle rules

1. **Native Antigravity workers (`engine: "antigravity"`):** immediately call `invoke_subagent` with `TypeName: "self"`, `Model: "inherit"` (or the selected variant model), and the returned `nativePrompt`. Native workers use `bswarm_board` directly — never shell out to `bswarm`.
2. **External CLI workers (`codex`, `claude`, `opencode`, `dsh`, `pi`):** `bswarm(action="add")` dispatches a detached turn immediately. Final replies publish automatically to the board; mid-turn `[checkpoint]` posts stay `active` and never suppress the final reply.
3. **Accept deliverables & auto-close:** Worker `[done]` submissions enter `review`. Only Coordinator moves tasks to `done` (pass `accept: ["worker-a", ...]` on `bswarm_board(action="post")` or call `bswarm({ action: "task", names: [...], task_state: "done" })`). Once accepted, post `[done] <brief summary>` (without `@all`) and call `bswarm({ action: "close" })`.
4. **Failure handling (no silent engine swaps):** External workers default to a 7-minute idle timeout + 60-minute hard wall cap and automatically attempt **1 in-place session `resume`** on timeout or stream disconnect when a `sessionId` exists. If a worker still reports an error in `bswarm({ action: "status" })`, triage by `stopReason`:
   - `timeout` / transient 5xx / `exited_nonzero`: retry at most once via `bswarm({ action: "retry", name })` (or inspect its preserved worktree if work already completed).
   - `quota_exhausted`: do not retry the same engine; report and ask user before `bswarm({ action: "switch", name, engine, variant, reset_session: true })`.
   - `permission_blocked` / `aborted_loop`: never silently escalate to `capability: "full"`; report denied tools and ask user.
5. **Keep chat updates concise:** Report a 1-line verdict, at most 3–5 prioritized bullets, and one clear next-step question. Point to the Sidecar board or an artifact for full ledgers.
