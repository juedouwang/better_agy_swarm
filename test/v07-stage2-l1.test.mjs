import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as board from '../src/l1-board/board.mjs';

async function fixture(t, swarmId = 's2-l1') {
  const root = mkdtempSync(path.join(tmpdir(), 'bswarm-v07-s2l1-'));
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  const env = { ...process.env, HOME: root, USERPROFILE: root, BSWARM_DATA_DIR: path.join(root, 'data') };
  await board.createSwarm({ swarmId, title: 'Stage 2 L1', repoRoot: repo, conversationId: 'conv-a', persistent: true, env });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const state = () => board.getSwarmState(swarmId, { env });
  return { root, repo, env, swarmId, state };
}

test('DAG normalizes upstream_member to pure taskId, rejects cycles/cross-session/busy, and recovers after retry', async t => {
  const f = await fixture(t);
  const up = await board.addMember(f.swarmId, { name: 'up', brief: 'Build API', sessionId: 'conv-a', env: f.env });
  const upTaskId = up.member.currentTaskId;
  await board.updateTaskState(f.swarmId, { name: 'up', taskState: 'active', env: f.env });

  // upstream_member sugar resolves immediately to pure { taskId, after }
  const down = await board.addMember(f.swarmId, {
    name: 'down', brief: 'Build UI', sessionId: 'conv-a',
    dependsOn: [{ upstream_member: 'up', after: 'done' }], env: f.env,
  });
  const downTask = f.state().tasks[down.member.currentTaskId];
  assert.deepEqual(downTask.dependsOn, [{ taskId: upTaskId, after: 'done' }]);
  assert.equal(downTask.state, 'queued');
  assert.equal(downTask.dispatchStatus, 'waiting_deps');

  // Cross-session dependency rejected with 403
  await board.attachSessionLane(f.swarmId, { conversationId: 'conv-b', env: f.env });
  await assert.rejects(
    () => board.addMember(f.swarmId, { name: 'cross', brief: 'Steal dep', sessionId: 'conv-b', dependsOn: [{ taskId: upTaskId }], env: f.env }),
    err => err.statusCode === 403,
  );

  // Busy member rejected with 409 Member Busy
  await assert.rejects(
    () => board.dispatchTask(f.swarmId, { name: 'up', brief: 'Double book', sessionId: 'conv-a', env: f.env }),
    err => err.statusCode === 409 && /Member Busy/.test(err.message),
  );

  // Upstream failed -> downstream blocked_upstream -> upstream retry (same taskId!) -> downstream waiting_deps
  await board.updateTaskState(f.swarmId, { name: 'up', taskState: 'failed', note: 'compile err', env: f.env });
  assert.equal(f.state().tasks[downTask.taskId].dispatchStatus, 'blocked_upstream');
  assert.equal(f.state().tasks[downTask.taskId].blockedOn, `upstream:${upTaskId}`);

  await board.updateTaskState(f.swarmId, { name: 'up', taskState: 'active', env: f.env });
  assert.equal(f.state().members.up.currentTaskId, upTaskId);
  assert.equal(f.state().members.up.taskVersion, 2);
  assert.equal(f.state().tasks[downTask.taskId].dispatchStatus, 'waiting_deps');
  assert.equal(f.state().tasks[downTask.taskId].blockedOn, null);

  // Upstream review does NOT unlock after:'done', but upstream done DOES auto-dispatch
  await board.postMessage(f.swarmId, { sender: 'up', text: '@coordinator [done] ready', env: f.env });
  assert.equal(f.state().tasks[upTaskId].state, 'review');
  assert.equal(f.state().tasks[downTask.taskId].dispatchStatus, 'waiting_deps');

  const accept = await board.updateTaskState(f.swarmId, { name: 'up', taskState: 'done', env: f.env });
  assert.equal(f.state().tasks[downTask.taskId].dispatchStatus, 'dispatched');
  assert.equal(f.state().tasks[downTask.taskId].state, 'active');
  assert.equal(f.state().members.down.taskState, 'active');
  assert.ok(accept.dagEvents.some(e => e.type === 'auto_dispatched' && e.taskId === downTask.taskId));

  // Permanent upstream cancelled stays blocked_upstream
  const cUp = await board.addMember(f.swarmId, { name: 'cup', brief: 'Cancel me', sessionId: 'conv-a', env: f.env });
  const cDown = await board.addMember(f.swarmId, { name: 'cdown', brief: 'Waits on cancel', sessionId: 'conv-a', dependsOn: [{ taskId: cUp.member.currentTaskId }], env: f.env });
  await board.updateTaskState(f.swarmId, { name: 'cup', taskState: 'cancelled', env: f.env });
  assert.equal(f.state().tasks[cDown.member.currentTaskId].dispatchStatus, 'blocked_upstream');
  assert.equal(f.state().tasks[cDown.member.currentTaskId].blockedOn, `upstream_cancelled:${cUp.member.currentTaskId}`);
});

test('after:review handles upstream rework across all 3 cases (retract ready_manual, stale hard-block + ack/rework clear, done advisory)', async t => {
  const f = await fixture(t);
  const up = await board.addMember(f.swarmId, { name: 'up', brief: 'Spec', sessionId: 'conv-a', env: f.env });
  const upTaskId = up.member.currentTaskId;
  await board.updateTaskState(f.swarmId, { name: 'up', taskState: 'active', env: f.env });

  // Case A: manual downstream -> ready_manual retracted to waiting_deps on upstream rework
  const dA = await board.addMember(f.swarmId, {
    name: 'da', brief: 'Manual child', sessionId: 'conv-a',
    dependsOn: [{ taskId: upTaskId, after: 'review' }], autoDispatch: false, env: f.env,
  });
  // Case B: auto-dispatched downstream -> active -> upstreamStale hard-blocks done
  const dB = await board.addMember(f.swarmId, {
    name: 'db', brief: 'Auto child', sessionId: 'conv-a',
    dependsOn: [{ taskId: upTaskId, after: 'review' }], autoDispatch: true, env: f.env,
  });
  // Case C: downstream already accepted done before upstream rework
  const dC = await board.addMember(f.swarmId, {
    name: 'dc', brief: 'Fast child', sessionId: 'conv-a',
    dependsOn: [{ taskId: upTaskId, after: 'review' }], autoDispatch: true, env: f.env,
  });

  // Upstream active -> review triggers all 3 edges
  const rev = await board.postMessage(f.swarmId, { sender: 'up', text: '@coordinator [done] v1', env: f.env });
  assert.equal(f.state().tasks[dA.member.currentTaskId].dispatchStatus, 'ready_manual');
  assert.equal(f.state().tasks[dA.member.currentTaskId].readyCycle, 1);
  assert.equal(f.state().tasks[dB.member.currentTaskId].state, 'active');
  assert.equal(f.state().tasks[dB.member.currentTaskId].dispatchClaimed, true);
  assert.equal(f.state().tasks[dC.member.currentTaskId].state, 'active');
  assert.ok(rev.dagEvents.some(e => e.type === 'ready_manual' && e.readyCycle === 1));

  // Complete Case C to done before upstream rework
  await board.postMessage(f.swarmId, { sender: 'dc', text: '@coordinator [done] fast', env: f.env });
  await board.updateTaskState(f.swarmId, { name: 'dc', taskState: 'done', env: f.env });

  // Send upstream back for rework (review -> active, v1 -> v2)
  const rework = await board.updateTaskState(f.swarmId, { name: 'up', taskState: 'active', env: f.env });
  assert.equal(f.state().tasks[upTaskId].taskVersion, 2);

  // Case A retracted back to waiting_deps
  assert.equal(f.state().tasks[dA.member.currentTaskId].dispatchStatus, 'waiting_deps');
  assert.equal(f.state().tasks[dA.member.currentTaskId].readyAt, null);

  // Case B marked upstreamStale and hard-blocked from done without ackStale
  const taskB = f.state().tasks[dB.member.currentTaskId];
  assert.equal(taskB.upstreamStale, true);
  assert.equal(taskB.staleUpstream[0].triggeredAtVersion, 1);
  assert.equal(taskB.staleUpstream[0].currentUpstreamVersion, 2);
  await board.postMessage(f.swarmId, { sender: 'db', text: '@coordinator [done] built on v1', env: f.env });
  await assert.rejects(
    () => board.updateTaskState(f.swarmId, { name: 'db', taskState: 'done', env: f.env }),
    err => err.statusCode === 409 && /Upstream Rework Stale/.test(err.message),
  );

  // Case C stays terminal done with advisory staleUpstream record + D2 event
  assert.equal(f.state().tasks[dC.member.currentTaskId].state, 'done');
  assert.equal(f.state().tasks[dC.member.currentTaskId].staleUpstream[0].currentUpstreamVersion, 2);
  assert.ok(rework.dagEvents.some(e => e.type === 'upstream_rework_stale' && e.downstreamTaskId === dB.member.currentTaskId));

  // Upstream reaches review a 2nd time (v2): Case A re-enters ready_manual (readyCycle=2), Case B is NOT double-dispatched!
  const rev2 = await board.postMessage(f.swarmId, { sender: 'up', text: '@coordinator [done] v2', env: f.env });
  assert.equal(f.state().tasks[dA.member.currentTaskId].dispatchStatus, 'ready_manual');
  assert.equal(f.state().tasks[dA.member.currentTaskId].readyCycle, 2);
  assert.equal(rev2.dagEvents.filter(e => e.type === 'auto_dispatched' && e.taskId === dB.member.currentTaskId).length, 0);

  // Reworking Case B after upstream settled clears upstreamStale and permits clean done
  await board.updateTaskState(f.swarmId, { name: 'db', taskState: 'active', env: f.env });
  assert.equal(f.state().tasks[dB.member.currentTaskId].upstreamStale, false);
  await board.postMessage(f.swarmId, { sender: 'db', text: '@coordinator [done] rebuilt on v2', env: f.env });
  await board.updateTaskState(f.swarmId, { name: 'db', taskState: 'done', env: f.env });
  assert.equal(f.state().tasks[dB.member.currentTaskId].state, 'done');

  // Also test explicit ackStale override path on a separate stale child
  const dAck = await board.addMember(f.swarmId, {
    name: 'dack', brief: 'Ack child', sessionId: 'conv-a',
    dependsOn: [{ taskId: upTaskId, after: 'review' }], autoDispatch: true, env: f.env,
  });
  await board.updateTaskState(f.swarmId, { name: 'up', taskState: 'active', env: f.env });
  assert.equal(f.state().tasks[dAck.member.currentTaskId].upstreamStale, true);
  await board.updateTaskState(f.swarmId, { name: 'dack', taskState: 'done', ackStale: true, env: f.env });
  assert.equal(f.state().tasks[dAck.member.currentTaskId].state, 'done');
});

test('auto_dispatch:false confirmDispatch enforces ownership, idempotency, and 409 Already Dispatched', async t => {
  const f = await fixture(t);
  await board.attachSessionLane(f.swarmId, { conversationId: 'conv-b', env: f.env });
  const up = await board.addMember(f.swarmId, { name: 'up', brief: 'Stage 1', sessionId: 'conv-a', env: f.env });
  const down = await board.addMember(f.swarmId, {
    name: 'down', brief: 'Stage 2', sessionId: 'conv-a',
    dependsOn: [{ taskId: up.member.currentTaskId, after: 'done' }], autoDispatch: false, env: f.env,
  });
  await board.updateTaskState(f.swarmId, { name: 'up', taskState: 'done', env: f.env });
  assert.equal(f.state().tasks[down.member.currentTaskId].dispatchStatus, 'ready_manual');

  // Cross-session confirmation forbidden (403)
  await assert.rejects(
    () => board.confirmDispatch(f.swarmId, { name: 'down', taskId: down.member.currentTaskId, actorSessionId: 'conv-b', env: f.env }),
    err => err.statusCode === 403,
  );

  // Authorized confirm with requestId succeeds and replays idempotently
  const first = await board.confirmDispatch(f.swarmId, {
    name: 'down', taskId: down.member.currentTaskId, actorSessionId: 'conv-a', requestId: 'confirm-1', env: f.env,
  });
  assert.equal(first.state, 'active');
  assert.equal(first.dispatchStatus, 'dispatched');

  const replay = await board.confirmDispatch(f.swarmId, {
    name: 'down', taskId: down.member.currentTaskId, actorSessionId: 'conv-a', requestId: 'confirm-1', env: f.env,
  });
  assert.equal(replay.idempotentReplay, true);

  // Concurrent second confirm without matching requestId returns 409 Already Dispatched
  await assert.rejects(
    () => board.confirmDispatch(f.swarmId, { name: 'down', taskId: down.member.currentTaskId, actorSessionId: 'conv-a', requestId: 'confirm-2', env: f.env }),
    err => err.statusCode === 409 && /Already Dispatched/.test(err.message),
  );
});

test('Scoped Lead enforces Depth=1, single-channel boundary, quota, grantVersion, and immediate revoke', async t => {
  const f = await fixture(t);
  await board.createChannel(f.swarmId, { name: 'stream-be', sessionId: 'conv-a', env: f.env });
  await board.createChannel(f.swarmId, { name: 'stream-fe', sessionId: 'conv-a', env: f.env });
  await board.addMember(f.swarmId, { name: 'lead-be', brief: 'Lead backend', channel: 'stream-be', sessionId: 'conv-a', env: f.env });
  await board.addMember(f.swarmId, { name: 'fe-dev', brief: 'Frontend task', channel: 'stream-fe', sessionId: 'conv-a', env: f.env });

  // Cannot grant on main or by non-coordinator
  await assert.rejects(() => board.grantLead(f.swarmId, { memberName: 'lead-be', channel: 'main', env: f.env }), /non-main/);
  await assert.rejects(() => board.grantLead(f.swarmId, { memberName: 'lead-be', channel: 'stream-be', actor: 'fe-dev', env: f.env }), err => err.statusCode === 403);

  const granted = await board.grantLead(f.swarmId, { memberName: 'lead-be', channel: 'stream-be', sessionId: 'conv-a', maxSubworkers: 1, requestId: 'g-1', env: f.env });
  assert.equal(granted.grant.grantVersion, 1);
  assert.equal(granted.grant.active, true);

  // Lead dispatches 1 subworker inside its channel
  const sub = await board.addMember(f.swarmId, {
    name: 'sub-1', brief: 'Implement endpoint', channel: 'stream-be', sessionId: 'conv-a',
    parentLead: 'lead-be', grantVersion: 1, env: f.env,
  });
  assert.equal(sub.member.parentLead, 'lead-be');

  // Quota (maxSubworkers=1) blocks 2nd active subworker
  await assert.rejects(
    () => board.addMember(f.swarmId, { name: 'sub-2', brief: 'Extra', channel: 'stream-be', sessionId: 'conv-a', parentLead: 'lead-be', grantVersion: 1, env: f.env }),
    err => err.statusCode === 409 && /quota/.test(err.message),
  );

  // Depth=1: subworker cannot be granted Lead
  await assert.rejects(
    () => board.grantLead(f.swarmId, { memberName: 'sub-1', channel: 'stream-be', env: f.env }),
    err => err.statusCode === 403 && /Depth=1/.test(err.message),
  );

  // Lead can accept its channel subworker, CANNOT accept worker in another channel
  await board.updateTaskState(f.swarmId, { name: 'sub-1', taskState: 'done', actor: 'lead-be', grantVersion: 1, env: f.env });
  assert.equal(f.state().members['sub-1'].taskState, 'done');
  await assert.rejects(
    () => board.updateTaskState(f.swarmId, { name: 'fe-dev', taskState: 'done', actor: 'lead-be', grantVersion: 1, env: f.env }),
    err => err.statusCode === 403,
  );

  // Revoke immediately blocks subsequent actions and returns subworkers list
  const revoked = await board.revokeLead(f.swarmId, { memberName: 'lead-be', sessionId: 'conv-a', env: f.env });
  assert.equal(revoked.grant.active, false);
  assert.deepEqual(revoked.subworkers, ['sub-1']);
  await assert.rejects(
    () => board.addMember(f.swarmId, { name: 'sub-3', brief: 'Late', channel: 'stream-be', sessionId: 'conv-a', parentLead: 'lead-be', grantVersion: 1, env: f.env }),
    err => err.statusCode === 403,
  );
});

test('Peer session lanes isolate messages/mutations, leave other lanes alive on single-lane close, and serialize repo integration lock', async t => {
  const f = await fixture(t);
  await board.attachSessionLane(f.swarmId, { conversationId: 'conv-b', label: 'Session B', env: f.env });
  assert.equal(board.resolveSwarmId({ conversationId: 'conv-a', env: f.env }), f.swarmId);
  assert.equal(board.resolveSwarmId({ conversationId: 'conv-b', env: f.env }), f.swarmId);

  await board.addMember(f.swarmId, { name: 'wa', brief: 'Lane A job', sessionId: 'conv-a', env: f.env });
  await board.addMember(f.swarmId, { name: 'wb', brief: 'Lane B job', sessionId: 'conv-b', env: f.env });

  const msgA = await board.postMessage(f.swarmId, { sender: 'wa', text: '[checkpoint] lane A', env: f.env });
  const msgB = await board.postMessage(f.swarmId, { sender: 'wb', text: '[checkpoint] lane B', env: f.env });
  assert.equal(msgA.sessionId, 'conv-a');
  assert.equal(msgB.sessionId, 'conv-b');

  // Cross-session mutation & kill blocked with 403
  await assert.rejects(
    () => board.updateTaskState(f.swarmId, { name: 'wa', taskState: 'cancelled', callerSessionId: 'conv-b', env: f.env }),
    err => err.statusCode === 403,
  );
  await assert.rejects(
    () => board.killMember(f.swarmId, { name: 'wa', callerSessionId: 'conv-b', env: f.env }),
    err => err.statusCode === 403,
  );

  // Closing conv-a releases ONLY wa, keeps conv-b & wb active and swarm open!
  const closeA = await board.closeSessionLane(f.swarmId, { sessionId: 'conv-a', env: f.env });
  assert.equal(closeA.closedProject, false);
  assert.deepEqual(closeA.remainingActiveLanes, ['conv-b']);
  assert.equal(f.state().closed, false);
  assert.equal(f.state().members.wa.leaseReleased, true);
  assert.equal(f.state().members.wb.sessionOwner, 'conv-b');
  assert.equal(f.state().members.wb.leaseReleased, false);

  // Closing last active lane conv-b turns off the lights (closes project swarm)
  const closeB = await board.closeSessionLane(f.swarmId, { sessionId: 'conv-b', env: f.env });
  assert.equal(closeB.closedProject, true);
  assert.equal(f.state().closed, true);

  // Repo integration lock serializes concurrent merges
  const order = [];
  await Promise.all([
    board.withRepoIntegrationLock(f.repo, { env: f.env }, async () => {
      order.push('a-start');
      await new Promise(r => setTimeout(r, 40));
      order.push('a-end');
    }),
    board.withRepoIntegrationLock(f.repo, { env: f.env }, async () => {
      order.push('b-start');
      order.push('b-end');
    }),
  ]);
  assert.ok(
    (order[0] === 'a-start' && order[1] === 'a-end' && order[2] === 'b-start')
    || (order[0] === 'b-start' && order[1] === 'b-end' && order[2] === 'a-start'),
  );
});
