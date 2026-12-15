import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as board from '../src/l1-board/board.mjs';
import { createMcpHandler, getPublicTools } from '../src/l3-surfaces/mcp-server.mjs';
import { getSwarmDir } from '../src/l0-foundation/paths.mjs';

// These host-side tests use git fixtures. Do not execute in the Windows Codex sandbox.
async function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'bswarm-v07-mcp-'));
  const repo = path.join(root, 'repo'); mkdirSync(repo);
  const env = { ...process.env, HOME: root, USERPROFILE: root, BSWARM_DATA_DIR: path.join(root, 'data') };
  for (const key of ['BSWARM_WORKER', 'BSWARM_AGENT', 'BSWARM_SWARM_ID', 'ANTIGRAVITY_CONVERSATION_ID']) delete env[key];
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial');
  await board.createSwarm({ swarmId: 'mcp-v07', repoRoot: repo, conversationId: 'owner', env });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const handler = createMcpHandler({ env });
  const raw = async (tool, args) => (await handler({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: tool, arguments: { swarm_id: 'mcp-v07', ...args } } })).result;
  const call = async (tool, args) => { const result = await raw(tool, args); assert.ok(!result.isError, JSON.stringify(result)); return result.structuredContent; };
  const add = (name, extra = {}) => call('bswarm', { action: 'add', name, brief: 'Complete the assigned task', engine: 'antigravity', ...extra });
  const state = () => board.getSwarmState('mcp-v07', { env });
  return { root, repo, env, git, handler, call, raw, add, state };
}

test('eager schema snapshots remain exact and admin stays lazy', () => {
  const tools = getPublicTools();
  for (const [name, bytes] of Object.entries({ bswarm: 1263, bswarm_board: 821, bswarm_batch: 1126 })) {
    const item = tools.find(t => t.name === name);
    assert.equal(Buffer.byteLength(JSON.stringify({ name, description: item.description, parameters: item.inputSchema })), bytes);
  }
  const admin = tools.find(t => t.name === 'bswarm_admin');
  assert.ok(admin.inputSchema.properties.action.enum.includes('dispatch'));
  assert.ok(admin.inputSchema.properties.action.enum.includes('force_cleanup'));
});

test('first native post binds conversation and request replay does not duplicate messages', async t => {
  const f = await fixture(t); await f.add('native');
  const args = { action: 'post', sender: 'native', conversation_id: 'native-conv', text: '[done] finished', task_state: 'review', request_id: 'first-post' };
  const first = await f.call('bswarm_board', args);
  const second = await f.call('bswarm_board', args);
  assert.equal(f.state().members.native.conversationId, 'native-conv');
  assert.equal(second.seq, first.seq); assert.equal(second.idempotentReplay, true);
  assert.equal(board.readMessages('mcp-v07', { all: true, env: f.env }).filter(m => m.text === args.text).length, 1);
  const conflict = await f.raw('bswarm_board', { ...args, text: 'different' });
  assert.equal(conflict.isError, true); assert.match(conflict.content[0].text, /409/);
});

test('native join returns bounded recent unread messages and supports replay', async t => {
  const f = await fixture(t); await f.add('reader');
  for (let i = 0; i < 9; i++) await board.postMessage('mcp-v07', { sender: 'coordinator', text: String(i) + 'x'.repeat(600), env: f.env });
  const args = { action: 'join', name: 'reader', conversation_id: 'reader-conv', request_id: 'join-reader' };
  const joined = await f.call('bswarm_board', args);
  assert.ok(joined.unread_messages.length > 0 && joined.unread_messages.length <= 5);
  assert.ok(JSON.stringify(joined.unread_messages).length <= 1500);
  assert.ok(joined.unread_messages.at(-1).text.startsWith('8'));
  assert.equal((await f.call('bswarm_board', args)).idempotentReplay, true);
});

test('small native batches preserve complete prompts for every member', async t => {
  const f = await fixture(t);
  for (let count = 1; count <= 4; count++) {
    const brief = 'Important requirements ' + 'abc '.repeat(160);
    const result = await f.call('bswarm', { action: 'add', name: 'batch' + count, brief, n: count, engine: 'antigravity' });
    assert.equal(result.members.length, count);
    for (const member of result.members) {
      assert.ok(member.nativePrompt.length > 600);
      assert.ok(member.nativePrompt.includes(brief.trim()));
      assert.match(member.nativePrompt, /action:"post"/);
    }
  }
  const large = await f.call('bswarm', { action: 'add', name: 'large', brief: 'short', n: 50, engine: 'antigravity' });
  assert.ok(Buffer.byteLength(JSON.stringify(large)) <= 2048);
  assert.ok(large.next_cursor); assert.match(large.native_dispatch, /implicit auto-join/);
});

test('task cancellation returns refreshed waiting status', async t => {
  const f = await fixture(t); await f.add('cancel');
  await board.updateMember('mcp-v07', { name: 'cancel', patch: { status: 'working' }, env: f.env });
  const result = await f.call('bswarm', { action: 'task', name: 'cancel', task_state: 'cancelled' });
  assert.equal(result.updated.cancel.status, 'waiting'); assert.equal(result.member.status, 'waiting');
});

test('honest kill preserves dirty worktrees and cleans clean worktrees', async t => {
  const f = await fixture(t);
  await f.add('dirty', { workspace: 'share' });
  const dirty = f.state().members.dirty; writeFileSync(path.join(dirty.workspace, 'untracked.txt'), 'keep');
  const kept = await f.call('bswarm', { action: 'kill', name: 'dirty' });
  assert.equal(kept.stopped, true); assert.equal(kept.worktreePreserved, true); assert.equal(kept.reason, 'dirty_or_unmerged');
  assert.ok(existsSync(path.join(dirty.workspace, 'untracked.txt')));
  await f.add('clean', { workspace: 'share' }); const clean = f.state().members.clean;
  const removed = await f.call('bswarm', { action: 'kill', name: 'clean' });
  assert.equal(removed.worktreeCleaned, true); assert.equal(existsSync(clean.workspace), false);
});

test('force cleanup requires force for quarantine and clears inherit lock with replay', async t => {
  const f = await fixture(t); await f.add('fenced', { workspace: 'share' });
  const workspace = f.state().members.fenced.workspace; writeFileSync(path.join(workspace, 'dirty.txt'), 'dirty');
  await board.updateMember('mcp-v07', { name: 'fenced', patch: { fenced: true, quarantined: true }, env: f.env });
  await board.setInheritWriteLock('mcp-v07', { lockedByMember: 'fenced', env: f.env });
  const rejected = await f.raw('bswarm_admin', { action: 'force_cleanup', name: 'fenced' });
  assert.equal(rejected.isError, true); assert.match(rejected.content[0].text, /force: true/);
  const args = { action: 'force_cleanup', name: 'fenced', force: true, request_id: 'cleanup' };
  const result = await f.call('bswarm_admin', args);
  assert.equal(result.fenced, false); assert.equal(result.quarantined, false);
  assert.equal(f.state().inheritWriteLock, null); assert.equal(existsSync(workspace), false);
  assert.equal((await f.call('bswarm_admin', args)).idempotentReplay, true);
});

test('dispatch writes fallback context and isolates source worktree', async t => {
  const f = await fixture(t); await f.add('source', { workspace: 'share' });
  const source = f.state().members.source; writeFileSync(path.join(source.workspace, 'dirty.txt'), 'preserve');
  await board.postMessage('mcp-v07', { sender: 'coordinator', text: 'A useful recent decision', env: f.env });
  const args = { action: 'dispatch', name: 'forked', brief: 'Continue source work', engine: 'antigravity', fork_from: 'source', request_id: 'dispatch' };
  const result = await f.call('bswarm_admin', args);
  assert.equal(result.fork_mode, 'summary'); assert.notEqual(result.member.workspace, source.workspace);
  assert.match(result.member.workspace, /forked-L1$/);
  assert.ok(existsSync(path.join(source.workspace, 'dirty.txt')));
  const summary = readFileSync(result.summary_file, 'utf8');
  assert.match(summary, /source/); assert.match(summary, /useful recent decision/); assert.match(summary, /Swarm decisions/);
  assert.equal(result.member.forkSource.summaryFile, result.summary_file);
  assert.equal(result.member.forkSource.memberName, 'source');
  assert.equal((await f.call('bswarm_admin', args)).idempotentReplay, true);
  const coordinator = await f.call('bswarm_admin', { action: 'dispatch', name: 'from-owner', brief: 'Owner context', engine: 'antigravity', fork_from: 'coordinator' });
  assert.equal(coordinator.fork_mode, 'summary');
});


test('dispatch predicts native CLI fork for matching resumable sessions', async t => {
  const f = await fixture(t);
  await board.addMember('mcp-v07', { name: 'cli-source', brief: 'Source task', engine: 'codex', capability: 'workspace', env: f.env });
  await board.updateMember('mcp-v07', { name: 'cli-source', patch: { sessionId: 'source-session' }, env: f.env });
  // A live owner suppresses runner spawning while preserving the real wake queue path.
  const lock = path.join(getSwarmDir('mcp-v07', f.env), 'locks', 'cli-fork.lock');
  mkdirSync(lock, { recursive: true });
  writeFileSync(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid }));
  const result = await f.call('bswarm_admin', { action: 'dispatch', name: 'cli-fork', brief: 'Continue independently', engine: 'codex', fork_from: 'cli-source', workspace: 'share' });
  assert.equal(result.fork_mode, 'native');
  assert.equal(result.member.forkSource.sessionId, 'source-session');
  assert.equal(result.member.forkSource.engine, 'codex');
  assert.match(result.member.workspace, /cli-fork-L1$/);
  assert.ok(existsSync(result.summary_file));
  assert.equal(result.wakeup.spawned, false);
});
