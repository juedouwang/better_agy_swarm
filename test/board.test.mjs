import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { writeJsonAtomic, appendJsonl, readJsonSafe, readJsonl, withDirLock } from '../src/l0-foundation/fs-atomic.mjs';
import { getSwarmDir, getWorktreesRoot, getConvIndexPath } from '../src/l0-foundation/paths.mjs';
import { extractMentions, resolveRecipients, isDone, extractRefs, isMessageVisibleTo, unreadMessagesFor } from '../src/l1-board/channels.mjs';
import * as board from '../src/l1-board/board.mjs';
import { waitForBoardEvent } from '../src/l1-board/waiter.mjs';
import { isGitRepo, getRepoRoot, getHeadCommit, provisionWorkspace, getWorkspaceDiff, cleanupWorkspace } from '../src/l1-board/worktree.mjs';

const cli = fileURLToPath(new URL('../bin/bswarm', import.meta.url));
function fixture(t, { git = false } = {}) {
  const temp = mkdtempSync(path.join(tmpdir(), 'bswarm-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'repo');
  mkdirSync(repo);
  const env = { ...process.env, BSWARM_DATA_DIR: path.join(temp, 'data') };
  delete env.BSWARM_SWARM_ID;
  delete env.BSWARM_AGENT;
  delete env.BSWARM_WORKER;
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  if (git) {
    gitRun(repo, ['init', '--initial-branch=main']);
    gitRun(repo, ['config', 'user.name', 'Test']);
    gitRun(repo, ['config', 'user.email', 'test@example.test']);
    writeFileSync(path.join(repo, 'file.txt'), 'original\n');
    gitRun(repo, ['add', '.']);
    gitRun(repo, ['commit', '-m', 'initial']);
  }
  return { temp, repo, env };
}
function gitRun(repo, args) { return execFileSync('git', ['--literal-pathspecs', '-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
function cliRun(env, args, cwd) {
  return JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], { env, cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}
function cliAsync(env, args, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cli, ...args, '--json'], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '', error = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { error += chunk; });
    child.on('error', reject);
    child.on('close', code => {
      if (code !== 0) reject(new Error(error || output));
      else { try { resolve(JSON.parse(output)); } catch (failure) { reject(failure); } }
    });
  });
}
async function swarm(t, options) {
  const f = fixture(t, options);
  const state = await board.createSwarm({ swarmId: 'test-swarm', repoRoot: f.repo, conversationId: 'native-root', env: f.env });
  return { ...f, id: state.swarmId, dir: getSwarmDir(state.swarmId, f.env) };
}

test('atomic JSON writes, modes, fallback and JSONL partial record handling', t => {
  const { temp } = fixture(t);
  const file = path.join(temp, 'nested', 'state.json');
  writeJsonAtomic(file, { a: 1 });
  assert.deepEqual(readJsonSafe(file), { a: 1 });
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o600);
  writeJsonAtomic(file, { a: 2 }, { mode: 0o640 });
  if (process.platform !== 'win32') assert.equal(statSync(file).mode & 0o777, 0o640);
  assert.deepEqual(readdirSync(path.dirname(file)), ['state.json']);
  assert.equal(readJsonSafe(`${file}.missing`, 'fallback'), 'fallback');
  writeFileSync(file, '{bad');
  assert.equal(readJsonSafe(file, 9), 9);
  const log = path.join(temp, 'events.jsonl');
  appendJsonl(log, { text: 'line\nbreak' });
  appendJsonl(log, { seq: 2 });
  assert.equal(readFileSync(log, 'utf8').split('\n').length, 3);
  writeFileSync(log, `${readFileSync(log, 'utf8')}\n{"partial":`);
  assert.deepEqual(readJsonl(log), [{ text: 'line\nbreak' }, { seq: 2 }]);
  writeFileSync(log, `${readFileSync(log, 'utf8')}\n\n`);
  assert.equal(readJsonl(log).length, 2);
  writeFileSync(log, '{bad}\n{"seq":2}\n');
  assert.throws(() => readJsonl(log), SyntaxError);
});
test('directory locks serialize concurrent async operations and release after failures', async t => {
  const { temp } = fixture(t);
  const lock = path.join(temp, 'lock');
  let counter = 0;
  await Promise.all(Array.from({ length: 12 }, () => withDirLock(lock, async () => {
    const before = counter;
    await delay(3);
    counter = before + 1;
  }, { retryMs: 2 })));
  assert.equal(counter, 12);
  assert.equal(existsSync(lock), false);
  await assert.rejects(withDirLock(lock, () => { throw new Error('failure'); }), /failure/);
  assert.equal(existsSync(lock), false);
  await withDirLock(lock, async () => {
    await assert.rejects(withDirLock(lock, () => {}, { timeoutMs: 10, staleMs: 0, retryMs: 2 }), /Timed out/);
  });
});
test('stale dead-owner and abandoned locks recover, live PID locks remain owned', async t => {
  const { temp } = fixture(t);
  const lock = path.join(temp, 'lock');
  mkdirSync(lock);
  writeJsonAtomic(path.join(lock, 'owner.json'), { pid: 2147483647, timestamp: 0 });
  assert.equal(await withDirLock(lock, () => 'recovered', { staleMs: 0 }), 'recovered');
  mkdirSync(lock);
  assert.equal(await withDirLock(lock, () => 'orphan', { staleMs: 0 }), 'orphan');
  mkdirSync(lock);
  writeJsonAtomic(path.join(lock, 'owner.json'), { pid: process.pid, timestamp: 0 });
  await assert.rejects(withDirLock(lock, () => {}, { timeoutMs: 5, staleMs: 0, retryMs: 2 }), /Timed out/);
});

test('pure mentions route exact names, numbered groups, all and channels', () => {
  const members = ['coordinator', 'fix-1', 'fix-2', 'fix-extra', 'verify', 'dead'].map(name => ({ name, status: name === 'dead' ? 'killed' : 'waiting' }));
  const channels = { review: { members: ['fix-1', 'verify', 'dead'] }, archived: { archived: true, members: ['fix-2'] } };
  assert.deepEqual(resolveRecipients('@fix', members, channels, 'coordinator').recipients, ['fix-1', 'fix-2']);
  assert.deepEqual(resolveRecipients('@fix-1 @fix @#review @dead @#archived', members, channels, 'fix-1'), { recipients: ['fix-2', 'verify'], channels: ['review'] });
  assert.deepEqual(resolveRecipients('@all', members, channels, 'coordinator').recipients, ['fix-1', 'fix-2', 'fix-extra', 'verify']);
  assert.deepEqual(resolveRecipients('email@verify.test @@fix-1 @unknown', members, channels).recipients, []);
  assert.deepEqual(extractMentions('@verify @#review @verify'), { names: ['verify'], channels: ['review'] });
});
test('backticks, code fences and unfinished code never introduce doorbell mentions', () => {
  for (const text of ['`@foo`', '``@foo ` @bar``', '```js\n@foo\n```', '~~~\n@foo\n~~~', '```\n@foo', '`@foo']) {
    assert.deepEqual(extractMentions(text), { names: [], channels: [] }, text);
  }
  assert.deepEqual(extractMentions('`@foo` @bar\n```\n@foo\n```\n@#team'), { names: ['bar'], channels: ['team'] });
  assert.equal(isDone(' [done] finished #12'), true);
  assert.equal(isDone('text [done]'), false);
  assert.deepEqual(extractRefs('see #12 #2 #12 `#3` @#review'), [12, 2]);
});
test('visibility and unread filtering include public posts while respecting addresses', () => {
  const messages = [
    { seq: 1, sender: 'coordinator', text: 'public', recipients: [], channels: [] },
    { seq: 2, sender: 'coordinator', text: '@a hello', recipients: ['a'], channels: [] },
    { seq: 3, sender: 'a', text: '@b hello', recipients: ['b'], channels: [] },
  ];
  assert.equal(isMessageVisibleTo(messages[1], 'b', {}, {}), false);
  assert.equal(isMessageVisibleTo(messages[2], 'a', {}, {}), true);
  assert.deepEqual(unreadMessagesFor(messages, 'a', 0, {}, {}).map(msg => msg.seq), [1, 2]);
  assert.deepEqual(unreadMessagesFor(messages, 'a', 1, {}, {}).map(msg => msg.seq), [2]);
});

test('board lifecycle persists roster, public briefs, native bindings and metadata', async t => {
  const { id, repo, env } = await swarm(t);
  assert.equal(board.resolveSwarmId({ env: { ...env, ANTIGRAVITY_CONVERSATION_ID: 'native-root' } }), id);
  assert.equal(board.resolveSwarmId({ env: { ...env, BSWARM_SWARM_ID: id } }), id);
  await board.setTitle(id, { title: 'Phase one', env });
  const added = await board.addMember(id, { name: 'fix-1', brief: 'Implement API', engine: 'codex', env });
  assert.equal(added.swarmId, id);
  assert.equal(added.member.workspace, repo);
  assert.equal(added.briefPost.text, '@fix-1 Implement API');
  assert.deepEqual(added.briefPost.recipients, ['fix-1']);
  await board.joinMember(id, { name: 'fix-1', conversationId: 'native-worker', env });
  assert.equal(board.resolveSwarmId({ conversationId: 'native-worker', env }), id);
  await board.joinMember(id, { name: 'fix-1', conversationId: 'replacement', env });
  assert.equal(Object.hasOwn(readJsonSafe(getConvIndexPath(env)), 'native-worker'), false);
  const post = await board.postMessage(id, { sender: 'fix-1', text: '[done] @coordinator see #1', env });
  assert.equal(post.seq, 2);
  assert.equal(post.done, true);
  assert.deepEqual(post.refs, [1]);
  assert.ok(Date.parse(post.timestamp));
  await board.updateMember(id, { name: 'fix-1', patch: { lastReadSeq: 2 }, env });
  const state = board.getSwarmState(id, { env });
  assert.equal(state.lastSeq, 2);
  assert.equal(state.title, 'Phase one');
  assert.equal(state.members['fix-1'].status, 'waiting');
  assert.ok(Date.parse(state.updatedAt));
  assert.equal(board.listSwarms({ env }).length, 1);
  assert.deepEqual(board.readMessages(id, { sinceSeq: 1, env }), [post]);
  await assert.rejects(board.addMember(id, { name: 'fix-1', brief: 'duplicate', env }), /already exists/);
  assert.throws(() => board.addMember(id, { name: 'coordinator', brief: 'bad', env }), /reserved/);
  assert.throws(() => board.updateMember(id, { name: 'fix-1', patch: { name: '../escape' }, env }), /Unsupported/);
  await board.closeSwarm(id, { env });
  await assert.rejects(board.postMessage(id, { text: 'late', env }), /closed/);
});

test('done posts keep an active external runner working until it clears its PID', async t => {
  const { id, env } = await swarm(t);
  await board.addMember(id, { name: 'codex', brief: 'Implement the task', engine: 'codex', env });
  await board.updateMember(id, { name: 'codex', patch: { pid: process.pid, status: 'working' }, env });

  await board.postMessage(id, { sender: 'codex', text: '[done] Finished', env });
  assert.equal(board.getSwarmState(id, { env }).members.codex.status, 'working');

  await board.updateMember(id, { name: 'codex', patch: { pid: null, status: 'waiting' }, env });
  assert.equal(board.getSwarmState(id, { env }).members.codex.status, 'waiting');
});
test('channels create, subscribe, route, unsubscribe and archive under locks', async t => {
  const { id, env } = await swarm(t);
  await board.createChannel(id, { name: 'review', env });
  await board.addMember(id, { name: 'fix-1', brief: 'fix', channel: 'review', env });
  await board.addMember(id, { name: 'verify', brief: 'test', env });
  await board.subscribeChannel(id, { name: 'review', memberName: 'verify', env });
  await board.subscribeChannel(id, { name: 'review', memberName: 'verify', env });
  let post = await board.postMessage(id, { text: '@#review inspect', env });
  assert.deepEqual(post.recipients, ['fix-1', 'verify']);
  assert.deepEqual(post.channels, ['review']);
  await board.unsubscribeChannel(id, { name: 'review', memberName: 'verify', env });
  post = await board.postMessage(id, { text: '@#review again', env });
  assert.deepEqual(post.recipients, ['fix-1']);
  assert.equal(board.readMessages(id, { memberName: 'verify', sinceSeq: post.seq - 1, env }).length, 0);
  await board.archiveChannel(id, { name: 'review', env });
  post = await board.postMessage(id, { text: '@#review archived', env });
  assert.deepEqual(post.recipients, []);
  await assert.rejects(board.subscribeChannel(id, { name: 'review', memberName: 'verify', env }), /archived/);
});
test('concurrent independent CLI writers get unique monotonic sequences', async t => {
  const { id, env, repo } = await swarm(t);
  const results = await Promise.all(Array.from({ length: 16 }, (_, i) => cliAsync(env, ['post', '--swarm', id, `message ${i}`], repo)));
  assert.deepEqual(results.map(msg => msg.seq).sort((a, b) => a - b), Array.from({ length: 16 }, (_, i) => i + 1));
  assert.equal(board.getSwarmState(id, { env }).lastSeq, 16);
  assert.deepEqual(board.readMessages(id, { env }).map(msg => msg.seq), Array.from({ length: 16 }, (_, i) => i + 1));
});
test('posting recovers a partial append and metadata lag after interrupted writes', async t => {
  const { id, env, dir } = await swarm(t);
  const log = path.join(dir, 'board.jsonl');
  appendJsonl(log, { seq: 5, text: 'durable', sender: 'coordinator' });
  writeFileSync(log, `${readFileSync(log, 'utf8')}{"seq":6\n\n`);
  const post = await board.postMessage(id, { text: 'recovered', env });
  assert.equal(post.seq, 6);
  assert.equal(readJsonl(log).length, 2);
});
test('conversation collisions fail without rebinding another swarm or member', async t => {
  const { id, env, repo } = await swarm(t);
  await board.addMember(id, { name: 'worker', brief: 'work', env });
  await assert.rejects(board.joinMember(id, { name: 'worker', conversationId: 'native-root', env }), /already bound/);
  const second = await board.createSwarm({ swarmId: 'second', repoRoot: repo, env });
  await assert.rejects(board.joinMember(second.swarmId, { name: 'coordinator', conversationId: 'native-root', env }), /already bound/);
  assert.equal(board.resolveSwarmId({ conversationId: 'native-root', env }), id);
});

test('waiter checks unread immediately and wakes reactively only on doorbell posts', async t => {
  const { id, env, dir } = await swarm(t);
  await board.addMember(id, { name: 'worker', brief: 'work', env });
  const immediate = await waitForBoardEvent({ swarmDir: dir, agentName: 'worker', timeoutMs: 1000 });
  assert.equal(immediate.reason, 'messages');
  const pending = waitForBoardEvent({ swarmDir: dir, agentName: 'worker', sinceSeq: 1, timeoutMs: 2000 });
  await board.postMessage(id, { text: 'public `@worker`\n```\n@worker\n```', env });
  const notYet = await Promise.race([pending.then(() => true), delay(70, false)]);
  assert.equal(notYet, false);
  const start = Date.now();
  const post = await board.postMessage(id, { text: '@worker wake', env });
  const event = await pending;
  assert.equal(event.reason, 'messages');
  assert.deepEqual(event.messages.map(msg => msg.seq), [post.seq]);
  assert.ok(Date.now() - start < 1000);
});
test('waiter exits on close, kill, timeout and abort, and supports all posts', async t => {
  const { id, env, dir } = await swarm(t);
  await board.addMember(id, { name: 'worker', brief: 'work', env });
  const args = { swarmDir: dir, agentName: 'worker', sinceSeq: 1, timeoutMs: 1000 };
  assert.equal((await waitForBoardEvent({ ...args, timeoutMs: 10 })).reason, 'timeout');
  const controller = new AbortController();
  const aborted = waitForBoardEvent({ ...args, signal: controller.signal });
  controller.abort(new Error('cancelled'));
  await assert.rejects(aborted, /cancelled/);
  await assert.rejects(waitForBoardEvent({ ...args, signal: controller.signal }), /cancelled/);
  const all = waitForBoardEvent({ ...args, all: true });
  await board.postMessage(id, { text: 'public', env });
  assert.equal((await all).messages[0].text, 'public');
  const killed = waitForBoardEvent({ ...args, sinceSeq: 2 });
  await board.killMember(id, { name: 'worker', env });
  assert.equal((await killed).reason, 'killed');
  await assert.rejects(board.postMessage(id, { sender: 'worker', text: 'late', env }), /killed/);
  const closed = waitForBoardEvent({ ...args, agentName: 'coordinator', sinceSeq: 2 });
  await board.closeSwarm(id, { env });
  assert.equal((await closed).reason, 'closed');
});

test('real git share and branch workspaces isolate changes, diff and clean up safely', t => {
  const { repo, env } = fixture(t, { git: true });
  assert.equal(isGitRepo(repo), true);
  assert.equal(isGitRepo(tmpdir()), false);
  assert.equal(getRepoRoot(repo), repo);
  assert.match(getHeadCommit(repo), /^[a-f0-9]{40,64}$/);
  assert.deepEqual(provisionWorkspace({ mode: 'inherit', repoRoot: repo, swarmId: 'swarm', memberName: 'worker', env }),
    { workspace: repo, mode: 'inherit', branch: null, managed: false, baseCommit: getHeadCommit(repo) });
  for (const mode of ['share', 'branch']) {
    const workspace = provisionWorkspace({ mode, repoRoot: repo, swarmId: 'swarm', memberName: mode, env });
    assert.equal(workspace.branch, `bswarm/swarm/${mode}`);
    assert.equal(gitRun(workspace.workspace, ['branch', '--show-current']), workspace.branch);
    writeFileSync(path.join(workspace.workspace, 'file.txt'), `${mode}\n`);
    writeFileSync(path.join(workspace.workspace, 'new.txt'), 'untracked\n');
    const diff = getWorkspaceDiff(workspace.workspace);
    assert.match(diff.statusShort, /file.txt/);
    assert.match(diff.diffStat, /file.txt/);
    assert.match(diff.diff, /untracked/);
    assert.deepEqual(diff.changedFiles.sort(), ['file.txt', 'new.txt']);
    assert.equal(diff.truncated, false);
    const small = getWorkspaceDiff(workspace.workspace, { maxChars: 8 });
    assert.equal(small.diff.length, 8);
    assert.equal(small.truncated, true);
    assert.equal(readFileSync(path.join(repo, 'file.txt'), 'utf8'), 'original\n');
    assert.throws(() => getWorkspaceDiff(workspace.workspace, { baseRef: '--output=oops' }), /Invalid/);
    assert.throws(() => cleanupWorkspace({ ...workspace, repoRoot: repo, branch: 'main', env }), /ownership/);
    assert.equal(cleanupWorkspace({ ...workspace, repoRoot: repo, env }), true);
    assert.equal(existsSync(workspace.workspace), false);
    assert.equal(cleanupWorkspace({ ...workspace, repoRoot: repo, env }), false);
  }
  assert.equal(gitRun(repo, ['branch', '--show-current']), 'main');
  assert.equal(gitRun(repo, ['worktree', 'list', '--porcelain']).match(/worktree /g).length, 1);
  assert.equal(cleanupWorkspace({ workspace: repo, managed: false }), false);
  assert.throws(() => cleanupWorkspace({ workspace: repo, mode: 'branch', managed: true, repoRoot: repo, env }), /outside/);
});
test('CLI diff includes committed share worktree changes against the member base commit', async t => {
  const { id, repo, env } = await swarm(t, { git: true });
  const active = { ...env, BSWARM_SWARM_ID: id };
  const { member } = cliRun(active, ['add', '--engine', 'codex', '--no-spawn', '--name', 'worker', '--brief', 'work', '--workspace', 'share'], repo);
  assert.equal(member.baseCommit, getHeadCommit(repo));
  assert.match(gitRun(member.workspace, ['branch', '--show-current']), /^bswarm\//);
  writeFileSync(path.join(member.workspace, 'file.txt'), 'committed worker change\n');
  gitRun(member.workspace, ['add', 'file.txt']);
  gitRun(member.workspace, ['commit', '-m', 'worker change']);
  assert.notEqual(getHeadCommit(member.workspace), member.baseCommit);
  assert.equal(gitRun(member.workspace, ['status', '--porcelain']), '');
  const diff = cliRun(active, ['diff', '--name', 'worker'], repo);
  assert.match(diff.diff, /-original/);
  assert.match(diff.diff, /\+committed worker change/);
  assert.deepEqual(diff.changedFiles, ['file.txt']);
  assert.equal(cliRun(active, ['diff', '--name', 'worker', '--base', 'HEAD'], repo).diff, '');
});

test('workspace provisioning refuses traversal, symlinks, nested repositories and preexisting paths', t => {
  const { temp, repo, env } = fixture(t, { git: true });
  assert.throws(() => provisionWorkspace({ mode: 'share', repoRoot: repo, swarmId: '../escape', memberName: 'worker', env }), /Unsafe/);
  assert.throws(() => provisionWorkspace({ mode: 'share', repoRoot: repo, swarmId: 'safe', memberName: '../escape', env }), /Unsafe/);
  const nested = path.join(repo, 'nested');
  mkdirSync(nested);
  assert.throws(() => provisionWorkspace({ mode: 'share', repoRoot: nested, swarmId: 'safe', memberName: 'worker', env }), /repository root/);
  assert.throws(() => provisionWorkspace({ mode: 'share', repoRoot: repo, swarmId: 'safe', memberName: 'worker', env: { BSWARM_DATA_DIR: path.join(repo, 'data') } }), /boundary/);
  mkdirSync(getWorktreesRoot(env), { recursive: true });
  symlinkSync(temp, path.join(getWorktreesRoot(env), 'escape'), process.platform === 'win32' ? 'junction' : undefined);
  assert.throws(() => provisionWorkspace({ mode: 'branch', repoRoot: repo, swarmId: 'escape', memberName: 'worker', env }), /boundary/);
  const workspace = provisionWorkspace({ mode: 'share', repoRoot: repo, swarmId: 'safe', memberName: 'worker', env });
  assert.throws(() => provisionWorkspace({ mode: 'share', repoRoot: repo, swarmId: 'safe', memberName: 'worker', env }), /already exists/);
  cleanupWorkspace({ ...workspace, repoRoot: repo, env });
});

test('CLI end-to-end command surface, native resolution, managed kill and JSON errors', async t => {
  const { repo, env } = fixture(t, { git: true });
  const nativeEnv = { ...env, ANTIGRAVITY_CONVERSATION_ID: 'cli-root' };
  const state = cliRun(nativeEnv, ['init', '--swarm', 'cli-swarm', '--title', 'CLI test'], repo);
  const active = { ...env, BSWARM_SWARM_ID: state.swarmId };
  assert.equal(cliRun(nativeEnv, ['status'], repo).swarmId, state.swarmId);
  assert.equal(cliRun(active, ['title', 'Renamed'], repo).title, 'Renamed');
  cliRun(active, ['channel', 'create', 'team'], repo);
  const added = cliRun(active, ['add', '--engine', 'codex', '--no-spawn', '--name', 'fix-1', '--brief', 'Fix the issue', '--workspace', 'share', '--model', 'test-model', '--channel', 'team'], repo);
  assert.equal(added.member.model, 'test-model');
  assert.equal(existsSync(added.member.workspace), true);
  cliRun(active, ['join', '--name', 'fix-1', '--conversation', 'cli-worker'], repo);
  cliRun(active, ['channel', 'join', 'team', '--as', 'fix-1'], repo);
  cliRun(active, ['channel', 'leave', 'team', '--as', 'fix-1'], repo);
  cliRun(active, ['post', '--as', 'fix-1', '[done] @coordinator #1'], repo);
  const messages = cliRun(active, ['read', '--since', '1', '--all'], repo);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].done, true);
  const wait = cliRun(active, ['wait', '--since', '1', '--timeout', '500'], repo);
  assert.equal(wait.reason, 'messages');
  const workerRead = cliRun({ ...env, ANTIGRAVITY_CONVERSATION_ID: 'cli-worker', BSWARM_AGENT: 'fix-1' }, ['read'], repo);
  assert.equal(workerRead[0].seq, 1);
  writeFileSync(path.join(added.member.workspace, 'file.txt'), 'CLI diff\n');
  assert.match(cliRun(active, ['diff', '--name', 'fix-1'], repo).diff, /CLI diff/);
  cliRun(active, ['channel', 'archive', 'team'], repo);
  assert.equal(cliRun(active, ['kill', 'fix-1'], repo).status, 'killed');
  assert.equal(existsSync(added.member.workspace), false);
  assert.equal(cliRun(active, ['close'], repo).closed, true);
  await assert.rejects(cliAsync(active, ['post', 'late'], repo), /closed/);
  await assert.rejects(cliAsync({ ...active, BSWARM_WORKER: '1' }, ['init', '--swarm', 'nested'], repo), /nested/);
  await assert.rejects(cliAsync(active, ['read', '--since', '-1'], repo), /integer/);
  if (process.platform !== 'win32') assert.ok(statSync(cli).mode & 0o111);
});

test('prototype property names are handled as ordinary roster and channel names', async t => {
  const { id, env } = await swarm(t);
  await assert.rejects(board.postMessage(id, { sender: 'constructor', text: 'unauthorized', env }), /Unknown member/);
  assert.deepEqual(resolveRecipients('@#constructor', {}, {}, 'coordinator'), { recipients: [], channels: [] });
  await board.createChannel(id, { name: 'constructor', env });
  await board.addMember(id, { name: 'constructor', brief: 'work', channel: 'constructor', env });
  const post = await board.postMessage(id, { text: '@#constructor inspect', env });
  assert.deepEqual(post.recipients, ['constructor']);
});
