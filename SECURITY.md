# Security policy

## Supported versions

Security fixes target the 0.4.x release line. Upgrade older installations before reporting an issue that may already be resolved.

## Report a vulnerability privately

Use GitHub's **Report a vulnerability** action in this repository's Security tab when private vulnerability reporting is available. Include the affected version, a minimal reproduction, the expected impact, and any suggested mitigation. You can find the repository's [security advisories here](https://github.com/juedouwang/better_agy_swarm/security/advisories).

If the private reporting action is unavailable, open a minimal issue requesting a private security contact. Keep exploit instructions, credentials, private repository content, and sensitive logs in the private follow-up.

Maintainers will coordinate reproduction, a fix, and public disclosure with the reporter. Response timing depends on maintainer availability.

## Relevant trust boundaries

Better Swarm launches locally installed coding CLIs with the selected workspace and capability. CLI configuration, custom provider definitions, repository overrides, and additional arguments should come from sources you trust. Review capabilities when adding or switching workers.

The plugin stores board messages, worker logs, session metadata, and configuration on your machine. Worker CLIs and the optional Antigravity `flash` translator process task content through their configured services. Treat exported transcripts and screenshots as potentially sensitive.

The standalone Sidecar binds to loopback. Keep it local, and set `BSWARM_STANDALONE_TOKEN` when using its mutation API in standalone mode. The host normally supplies the official Sidecar transport.

## Useful report topics

Path traversal, workspace boundary escapes, credential exposure, unexpected command execution, conversation-scope confusion, and capability or division-lock bypasses are all relevant reports. Supply a redacted reproduction using a disposable repository whenever possible.
