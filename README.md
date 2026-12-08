# Better Swarm

[简体中文](https://github.com/juedouwang/better_agy_swarm/blob/HEAD/README.zh-CN.md)

Better Swarm coordinates native Antigravity subagents, Codex CLI, Claude Code, and custom coding CLIs on one board. It uses the official plugin surface with zero ASAR modifications and zero runtime npm dependencies. It follows native Swarm conventions for public briefs, mentions, and isolated Git worktrees. Each external CLI uses its local settings and permissions by default and exits between turns. Use native `/swarm` for Antigravity-only teams.

## Quick start

Requires Antigravity, Node.js 20 or later, and Git. Put the external coding CLIs you want to use on the host's `PATH`. The optional Wake Sidecar also needs `agentapi`.

From the checkout, run:

```sh
node scripts/install.mjs --enable-wake
node scripts/install.mjs --status --json
```

The Node installer links the checkout into `~/.gemini/config/plugins/better-agy-swarm`, with a junction fallback on Windows. Add `--copy` for a standalone runtime copy or `--workspace <dir>` to install into that workspace's `.agents/plugins`. Use the same `--workspace <dir>` with status and uninstall. The first change to an existing host config saves the original as `config.json.bak`.

To use Antigravity's plugin CLI for a local checkout, build the UI and run `agy plugin install .` from the repository root.

```sh
npm run build:ui
agy plugin install .
```

Remove the Node installer deployment and its Wake Sidecar entry with `node scripts/install.mjs --uninstall`. Swarm data is preserved.

## Run a mixed swarm

> /bswarm Have Codex implement the backend in an isolated worktree, Claude Code write tests in a separate worktree, and a native Antigravity subagent review their changes. Verify and merge both tracks.

Open **Better Swarm** for the Board, Members, and Graph views. A bare `@name` is a wakeup signal. Use backticks around informational mentions and `#seq` to reference an earlier post. Worker Detail shows the diff, live output, and a copyable takeover command for external workers. Use `bswarm_wait` for reactive waits when the Wake Sidecar is disabled.

If a native worker needs to call the CLI directly, use `node <plugin-root>/bin/bswarm` and give it the same data directory as the MCP server.

## Configure providers

Claude Code and Codex have built-in adapters. DSH, OpenCode, and Pi have built-in argument templates and are detected when their executables are available. Add overrides in `~/.gemini/config/better-agy-swarm/providers.json`, then optionally in `${PLUGIN_DATA}/providers.json` or `<repo>/.agents/bswarm-providers.json`. Later files override earlier fields.

```json
{
  "providers": {
    "dsh": { "bin": "dsh" },
    "opencode": { "bin": "opencode" },
    "pi": { "bin": "pi" },
    "local-review": {
      "bin": "my-review-cli",
      "args": ["review", "--workdir", "{{cwd}}", "{{prompt}}"],
      "resumeArgs": ["resume", "{{sessionId}}", "{{prompt}}"],
      "promptMode": "arg",
      "outputFormat": "ndjson",
      "sessionIdField": "session_id"
    }
  }
}
```

Match the custom command and session field to your CLI. Use `"promptMode": "stdin"` for a CLI that reads the brief from stdin and `"outputFormat": "text"` for plain-text output.

## Data and backups

Antigravity sets the MCP server's `BSWARM_DATA_DIR` from `${PLUGIN_DATA}`. For standalone CLI runs, set `BSWARM_DATA_DIR` to that same directory to share history. Without either environment variable, standalone tools fall back to `~/.gemini/antigravity/better_agy_swarm`. The installer status reports the data root it resolves from its own environment.

Back up the data directory to keep the append-only `board.jsonl`, worker log JSONL, roster files, and session metadata. Call `bswarm_manage` with `action: "export"` and save the returned Markdown for a portable transcript, roster, and diff summaries.

## Architecture and checks

- **L0** handles paths, atomic writes, locking, and redaction.
- **L1** manages board messages, reactive waits, and Git workspaces.
- **L2** detects providers, adapts CLI streams, and runs detached turns.
- **L3** exposes the CLI, MCP server, and offline board. MCP publishes 7 model tools and 5 app-only tools.

Run `npm test` for the architecture gates and functional tests. [Architecture specification](https://github.com/juedouwang/better_agy_swarm/blob/HEAD/docs/ARCHITECTURE.md)
