---
trigger: model_decision
description: Route to the /bswarm skill only when the user explicitly requests a swarm or parallel multi-agent team that includes external coding CLIs such as Claude Code, Codex, DSH, OpenCode, or Pi.
---

- Use `/bswarm` on explicit invocation or for an explicitly requested parallel team involving an external coding CLI.
- Use native `/swarm` for Antigravity-only swarms.
- Stay silent on ordinary single-agent chats.
