import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import * as board from '../src/l1-board/board.mjs';
import { createMcpHandler, getPublicTools } from '../src/l3-surfaces/mcp-server.mjs';
import { getSwarmDir } from '../src/l0-foundation/paths.mjs';

// Host-only execution. Git fixtures and worker lifecycle helpers may launch processes.
const deliveries = [];
const originalExecFile = childProcess.execFile;
childProcess.execFile = (file, args, options, callback) => {
  deliveries.push({ file, args });
  queueMicrotask(() => callback(null, '', ''));
  return {};
};
syncBuiltinESMExports();
const { createWakeWatcher } = await import('../sidecars/board/main.mjs?v07-stage2-lanes');
childProcess.execFile = originalExecFile;
syncBuiltinESMExports();

async function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'bswarm-s2-lanes-'));
  const repo = path.join(root, 'repo'); mkdirSync(repo);
  const env = { ...process.env, HOME: root, USERPROFILE: root, BSWARM_DATA_DIR: path.join(root, 'data') };
  for (const key of ['BSWARM_WORKER', 'BSWARM_AGENT', 'BSWARM_SWARM_ID', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR']) delete env[key];
  const git = (...args) => childProcess.execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe' });
  git('init', '-q'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial');
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }));
  const handler = createMcpHandler({ env });
  let id;
  const raw = async (session, tool, args) => (await handler({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: {
    name: tool, arguments: Object.fromEntries(Object.entries({ ...(id ? { swarm_id: id } : {}), conversation_id: session, ...args }).filter(([, value]) => value !== undefined)),
  } })).result;
  const call = async (session, tool, args) => { const result = await raw(session, tool, args); assert.ok(!result.isError, JSON.stringify(result)); return result.structuredContent; };
  const first = await call('conv-a', 'bswarm', { action: 'init', repo_root: repo }); id = first.swarm_id;
  const second = await call('conv-b', 'bswarm', { action: 'init', swarm_id: undefined, repo_root: repo });
  const state = () => board.getSwarmState(id, { env });
  const add = (session, name, extra = {}) => call(session, 'bswarm', { action: 'add', name, brief: 'Complete task', engine: 'antigravity', capability: 'readonly', ...extra });
  return { root, repo, env, id, raw, call, state, add, second };
}

test('stage2 preserves eager schemas and exposes additions only in lazy admin', () => {
  const tools = getPublicTools();
  for (const [name, bytes] of Object.entries({ bswarm: 1263, bswarm_board: 821, bswarm_batch: 1126 })) {
    const tool = tools.find(item => item.name === name);
    assert.equal(Buffer.byteLength(JSON.stringify({ name, description: tool.description, parameters: tool.inputSchema })), bytes);
  }
  const admin = tools.find(item => item.name === 'bswarm_admin');
  for (const action of ['confirm_dispatch', 'lead_grant', 'lead_revoke', 'close_project']) assert.ok(admin.inputSchema.properties.action.enum.includes(action));
  for (const key of ['depends_on', 'auto_dispatch', 'ack_stale', 'max_subworkers', 'grant_version', 'reuse_idle']) assert.ok(admin.inputSchema.properties[key]);
});

test('peer lane attachment keeps original coordinator and permits isolated ownership', async t => {
  const f = await fixture(t);
  assert.equal(f.second.mode, 'lane_attached');
  assert.deepEqual(f.second.active_lanes.sort(), ['conv-a', 'conv-b']);
  assert.equal(f.state().conversationId, 'conv-a');
  await f.add('conv-a', 'alice'); await f.add('conv-b', 'bob');
  assert.equal(f.state().members.bob.sessionOwner, 'conv-b');
  for (const [session, name] of [['conv-a', 'alice'], ['conv-b', 'bob']]) {
    const post = await f.call(session, 'bswarm_board', { action: 'post', text: 'Own task accepted', accept: [name] });
    assert.equal(post.sessionId, session);
  }
  for (const action of ['task', 'kill']) {
    const result = await f.raw('conv-a', 'bswarm', { action, name: 'bob', task_state: 'active' });
    assert.equal(result.isError, true); assert.match(result.content[0].text, /403/);
  }
  const crossAccept = await f.raw('conv-a', 'bswarm_board', { action: 'post', text: 'Forbidden', accept: ['bob'] });
  assert.equal(crossAccept.isError, true); assert.match(crossAccept.content[0].text, /403/);
});

test('cross-session idle reuse clears native binding and runner summary', async t => {
  const f = await fixture(t); await f.add('conv-a', 'pooled');
  await board.joinMember(f.id, { name: 'pooled', conversationId: 'old-native', env: f.env });
  await board.updateMember(f.id, { name: 'pooled', patch: { sessionId: 'old-runner' }, env: f.env });
  await f.call('conv-a', 'bswarm', { action: 'task', name: 'pooled', task_state: 'done' });
  const logs = path.join(getSwarmDir(f.id, f.env), 'logs'); mkdirSync(logs, { recursive: true });
  const summary = path.join(logs, 'pooled.summary.json'); writeFileSync(summary, JSON.stringify({ sessionId: 'old-runner' }));
  const result = await f.add('conv-b', 'pooled', { reuse_idle: true });
  assert.equal(result.reused, true);
  const member = f.state().members.pooled;
  assert.equal(member.sessionId, null); assert.equal(member.conversationId, null);
  assert.equal(member.sessionOwner, 'conv-b'); assert.equal(member.leaseVersion, 2);
  assert.equal(existsSync(summary), false);
});

test('concurrent inherit writers automatically receive separate worktrees', async t => {
  const f = await fixture(t);
  await f.add('conv-a', 'writer-a', { capability: 'workspace', workspace: 'inherit' });
  await f.add('conv-b', 'writer-b', { capability: 'workspace', workspace: 'inherit' });
  assert.equal(f.state().members['writer-a'].mode, 'inherit');
  const second = f.state().members['writer-b'];
  assert.equal(second.mode, 'share'); assert.match(second.workspace, /writer-b-L1$/);
});

test('close leaves the peer running and last lane closes project', async t => {
  const f = await fixture(t); await f.add('conv-a', 'alice'); await f.add('conv-b', 'bob');
  await f.call('conv-a', 'bswarm', { action: 'close' });
  assert.equal(f.state().closed, false); assert.equal(f.state().sessionLanes['conv-a'].active, false);
  assert.equal(f.state().sessionLanes['conv-b'].active, true); assert.notEqual(f.state().members.bob.taskState, 'cancelled');
  await f.call('conv-b', 'bswarm', { action: 'close' }); assert.equal(f.state().closed, true);
});

test('close_project immediately closes every lane', async t => {
  const f = await fixture(t); await f.add('conv-a', 'alice'); await f.add('conv-b', 'bob');
  await f.call('conv-b', 'bswarm_admin', { action: 'close_project' });
  assert.equal(f.state().closed, true);
  assert.ok(Object.values(f.state().sessionLanes).every(lane => !lane.active));
});

test('DAG manual dispatch requires dependency completion and explicit confirmation', async t => {
  const f = await fixture(t); await f.add('conv-a', 'upstream');
  const result = await f.call('conv-a', 'bswarm_admin', { action: 'dispatch', name: 'downstream', brief: 'Wait for upstream', engine: 'antigravity', capability: 'readonly',
    depends_on: [{ upstream_member: 'upstream', after: 'done' }], auto_dispatch: false });
  assert.equal(result.nativePrompt, undefined); assert.equal(result.wakeup, undefined);
  await f.call('conv-a', 'bswarm', { action: 'task', name: 'upstream', task_state: 'done' });
  assert.equal(f.state().members.downstream.dispatchStatus, 'ready_manual');
  const denied = await f.raw('conv-b', 'bswarm_admin', { action: 'confirm_dispatch', name: 'downstream' });
  assert.equal(denied.isError, true); assert.match(denied.content[0].text, /Cross-session/);
  const confirmed = await f.call('conv-a', 'bswarm_admin', { action: 'confirm_dispatch', name: 'downstream' });
  assert.equal(confirmed.dispatchStatus, 'dispatched'); assert.ok(confirmed.nativePrompt);
});

test('native Scoped Lead spawns in its channel and revoke preserves dirty subworker work', async t => {
  const f = await fixture(t); await f.add('conv-a', 'lead');
  await f.call('conv-a', 'bswarm_admin', { action: 'channel_create', channel: 'scope' });
  const granted = await f.call('conv-a', 'bswarm_admin', { action: 'lead_grant', name: 'lead', channel: 'scope', max_subworkers: 2 });
  await board.joinMember(f.id, { name: 'lead', conversationId: 'conv-lead', env: f.env });
  const child = await f.call('conv-lead', 'bswarm_admin', { action: 'dispatch', name: 'child', brief: 'Scoped work', channel: 'scope', engine: 'antigravity',
    workspace: 'share', grant_version: granted.grant.grantVersion });
  assert.equal(child.member.parentLead, 'lead');
  writeFileSync(path.join(child.member.workspace, 'dirty.txt'), 'preserve');
  const denied = await f.raw('conv-lead', 'bswarm_admin', { action: 'dispatch', name: 'escape', brief: 'No', channel: 'main', grant_version: granted.grant.grantVersion });
  assert.equal(denied.isError, true);
  const revoked = await f.call('conv-a', 'bswarm_admin', { action: 'lead_revoke', name: 'lead' });
  assert.equal(f.state().leadGrants.lead.active, false); assert.deepEqual(revoked.subworkers, ['child']);
  assert.equal(revoked.stopped[0].worktreePreserved, true);
  assert.ok(existsSync(path.join(child.member.workspace, 'dirty.txt')));
  const late = await f.raw('conv-lead', 'bswarm_admin', { action: 'dispatch', name: 'late', brief: 'Rejected', channel: 'scope', grant_version: granted.grant.grantVersion });
  assert.equal(late.isError, true);
});

test('wake watcher sends each lane only its own updates with independent durable cursors', async t => {
  const f = await fixture(t); await f.add('conv-a', 'alice'); await f.add('conv-b', 'bob');
  const watcher = createWakeWatcher({ env: f.env, agentApiBin: process.execPath, debounceMs: 5 });
  t.after(() => watcher.stop());
  const count = deliveries.length;
  const a = await board.postMessage(f.id, { sender: 'alice', text: '@coordinator only-a', sessionId: 'conv-a', env: f.env });
  const b = await board.postMessage(f.id, { sender: 'bob', text: '@coordinator only-b', sessionId: 'conv-b', env: f.env });
  watcher.scan(); await delay(80);
  const sent = deliveries.slice(count); assert.equal(sent.length, 2);
  for (const [session, yes, no] of [['conv-a', 'only-a', 'only-b'], ['conv-b', 'only-b', 'only-a']]) {
    const delivery = sent.find(item => item.args.includes(session)); assert.ok(delivery);
    assert.ok(delivery.args.at(-1).includes(yes)); assert.ok(!delivery.args.at(-1).includes(no));
  }
  const stored = JSON.parse(readFileSync(path.join(getSwarmDir(f.id, f.env), 'wake-cursors.json'), 'utf8'));
  assert.equal(stored.cursors[f.id + '::conv-a'].lastWokenSeq, a.seq);
  assert.equal(stored.cursors[f.id + '::conv-b'].lastWokenSeq, b.seq);
});
