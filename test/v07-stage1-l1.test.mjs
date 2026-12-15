import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSwarm, getSwarmState, canonicalPayloadHash, executeIdempotentMutation, setInheritWriteLock, clearInheritWriteLock, isInheritWriteLocked } from '../src/l1-board/board.mjs';
import { getSwarmDir } from '../src/l0-foundation/paths.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'bswarm-v07-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { root, env: { ...process.env, BSWARM_DATA_DIR: path.join(root, 'data') } };
}

test('new swarms initialize task table and wake cursor marker', async t => {
  const { root, env } = fixture(t);
  const state = await createSwarm({ swarmId: 'v07', repoRoot: root, env });
  assert.deepEqual(state.tasks, {});
  assert.deepEqual(JSON.parse(readFileSync(path.join(getSwarmDir('v07', env), 'wake-cursors.json'), 'utf8')), { initialized: true, cursors: {} });
});

test('canonical payload and idempotent mutations replay and reject conflicts', async t => {
  const { root, env } = fixture(t);
  await createSwarm({ swarmId: 'v07', repoRoot: root, env });
  assert.equal(canonicalPayloadHash({ b: 1, channel: ' main ', request_id: 'a' }), canonicalPayloadHash({ channel: 'main', b: 1 }));
  const options = { requestId: 'r', callerKey: 'c', action: 'change', payload: { value: 1 }, env };
  let calls = 0;
  const fn = state => { calls++; state.title = 'changed'; return { ok: true }; };
  assert.deepEqual(await executeIdempotentMutation('v07', options, fn), { ok: true });
  assert.deepEqual(await executeIdempotentMutation('v07', options, fn), { ok: true, idempotentReplay: true });
  await assert.rejects(executeIdempotentMutation('v07', { ...options, payload: { value: 2 } }, fn), { statusCode: 409 });
  assert.equal(calls, 1);
});

test('inherit lock persists and can be cleared', async t => {
  const { root, env } = fixture(t);
  await createSwarm({ swarmId: 'v07', repoRoot: root, env });
  await setInheritWriteLock('v07', { env, owner: 'worker' });
  assert.equal(isInheritWriteLocked(getSwarmState('v07', { env })), true);
  await clearInheritWriteLock('v07', { env });
  assert.equal(isInheritWriteLocked(getSwarmState('v07', { env })), false);
});

import { addMember, addMembers, updateTaskState, updateMember, assignMemberToTask, findIdleMembers, isPoolIdle, postMessage, bumpTaskVersionOnSwitch, openHuddle, concludeHuddle } from '../src/l1-board/board.mjs';
import { writeFileSync } from 'node:fs';

test('task archive, leases, version guards and single-slot reuse', async t => {
  const { root, env } = fixture(t);
  await createSwarm({ swarmId: 'tasks', repoRoot: root, env });
  const { member } = await addMember('tasks', { name: 'bee', brief: 'first', env });
  const first = member.currentTaskId;
  assert.equal(member.taskVersion, 1); assert.equal(member.leaseVersion, 1);
  assert.equal(getSwarmState('tasks', { env }).tasks[first].state, 'queued');
  await assert.rejects(assignMemberToTask('tasks', { name: 'bee', brief: 'second', env }), { statusCode: 409 });
  await updateTaskState('tasks', { name: 'bee', taskState: 'review', taskId: first, taskVersion: 1, leaseVersion: 1, env });
  assert.equal(isPoolIdle(getSwarmState('tasks', { env }), getSwarmState('tasks', { env }).members.bee), false);
  await updateTaskState('tasks', { name: 'bee', taskState: 'active', env });
  let state = getSwarmState('tasks', { env });
  assert.equal(state.members.bee.taskVersion, 2); assert.equal(state.tasks[first].taskVersion, 2);
  await assert.rejects(updateTaskState('tasks', { name: 'bee', taskState: 'done', taskVersion: 1, env }), { statusCode: 409 });
  await assert.rejects(updateMember('tasks', { name: 'bee', leaseVersion: 2, patch: {}, env }), { statusCode: 409 });
  await bumpTaskVersionOnSwitch('tasks', { name: 'bee', env });
  await updateTaskState('tasks', { name: 'bee', taskState: 'done', env });
  state = getSwarmState('tasks', { env });
  assert.equal(state.members.bee.leaseReleased, true); assert.equal(state.tasks[first].taskVersion, 3);
  assert.equal(findIdleMembers(state).length, 1);
  const reused = await assignMemberToTask('tasks', { name: 'bee', brief: 'second', env });
  state = getSwarmState('tasks', { env });
  assert.notEqual(reused.member.currentTaskId, first); assert.equal(reused.member.leaseVersion, 2);
  assert.equal(state.tasks[first].state, 'done'); assert.equal(state.tasks[reused.member.currentTaskId].taskVersion, 1);
});

test('batch creation, task-update guards, failed pool exclusion and huddle leases', async t => {
  const { root, env } = fixture(t);
  await createSwarm({ swarmId: 'batch', repoRoot: root, env });
  const batch = await addMembers('batch', [{ name: 'a', brief: 'a' }, { name: 'b', brief: 'b' }], { env });
  const first = batch[0].member.currentTaskId;
  await assert.rejects(postMessage('batch', { sender: 'coordinator', text: 'update', taskUpdates: { a: { state: 'done', taskId: 'wrong' } }, env }), { statusCode: 409 });
  await updateTaskState('batch', { tasks: { a: { state: 'failed', taskId: first }, b: 'done' }, env });
  let state = getSwarmState('batch', { env });
  assert.deepEqual(findIdleMembers(state).map(m => m.name), ['b']);
  await openHuddle('batch', { name: 'chat', topic: 'topic', memberNames: ['b'], env });
  state = getSwarmState('batch', { env });
  assert.equal(state.members.b.currentTaskId, null); assert.equal(state.members.b.leaseVersion, 2); assert.equal(state.members.b.leaseReleased, false);
  await concludeHuddle('batch', { name: 'chat', summary: 'done', env });
  state = getSwarmState('batch', { env });
  assert.equal(state.members.b.leaseReleased, true); assert.equal(isPoolIdle(state, state.members.b), true);
});

test('multiple board records ahead of state recover receipts and do not duplicate posts', async t => {
  const { root, env } = fixture(t);
  await createSwarm({ swarmId: 'recovery', repoRoot: root, env });
  await addMember('recovery', { name: 'bee', brief: 'work', env });
  const file = path.join(getSwarmDir('recovery', env), 'members.json');
  const before = readFileSync(file, 'utf8');
  const a = { sender: 'bee', text: '[checkpoint] one', taskState: 'active', requestId: 'one', callerKey: 'bee', env };
  const b = { sender: 'bee', text: '[review] two', taskState: 'review', requestId: 'two', callerKey: 'bee', env };
  const pa = await postMessage('recovery', a); const pb = await postMessage('recovery', b);
  writeFileSync(file, before);
  const replay = await postMessage('recovery', a);
  assert.equal(replay.seq, pa.seq); assert.equal(replay.recovered, true); assert.equal(replay.idempotentReplay, true);
  const replay2 = await postMessage('recovery', b);
  assert.equal(replay2.seq, pb.seq); assert.equal(replay2.recovered, true);
  const state = getSwarmState('recovery', { env });
  assert.equal(state.lastSeq, pb.seq); assert.equal(state.members.bee.lastPostSeq, pb.seq);
  assert.equal(state.tasks[state.members.bee.currentTaskId].state, 'review');
  await assert.rejects(postMessage('recovery', { ...a, text: 'changed' }), { statusCode: 409 });
});

import { execFileSync } from 'node:child_process';
import { provisionWorkspace, provisionWorkspaceAsync, cleanupWorkspace, quarantineWorkspaceMarker } from '../src/l1-board/worktree.mjs';

test('leased workspaces are isolated and quarantine blocks cleanup unless forced', async t => {
  const { root, env } = fixture(t);
  const repo = path.join(root, 'repo'); mkdirSync(repo);
  const run = (...args) => execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
  run('init'); run('config', 'user.name', 'Test'); run('config', 'user.email', 'test@example.com');
  writeFileSync(path.join(repo, 'input'), 'content'); run('add', 'input'); run('commit', '-m', 'init');
  const base = { mode: 'share', repoRoot: repo, swarmId: 'leases', memberName: 'bee', env };
  const a = provisionWorkspace({ ...base, leaseVersion: 1 });
  const b = await provisionWorkspaceAsync({ ...base, leaseVersion: 2 });
  assert.equal(path.basename(a.workspace), 'bee-L1'); assert.match(a.branch, /\/bee-L1$/);
  assert.equal(path.basename(b.workspace), 'bee-L2'); assert.notEqual(a.workspace, b.workspace);
  quarantineWorkspaceMarker({ workspace: a.workspace, reason: 'unknown process' });
  assert.throws(() => cleanupWorkspace({ ...a, repoRoot: repo, env }), /quarantined/);
  assert.equal(cleanupWorkspace({ ...a, repoRoot: repo, env, force: true }), true);
  assert.throws(() => cleanupWorkspace({ ...b, repoRoot: repo, env, quarantined: true }), /quarantined/);
  assert.equal(cleanupWorkspace({ ...b, repoRoot: repo, env, force: true }), true);
  const legacy = provisionWorkspace(base);
  assert.equal(path.basename(legacy.workspace), 'bee');
  assert.equal(cleanupWorkspace({ ...legacy, repoRoot: repo, env }), true);
  assert.throws(() => provisionWorkspace({ ...base, leaseVersion: 0 }), /leaseVersion/);
});

test('terminal task remains archived when a legacy mention reopens a worker', async t => {
  const { root, env } = fixture(t);
  await createSwarm({ swarmId: 'reopen', repoRoot: root, env });
  const { member } = await addMember('reopen', { name: 'bee', brief: 'work', env });
  const first = member.currentTaskId;
  await updateTaskState('reopen', { name: 'bee', taskState: 'done', env });
  await postMessage('reopen', { text: '@bee follow up', env });
  const state = getSwarmState('reopen', { env });
  assert.equal(state.tasks[first].state, 'done');
  assert.notEqual(state.members.bee.currentTaskId, first);
  assert.equal(state.members.bee.leaseVersion, 2);
});

test('post guards and fenced worker exclusion', async t => {
  const { root, env } = fixture(t);
  await createSwarm({ swarmId: 'guards', repoRoot: root, env });
  const { member } = await addMember('guards', { name: 'bee', brief: 'work', env });
  await assert.rejects(postMessage('guards', { sender: 'bee', text: 'work', taskId: member.currentTaskId, leaseVersion: 99, env }), { statusCode: 409 });
  await updateTaskState('guards', { name: 'bee', taskState: 'done', env });
  await updateMember('guards', { name: 'bee', patch: { fenced: true }, env });
  const state = getSwarmState('guards', { env });
  assert.equal(isPoolIdle(state, state.members.bee), false);
  await assert.rejects(assignMemberToTask('guards', { name: 'bee', brief: 'again', env }), { statusCode: 409 });
});

test('idempotency receipts expire and are capped oldest first', async t => {
  const { root, env } = fixture(t);
  await createSwarm({ swarmId: 'prune', repoRoot: root, env });
  const file = path.join(getSwarmDir('prune', env), 'members.json');
  const state = JSON.parse(readFileSync(file, 'utf8'));
  const now = Date.now();
  state.idempotency = Object.fromEntries(Array.from({ length: 502 }, (_, i) => [`key${i}`, { createdAt: new Date(now - (502 - i) * 1000).toISOString() }]));
  state.idempotency.expired = { createdAt: new Date(now - 86401000).toISOString() };
  writeFileSync(file, JSON.stringify(state));
  await setInheritWriteLock('prune', { env, owner: 'test' });
  const entries = getSwarmState('prune', { env }).idempotency;
  assert.equal(Object.keys(entries).length, 500);
  assert.equal(entries.expired, undefined); assert.equal(entries.key0, undefined); assert.ok(entries.key501);
});

test('review and blocked attempts increment without changing lease or task identity', async t => {
  const { root, env } = fixture(t);
  await createSwarm({ swarmId: 'attempt', repoRoot: root, env });
  const { member } = await addMember('attempt', { name: 'bee', brief: 'work', env });
  const id = member.currentTaskId;
  await updateTaskState('attempt', { name: 'bee', taskState: 'blocked', env });
  await postMessage('attempt', { text: '@bee try again', env });
  let state = getSwarmState('attempt', { env });
  assert.equal(state.members.bee.taskVersion, 2); assert.equal(state.members.bee.leaseVersion, 1);
  await postMessage('attempt', { sender: 'bee', text: '[review] ready', taskState: 'review', taskId: id, taskVersion: 2, leaseVersion: 1, env });
  await updateTaskState('attempt', { tasks: { bee: { state: 'active', taskId: id, taskVersion: 2, leaseVersion: 1 } }, env });
  state = getSwarmState('attempt', { env });
  assert.equal(state.members.bee.currentTaskId, id); assert.equal(state.tasks[id].taskVersion, 3);
});
