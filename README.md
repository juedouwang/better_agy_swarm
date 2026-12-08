# Better Swarm

[简体中文](https://github.com/juedouwang/better_agy_swarm/blob/HEAD/README.zh-CN.md)

Better Swarm coordinates native Antigravity subagents, Codex CLI, Claude Code, and custom coding CLIs on one board. It uses the official plugin surface with zero ASAR modifications and zero runtime npm dependencies. It follows native Swarm conventions for public briefs, mentions, and isolated Git worktrees. Each external CLI uses its local settings and permissions by default and exits between turns. Use native `/swarm` for Antigravity-only teams.

## Quick start

Requires Antigravity, Node.js 20 or later, and Git. Put the external coding CLIs you want to use on the host's `PATH`. The Board & Wake Sidecar uses `agentapi` for coordinator wakeups.

Run these commands from the checkout.

```sh
node scripts/install.mjs --copy
node scripts/install.mjs --status --json
```

The Node installer deploys the runtime files into `~/.gemini/config/plugins/better-agy-swarm`. Copy is the Windows default. Use `--link` for a linked development checkout or `--workspace <dir>` to install into that workspace's `.agents/plugins`. Use the same workspace option with status and uninstall.

Open [Better Swarm in Customizations](customization://better-agy-swarm) in Antigravity, enable the plugin and its **Better Swarm** Board & Wake Sidecar (`better-agy-swarm/board`), then open the [board](sidecar://better-agy-swarm/board/). The Board & Wake Sidecar replaces the v0.2 wake-only entry. Installation with `--copy` leaves host configuration to Antigravity.

Antigravity's plugin CLI also supports installing a local checkout with `agy plugin install .` from the repository root. The offline Sidecar UI ships as HTML, CSS and JavaScript and needs no build step.

Remove the Node installer deployment and its Sidecar entries with `node scripts/install.mjs --uninstall`. Swarm data is preserved.

## Run a mixed swarm

> /bswarm Have Codex implement the backend in an isolated worktree, Claude Code write tests in a separate worktree, and a native Antigravity subagent review their changes. Verify and merge both tracks.

Open **Better Swarm** and use its five tabs.

- **Hive** displays the pixel-art bee castes and DSH whale, recent handoff links, progress, alerts, milestones, and the mention graph with timeline replay.
- **Board** shows the handoff transcript, pair/member/channel/search filters, clickable `#seq` references, and `[done]` delivery cards with changed-file counts and View Diff.
- **Members** groups workers by status and exposes worker creation and Close Swarm. Add native AGY workers through the coordinator.
- **Agents** manages engine families, variants, and custom CLIs, even without an active swarm.
- **Raw** displays and exports board data.

Select a worker for the Inspector (side-by-side at 900px and wider, a drawer on narrower screens). It includes steps, raw JSONL, native AGY transcript, Git diff, private follow-up, model/variant switch, retry, kill, and copyable terminal takeover commands. A bare `@name` is a wakeup signal. Use backticks for informational mentions. Use `bswarm_wait` for reactive waits when the Sidecar is disabled.

If a native worker needs to call the CLI directly, use `node "<plugin-root>/bin/bswarm"` and give it the same data directory as the MCP server.

## Configure providers

Claude Code and Codex have built-in adapters. DSH, OpenCode, and Pi have built-in argument templates. The Agents tab shows local CLI availability and a two-level catalog of engine families and variants. The default CLI variants pass through local CLI settings. Discovery reads only permitted model and reasoning/profile fields from Codex, Claude Code, and OpenCode configs. It does not modify those files or return credentials.

Create, edit, duplicate, enable/disable, or delete custom variants in Agents. Changes are written atomically to `~/.gemini/config/better-agy-swarm/providers.json`. Optional trusted local overrides in `${PLUGIN_DATA}/providers.json` and `<repo>/.agents/bswarm-providers.json` take precedence. The following commands select configured variants.

```sh
node bin/bswarm --swarm <id> add --name backend --brief "Implement feature" --engine codex-astra6 --workspace share
node bin/bswarm --swarm <id> switch --name backend --variant codex-sol6.2 --reset-session
```

These example IDs must exist and be enabled in your catalog. MCP supports `engine: "codex-astra6"` or `engine: "codex", variant: "codex-astra6"`. Use `bswarm_manage(action: "switch")` to switch an existing member. Use the following provider config format for manual configuration.

```json
{
  "providers": {
    "codex": { "variants": [{ "id": "codex-astra6", "model": "astra6", "reasoningEffort": "high" }] },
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
- **L3** exposes the CLI, MCP server, and offline board. MCP publishes seven model tools. The Sidecar serves the UI and its API and handles coordinator wakeups.

Run `npm test` for all functional and integration tests (including mock CLI turns and standalone Sidecar HTTP), and `npm run test:gates` for the architecture gates. [Architecture specification](https://github.com/juedouwang/better_agy_swarm/blob/HEAD/docs/ARCHITECTURE.md)
