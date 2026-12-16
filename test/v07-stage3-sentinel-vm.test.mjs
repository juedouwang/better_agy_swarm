import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createSentinel } from '../sidecars/board/sentinel.mjs';
import { createBoardApiHandler } from '../sidecars/board/main.mjs';
import { snapshot } from '../src/l3-surfaces/board-view-model.mjs';

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), 'bswarm-s3-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = path.join(root, 'swarms', 'demo'); mkdirSync(dir, { recursive: true });
  const env = { ...process.env, HOME: root, USERPROFILE: root, BSWARM_DATA_DIR: root, BSWARM_SWARM_ID: '', ANTIGRAVITY_CONVERSATION_ID: '', NODE_ENV: 'test', BSWARM_SENTINEL_DEAD_MS: '10', BSWARM_SENTINEL_SILENT_MS: '10', BSWARM_SENTINEL_REVIEW_MS: '10', BSWARM_SENTINEL_READY_MS: '10', BSWARM_SENTINEL_HUDDLE_MS: '10' };
  const state = { swarmId: 'demo', conversationId: 'conv-a', title: 'Demo', members: {}, channels: {}, tasks: {}, leadGrants: {}, sessionLanes: { 'conv-a': { active: true }, 'conv-b': { active: true } }, decisions: [], lastSeq: 0 };
  const save = () => writeFileSync(path.join(dir, 'members.json'), JSON.stringify(state));
  const posts = rows => writeFileSync(path.join(dir, 'board.jsonl'), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  save(); posts([]); return { root, dir, env, state, save, posts };
}

test('legacy messages and lanes remain isolated without rewriting the board', t => {
  const f = fixture(t); f.state.channels.huddle = { kind: 'huddle', ownerConversationId: 'conv-b' }; f.state.members.worker = { name: 'worker', role: 'worker', engine: 'antigravity', status: 'waiting', sessionOwner: 'conv-a', currentTaskId: 't1' };
  f.state.tasks.t1 = { taskId: 't1', assignee: 'worker', sessionId: 'conv-a', channel: 'main', state: 'queued', dependsOn: [{ taskId: 't0', after: 'done' }] }; f.state.leadGrants.worker = { active: true, memberName: 'worker', sessionId: 'conv-a', channel: 'main' }; f.save();
  f.posts([{ seq: 1, sender: 'worker', text: 'old', channel: 'main' }, { seq: 2, sender: 'worker', text: 'hello', channel: 'huddle' }]);
  const before = readFileSync(path.join(f.dir, 'board.jsonl'));
  const snap = snapshot({ swarm_id: 'demo', conversationId: 'conv-a' }, f.env);
  assert.deepEqual(readFileSync(path.join(f.dir, 'board.jsonl')), before);
  assert.equal(snap.messages[0].sessionId, 'legacy-main'); assert.equal(snap.messages[1].sessionId, 'conv-b');
  assert.equal(snap.conversations.find(c => c.id === 'legacy-main').label, '历史归档 · 旧版记录');
  assert.equal(snap.conversations.find(c => c.id === 'legacy-main').readOnly, true);
  assert.equal(snap.conversations.find(c => c.id === 'conv-a').isCurrent, true); assert.equal(snap.conversations.find(c => c.id === 'conv-a').readOnly, false);
  assert.equal(snap.conversations.find(c => c.id === 'conv-b').kind, 'peer'); assert.equal(snap.conversations.find(c => c.id === 'conv-b').readOnly, true);
  assert.ok(snap.tasks.t1); assert.ok(snap.leadGrants.worker); assert.equal(snap.dagEdges[0].upstreamTaskId, 't0'); assert.ok(snap.members.find(m => m.name === 'worker').evidence);
});

test('archived legacy guest huddles classify as history with readable labels and primary lane uses swarm title', t => {
  const f = fixture(t);
  delete f.state.sessionLanes;
  f.state.title = '自学习缺陷检测';
  f.state.conversationId = '91cc788d-a896-430e-ad36-cac55a359ccc';
  f.state.attachedSessions = { 'de7401a7-cdf9-4941-8ee5-7401e7ab8d7a': { label: null, attachedAt: '2026-12-15T15:57:53.923Z' } };
  f.state.channels['icml27-dsmmc-paper'] = { name: 'icml27-dsmmc-paper', kind: 'huddle', archived: true, ownerConversationId: 'de7401a7-cdf9-4941-8ee5-7401e7ab8d7a', members: [] };
  f.state.members.killedOld = { name: 'killedOld', role: 'worker', engine: 'antigravity', status: 'killed', taskState: 'cancelled', sessionOwner: '91cc788d-a896-430e-ad36-cac55a359ccc' };
  f.save();
  f.posts([
    { seq: 1, sender: 'coordinator', channel: 'main', text: 'legacy main message' },
    { seq: 2, sender: 'coordinator', channel: 'icml27-dsmmc-paper', text: 'concluded huddle message' },
  ]);
  // Viewed from a redirected third conversation ID
  const snap = snapshot({ swarm_id: 'demo', conversationId: 'conv-redirected' }, f.env);
  const primary = snap.conversations.find(c => c.id === '91cc788d-a896-430e-ad36-cac55a359ccc');
  const concluded = snap.conversations.find(c => c.id === 'de7401a7-cdf9-4941-8ee5-7401e7ab8d7a');
  const legacy = snap.conversations.find(c => c.id === 'legacy-main');
  assert.equal(primary.label, '自学习缺陷检测');
  assert.equal(primary.isPrimary, true);
  assert.equal(primary.alert, null);
  assert.equal(concluded.kind, 'history');
  assert.equal(concluded.active, false);
  assert.equal(concluded.label, 'icml27-dsmmc-paper');
  assert.equal(legacy.kind, 'legacy');
  assert.equal(legacy.messageCount, 1);
});

test('slug or handle-derived callsigns auto-heal to unique scientist callsigns while keeping custom nicknames', async t => {
  const { CALLSIGN_POOL } = await import('../src/l0-foundation/board-routing.mjs');
  const board = await import('../src/l1-board/board.mjs');
  const f = fixture(t);
  f.state.members = {
    coordinator: { name: 'coordinator', callsign: 'Queen', role: 'coordinator', engine: 'antigravity', status: 'waiting' },
    'astra-phase0-auditor': { name: 'astra-phase0-auditor', callsign: 'Ramanujan', role: 'worker', engine: 'codex', status: 'waiting' },
    'ds-mmc-architect': { name: 'ds-mmc-architect', callsign: 'Architect', role: 'worker', engine: 'antigravity', status: 'waiting' },
    'ds-mmc-astra': { name: 'ds-mmc-astra', callsign: 'Astra', role: 'worker', engine: 'codex', status: 'waiting' },
    'stage3-forensic-auditor': { name: 'stage3-forensic-auditor', callsign: 'stage3-forensic-auditor', role: 'worker', engine: 'antigravity', status: 'killed', taskState: 'cancelled' },
    'external-ac-critic': { name: 'external-ac-critic', callsign: 'external-ac-critic', role: 'worker', engine: 'antigravity', status: 'killed', taskState: 'cancelled' },
    'custom-bee': { name: 'custom-bee', callsign: 'Athena', role: 'worker', engine: 'antigravity', status: 'waiting' },
  };
  f.save();
  const snap = snapshot({ swarm_id: 'demo', conversationId: 'conv-a' }, f.env);
  const byName = Object.fromEntries(snap.members.map(m => [m.name, m.callsign]));
  assert.equal(byName['astra-phase0-auditor'], 'Ramanujan');
  assert.equal(byName['custom-bee'], 'Athena');
  for (const name of ['ds-mmc-architect', 'ds-mmc-astra', 'stage3-forensic-auditor', 'external-ac-critic']) {
    assert.ok(CALLSIGN_POOL.includes(byName[name]), `expected pool callsign for ${name}, got ${byName[name]}`);
  }
  const allWorkers = Object.entries(byName).filter(([k]) => k !== 'coordinator').map(([, v]) => v);
  assert.equal(new Set(allWorkers).size, allWorkers.length);
  // Write-path guard in board.addMember also ignores slug/handle-derived callsigns
  const addedSlug = await board.addMember('demo', { name: 'new-critic', callsign: 'new-critic', brief: 'Audit', engine: 'antigravity', env: f.env });
  assert.ok(CALLSIGN_POOL.includes(addedSlug.member.callsign));
  const addedToken = await board.addMember('demo', { name: 'new-architect', callsign: 'Architect', brief: 'Design', engine: 'antigravity', env: f.env });
  assert.ok(CALLSIGN_POOL.includes(addedToken.member.callsign));
  assert.notEqual(addedSlug.member.callsign, addedToken.member.callsign);
});

test('sentinel detects, persists, resets and does not mutate source files', async t => {
  const f = fixture(t), now = Date.parse('2026-01-02T00:00:00Z'), old = new Date(now - 1000).toISOString();
  f.state.members.dead = { name: 'dead', engine: 'codex', status: 'working', taskState: 'active', pid: 123, currentTaskId: 'dead-task', taskVersion: 1, activeTurnId: 'turn', sessionOwner: 'conv-a' };
  f.state.members.silent = { name: 'silent', engine: 'codex', status: 'working', taskState: 'active', currentTaskId: 'silent-task', taskVersion: 1, activeTurnId: 'turn', taskUpdatedAt: old, sessionOwner: 'conv-a' };
  f.state.members.native = { name: 'native', engine: 'antigravity' };
  f.state.tasks = { review: { state: 'review', updatedAt: old, taskVersion: 2, sessionId: 'conv-a' }, manual: { dispatchStatus: 'ready_manual', updatedAt: old, taskVersion: 1, readyCycle: 1, sessionId: 'conv-a', staleUpstream: [{ taskId: 'up', currentUpstreamVersion: 2 }] }, native: { assignee: 'native', dispatchStatus: 'dispatched', updatedAt: old, taskVersion: 1, sessionId: 'conv-a' } };
  f.state.channels.huddle = { kind: 'huddle', ownerConversationId: 'conv-a', pausedByRoundCap: true, roundCount: 3 }; f.save(); f.posts([{ seq: 1, sender: 'native', channel: 'huddle', time: old, text: 'hello' }]);
  const beforeState = readFileSync(path.join(f.dir, 'members.json')), beforeBoard = readFileSync(path.join(f.dir, 'board.jsonl')); let clock = now; const notifications = [];
  const options = { env: f.env, nowFn: () => clock, probePidFn: () => 'exited', notifyFn: async (target, message, event) => notifications.push(event.eventKey) };
  let sentinel = createSentinel(options); await sentinel.scanOnce(); clock += 20; await sentinel.scanOnce();
  for (const key of ['dead_or_silent:demo:dead:dead-task:1:turn', 'dead_or_silent:demo:silent:silent-task:1:turn', 'review_stale:demo:review:2', 'dag_ready_stale:demo:manual:1:ready_manual', 'dag_ready_stale:demo:native:1:dispatched', 'huddle_stalled:demo:huddle:3', 'ready_manual_notify:demo:manual:1:1', 'upstream_rework_stale:demo:manual:up:2']) assert.ok(notifications.includes(key), key);
  const count = notifications.length; sentinel = createSentinel(options); await sentinel.scanOnce(); assert.equal(notifications.length, count);
  assert.deepEqual(readFileSync(path.join(f.dir, 'members.json')), beforeState); assert.deepEqual(readFileSync(path.join(f.dir, 'board.jsonl')), beforeBoard);
  f.state.tasks.manual.readyCycle = 2; f.state.tasks.manual.staleUpstream[0].currentUpstreamVersion = 3; f.save(); await sentinel.scanOnce();
  assert.ok(notifications.includes('ready_manual_notify:demo:manual:1:2')); assert.ok(notifications.includes('upstream_rework_stale:demo:manual:up:3'));
  f.state.tasks.review.state = 'done'; f.save(); await sentinel.scanOnce(); f.state.tasks.review.state = 'review'; f.save(); await sentinel.scanOnce(); assert.equal(notifications.filter(k => k === 'review_stale:demo:review:2').length, 2);
});

test('spectators cannot alter another lane', async t => {
  const f = fixture(t); f.state.members.worker = { name: 'worker', role: 'worker', engine: 'antigravity', sessionOwner: 'conv-b' }; f.save();
  const api = createBoardApiHandler({ env: f.env });
  for (const action of ['task', 'kill', 'confirm_dispatch']) await assert.rejects(() => api.workerAction({ swarmId: 'demo', conversationId: 'conv-a', name: 'worker', action, ...(action === 'task' ? { taskState: 'active' } : {}) }), { statusCode: 403 });
  await assert.rejects(() => api.postCoordinator({ swarmId: 'demo', conversationId: 'conv-a', sessionId: 'conv-b', text: 'hello' }), { statusCode: 403 });
});

test('owning conversation confirms dispatch idempotently', async t => {
  const f = fixture(t); f.state.members.worker = { name: 'worker', role: 'worker', engine: 'antigravity', status: 'waiting', sessionOwner: 'conv-a', currentTaskId: 'task', leaseVersion: 1, taskVersion: 1, taskState: 'queued' };
  f.state.tasks.task = { taskId: 'task', assignee: 'worker', sessionId: 'conv-a', channel: 'main', taskVersion: 1, leaseVersion: 1, state: 'queued', dispatchStatus: 'ready_manual' }; f.save();
  const api = createBoardApiHandler({ env: f.env }); const request = { swarmId: 'demo', conversationId: 'conv-a', name: 'worker', action: 'confirm_dispatch', taskId: 'task', leaseVersion: 1, requestId: 'once' };
  const first = await api.workerAction(request); const replay = await api.workerAction(request);
  assert.equal(first.dispatchStatus, 'dispatched'); assert.equal(replay.idempotentReplay, true);
});
