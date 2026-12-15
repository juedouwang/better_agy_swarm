import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { getSwarmDir } from '../src/l0-foundation/paths.mjs';
import { writeJsonAtomic } from '../src/l0-foundation/fs-atomic.mjs';
import * as board from '../src/l1-board/board.mjs';
import { provisionWorkspace } from '../src/l1-board/worktree.mjs';
import {
  buildTurnPrompt, withConcurrencySlot, dispatchDagEvents,
  clearMemberRunnerSessionState, closeSessionLaneAndCleanup,
} from '../src/l2-providers/runner.mjs';

async function fixture(t, swarmId = 's2-runner') {
  const root = mkdtempSync(path.join(tmpdir(), 'bswarm-v07-s2run-'));
  const repo = path.join(root, 'repo');
  mkdirSync(repo);
  const env = { ...process.env, HOME: root, USERPROFILE: root, BSWARM_DATA_DIR: path.join(root, 'data') };
  const git = (...args) => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'init');
  await board.createSwarm({ swarmId, title: 'Stage 2 Runner', repoRoot: repo, conversationId: 'conv-a', persistent: true, env });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = getSwarmDir(swarmId, env);
  return { root, repo, env, swarmId, dir };
}

test('Scoped Lead prompt boundary yields the turn after dispatch', () => {
  const member = { name: 'lead', workspace: '.', brief: 'coordinate' };
  const plain = buildTurnPrompt({ swarmId: 's', member, unreadMessages: [], isFirstTurn: false });
  assert.doesNotMatch(plain, /Scoped Lead Boundary/);
  const scoped = buildTurnPrompt({ swarmId: 's', member, unreadMessages: [], isFirstTurn: false, leadGrant: { channel: 'build', grantVersion: 3, maxSubworkers: 2 } });
  assert.match(scoped, /Scoped Lead Boundary/);
  assert.match(scoped, /#build/);
  assert.match(scoped, /END YOUR TURN IMMEDIATELY/);
});

test('per-session concurrency quota serializes matching sessions and permits distinct sessions', async t => {
  const root = mkdtempSync(path.join(tmpdir(), 'bswarm-v07-quota-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, BSWARM_DATA_DIR: root, BSWARM_MAX_CONCURRENT_WORKERS: '4', BSWARM_MAX_CONCURRENT_PER_SESSION: '1' };
  let activeA = 0, peakA = 0, activeTotal = 0, peakTotal = 0;
  const hold = sessionId => withConcurrencySlot(env, null, async () => {
    activeTotal++; peakTotal = Math.max(peakTotal, activeTotal);
    if (sessionId === 'A') { activeA++; peakA = Math.max(peakA, activeA); }
    await new Promise(r => setTimeout(r, 90));
    if (sessionId === 'A') activeA--;
    activeTotal--;
  }, { sessionId });
  await Promise.all([hold('A'), hold('A'), hold('B')]);
  assert.equal(peakA, 1, 'Same session A must serialize at per-session cap 1');
  assert.equal(peakTotal, 2, 'Session A and Session B must run in parallel');
});

test('dispatchDagEvents queues wakeups for auto_dispatched external workers and clearMemberRunnerSessionState wipes files', async t => {
  const f = await fixture(t);
  await board.addMember(f.swarmId, { name: 'ext-down', engine: 'codex', brief: 'Downstream', sessionId: 'conv-a', env: f.env });
  // Hold lock with current PID so triggerWorkerWakeup queues without spawning child process
  const lockDir = path.join(f.dir, 'locks', 'ext-down.lock');
  mkdirSync(lockDir, { recursive: true });
  writeJsonAtomic(path.join(lockDir, 'owner.json'), { pid: process.pid, token: 'test', acquiredAt: Date.now() });

  const res = dispatchDagEvents(f.swarmId, [{ type: 'auto_dispatched', assignee: 'ext-down', taskId: 't1' }], { env: f.env });
  assert.deepEqual(res.triggered, ['ext-down']);
  const qDir = path.join(f.dir, 'wakeups', 'ext-down');
  assert.equal(readdirSync(qDir).length, 1);

  const summary = path.join(f.dir, 'logs', 'ext-down.summary.json');
  const direct = path.join(f.dir, 'logs', 'ext-down.direct.jsonl');
  mkdirSync(path.dirname(summary), { recursive: true });
  writeFileSync(summary, '{"sessionId":"old"}');
  writeFileSync(direct, '{"request":"old"}\n');

  clearMemberRunnerSessionState(f.swarmId, 'ext-down', { env: f.env });
  assert.equal(existsSync(summary), false);
  assert.equal(existsSync(direct), false);
  assert.equal(existsSync(qDir) ? readdirSync(qDir).length : 0, 0);
});

test('closeSessionLaneAndCleanup isolates lanes, preserves dirty worktrees, cleans clean ones, and closes on last lane', async t => {
  const f = await fixture(t);
  await board.attachSessionLane(f.swarmId, { conversationId: 'conv-b', env: f.env });
  const wsClean = provisionWorkspace({ mode: 'share', repoRoot: f.repo, swarmId: f.swarmId, memberName: 'wa-clean', leaseVersion: 1, env: f.env });
  const wsDirty = provisionWorkspace({ mode: 'share', repoRoot: f.repo, swarmId: f.swarmId, memberName: 'wa-dirty', leaseVersion: 1, env: f.env });
  const wsB = provisionWorkspace({ mode: 'share', repoRoot: f.repo, swarmId: f.swarmId, memberName: 'wb-keep', leaseVersion: 1, env: f.env });
  writeFileSync(path.join(wsDirty.workspace, 'dirty.txt'), 'uncommitted');

  await board.addMember(f.swarmId, { name: 'wa-clean', engine: 'antigravity', brief: 'Clean', sessionId: 'conv-a', ...wsClean, env: f.env });
  await board.addMember(f.swarmId, { name: 'wa-dirty', engine: 'antigravity', brief: 'Dirty', sessionId: 'conv-a', ...wsDirty, env: f.env });
  await board.addMember(f.swarmId, { name: 'wb-keep', engine: 'antigravity', brief: 'Lane B', sessionId: 'conv-b', ...wsB, env: f.env });

  const resA = await closeSessionLaneAndCleanup(f.swarmId, { sessionId: 'conv-a', env: f.env });
  assert.equal(resA.closedProject, false);
  assert.deepEqual(resA.remainingActiveLanes, ['conv-b']);
  assert.ok(resA.cleanup.cleanedWorktrees.includes('wa-clean'));
  assert.ok(resA.cleanup.preservedWorktrees.includes('wa-dirty'));
  assert.equal(existsSync(wsClean.workspace), false);
  assert.equal(existsSync(wsDirty.workspace), true);
  assert.equal(existsSync(wsB.workspace), true);
  assert.equal(board.getSwarmState(f.swarmId, { env: f.env }).closed, false);

  const resB = await closeSessionLaneAndCleanup(f.swarmId, { sessionId: 'conv-b', env: f.env });
  assert.equal(resB.closedProject, true);
  assert.equal(existsSync(wsB.workspace), false);
  assert.equal(board.getSwarmState(f.swarmId, { env: f.env }).closed, true);
});
