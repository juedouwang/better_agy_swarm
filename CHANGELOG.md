# Changelog

User-facing changes are recorded here. Versions follow semantic versioning.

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

[0.4.0]: https://github.com/juedouwang/better_agy_swarm/releases/tag/v0.4.0
