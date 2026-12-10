import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, statSync, existsSync, rmSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { writeJsonAtomic, appendJsonl, readJsonSafe, readJsonl, withDirLock } from '../src/l0-foundation/fs-atomic.mjs';
import { getSwarmDir, getSwarmsRoot, getWorktreesRoot, getConvIndexPath, getDataRoot, getConcurrencyRoot } from '../src/l0-foundation/paths.mjs';
import { summarizeError } from '../src/l0-foundation/error-summary.mjs';
import { redactSecrets } from '../src/l0-foundation/redact.mjs';
import { extractMentions, resolveRecipients, isDone, stripDonePrefix, extractRefs, isMessageVisibleTo, unreadMessagesFor } from '../src/l1-board/channels.mjs';
import { parsePostTaskSignal, inferPostTaskState, resolveEffectiveTaskState } from '../src/l0-foundation/board-routing.mjs';
import * as board from '../src/l1-board/board.mjs';
import { waitForBoardEvent } from '../src/l1-board/waiter.mjs';
import { isGitRepo, getRepoRoot, getHeadCommit, provisionWorkspace, getWorkspaceDiff, cleanupWorkspace, isWorkspaceCleanForClose } from '../src/l1-board/worktree.mjs';
import { createWorkerMcpHandler, parseWorkerMcpArgs } from '../src/l3-surfaces/worker-mcp.mjs';

const cli = fileURLToPath(new URL('../bin/bswarm', import.meta.url));
const workerMcpScript = fileURLToPath(new URL('../src/l3-surfaces/worker-mcp.mjs', import.meta.url));
function fixture(t, { git = false } = {}) {
  const temp = mkdtempSync(path.join(tmpdir(), 'bswarm-test-'));
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  const repo = path.join(temp, 'repo');
  mkdirSync(repo);
  const env = {
    ...process.env,
    HOME: temp,
    USERPROFILE: temp,
    APPDATA: path.join(temp, 'appdata'),
    PLUGIN_DATA: path.join(temp, 'plugin'),
    BSWARM_DATA_DIR: path.join(temp, 'data'),
  };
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
  assert.equal(isDone('@coordinator [done] finished'), true);
  assert.equal(isDone('@all @verifier [done] all green'), true);
  assert.equal(isDone('@coordinator, [done]: ready'), true);
  assert.equal(isDone('**[done]** finished'), true);
  assert.equal(isDone('*[done]* finished'), true);
  assert.equal(isDone('_[done]_ finished'), true);
  assert.equal(isDone('@coordinator **[done]** finished'), true);
  assert.equal(isDone('**@coordinator** [done] finished'), true);
  assert.equal(isDone('@#review [done] approved'), true);
  assert.equal(isDone('text [done]'), false);
  assert.equal(isDone('`[done]`'), false);
  assert.equal(isDone('`[done]` finished'), false);
  assert.equal(isDone('@coordinator `[done]`'), false);
  assert.equal(isDone('```\n[done]\n```'), false);
  assert.equal(isDone('~~~\n[done]\n~~~'), false);
  assert.equal(isDone('@coordinator\n```\n[done]\n```'), false);
  assert.equal(isDone('[done]foo'), false);
  assert.equal(isDone('Review findings complete.\n\n@coordinator [done]'), true);
  assert.equal(isDone('Negotiation agreed.\n\n@agy-fe [done]'), true);
  assert.equal(isDone('Note:\n\n@coordinator `[done]`'), false);
  assert.equal(stripDonePrefix('[done] finished tests'), 'finished tests');
  assert.equal(stripDonePrefix('**[done]** finished tests'), 'finished tests');
  assert.equal(stripDonePrefix('@coordinator [done] finished tests'), '@coordinator finished tests');
  assert.equal(stripDonePrefix('@all @verifier [done]: ready'), '@all @verifier ready');
  assert.equal(stripDonePrefix('plain message [done] later'), 'plain message [done] later');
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

test('paths default data root and concurrency slots root are unified', t => {
  const { temp } = fixture(t);
  assert.equal(getDataRoot({ HOME: temp }), path.join(temp, '.gemini', 'antigravity', 'plugin_data', 'better-agy-swarm'));
  assert.equal(getDataRoot({ USERPROFILE: temp }), path.join(temp, '.gemini', 'antigravity', 'plugin_data', 'better-agy-swarm'));
  assert.equal(getConcurrencyRoot({ BSWARM_DATA_DIR: path.join(temp, 'd') }), path.join(temp, 'd', 'slots'));
});

test('error-summary parses structured API errors, Claude permission denials, and redacts secrets', () => {
  assert.deepEqual(summarizeError(null), { stopReason: 'completed', errorSummary: null });

  const api403 = summarizeError(JSON.stringify({ name: 'APIError', data: { message: 'Forbidden model access', statusCode: 403 } }), { permissionDenied: true });
  assert.deepEqual(api403, { stopReason: 'api_error', errorSummary: 'HTTP 403: Forbidden model access' });

  const subEnded = summarizeError(JSON.stringify({ name: 'APIError', data: { message: 'Your subscription for this plan has ended', statusCode: 403 } }), { permissionDenied: true });
  assert.deepEqual(subEnded, { stopReason: 'quota_exhausted', errorSummary: 'HTTP 403: Your subscription for this plan has ended' });

  const claude402 = summarizeError('API Error: 402 Insufficient Balance', { code: 1 });
  assert.deepEqual(claude402, { stopReason: 'quota_exhausted', errorSummary: 'API Error: 402 Insufficient Balance' });

  const api429 = summarizeError(JSON.stringify({ name: 'APIError', data: { message: 'Rate limit exceeded', statusCode: 429 } }));
  assert.deepEqual(api429, { stopReason: 'quota_exhausted', errorSummary: 'HTTP 429: Rate limit exceeded' });

  const denialsPayload = [
    { tool_name: 'PowerShell', tool_use_id: 'u1' },
    { tool_name: 'PowerShell', tool_use_id: 'u2' },
    { tool_name: 'Bash', tool_use_id: 'u3' },
  ];
  assert.deepEqual(summarizeError(JSON.stringify(denialsPayload), { permissionDenied: true }), {
    stopReason: 'permission_blocked',
    errorSummary: 'Permission denied: PowerShell (×2), Bash (×1)',
  });
  assert.deepEqual(summarizeError(denialsPayload, { permissionDenied: true, abortedLoop: true }), {
    stopReason: 'aborted_loop',
    errorSummary: 'Permission denied: PowerShell (×2), Bash (×1)',
  });

  assert.equal(summarizeError('Turn timed out after 1000ms', { timedOut: true }).stopReason, 'timeout');
  assert.equal(summarizeError('RESOURCE_EXHAUSTED: quota exceeded').stopReason, 'quota_exhausted');
  assert.equal(summarizeError('command failed', { code: 2 }).stopReason, 'exited_nonzero');
  assert.equal(summarizeError('', { exitSignal: 'SIGTERM' }).stopReason, 'killed');

  const noisy = `Error line 1\nAuthorization: Bearer supersecretvalue1234567890\n${'x'.repeat(240)}`;
  const redacted = summarizeError(noisy);
  assert.ok(!redacted.errorSummary.includes('\n'));
  assert.ok(!redacted.errorSummary.includes('supersecretvalue1234567890'));
  assert.ok(redacted.errorSummary.includes('[REDACTED]'));
  assert.ok(redacted.errorSummary.length <= 180);
});

test('board ghost-dir guard, member v0.4 fields, plan.json, and post channel/control', async t => {
  const { id, env } = await swarm(t);
  await assert.rejects(board.setTitle('nonexistent-swarm', { title: 'Oops', env }), /Unknown or corrupt swarm/);
  await assert.rejects(board.postMessage('nonexistent-swarm', { text: 'hello', env }), /Unknown or corrupt swarm/);
  await assert.rejects(board.writePlan('nonexistent-swarm', { plan: { goal: { title: 'X' } }, env }), /Unknown or corrupt swarm/);
  assert.equal(existsSync(path.join(getSwarmsRoot(env), 'nonexistent-swarm')), false);

  const initial = board.getSwarmState(id, { env });
  assert.equal(initial.members.coordinator.role, 'coordinator');

  const added = await board.addMember(id, { name: 'agy-1', engine: 'antigravity', capability: 'readonly', brief: 'Inspect code', env });
  assert.equal(added.member.capability, 'readonly');
  assert.equal(added.member.role, 'worker');
  assert.equal(added.member.stopReason, null);
  assert.equal(added.member.errorSummary, null);
  assert.throws(() => board.addMember(id, { name: 'bad-cap', capability: 'sudo', brief: 'bad', env }), /Invalid capability/);

  const donePost = await board.postMessage(id, { sender: 'agy-1', text: '@coordinator [done] Audited all files', env });
  assert.equal(donePost.done, true);
  assert.equal(donePost.channel, 'main');
  assert.equal(board.getSwarmState(id, { env }).members['agy-1'].status, 'waiting');

  await board.updateMember(id, { name: 'agy-1', patch: { capability: 'full', stopReason: 'api_error', errorSummary: 'HTTP 403: Denied' }, env });
  const updated = board.getSwarmState(id, { env }).members['agy-1'];
  assert.equal(updated.capability, 'full');
  assert.equal(updated.stopReason, 'api_error');
  assert.equal(updated.errorSummary, 'HTTP 403: Denied');
  assert.throws(() => board.updateMember(id, { name: 'agy-1', patch: { stopReason: 'bogus' }, env }), /Invalid stopReason/);

  assert.equal(board.readPlan(id, { env }), null);
  const samplePlan = {
    goal: { title: 'v0.4.0 Refactor', line: 'Unify board and runner' },
    tasks: { 'agy-1': 'Audit core' },
    threads: [{ id: 'core', title: 'Core', goal: 'Foundation', tasks: ['agy-1'] }],
  };
  await board.writePlan(id, { plan: samplePlan, env });
  assert.deepEqual(board.readPlan(id, { env }), samplePlan);
  assert.throws(() => board.writePlan(id, { plan: ['not-object'], env }), /JSON object/);
  assert.throws(() => board.writePlan(id, { plan: { tasks: { a: 'x'.repeat(70000) } }, env }), /64KB/);

  await board.createChannel(id, { name: 'review', env });
  const chMsg = await board.postMessage(id, { sender: 'coordinator', text: 'Review notes', channel: 'review', control: { op: 'note' }, env });
  assert.equal(chMsg.channel, 'review');
  assert.deepEqual(chMsg.control, { op: 'note' });
  assert.equal(board.readMessages(id, { channel: 'review', all: true, env }).length, 1);
  assert.equal(board.readMessages(id, { channel: 'main', all: true, env }).every(m => (m.channel || 'main') === 'main'), true);
});

test('CLI supports --data-dir, --capability, and plan command', async t => {
  const { temp, repo, env } = fixture(t, { git: true });
  const overrideData = path.join(temp, 'override-data');
  const decoyEnv = { ...env, BSWARM_DATA_DIR: path.join(temp, 'decoy-data') };

  const created = cliRun(decoyEnv, ['init', '--data-dir', overrideData, '--swarm', 'cli-v4', '--title', 'V4 CLI'], repo);
  assert.equal(created.swarmId, 'cli-v4');
  assert.equal(existsSync(path.join(temp, 'decoy-data', 'swarms', 'cli-v4')), false);
  assert.equal(existsSync(path.join(overrideData, 'swarms', 'cli-v4', 'members.json')), true);

  const added = cliRun(decoyEnv, ['add', '--data-dir', overrideData, '--swarm', 'cli-v4', '--engine', 'codex', '--no-spawn', '--name', 'rev', '--capability', 'readonly', '--brief', 'Review changes'], repo);
  assert.equal(added.member.capability, 'readonly');

  const switched = cliRun(decoyEnv, ['switch', '--data-dir', overrideData, '--swarm', 'cli-v4', '--name', 'rev', '--capability', 'full'], repo);
  assert.equal(switched.capability, 'full');

  const planObj = { goal: { title: 'Goal', line: 'Line' }, tasks: { rev: 'Review' }, threads: [{ id: 't1', title: 'T1', tasks: ['rev'] }] };
  cliRun(decoyEnv, ['plan', '--data-dir', overrideData, '--swarm', 'cli-v4', JSON.stringify(planObj)], repo);
  assert.deepEqual(board.readPlan('cli-v4', { env: { ...decoyEnv, BSWARM_DATA_DIR: overrideData } }), planObj);

  const planFile = path.join(temp, 'plan.json');
  const planObj2 = { goal: { title: 'Goal 2', line: 'From file' }, tasks: { rev: 'Verify' }, threads: [] };
  writeFileSync(planFile, JSON.stringify(planObj2));
  cliRun(decoyEnv, ['plan', '--data-dir', overrideData, '--swarm', 'cli-v4', '--file', planFile], repo);
  assert.deepEqual(board.readPlan('cli-v4', { env: { ...decoyEnv, BSWARM_DATA_DIR: overrideData } }), planObj2);
});

test('worker-mcp exposes only 3 scoped tools and ignores env BSWARM_DATA_DIR', async t => {
  const { temp, id, env } = await swarm(t);
  const realData = env.BSWARM_DATA_DIR;
  const decoyData = path.join(temp, 'decoy-mcp-data');
  await board.createChannel(id, { name: 'backend', env });
  await board.addMember(id, { name: 'worker-1', engine: 'codex', brief: 'Build module', channel: 'backend', env });

  assert.throws(() => parseWorkerMcpArgs(['--swarm', id, '--as', 'worker-1']), /--data-dir/);
  assert.throws(() => parseWorkerMcpArgs(['--data-dir', realData, '--as', 'worker-1']), /--swarm/);
  assert.throws(() => parseWorkerMcpArgs(['--data-dir', realData, '--swarm', id]), /--as/);

  const decoyEnv = { ...env, BSWARM_DATA_DIR: decoyData, BSWARM_SWARM_ID: 'wrong', BSWARM_AGENT: 'coordinator' };
  const handler = createWorkerMcpHandler({ dataDir: realData, swarmId: id, memberName: 'worker-1', env: decoyEnv });

  const listRes = await handler({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(listRes.result.tools.map(item => item.name), ['read_board', 'post_message', 'swarm_status']);

  for (const forbidden of ['bswarm_init', 'bswarm_add', 'bswarm_kill', 'bswarm_close', 'bswarm_switch', 'bswarm_wait', 'add', 'kill']) {
    const blocked = await handler({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: forbidden, arguments: {} } });
    assert.equal(blocked.error.code, -32602);
  }

  const postRes = await handler({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'post_message', arguments: { text: '@coordinator [done] Built via MCP', channel: 'backend' } } });
  assert.equal(postRes.result.structuredContent.sender, 'worker-1');
  assert.equal(postRes.result.structuredContent.done, true);
  assert.equal(postRes.result.structuredContent.channel, 'backend');
  assert.equal(existsSync(decoyData), false);

  const readRes = await handler({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'read_board', arguments: { channel: 'backend' } } });
  assert.equal(readRes.result.structuredContent.messages.length, 1);
  assert.equal(readRes.result.structuredContent.messages[0].sender, 'worker-1');

  const statusRes = await handler({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'swarm_status', arguments: {} } });
  const w1 = statusRes.result.structuredContent.members.find(m => m.name === 'worker-1');
  assert.equal(w1.engine, 'codex');
  assert.deepEqual(w1.channels, ['backend']);

  // Real stdio process check ensuring --data-dir overrides env.BSWARM_DATA_DIR.
  const child = spawn(process.execPath, [workerMcpScript, '--data-dir', realData, '--swarm', id, '--as', 'worker-1'], {
    env: decoyEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { stderr += chunk; });
  child.stdin.end([
    JSON.stringify({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} }),
    JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    JSON.stringify({ jsonrpc: '2.0', id: 11, method: 'tools/list' }),
    JSON.stringify({ jsonrpc: '2.0', id: 12, method: 'tools/call', params: { name: 'post_message', arguments: { text: 'stdio checkpoint' } } }),
  ].join('\n') + '\n');
  const [exitCode] = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', (...args) => resolve(args));
  });
  assert.equal(exitCode, 0, stderr);
  assert.equal(stderr, '');
  const responses = stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(responses.length, 3);
  assert.equal(responses[0].result.serverInfo.version, '0.4.0');
  assert.deepEqual(responses[1].result.tools.map(item => item.name), ['read_board', 'post_message', 'swarm_status']);
  assert.equal(responses[2].result.structuredContent.text, 'stdio checkpoint');
  assert.equal(existsSync(decoyData), false);
});

test('tri-state lifecycle separates review from done, reopens after done, protects cancelled, and guards turnId', async t => {
  const { id, env } = await swarm(t);
  const w1Add = await board.addMember(id, { name: 'w1', engine: 'codex', brief: 'Deliver API', env });
  const w2Add = await board.addMember(id, { name: 'w2', engine: 'antigravity', brief: 'Deliver UI', env });
  assert.equal(w1Add.member.taskState, 'queued');
  assert.equal(w2Add.member.taskState, 'queued');
  assert.equal(board.getSwarmState(id, { env }).members.coordinator.taskState, null);
  assert.equal(board.readTaskEvents(id, { env }).filter(ev => ev.reason === 'add_member').length, 2);

  // parsePostTaskSignal ignores code fences/inline backticks while parsing trailing/leading signals.
  assert.equal(parsePostTaskSignal('```\n[done]\n```'), null);
  assert.equal(parsePostTaskSignal('`@coordinator` `[blocked]`'), null);
  assert.equal(parsePostTaskSignal('@coordinator [checkpoint] half way\n[done] finished'), 'review');
  assert.equal(parsePostTaskSignal('@coordinator [blocked] need schema'), 'blocked');
  assert.equal(inferPostTaskState({ sender: 'w1', text: '@coordinator [done]', taskState: 'blocked', done: false }), 'blocked');

  // Worker post claiming done is normalized to review; coordinator explicit acceptance moves to done.
  const workerSelfDone = await board.postMessage(id, { sender: 'w1', text: 'Shipped', taskState: 'done', env });
  assert.equal(workerSelfDone.taskState, 'review');
  assert.equal(workerSelfDone.done, true);
  assert.equal(board.getSwarmState(id, { env }).members.w1.taskState, 'review');
  await assert.rejects(board.postMessage(id, { sender: 'w1', text: 'Self accept', taskUpdates: { w1: 'done' }, env }), /Only coordinator/);
  await assert.rejects(board.postMessage(id, { sender: 'w1', text: 'Self cancel', taskState: 'cancelled', env }), /Only coordinator/);

  await board.updateTaskState(id, { name: 'w1', taskState: 'done', note: 'LGTM', env });
  assert.equal(board.getSwarmState(id, { env }).members.w1.taskState, 'done');

  // Native worker-mcp structured task_state + blocked_on + rework after done on both mention and non-terminal reply.
  const handler = createWorkerMcpHandler({ dataDir: env.BSWARM_DATA_DIR, swarmId: id, memberName: 'w2', env });
  const blkRes = await handler({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'post_message', arguments: { text: 'Need API spec', task_state: 'blocked', blocked_on: 'w1' } } });
  assert.equal(blkRes.result.structuredContent.taskState, 'blocked');
  assert.equal(blkRes.result.structuredContent.done, false);
  assert.equal(board.getSwarmState(id, { env }).members.w2.taskState, 'blocked');
  assert.equal(board.getSwarmState(id, { env }).members.w2.blockedOn, 'w1');
  assert.equal(board.getSwarmState(id, { env }).members.w2.status, 'waiting');

  const reopenMention = await board.postMessage(id, { sender: 'coordinator', text: '@w1 @w2 Rework edge cases', env });
  assert.equal(reopenMention.taskUpdates.w1, 'active');
  assert.equal(reopenMention.taskUpdates.w2, 'active');
  assert.equal(board.getSwarmState(id, { env }).members.w1.taskState, 'active');
  assert.equal(board.getSwarmState(id, { env }).members.w2.taskState, 'active');
  assert.equal(board.getSwarmState(id, { env }).members.w2.blockedOn, null);

  await board.updateTaskState(id, { name: 'w2', taskState: 'done', env });
  await handler({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'post_message', arguments: { text: 'Follow-up patch started', task_state: 'active' } } });
  assert.equal(board.getSwarmState(id, { env }).members.w2.taskState, 'active');

  // Cancelling blocks implicit @mention and worker post reactivation (including explicit review/done/active).
  const w3Add = await board.addMember(id, { name: 'w3', engine: 'codex', brief: 'Track 3', env });
  assert.equal(w3Add.member.taskState, 'queued');
  await board.updateMember(id, { name: 'w3', patch: { activeTurnId: 'turn-live' }, env });
  await board.updateTaskState(id, { name: 'w3', taskState: 'cancelled', env });
  assert.equal(board.getSwarmState(id, { env }).members.w3.activeTurnId, null);

  const ignoredMention = await board.postMessage(id, { sender: 'coordinator', text: '@w3 hello again', env });
  assert.equal(ignoredMention.taskUpdates?.w3, undefined);
  assert.equal(board.getSwarmState(id, { env }).members.w3.taskState, 'cancelled');

  for (const ts of ['review', 'done', 'active']) {
    const latePost = await board.postMessage(id, { sender: 'w3', text: `@coordinator [done] late ${ts}`, taskState: ts, env });
    assert.equal(latePost.done, false);
    assert.equal(board.getSwarmState(id, { env }).members.w3.taskState, 'cancelled');
  }

  // expectedTurnId rejects stale writes; turn_start never overwrites cancelled.
  await board.updateMember(id, { name: 'w3', patch: { status: 'error', taskState: 'failed' }, expectedTurnId: 'turn-live', env });
  assert.equal(board.getSwarmState(id, { env }).members.w3.taskState, 'cancelled');
  await board.updateMember(id, { name: 'w3', patch: { status: 'working', taskState: 'active', activeTurnId: 'stale-2' }, eventReason: 'turn_start', env });
  assert.equal(board.getSwarmState(id, { env }).members.w3.taskState, 'cancelled');
  assert.equal(board.getSwarmState(id, { env }).members.w3.status, 'waiting');

  // kill preserves done/failed, sets cancelled on active/review; close preserves every member's taskState untouched.
  await board.updateTaskState(id, { name: 'w1', taskState: 'done', env });
  await board.killMember(id, { name: 'w1', env });
  assert.equal(board.getSwarmState(id, { env }).members.w1.taskState, 'done');
  assert.equal(board.getSwarmState(id, { env }).members.w1.status, 'killed');
  assert.equal(resolveEffectiveTaskState(board.getSwarmState(id, { env }).members.w1), 'done');

  await board.postMessage(id, { sender: 'w2', text: '@coordinator [done] ready for review', env });
  await board.closeSwarm(id, { env });
  assert.equal(board.getSwarmState(id, { env }).closed, true);
  assert.equal(board.getSwarmState(id, { env }).members.w2.taskState, 'review');
  assert.equal(board.getSwarmState(id, { env }).members.w3.taskState, 'cancelled');
});

test('#17 enforces L1 turnId lock, worker-mcp turnId passthrough, metadata taskUpdates, and resolveEffectiveTaskState isolation', async t => {
  const { id, env } = await swarm(t);
  await board.addMember(id, { name: 'w1', engine: 'codex', brief: 'API', env });
  await board.addMember(id, { name: 'w2', engine: 'antigravity', brief: 'UI', env });

  // Cancel then immediately reopen with a new activeTurnId: stale old-turn posts are rejected in lock.
  await board.updateMember(id, { name: 'w1', patch: { taskState: 'active', activeTurnId: 'old-turn' }, env });
  await board.updateTaskState(id, { name: 'w1', taskState: 'cancelled', env });
  await board.updateMember(id, { name: 'w1', patch: { taskState: 'active', activeTurnId: 'new-turn' }, env });

  const beforeStale = board.readMessages(id, { env }).length;
  await assert.rejects(
    board.postMessage(id, { sender: 'w1', text: '@coordinator [done] stale', turnId: 'old-turn', env }),
    /Stale turnId/,
  );
  assert.equal(board.readMessages(id, { env }).length, beforeStale);
  assert.equal(board.getSwarmState(id, { env }).members.w1.taskState, 'active');

  assert.equal(
    parseWorkerMcpArgs(['--data-dir', env.BSWARM_DATA_DIR, '--swarm', id, '--as', 'w1', '--turn-id', 'new-turn']).turnId,
    'new-turn',
  );
  const staleMcp = createWorkerMcpHandler({ dataDir: env.BSWARM_DATA_DIR, swarmId: id, memberName: 'w1', turnId: 'old-turn', env });
  const staleMcpRes = await staleMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'post_message', arguments: { text: 'late mcp', task_state: 'review' } } });
  assert.equal(staleMcpRes.result.isError, true);
  assert.match(staleMcpRes.result.content[0].text, /Stale turnId/);

  const staleEnvMcp = createWorkerMcpHandler({ dataDir: env.BSWARM_DATA_DIR, swarmId: id, memberName: 'w1', env: { ...env, BSWARM_TURN_ID: 'old-turn' } });
  const staleEnvRes = await staleEnvMcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'post_message', arguments: { text: 'late env mcp', task_state: 'review' } } });
  assert.equal(staleEnvRes.result.isError, true);

  const liveMcp = createWorkerMcpHandler({ dataDir: env.BSWARM_DATA_DIR, swarmId: id, memberName: 'w1', turnId: 'new-turn', env });
  const liveMcpRes = await liveMcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'post_message', arguments: { text: 'fresh review', task_state: 'review' } } });
  assert.equal(liveMcpRes.result.isError, undefined);
  assert.equal(liveMcpRes.result.structuredContent.turnId, 'new-turn');
  assert.equal(board.getSwarmState(id, { env }).members.w1.taskState, 'review');

  // resolveEffectiveTaskState preserves valid stored taskState even when process rawStatus is error.
  for (const stored of ['review', 'blocked', 'active']) {
    assert.equal(resolveEffectiveTaskState({ name: 'w1', role: 'worker', status: 'error', taskState: stored }, { rawStatus: 'error' }), stored);
  }
  assert.equal(resolveEffectiveTaskState({ name: 'legacy', role: 'worker', status: 'error' }, { rawStatus: 'error' }), 'failed');

  // Object-form taskUpdates preserves blockedOn/note, and same-state metadata update records task-events.jsonl.
  const depPost = await board.postMessage(id, {
    sender: 'coordinator',
    text: '@w1 track dependency',
    taskUpdates: { w1: { state: 'blocked', blockedOn: 'w2', note: 'need api' } },
    env,
  });
  assert.deepEqual(depPost.taskUpdates.w1, { state: 'blocked', blockedOn: 'w2', note: 'need api' });

  await board.updateTaskState(id, { name: 'w1', taskState: 'blocked', blockedOn: 'coordinator', note: 'need coord', env });
  const events = board.readTaskEvents(id, { env }).filter(ev => ev.member === 'w1' && ev.reason === 'task_update');
  assert.ok(events.some(ev => ev.from === 'blocked' && ev.to === 'blocked' && ev.blockedOn === 'coordinator' && ev.note === 'need coord'));
});

test('audit regressions: dead-PID lock recovery, secret redaction, non-quota 429, mentions, safe listing, unborn git & merged cleanup', async t => {
  const { temp, repo, env } = fixture(t, { git: true });

  // 1. Dead PID lock recovers immediately without waiting 30s staleMs.
  const lockPath = path.join(temp, 'dead-pid.lock');
  mkdirSync(lockPath, { recursive: true });
  writeJsonAtomic(path.join(lockPath, 'owner.json'), { pid: 99999999, createdAt: new Date().toISOString() });
  const t0 = Date.now();
  const acquired = await withDirLock(lockPath, () => 'recovered', { staleMs: 30000, timeoutMs: 5000 });
  assert.equal(acquired, 'recovered');
  assert.ok(Date.now() - t0 < 2500, 'dead PID lock should recover immediately');

  // 2. Secret redaction catches JSON string secrets and sensitive object keys.
  assert.doesNotMatch(redactSecrets('{"api_key":"sk-live-secret123456"}'), /sk-live-secret123456/);
  const redObj = redactSecrets({ apiKey: 'secret-val', nested: { access_token: 'tok-999' }, safe: 'keep-me' });
  assert.equal(redObj.apiKey, '[REDACTED]');
  assert.equal(redObj.nested.access_token, '[REDACTED]');
  assert.equal(redObj.safe, 'keep-me');

  // 3. Bare line numbers like foo.mjs:429 must not trigger quota_exhausted.
  assert.notEqual(summarizeError('SyntaxError at foo.mjs:429').stopReason, 'quota_exhausted');
  assert.equal(summarizeError('HTTP 429 Too Many Requests').stopReason, 'quota_exhausted');

  // 4. Case-insensitive mentions and inline triple-backtick spans.
  assert.deepEqual(extractMentions('Ping @Alice and ```inline``` @Bob').names, ['alice', 'bob']);

  // 5. listSwarms skips unsafe directory names and updateTaskState clears stale taskNote on done.
  const state = await board.createSwarm({ swarmId: 'audit-board', repoRoot: repo, env });
  mkdirSync(path.join(getSwarmsRoot(env), 'not safe dir'), { recursive: true });
  assert.deepEqual(board.listSwarms({ env }).map(s => s.swarmId), [state.swarmId]);
  await board.addMember(state.swarmId, { name: 'w1', brief: 'Task', env });
  await board.updateTaskState(state.swarmId, { name: 'w1', taskState: 'blocked', blockedOn: 'coordinator', note: 'stale blocker', env });
  assert.equal(board.getSwarmState(state.swarmId, { env }).members.w1.taskNote, 'stale blocker');
  await board.updateTaskState(state.swarmId, { name: 'w1', taskState: 'done', env });
  assert.equal(board.getSwarmState(state.swarmId, { env }).members.w1.taskNote, null);

  // 6. Unborn git init repo supports inherit workspace (baseCommit: null).
  const unborn = path.join(temp, 'unborn-repo');
  mkdirSync(unborn);
  gitRun(unborn, ['init', '--initial-branch=main']);
  const unbornWs = provisionWorkspace({ mode: 'inherit', repoRoot: unborn, swarmId: 'unborn-s', memberName: 'w1', env });
  assert.equal(unbornWs.baseCommit, null);

  // 7. isWorkspaceCleanForClose distinguishes unmerged vs merged worker branch commits.
  const wt = provisionWorkspace({ mode: 'share', repoRoot: repo, swarmId: 'merge-s', memberName: 'w1', env });
  writeFileSync(path.join(wt.workspace, 'merged.txt'), 'done\n');
  gitRun(wt.workspace, ['add', '.']);
  gitRun(wt.workspace, ['commit', '-m', 'worker work']);
  assert.equal(isWorkspaceCleanForClose(wt.workspace, { repoRoot: repo, baseCommit: wt.baseCommit }), false);
  gitRun(repo, ['merge', '--ff-only', wt.branch]);
  assert.equal(isWorkspaceCleanForClose(wt.workspace, { repoRoot: repo, baseCommit: wt.baseCommit }), true);
  cleanupWorkspace({ ...wt, repoRoot: repo, env });
});
