import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readdirSync, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as board from '../src/l1-board/board.mjs';
import { getSwarmDir, getWorktreesRoot } from '../src/l0-foundation/paths.mjs';
import { createWorkerMcpHandler, parseWorkerMcpArgs } from '../src/l3-surfaces/worker-mcp.mjs';

const baseNames = ['read_board', 'post_message', 'swarm_status'];
const leadNames = ['lead_dispatch', 'lead_accept', 'lead_confirm_dispatch', 'lead_retry'];

async function fixture(t, { maxSubworkers = 8, granted = true, git = false } = {}) {
  const root = mkdtempSync(path.join(tmpdir(), 'bswarm-s2-lead-mcp-'));
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  const env = {
    ...process.env, HOME: root, USERPROFILE: root, BSWARM_DATA_DIR: path.join(root, 'data'),
    BSWARM_LEAD_GRANT_VERSION: undefined, BSWARM_TURN_ID: undefined,
  };
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }));
  // These commands execute only when the coordinator runs the suite on the host.
  if (git) {
    const run = args => execFileSync('git', ['-C', repo, ...args], { stdio: 'pipe', windowsHide: true });
    run(['init']);
    writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
    run(['add', '.']);
    run(['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '-m', 'seed']);
  }
  const swarmId = 'lead-mcp';
  await board.createSwarm({ swarmId, title: 'Scoped Lead MCP', repoRoot: repo, conversationId: 'session-a', persistent: true, env });
  await board.createChannel(swarmId, { name: 'backend', sessionId: 'session-a', env });
  await board.createChannel(swarmId, { name: 'frontend', sessionId: 'session-a', env });
  await board.addMember(swarmId, { name: 'lead', engine: 'codex', brief: 'Lead backend', channel: 'backend', sessionId: 'session-a', env });
  if (granted) await board.grantLead(swarmId, { memberName: 'lead', channel: 'backend', sessionId: 'session-a', maxSubworkers, env });
  const handler = (options = {}) => createWorkerMcpHandler({ dataDir: env.BSWARM_DATA_DIR, swarmId, memberName: 'lead', env, ...options });
  const call = async (name, args = {}, handle = handler({ grantVersion: 1 })) => {
    const response = await handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(response.error, undefined, JSON.stringify(response));
    return response.result;
  };
  const state = () => board.getSwarmState(swarmId, { env });
  // Keep the real runner's queue behavior, with a live lock so it never spawns a child.
  const holdRunner = name => {
    const dir = path.join(getSwarmDir(swarmId, env), 'locks', name + '.lock');
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'owner.json'), JSON.stringify({ pid: process.pid }));
  };
  const queued = name => {
    const dir = path.join(getSwarmDir(swarmId, env), 'wakeups', name);
    return existsSync(dir) ? readdirSync(dir).length : 0;
  };
  const dispatch = async (name, extra = {}) => {
    holdRunner(name);
    return call('lead_dispatch', { name, brief: 'Implement ' + name, engine: 'codex', capability: 'readonly', ...extra });
  };
  return { root, repo, env, swarmId, handler, call, state, holdRunner, queued, dispatch };
}

function success(result) {
  assert.notEqual(result.isError, true, JSON.stringify(result));
  return result.structuredContent;
}

function failure(result, pattern) {
  assert.equal(result.isError, true, JSON.stringify(result));
  assert.match(result.content[0].text, pattern);
}

async function toolNames(handler) {
  const response = await handler({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  return response.result.tools.map(tool => tool.name);
}

test('grant version accepts CLI and env values and rejects malformed versions', () => {
  const argv = ['--data-dir', '.', '--swarm', 'lead-mcp', '--as', 'lead'];
  assert.equal(parseWorkerMcpArgs([...argv, '--grant-version', '3'], {}).grantVersion, 3);
  assert.equal(parseWorkerMcpArgs([...argv, '--grant-version=4'], { BSWARM_LEAD_GRANT_VERSION: '2' }).grantVersion, 4);
  assert.equal(parseWorkerMcpArgs(argv, { BSWARM_LEAD_GRANT_VERSION: '2' }).grantVersion, 2);
  for (const invalid of ['0', '-1', '1.2', 'NaN', '9007199254740992']) {
    assert.throws(() => parseWorkerMcpArgs([...argv, '--grant-version=' + invalid], {}), /grantVersion/);
  }
});

test('ordinary workers retain exactly three tools and grants update the live tool list', async t => {
  const f = await fixture(t, { granted: false });
  const handle = f.handler();
  assert.deepEqual(await toolNames(handle), baseNames);
  await board.grantLead(f.swarmId, { memberName: 'lead', channel: 'backend', env: f.env });
  const names = await toolNames(handle);
  assert.deepEqual(names, [...baseNames, ...leadNames]);
  assert.ok(!names.includes('lead_grant'));
  assert.ok(!names.includes('lead_revoke'));
  await board.revokeLead(f.swarmId, { memberName: 'lead', env: f.env });
  assert.deepEqual(await toolNames(handle), baseNames);
  failure(await f.call('lead_dispatch', { name: 'late', brief: 'Late', engine: 'codex' }, handle), /403/);
});

test('external Scoped Lead cannot dispatch native Antigravity sub-workers', async t => {
  const f = await fixture(t);
  for (const args of [{}, { engine: 'antigravity' }]) {
    failure(await f.call('lead_dispatch', { name: 'native', brief: 'Forbidden', ...args }), /403 External Scoped Lead cannot spawn native Antigravity sub-workers/);
  }
  assert.equal(f.state().members.native, undefined);
});

test('external dispatch binds channel, parent, session and grant and wakes the worker', async t => {
  const f = await fixture(t);
  const res = success(await f.dispatch('sub', { model: 'test-model', reasoning_effort: 'high' }));
  assert.equal(res.member.engine, 'codex');
  assert.equal(res.member.model, 'test-model');
  assert.equal(res.member.reasoningEffort, 'high');
  assert.equal(res.member.activeChannel, 'backend');
  assert.equal(res.member.sessionOwner, 'session-a');
  assert.equal(res.member.parentLead, 'lead');
  assert.equal(res.task.grantVersion, 1);
  assert.equal(res.grant_version, 1);
  assert.match(res.note, /End your turn now/);
  assert.equal(f.queued('sub'), 1);
  const subHandler = f.handler({ memberName: 'sub' });
  assert.deepEqual(await toolNames(subHandler), baseNames);
  const forbidden = await subHandler({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'lead_grant', arguments: {} } });
  assert.equal(forbidden.error.code, -32602);
});

test('manual DAG confirmation, acceptance and retry preserve version guards', async t => {
  const f = await fixture(t);
  success(await f.dispatch('up'));
  const down = success(await f.dispatch('down', { depends_on: [{ upstream_member: 'up', after: 'done' }], auto_dispatch: false }));
  assert.equal(down.task.dispatchStatus, 'waiting_deps');
  assert.equal(f.queued('down'), 0);
  success(await f.call('lead_accept', { name: 'up', task_state: 'done' }));
  assert.equal(f.state().members.down.dispatchStatus, 'ready_manual');
  const confirmed = success(await f.call('lead_confirm_dispatch', { name: 'down', task_id: down.task.taskId, lease_version: 1, request_id: 'confirm-1' }));
  assert.equal(confirmed.dispatchStatus, 'dispatched');
  assert.equal(f.queued('down'), 1);
  failure(await f.call('lead_accept', { name: 'down', task_state: 'done', task_version: 99 }), /409|Stale Task Version/);
  await board.updateTaskState(f.swarmId, { name: 'down', taskState: 'failed', env: f.env });
  await board.updateMember(f.swarmId, { name: 'down', patch: { error: 'failure', stopReason: 'quota_exhausted', errorSummary: 'failure' }, env: f.env });
  const before = f.state().members.down.taskVersion;
  success(await f.call('lead_retry', { name: 'down', task_id: down.task.taskId, task_version: before, lease_version: 1 }));
  const retried = f.state().members.down;
  assert.ok(retried.taskVersion > before);
  assert.equal(retried.taskState, 'active');
  assert.equal(retried.status, 'waiting');
  assert.equal(retried.error, null);
  assert.equal(retried.stopReason, null);
  assert.equal(retried.errorSummary, null);
  assert.equal(f.queued('down'), 2);
  failure(await f.call('lead_retry', { name: 'down', task_version: before }), /409|Stale Task Version/);
  success(await f.call('lead_accept', { name: 'down', task_state: 'done', task_version: retried.taskVersion }));
  assert.equal(f.state().members.down.taskState, 'done');
  const retryNotes = board.readMessages(f.swarmId, { memberName: 'lead', all: true, channel: 'backend', env: f.env });
  assert.ok(retryNotes.some(message => message.sender === 'lead' && /Retry assigned task/.test(message.text)));
});

test('cross-channel mutations, quota overflow, stale grants and revocation are rejected', async t => {
  const f = await fixture(t, { maxSubworkers: 1 });
  success(await f.dispatch('sub'));
  failure(await f.dispatch('overflow'), /409.*quota/);
  assert.equal(f.state().members.overflow, undefined);
  await board.addMember(f.swarmId, { name: 'other', engine: 'codex', brief: 'Frontend', channel: 'frontend', autoDispatch: false, env: f.env });
  for (const [tool, args] of [
    ['lead_accept', { name: 'other', task_state: 'done' }],
    ['lead_retry', { name: 'other' }],
    ['lead_confirm_dispatch', { name: 'other' }],
  ]) failure(await f.call(tool, args), /403/);
  const staleHandler = f.handler({ env: { ...f.env, BSWARM_LEAD_GRANT_VERSION: '1' } });
  await board.grantLead(f.swarmId, { memberName: 'lead', channel: 'backend', env: f.env });
  for (const [tool, args] of [
    ['lead_dispatch', { name: 'stale', brief: 'Stale', engine: 'codex' }],
    ['lead_accept', { name: 'sub', task_state: 'done' }],
    ['lead_retry', { name: 'sub' }],
    ['lead_confirm_dispatch', { name: 'other' }],
  ]) failure(await f.call(tool, args, staleHandler), /409.*Stale Lead Grant Version/);
  await board.revokeLead(f.swarmId, { memberName: 'lead', env: f.env });
  assert.deepEqual(await toolNames(staleHandler), baseNames);
  failure(await f.call('lead_accept', { name: 'sub', task_state: 'done' }, staleHandler), /403/);
});

test('accept and worker post wake auto-dispatched external DAG dependents', async t => {
  const f = await fixture(t);
  success(await f.dispatch('up'));
  success(await f.dispatch('after-done', { depends_on: [{ upstream_member: 'up', after: 'done' }] }));
  success(await f.dispatch('after-review', { depends_on: [{ upstream_member: 'up', after: 'review' }] }));
  const worker = f.handler({ memberName: 'up' });
  success(await f.call('post_message', { text: '[done] Ready for review', task_state: 'review' }, worker));
  assert.equal(f.queued('after-review'), 1);
  assert.equal(f.queued('after-done'), 0);
  success(await f.call('lead_accept', { name: 'up', task_state: 'done' }));
  assert.equal(f.queued('after-done'), 1);
});

test('writable dispatch forces an L1 managed workspace and cleans up failed additions', async t => {
  const f = await fixture(t, { git: true, maxSubworkers: 1 });
  const sub = success(await f.dispatch('writer', { capability: 'workspace', workspace: 'inherit' }));
  assert.equal(sub.member.mode, 'share');
  assert.equal(sub.member.managed, true);
  assert.match(sub.member.workspace, /writer-L1$/);
  assert.notEqual(sub.member.workspace, f.repo);
  failure(await f.dispatch('overflow', { capability: 'workspace' }), /409.*quota/);
  assert.equal(existsSync(path.join(getWorktreesRoot(f.env), f.swarmId, 'overflow-L1')), false);
});

test('runner stays lazily loaded in worker MCP', () => {
  const source = readFileSync(new URL('../src/l3-surfaces/worker-mcp.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /import\s+[^;]*\sfrom\s+['"]\.\.\/l2-providers\/runner\.mjs['"]/);
  assert.match(source, /await import\('\.\.\/l2-providers\/runner\.mjs'\)/);
});
