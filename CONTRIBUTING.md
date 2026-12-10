# Contributing

Thank you for helping improve Better Swarm. Bug reports, small fixes, documentation improvements, and new CLI integrations are welcome. Issues and pull requests may be written in English or Simplified Chinese.

## Get started

Use Node.js 20 or later and Git. Install Antigravity and any coding CLI you need for manual integration checks.

~~~sh
git clone https://github.com/juedouwang/better_agy_swarm.git
cd better_agy_swarm
npm run test:gates
npm test
~~~

The package uses Node.js built-ins and ships its Sidecar UI as HTML, CSS, and JavaScript. You can run the tests directly from the checkout.

To try changes in Antigravity, run the copy installer again after editing runtime files, or use a linked development checkout.

~~~sh
node scripts/install.mjs --copy
node scripts/install.mjs --status --json
# Linked development checkout
node scripts/install.mjs --link
~~~

Enable the plugin and its Board & Wake Sidecar in Antigravity Customizations. Open `sidecar://better-agy-swarm/board/` and exercise the workflow you changed.

## Keep changes focused

- Explain the problem and expected behavior in the issue or pull request.
- Preserve the import direction `L0 <- L1 <- L2 <- L3/sidecars`. Same-layer imports are allowed. See the [architecture guide](docs/ARCHITECTURE.md).
- Keep the package on Node.js built-ins, and keep the offline Sidecar assets within the architecture gate's 600 KiB budget.
- Preserve conversation scoping, division locks, worker capability boundaries, and compatibility with existing saved data.
- Reuse existing module conventions and test helpers. Add a focused regression test when a behavior change needs coverage.
- Update both [English](README.md) and [简体中文](README.zh-CN.md) documentation when public behavior changes.
- Keep screenshots and examples free of credentials, private conversations, and personal filesystem paths.

## Before opening a pull request

Run both verification commands, describe their results, and include screenshots for visible UI changes. CI exercises Ubuntu and Windows with Node.js 20 and 22. Mock CLI tests cover automated orchestration paths. Changes that depend on a real host or CLI should include the manual steps and versions used.

If a check fails, include the exact command and a redacted error so reviewers can reproduce it. Keep unrelated formatting and generated artifacts out of the diff.

## Security and licensing

Follow [SECURITY.md](SECURITY.md) for vulnerability reports. Contributions are submitted under the project's [MIT license](LICENSE). Submit code and assets you have the right to license, and document the source and license of any third-party material you introduce.
