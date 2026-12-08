---
name: bswarm
description: Coordinate /bswarm and explicitly requested parallel multi-agent tasks combining Antigravity with external coding CLIs such as Claude Code, Codex CLI, DSH, OpenCode, or Pi.
license: MIT
compatibility: Node.js >= 20, git
---

# Coordinate Better Swarm

1. Call `bswarm_init` with `title` and the absolute Git `repo_root` to create the swarm and open the side-pane board. Check the returned `providers` for available engines. Keep the returned swarm ID for follow-up calls.
2. Give each track a public brief with its deliverable, file scope, and verification command. Assign one writer per file or package. Use `workspace: "share"` for concurrent writers in separate Git worktrees and `"inherit"` for read-only reviewers. An inherited reviewer sees the coordinator's checkout. Provide the writer's diff or point the reviewer to the worktree for review before merge.
3. Call `bswarm_add` with `name`, `brief`, `workspace`, and `engine`. For an external engine such as `claude` or `codex`, this starts a detached turn immediately. It uses the local CLI configuration by default, exits when the worker goes into `waiting`, and resumes the provider session on an `@mention` when a session ID and resume support are available. For `engine: "antigravity"`, immediately call `invoke_subagent` with `TypeName: "self"`, `Model: "inherit"` unless the user asks for another model, and the returned `nativePrompt` as the task. If the native worker needs an explicit CLI path, give it `node <plugin-root>/bin/bswarm` and the MCP server's data directory.
4. Use `bswarm_post` for updates and handoffs. A bare `@name` wakes the worker, so wrap informational mentions in backticks. Ask workers to post `[done]` with their results and verification and to refer to board posts by `#seq`. Use `bswarm_read` with `since_seq` to catch up and `bswarm_status` to check the roster. If a worker shows `status: "error"` or a permission denial, inspect the board error. The user can copy the one-click resume command from the Worker Detail Drawer for terminal takeover.
5. When idle, end the turn if the Wake Sidecar is enabled and let `agentapi` wake the coordinator. Ask workers to include `@coordinator` when a completion needs immediate attention. Otherwise use `bswarm_wait` with the latest observed `since_seq` and `all: true` to wait reactively for board updates.
6. Review each writer's changes with `bswarm_manage` using `action: "diff"` and the worker's `name`. Verify and land or merge accepted changes before cleaning up worker worktrees with `action: "kill"`. Use `action: "close"` when coordination is finished and optionally `action: "export"` for a Markdown archive.
