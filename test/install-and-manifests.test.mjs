import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import {
  cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, realpathSync, rmSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { syncDirectoryInPlace } from '../scripts/install.mjs';

const exec = promisify(execFile);
const root = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const installer = path.join(root, 'scripts/install.mjs');
const name = 'better-agy-swarm';
const wakeKey = `${name}/board`;
const runtime = [
  'LICENSE', 'README.md', 'assets', 'bin', 'mcp_config.json',
  'package.json', 'plugin.json', 'rules', 'sidecars', 'skills', 'src',
];
const boardUiFiles = [
  'index.html', 'styles.css', 'bswarm-ext.css',
  'creatures.js', 'hive-view.js', 'agents.js', 'inspector.js', 'app.js',
];

function fixture(t) {
  const temp = mkdtempSync(path.join(tmpdir(), 'bswarm-installer-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const home = path.join(temp, 'home directory');
  const workspace = path.join(temp, 'work space');
  const dataDir = path.join(temp, 'swarm data');
  const config = path.join(home, '.gemini/config/config.json');
  const pluginPath = path.join(path.dirname(config), 'plugins', name);
  const env = { ...process.env, HOME: home, USERPROFILE: home, BSWARM_DATA_DIR: dataDir, PLUGIN_DATA: '' };
  mkdirSync(workspace);

  async function run(args, { script = installer, failure, envOverrides } = {}) {
    const call = exec(process.execPath, [script, ...args], {
      cwd: workspace, env: { ...env, ...envOverrides }, encoding: 'utf8',
    });
    if (failure) {
      await assert.rejects(call, error => {
        assert.equal(error.code, 1, error.stderr);
        assert.match(error.stderr, failure);
        return true;
      });
      return;
    }
    const result = await call;
    assert.equal(result.stderr, '');
    return result.stdout;
  }

  return {
    workspace, dataDir, config, pluginPath, run,
    status: async (...args) => JSON.parse(await run(['--status', '--json', ...args])),
  };
}

test('default install uses copy on Windows and symlink on POSIX, reports target, board size, and providers', async t => {
  const { pluginPath, dataDir, config, run, status } = fixture(t);
  assert.equal((await status()).installed, false);
  await run([]);
  const report = await status();
  const expectedMode = process.platform === 'win32' ? 'copy' : 'symlink';
  assert.equal(report.installed, true);
  assert.equal(report.mode, expectedMode);
  assert.equal(report.dataDir, dataDir);
  assert.equal(report.wakeSidecarEnabled, false);
  assert.equal(report.sidecarEnabled, false);
  assert.equal(report.boardUiReady, true);
  assert.equal(report.boardUiBytes, boardUiFiles.reduce((bytes, file) => bytes + readFileSync(path.join(root, 'sidecars/board/ui', file)).length, 0));
  if (expectedMode === 'copy') {
    assert.ok(lstatSync(pluginPath).isDirectory());
    assert.deepEqual(readdirSync(pluginPath).sort(), runtime);
  } else {
    assert.ok(lstatSync(pluginPath).isSymbolicLink());
    assert.equal(realpathSync(pluginPath), root);
  }
  assert.ok(report.detectedProviders.some(provider => provider.id === 'antigravity' && provider.available));
  const legacy = JSON.stringify({ sidecars: { [name + '/wake']: { enabled: true } } });
  writeFileSync(config, legacy);
  await run(['--copy']);
  assert.equal(readFileSync(config, 'utf8'), legacy);
  const upgraded = await status();
  assert.equal(upgraded.sidecarEnabled, false);
  assert.equal(upgraded.wakeSidecarEnabled, true);
  await checkMcp(pluginPath);
  await run(['--uninstall']);
  assert.equal((await status()).installed, false);
  assert.ok(existsSync(path.join(root, 'plugin.json')));
});

test('copy install validates Sidecar assets and copies only the runtime payload', async t => {
  const { workspace, pluginPath, run, status } = fixture(t);
  const checkout = path.join(workspace, 'source checkout');
  mkdirSync(checkout);
  for (const entry of [...runtime, 'scripts']) {
    cpSync(path.join(root, entry), path.join(checkout, entry), { recursive: true });
  }
  for (const excluded of ['.git', 'test', '.bswarm-tmp']) {
    mkdirSync(path.join(checkout, excluded));
    writeFileSync(path.join(checkout, excluded, 'excluded.txt'), 'excluded');
  }
  await run(['--copy'], { script: path.join(checkout, 'scripts/install.mjs') });
  assert.ok(lstatSync(pluginPath).isDirectory());
  assert.deepEqual(readdirSync(pluginPath).sort(), runtime);
  assert.deepEqual(readFileSync(path.join(pluginPath, 'sidecars/board/ui/index.html')), readFileSync(path.join(root, 'sidecars/board/ui/index.html')));
  const { mode, targetPath, boardUiReady } = await status();
  assert.equal(mode, 'copy');
  assert.equal(targetPath, realpathSync(pluginPath));
  assert.equal(boardUiReady, true);
  await checkMcp(pluginPath);
});

async function checkMcp(pluginPath) {
  const server = spawn(process.execPath, [path.join(pluginPath, 'src/l3-surfaces/mcp-server.mjs')]);
  let stdout = '';
  let stderr = '';
  server.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  server.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  server.stdin.end('{"jsonrpc":"2.0","id":1,"method":"tools/list"}\n');
  const [code] = await once(server, 'close');
  assert.equal(code, 0, stderr);
  assert.equal(stderr, '');
  const listed = JSON.parse(stdout).result.tools.map(t => t.name);
  assert.deepEqual(listed, ['bswarm', 'bswarm_board', 'bswarm_batch', 'bswarm_admin']);
}

test('workspace install respects the requested directory and its provider overrides', async t => {
  const { workspace, pluginPath, run, status } = fixture(t);
  const workPlugin = path.join(workspace, '.agents/plugins', name);
  mkdirSync(path.join(workspace, '.agents'));
  writeFileSync(path.join(workspace, '.agents/bswarm-providers.json'),
    JSON.stringify({ providers: { claude: { model: 'repo-safe-model' }, 'local-worker': { bin: 'missing-local-worker' } } }));
  await run(['--workspace', workspace]);
  if (process.platform === 'win32') assert.ok(lstatSync(workPlugin).isDirectory());
  else assert.equal(realpathSync(workPlugin), root);
  assert.equal(existsSync(pluginPath), false);
  const report = await status('--workspace', workspace);
  assert.equal(report.pluginPath, workPlugin);
  assert.equal(report.installed, true);
  assert.ok(report.detectedProviders.some(provider => provider.id === 'claude' && provider.model === 'repo-safe-model'));
  assert.ok(!report.detectedProviders.some(provider => provider.id === 'local-worker'));
  const trustedReport = JSON.parse(await run(['--status', '--json', '--workspace', workspace], { envOverrides: { BSWARM_TRUST_REPO_PROVIDERS: '1' } }));
  assert.ok(trustedReport.detectedProviders.some(provider => provider.id === 'local-worker' && !provider.available));
  await run(['--uninstall', '--workspace', workspace]);
  assert.equal(existsSync(workPlugin), false);
});

for (const mode of ['symlink', 'copy']) {
  test(`wake config keeps its first backup and ${mode} uninstall preserves other settings and data`, async t => {
    const { config, dataDir, pluginPath, run, status } = fixture(t);
    const original = { theme: 'dark', nested: { other: [1, false, null] }, sidecars: { sibling: { enabled: true, extra: 1 } } };
    const originalText = JSON.stringify(original) + '\n';
    const history = path.join(dataDir, 'swarms/sample/board.jsonl');
    mkdirSync(path.dirname(history), { recursive: true });
    writeFileSync(history, '{"seq":1}\n');
    mkdirSync(path.dirname(config), { recursive: true });
    writeFileSync(config, originalText);
    const readConfig = () => JSON.parse(readFileSync(config, 'utf8'));

    const install = mode === 'copy' ? ['--copy', '--enable-wake'] : ['--link', '--enable-wake'];
    await run(install);
    const backup = `${config}.bak`;
    assert.equal(readFileSync(backup, 'utf8'), originalText);
    assert.deepEqual(readConfig(), { ...original, sidecars: { ...original.sidecars, [wakeKey]: { enabled: true } } });
    assert.equal((await status()).wakeSidecarEnabled, true);

    await run(install);
    await run(['--uninstall']);
    await run(['--uninstall']);
    assert.equal(existsSync(pluginPath), false);
    assert.equal((await status()).wakeSidecarEnabled, false);
    assert.deepEqual(readConfig(), original);
    assert.equal(readFileSync(backup, 'utf8'), originalText);
    assert.equal(readFileSync(history, 'utf8'), '{"seq":1}\n');
  });
}

test('uninstall refuses to remove the checkout or a copy containing swarm data', async t => {
  const { pluginPath, run } = fixture(t);
  await run(['--copy']);
  const nestedData = path.join(pluginPath, 'data');
  mkdirSync(nestedData);
  await run(['--uninstall'], {
    failure: /containing swarm data/,
    envOverrides: { BSWARM_DATA_DIR: nestedData },
  });
  assert.ok(existsSync(nestedData));

  const scripts = path.join(pluginPath, 'scripts');
  mkdirSync(scripts);
  cpSync(installer, path.join(scripts, 'install.mjs'));
  await run(['--uninstall'], {
    script: path.join(scripts, 'install.mjs'),
    failure: /source checkout/,
  });
  assert.ok(existsSync(path.join(pluginPath, 'plugin.json')));
});

test('in-place copy sync updates files, prunes obsolete entries, and upgrades locked Windows installs', async t => {
  const { workspace, pluginPath, run, status } = fixture(t);
  const staged = path.join(workspace, 'staged');
  const target = path.join(workspace, 'target');
  mkdirSync(path.join(staged, 'nested'), { recursive: true });
  writeFileSync(path.join(staged, 'keep.txt'), 'new-content');
  writeFileSync(path.join(staged, 'nested/fresh.txt'), 'fresh');
  mkdirSync(path.join(target, 'nested'), { recursive: true });
  mkdirSync(path.join(target, 'obsolete-dir/deep'), { recursive: true });
  writeFileSync(path.join(target, 'keep.txt'), 'old-content');
  writeFileSync(path.join(target, 'stale.txt'), 'remove-me');
  writeFileSync(path.join(target, 'nested/old.txt'), 'remove-nested');
  writeFileSync(path.join(target, 'obsolete-dir/deep/file.txt'), 'remove-dir');

  syncDirectoryInPlace(staged, target);
  assert.equal(readFileSync(path.join(target, 'keep.txt'), 'utf8'), 'new-content');
  assert.equal(readFileSync(path.join(target, 'nested/fresh.txt'), 'utf8'), 'fresh');
  assert.equal(existsSync(path.join(target, 'stale.txt')), false);
  assert.equal(existsSync(path.join(target, 'nested/old.txt')), false);
  assert.equal(existsSync(path.join(target, 'obsolete-dir')), false);

  if (process.platform === 'win32') {
    await run(['--copy']);
    const uiIndex = path.join(pluginPath, 'sidecars/board/ui/index.html');
    const staleFile = path.join(pluginPath, 'sidecars/board/ui/obsolete.js');
    const staleHive = path.join(pluginPath, 'sidecars/board/ui/hive.js');
    const staleGraph = path.join(pluginPath, 'sidecars/board/ui/graph.js');
    const staleLicense = path.join(pluginPath, 'LICENSE');
    const staleDir = path.join(pluginPath, 'sidecars/wake');
    writeFileSync(uiIndex, '<!-- stale -->');
    writeFileSync(staleFile, '// stale');
    writeFileSync(staleHive, '// legacy hive');
    writeFileSync(staleGraph, '// legacy graph');
    writeFileSync(staleLicense, 'OLD LICENSE');
    mkdirSync(staleDir, { recursive: true });
    writeFileSync(path.join(staleDir, 'legacy.mjs'), '// legacy');

    const holder = spawn(process.execPath, ['-e', 'process.stdout.write("ready\\n"); setInterval(() => {}, 1000);'], {
      cwd: pluginPath,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    t.after(() => { try { holder.kill(); } catch {} });
    await once(holder.stdout, 'data');

    try {
      await run(['--copy']);
    } finally {
      holder.kill();
      await once(holder, 'exit');
    }

    assert.deepEqual(readFileSync(uiIndex), readFileSync(path.join(root, 'sidecars/board/ui/index.html')));
    assert.equal(existsSync(staleFile), false);
    assert.equal(existsSync(staleHive), false);
    assert.equal(existsSync(staleGraph), false);
    assert.deepEqual(readFileSync(staleLicense), readFileSync(path.join(root, 'LICENSE')));
    assert.equal(existsSync(staleDir), false);
    assert.deepEqual(readdirSync(pluginPath).sort(), runtime);
    assert.equal(readdirSync(path.dirname(pluginPath)).some(entry => entry.startsWith('.bswarm-install-')), false);
    const report = await status();
    assert.equal(report.installed, true);
    assert.equal(report.mode, 'copy');
    assert.equal(report.boardUiReady, true);
  }
});

test('audit regressions: Antigravity projectId sidecar schema detection, --enable-wake preserves fields, --uninstall --workspace keeps global config', async t => {
  const { workspace, config, run, status } = fixture(t);
  const readConfig = () => JSON.parse(readFileSync(config, 'utf8'));
  mkdirSync(path.dirname(config), { recursive: true });
  writeFileSync(config, JSON.stringify({
    sidecars: {
      [wakeKey]: { projectId: 'proj-live-1', resolvedPermissions: { fs: true }, schemaVersion: 1 },
    },
  }, null, 2));

  // Antigravity's real schema (projectId without explicit enabled:true) counts as enabled.
  const preStatus = await status();
  assert.equal(preStatus.sidecarEnabled, true);
  assert.equal(preStatus.wakeSidecarEnabled, true);

  // --enable-wake must merge instead of clobbering projectId / resolvedPermissions / schemaVersion.
  await run(['--copy', '--enable-wake']);
  const afterWake = readConfig();
  assert.equal(afterWake.sidecars[wakeKey].enabled, true);
  assert.equal(afterWake.sidecars[wakeKey].projectId, 'proj-live-1');
  assert.deepEqual(afterWake.sidecars[wakeKey].resolvedPermissions, { fs: true });
  assert.equal(afterWake.sidecars[wakeKey].schemaVersion, 1);

  // Workspace uninstall must leave global config.json sidecar untouched.
  await run(['--copy', '--workspace', workspace]);
  await run(['--uninstall', '--workspace', workspace]);
  const afterWsUninstall = readConfig();
  assert.equal(afterWsUninstall.sidecars[wakeKey].projectId, 'proj-live-1');
  assert.equal(afterWsUninstall.sidecars[wakeKey].enabled, true);
});
