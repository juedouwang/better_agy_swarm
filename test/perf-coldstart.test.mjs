import test from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { resolveExecutable, clearExecutableCache, prepareSpawn } from '../src/l0-foundation/process-exec.mjs';
import { provisionWorkspaceAsync, readGitHeadFast, getWorkspaceChangeCount } from '../src/l1-board/worktree.mjs';
import { getWorktreesRoot } from '../src/l0-foundation/paths.mjs';
import { discoverModelCatalogAsync } from '../src/l2-providers/discover.mjs';
import { createMcpHandler } from '../src/l3-surfaces/mcp-server.mjs';

function temporaryDirectory(t, prefix) {
  const directory = mkdtempSync(path.join(tmpdir(), prefix));
  t.after(() => rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  return directory;
}

function initializeRepo(repo) {
  mkdirSync(repo, { recursive: true });
  const git = args => execFileSync('git', ['-C', repo, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init', '-q']);
  git(['config', 'user.name', 'Cold Start Test']);
  git(['config', 'user.email', 'cold-start@example.invalid']);
  writeFileSync(path.join(repo, 'tracked.txt'), 'initial\n');
  git(['add', '.']);
  git(['commit', '-qm', 'initial']);
  return git;
}

function executableFixture(bin, name, script) {
  const scriptFile = path.join(bin, `${name}.cjs`);
  writeFileSync(scriptFile, script);
  if (process.platform === 'win32') {
    writeFileSync(path.join(bin, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "%~dp0\\${name}.cjs" %*\r\n`);
  } else {
    const executable = path.join(bin, name);
    writeFileSync(executable, `#!${process.execPath}\nrequire(${JSON.stringify(scriptFile)});\n`, { mode: 0o755 });
    chmodSync(executable, 0o755);
  }
}

test('resolveExecutable mtime-invalidates on directory changes and clearExecutableCache clears index', t => {
  const home = temporaryDirectory(t, 'bswarm-exec-cache-');
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  const env = {
    ...process.env,
    PATH: bin,
    PATHEXT: process.platform === 'win32' ? '.CMD;.EXE' : process.env.PATHEXT,
  };
  clearExecutableCache();
  assert.equal(resolveExecutable('late-tool', env), null);
  assert.equal(resolveExecutable('late-tool', env), null);
  const expected = path.join(bin, process.platform === 'win32' ? 'late-tool.cmd' : 'late-tool');
  if (process.platform === 'win32') {
    writeFileSync(expected, '@echo off\r\n');
  } else {
    writeFileSync(expected, '#!/bin/sh\nexit 0\n');
    chmodSync(expected, 0o755);
  }
  assert.equal(resolveExecutable('late-tool', env), expected, 'directory mtime change must immediately reveal newly installed binaries');
  rmSync(expected, { force: true });
  clearExecutableCache();
  assert.equal(resolveExecutable('late-tool', env), null);
});

test('npm cmd-shim unwraps its standard trailer and rejects unsafe command text', { skip: process.platform !== 'win32' }, t => {
  const home = temporaryDirectory(t, 'bswarm-cmd-shim-');
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  const env = { ...process.env, PATH: bin, PATHEXT: '.CMD;.EXE', ComSpec: 'cmd.exe' };
  const target = path.join(bin, 'node_modules', 'pi', 'dist');
  mkdirSync(target, { recursive: true });
  writeFileSync(path.join(target, 'cli.js'), '');
  const standardShim = [
    '@echo off',
    'setlocal',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\node_modules\\pi\\dist\\cli.js" %*',
  ].join('\r\n');
  writeFileSync(path.join(bin, 'pi.cmd'), standardShim);
  const unwrapped = prepareSpawn('pi', [], env);
  assert.equal(unwrapped.command, process.execPath);
  assert.equal(unwrapped.args[0], path.join(bin, 'node_modules', 'pi', 'dist', 'cli.js'));

  writeFileSync(path.join(bin, 'injected.cmd'), [
    '@echo off',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%" "%dp0%\\cli.js" & whoami %*',
  ].join('\r\n'));
  const rejected = prepareSpawn('injected', [], env);
  assert.notEqual(rejected.command, process.execPath);
  assert.match(rejected.args.join(' '), /injected\.cmd/i);
});

test('readGitHeadFast reads normal repositories and linked worktrees, and status counts renamed paths once', async t => {
  const home = temporaryDirectory(t, 'bswarm-git-fast-');
  const repo = path.join(home, 'repo');
  const git = initializeRepo(repo);
  const repoHead = readGitHeadFast(repo);
  assert.equal(repoHead.repoRoot, repo);
  assert.match(repoHead.head, /^[a-f0-9]{40}$/);

  const env = { ...process.env, HOME: home, USERPROFILE: home, BSWARM_DATA_DIR: path.join(home, 'data') };
  const workspace = await provisionWorkspaceAsync({ mode: 'share', repoRoot: repo, swarmId: 'fast-check', memberName: 'worker', env });
  const worktreeHead = readGitHeadFast(workspace.workspace);
  assert.equal(worktreeHead.repoRoot, workspace.workspace);
  assert.equal(worktreeHead.head, repoHead.head);
  assert.ok(existsSync(path.join(worktreeHead.gitDir, 'HEAD')));

  writeFileSync(path.join(repo, 'modified.txt'), 'tracked\n');
  git(['add', 'modified.txt']);
  git(['commit', '-qm', 'add modified fixture']);
  git(['mv', 'tracked.txt', 'renamed.txt']);
  writeFileSync(path.join(repo, 'modified.txt'), 'changed\n');
  writeFileSync(path.join(repo, 'untracked.txt'), 'new\n');
  assert.equal(getWorkspaceChangeCount(repo), 3);
});

test('getWorkspaceChangeCount uses one git status command on the HEAD fast path', { skip: process.platform === 'win32' }, t => {
  const home = temporaryDirectory(t, 'bswarm-git-count-');
  const repo = path.join(home, 'repo');
  const git = initializeRepo(repo);
  writeFileSync(path.join(repo, 'tracked.txt'), 'modified\n');
  writeFileSync(path.join(repo, 'new.txt'), 'untracked\n');

  const realGit = execFileSync('which', ['git'], { encoding: 'utf8' }).trim();
  const wrapperDir = path.join(home, 'wrapper');
  mkdirSync(wrapperDir);
  const capture = path.join(home, 'git-calls.log');
  const wrapper = path.join(wrapperDir, 'git');
  writeFileSync(wrapper, `#!${process.execPath}\nconst fs = require('node:fs');\nconst { spawnSync } = require('node:child_process');\nfs.appendFileSync(process.env.CAPTURE_GIT_CALLS, process.argv.slice(2).join(' ') + '\\n');\nconst result = spawnSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: 'inherit', env: process.env });\nprocess.exit(result.status ?? 1);\n`);
  chmodSync(wrapper, 0o755);
  const originalPath = process.env.PATH;
  const originalCapture = process.env.CAPTURE_GIT_CALLS;
  try {
    process.env.PATH = `${wrapperDir}${path.delimiter}${originalPath || ''}`;
    process.env.CAPTURE_GIT_CALLS = capture;
    assert.equal(getWorkspaceChangeCount(repo), 2);
  } finally {
    if (originalPath === undefined) delete process.env.PATH;
    else process.env.PATH = originalPath;
    if (originalCapture === undefined) delete process.env.CAPTURE_GIT_CALLS;
    else process.env.CAPTURE_GIT_CALLS = originalCapture;
  }
  const calls = readFileSync(capture, 'utf8').trim().split(/\r?\n/);
  assert.equal(calls.length, 1);
  assert.match(calls[0], /status --porcelain=v1 -z --untracked-files=all/);
});

test('async model catalog persists CLI results to the home-scoped disk cache and refreshes them', async t => {
  const home = temporaryDirectory(t, 'bswarm-catalog-cache-');
  const bin = path.join(home, 'bin');
  mkdirSync(bin);
  const output = path.join(home, 'models.txt');
  writeFileSync(output, 'catalog-v1\tCatalog V1\n');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    PATH: `${bin}${path.delimiter}${process.env.PATH || ''}`,
    MODEL_CATALOG_OUTPUT: output,
  };
  executableFixture(bin, 'agy', "const fs = require('node:fs'); process.stdout.write(fs.readFileSync(process.env.MODEL_CATALOG_OUTPUT, 'utf8'));");
  const first = await discoverModelCatalogAsync({ env, engine: 'antigravity', refresh: true });
  assert.ok(first.antigravity.models.some(model => model.id === 'catalog-v1'));
  const cacheFile = path.join(home, '.gemini', 'config', 'better-agy-swarm', 'model-catalog-cache.json');
  assert.ok(existsSync(cacheFile));

  writeFileSync(output, 'catalog-v2\tCatalog V2\n');
  const isolatedImport = await import(`../src/l2-providers/discover.mjs?cache-test=${Date.now()}`);
  const cached = await isolatedImport.discoverModelCatalogAsync({ env, engine: 'antigravity' });
  assert.ok(cached.antigravity.models.some(model => model.id === 'catalog-v1'));
  assert.ok(!cached.antigravity.models.some(model => model.id === 'catalog-v2'));

  const refreshed = await isolatedImport.discoverModelCatalogAsync({ env, engine: 'antigravity', refresh: true });
  assert.ok(refreshed.antigravity.models.some(model => model.id === 'catalog-v2'));
});

test('MCP init plan and batched workers provision parallel worktrees and roll back partial failure', async t => {
  const home = temporaryDirectory(t, 'bswarm-mcp-batch-');
  const repo = path.join(home, 'repo');
  initializeRepo(repo);
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    BSWARM_DATA_DIR: path.join(home, 'data'),
    PLUGIN_DATA: '',
    ANTIGRAVITY_CONVERSATION_ID: '',
    BSWARM_SWARM_ID: '',
    BSWARM_AGENT: '',
    BSWARM_WORKER: '',
  };
  const handler = createMcpHandler({ env });
  let requestId = 0;
  async function call(name, args = {}) {
    const response = await handler({
      jsonrpc: '2.0', id: ++requestId, method: 'tools/call',
      params: { name, arguments: args },
    });
    assert.equal(response.error, undefined);
    return response.result;
  }

  const plan = { goal: { title: 'Cold start', line: 'Provision a team' }, tasks: { one: 'Inspect', two: 'Verify' } };
  const initialized = await call('bswarm_init', { title: 'Cold start', repo_root: repo, swarm_id: 'batch-coldstart', plan });
  assert.deepEqual(initialized.structuredContent.plan, plan);
  const savedPlan = JSON.parse(readFileSync(path.join(home, 'data', 'swarms', 'batch-coldstart', 'plan.json'), 'utf8'));
  assert.deepEqual(savedPlan, plan);

  const batch = await call('bswarm_add', {
    workers: [
      { name: 'one', brief: 'Inspect the first area', workspace: 'share', no_spawn: true },
      { name: 'two', brief: 'Verify the second area', workspace: 'share', no_spawn: true },
    ],
  });
  assert.equal(batch.isError, undefined);
  const members = batch.structuredContent.members.map(result => result.member);
  assert.deepEqual(members.map(member => member.name), ['one', 'two']);
  assert.notEqual(members[0].workspace, members[1].workspace);
  assert.ok(members.every(member => readGitHeadFast(member.workspace)?.head === members[0].baseCommit));

  const conflictingBranch = 'bswarm/batch-co/conflict-L1';
  execFileSync('git', ['-C', repo, 'branch', conflictingBranch], { stdio: ['ignore', 'pipe', 'pipe'] });
  const failed = await call('bswarm_add', {
    workers: [
      { name: 'rollback-good', brief: 'Temporary workspace', workspace: 'share', no_spawn: true },
      { name: 'conflict', brief: 'Conflicting branch', workspace: 'share', no_spawn: true },
    ],
  });
  assert.equal(failed.isError, true);
  const rolledBack = path.join(getWorktreesRoot(env), 'batch-coldstart', 'rollback-good-L1');
  assert.equal(existsSync(rolledBack), false);
  const worktrees = execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' });
  assert.equal(worktrees.split(/\r?\n/).filter(line => line.startsWith('worktree ')).length, 3);
});

test('worker MCP loads runner wake logic only for messages that mention recipients', () => {
  const workerMcpSource = readFileSync(new URL('../src/l3-surfaces/worker-mcp.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(workerMcpSource, /import\s*\{\s*wakeMentionedWorkers\s*\}\s*from\s*['"]\.\.\/l2-providers\/runner\.mjs['"]/);
  assert.match(workerMcpSource, /if\s*\(message\.recipients\?\.length\s*>\s*0\)\s*\{\s*const\s*\{\s*wakeMentionedWorkers\s*\}\s*=\s*await\s*import\(['"]\.\.\/l2-providers\/runner\.mjs['"]\)/s);
});
