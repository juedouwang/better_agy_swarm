import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as board from '../src/l1-board/board.mjs';
import { getSwarmDir } from '../src/l0-foundation/paths.mjs';
import { writeJsonAtomic, readJsonl } from '../src/l0-foundation/fs-atomic.mjs';
import { probePid, stopWorkerProcess, isWorkerProcessAlive, classifyFailureForCircuit, advanceCircuitBreaker, runWorkerLoop, readWorkerSummary, wakeMentionedWorkers } from '../src/l2-providers/runner.mjs';

async function fixture(t) {
  const temp = mkdtempSync(path.join(tmpdir(), 'bswarm-v07-runner-'));
  const repo = path.join(temp, 'repo');
  const bin = path.join(temp, 'bin');
  mkdirSync(repo); mkdirSync(bin);
  const env = { ...process.env, HOME: temp, USERPROFILE: temp, APPDATA: path.join(temp, 'appdata'), XDG_CONFIG_HOME: path.join(temp, 'config'), PLUGIN_DATA: path.join(temp, 'plugin'), BSWARM_DATA_DIR: path.join(temp, 'data'), PATH: bin, CAPTURE: path.join(temp, 'capture.jsonl'), BSWARM_AUTO_RESUME_ON_TIMEOUT: '0', BSWARM_TRANSLATOR_ENABLED: '0' };
  for (const key of ['BSWARM_SWARM_ID', 'BSWARM_AGENT', 'BSWARM_WORKER', 'BSWARM_TURN_ID', 'ANTIGRAVITY_CONVERSATION_ID']) delete env[key];
  const id = 'v07-runner';
  await board.createSwarm({ swarmId: id, repoRoot: repo, env });
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 }));
  return { temp, repo, bin, env, id, dir: getSwarmDir(id, env) };
}
const member = f => board.getSwarmState(f.id, { env: f.env }).members.dev;
async function add(f, patch = {}) {
  const { mode, managed, ...updates } = patch;
  await board.addMember(f.id, { name: 'dev', engine: 'claude', brief: 'Implement assigned work', workspace: f.repo, env: f.env, ...(mode ? { mode } : {}), ...(managed !== undefined ? { managed } : {}) });
  patch = updates;
  if (Object.keys(patch).length) await board.updateMember(f.id, { name: 'dev', patch, env: f.env });
}
function owner(f, pid = 456789) {
  const lock = path.join(f.dir, 'locks', 'dev.lock');
  writeJsonAtomic(path.join(lock, 'owner.json'), { pid, token: 'original-owner' });
  return lock;
}
function installMock(f) {
  const script = "const fs = require('node:fs');\nconst args = process.argv.slice(2);\nconst prompt = fs.readFileSync(0, 'utf8');\nfs.appendFileSync(process.env.CAPTURE, JSON.stringify({args, prompt}) + '\\n');\nconst emit = value => console.log(JSON.stringify(value));\nif (process.env.FAIL_FORK === '1' && args.includes('--fork-session')) {\n  console.error('native fork unavailable'); process.exitCode = 1;\n} else if (process.env.MOCK_FAILURE) {\n  emit({ type: 'result', is_error: true, result: process.env.MOCK_FAILURE }); process.exitCode = 1;\n} else {\n  emit({ type: 'system', subtype: 'init', session_id: 'child-session' });\n  emit({ type: 'result', result: 'Completed assigned work', is_error: false });\n}\n";
  if (process.platform === 'win32') {
    writeFileSync(path.join(f.bin, 'claude.cjs'), script);
    writeFileSync(path.join(f.bin, 'claude.cmd'), '@echo off\r\n"' + process.execPath + '" "%~dp0claude.cjs" %*\r\n');
  } else writeFileSync(path.join(f.bin, 'claude'), '#!' + process.execPath + '\n' + script, { mode: 0o755 });
}

test('probePid distinguishes exited, live and unverifiable without treating EPERM as death', () => {
  assert.equal(probePid(null), 'exited');
  for (const pid of [0, -1, NaN, '123', 1.5]) assert.equal(probePid(pid), 'exited');
  assert.equal(probePid(123, { killFn: (pid, signal) => { assert.equal(pid, 123); assert.equal(signal, 0); } }), 'live');
  for (const [code, expected] of [['ESRCH', 'exited'], ['EPERM', 'unverifiable'], ['EIO', 'unverifiable']]) {
    assert.equal(probePid(123, { killFn: () => { throw Object.assign(new Error(code), { code }); } }), expected);
  }
});

test('unverifiable stop preserves ownership lock, PID and inherit write lock', async t => {
  const f = await fixture(t);
  await add(f, { mode: 'inherit', pid: 456789, activeTurnId: 'turn' });
  const lock = owner(f);
  const result = await stopWorkerProcess({ swarmId: f.id, memberName: 'dev', env: f.env,
    probeFn: pid => pid ? 'unverifiable' : 'exited', terminateFn: () => assert.fail('cannot safely terminate an unverifiable PID') });
  assert.deepEqual(result, { stopped: false, liveness: 'unverifiable', fenced: true });
  assert.equal(existsSync(lock), true);
  assert.equal(member(f).pid, 456789);
  assert.equal(member(f).fenced, true);
  assert.equal(member(f).stopReason, 'unverifiable_process');
  assert.equal(board.getSwarmState(f.id, { env: f.env }).inheritWriteLock.lockedByMember, 'dev');
});

test('unverifiable managed workspace is quarantined on disk and in member history', async t => {
  const f = await fixture(t);
  execFileSync('git', ['init', f.repo], { stdio: 'ignore', windowsHide: true });
  writeJsonAtomic(path.join(f.repo, '.git', 'bswarm-workspace.json'), { memberName: 'dev', managed: true });
  await add(f, { managed: true, mode: 'share', pid: 456789 });
  const lock = owner(f);
  const result = await stopWorkerProcess({ swarmId: f.id, memberName: 'dev', env: f.env, probeFn: pid => pid ? 'unverifiable' : 'exited' });
  assert.equal(result.stopped, false);
  assert.equal(existsSync(lock), true);
  assert.equal(member(f).quarantined, true);
  assert.deepEqual(member(f).quarantinedWorkspaces, [f.repo]);
  const marker = JSON.parse(readFileSync(path.join(f.repo, '.git', 'bswarm-workspace.json'), 'utf8'));
  assert.equal(marker.quarantineReason, 'unverifiable_process');
});

test('stop requires runner and child to exit, escalates live processes and retains live-child lock', async t => {
  const f = await fixture(t);
  await add(f, { pid: 456789 });
  const lock = owner(f);
  writeJsonAtomic(path.join(lock, 'child.json'), { pid: 456790 });
  const signals = [];
  const killed = new Set();
  const probeFn = pid => !pid || killed.has(pid) ? 'exited' : 'live';
  const terminateFn = (pid, signal) => { signals.push([pid, signal]); if (signal === 'SIGKILL') killed.add(pid); };
  assert.deepEqual(await stopWorkerProcess({ swarmId: f.id, memberName: 'dev', env: f.env, probeFn, terminateFn }), { stopped: true, liveness: 'exited', fenced: false });
  assert.deepEqual(signals, [[456789, 'SIGTERM'], [456789, 'SIGKILL'], [456790, 'SIGTERM'], [456790, 'SIGKILL']]);
  assert.equal(existsSync(lock), false);
  assert.equal(member(f).pid, null);
  owner(f);
  writeJsonAtomic(path.join(lock, 'child.json'), { pid: 456790 });
  assert.deepEqual(await stopWorkerProcess({ swarmId: f.id, memberName: 'dev', env: f.env, probeFn: pid => pid === 456790 ? 'unverifiable' : 'exited' }), { stopped: false, liveness: 'unverifiable', fenced: true });
  assert.equal(existsSync(lock), true);
});

test('isWorkerProcessAlive preserves boolean compatibility and exposes liveness', async t => {
  const f = await fixture(t);
  await add(f);
  assert.equal(isWorkerProcessAlive(f.id, 'dev', member(f), { env: f.env }).liveness, 'exited');
  owner(f, process.pid);
  const result = isWorkerProcessAlive(f.id, 'dev', member(f), { env: f.env });
  assert.equal(result.alive, true);
  assert.equal(result.liveness, 'live');
});

test('circuit failure matrix keeps hard quota, permission, spawn, timeout, API and crash distinct', () => {
  for (const text of ['HTTP 401', 'HTTP 402', 'unauthorized', 'insufficient_quota', 'insufficient_balance', 'Subscription has ended']) {
    const c = classifyFailureForCircuit({ rawDetail: text, turnResult: { code: 1 } });
    assert.equal(c.immediate, true); assert.equal(c.stopReason, 'quota_exhausted'); assert.equal(c.failedStage, 'auth_quota');
  }
  for (const [input, stage] of [
    [{ state: { abortedLoop: true }, stopReason: 'aborted_loop' }, 'permission'],
    [{ state: { permissionDenied: true }, stopReason: 'permission_blocked' }, 'permission'],
    [{ rawDetail: 'spawn ENOENT' }, 'spawn'], [{ rawDetail: 'EACCES' }, 'spawn'], [{ state: { spawnFailed: true } }, 'spawn'],
    [{ turnResult: { timedOut: true } }, 'timeout'], [{ stopReason: 'timeout' }, 'timeout'],
    [{ rawDetail: 'HTTP 429' }, 'api_error'], [{ rawDetail: 'HTTP 503' }, 'api_error'], [{ rawDetail: 'stream disconnected' }, 'api_error'],
    [{ turnResult: { code: 1 } }, 'crash'], [{ turnResult: { exitSignal: 'SIGSEGV' } }, 'crash'], [{ state: { emptyReply: true } }, 'crash'],
  ]) assert.equal(classifyFailureForCircuit(input).failedStage, stage);
  assert.equal(classifyFailureForCircuit({ state: { abortedLoop: true }, stopReason: 'aborted_loop' }).stopReason, 'aborted_loop');
  assert.equal(classifyFailureForCircuit({ state: { permissionDenied: true } }).stopReason, 'permission_blocked');
  assert.equal(classifyFailureForCircuit({ rawDetail: 'HTTP 429' }).immediate, undefined);
});

test('circuit opens at three infra strikes and one auth strike, resets on business failure or task switch, expires after 30 minutes', () => {
  const failure = classifyFailureForCircuit({ rawDetail: 'HTTP 429', turnResult: { code: 1 } });
  let m = { currentTaskId: 'task-1' };
  for (let i = 1; i <= 3; i++) {
    const patch = advanceCircuitBreaker(m, failure, { now: i * 1000 });
    assert.equal(patch.infraFailStreak, i);
    assert.equal(patch.stopReason, i === 3 ? 'circuit_open' : undefined);
    m = { ...m, ...patch };
  }
  assert.equal(m.failedStage, 'api_error');
  assert.equal(advanceCircuitBreaker(m, classifyFailureForCircuit({ rawDetail: '401 unauthorized' })).stopReason, 'quota_exhausted');
  const business = classifyFailureForCircuit({ turnResult: { code: 0 }, state: {}, turnPosts: [{ taskState: 'failed' }] });
  assert.equal(business.resetInfra, true); assert.equal(business.countsInfra, false);
  assert.equal(advanceCircuitBreaker(m, business, { now: 4000 }).infraFailStreak, 0);
  assert.equal(advanceCircuitBreaker(m, classifyFailureForCircuit({ turnResult: { code: 0 } }), { now: 4000 }).infraFailStreak, 0);
  assert.equal(advanceCircuitBreaker({ ...m, currentTaskId: 'task-2' }, failure, { now: 4000 }).infraFailStreak, 1);
  assert.equal(advanceCircuitBreaker(m, failure, { now: 1804001 }).infraFailStreak, 1);
  assert.equal(advanceCircuitBreaker(m, failure, { now: 4000, env: { BSWARM_CIRCUIT_WINDOW_MS: '500' } }).infraFailStreak, 1);
});

for (const mode of ['native', 'summary_fallback', 'summary']) {
  test('Fork executes ' + mode + ' using a mock CLI and persists resolution', async t => {
    const f = await fixture(t);
    installMock(f);
    if (mode === 'summary_fallback') f.env.FAIL_FORK = '1';
    const summaryFile = path.join(f.temp, 'source-summary.txt');
    writeFileSync(summaryFile, 'Source summary with verified findings');
    await add(f, { forkSource: { memberName: 'source', engine: mode === 'summary' ? 'codex' : 'claude', sessionId: 'parent-session', summaryFile } });
    await board.postMessage(f.id, { sender: 'coordinator', text: '@dev Continue assigned work', env: f.env });
    await runWorkerLoop({ swarmId: f.id, memberName: 'dev', env: f.env, turnTimeoutMs: 10000 });
    assert.equal(member(f).forkMode, mode);
    assert.equal(member(f).forkSource, null);
    assert.equal(member(f).sessionId, 'child-session');
    const calls = readJsonl(f.env.CAPTURE);
    assert.equal(calls.length, mode === 'summary_fallback' ? 2 : 1);
    if (mode !== 'summary') {
      assert.equal(calls[0].args.includes('--fork-session'), true);
      assert.match(calls[0].prompt, /You are dev/);
      assert.match(calls[0].prompt, /Do not impersonate source/);
    }
    if (mode !== 'native') {
      assert.equal(calls.at(-1).args.includes('--fork-session'), false);
      assert.match(calls.at(-1).prompt, /Source summary with verified findings/);
    }
    if (mode === 'summary_fallback') assert.equal(readJsonl(path.join(f.dir, 'logs', 'dev.jsonl')).some(entry => entry.event === 'fork_summary_fallback'), true);
  });
}

test('runWorkerLoop persists API strikes, circuit stage and immediate auth stop', async t => {
  const f = await fixture(t);
  installMock(f); await add(f);
  f.env.MOCK_FAILURE = 'HTTP 429 rate limit';
  for (let i = 1; i <= 3; i++) {
    await board.postMessage(f.id, { sender: 'coordinator', text: '@dev Retry ' + i, env: f.env });
    await runWorkerLoop({ swarmId: f.id, memberName: 'dev', env: f.env, turnTimeoutMs: 10000 });
    assert.equal(member(f).infraFailStreak, i);
    assert.equal(member(f).stopReason, i === 3 ? 'circuit_open' : 'quota_exhausted');
    assert.equal(readWorkerSummary(f.id, 'dev', { env: f.env }).failedStage, 'api_error');
  }
  f.env.MOCK_FAILURE = 'HTTP 401 unauthorized';
  await board.postMessage(f.id, { sender: 'coordinator', text: '@dev Check auth', env: f.env });
  await runWorkerLoop({ swarmId: f.id, memberName: 'dev', env: f.env, turnTimeoutMs: 10000 });
  assert.equal(member(f).stopReason, 'quota_exhausted');
  assert.equal(member(f).failedStage, 'auth_quota');
});

test('wakeMentionedWorkers blocks peer ping-pong and allows coordinator and active huddle', async t => {
  const f = await fixture(t); await add(f);
  owner(f, process.pid); // Existing owner prevents process creation while retaining observable wake requests.
  const queue = path.join(f.dir, 'wakeups', 'dev');
  const count = () => existsSync(queue) ? readdirSync(queue).length : 0;
  const wake = message => wakeMentionedWorkers(f.id, [{ sender: 'peer', text: '@dev please inspect', recipients: ['dev'], ...message }], f.env);
  await board.updateMember(f.id, { name: 'dev', patch: { taskState: 'active' }, env: f.env });
  for (const message of [{ text: '[checkpoint] @dev progress' }, { done: true }, { taskState: 'review' }]) { wake(message); assert.equal(count(), 0); }
  for (const taskState of ['review', 'done']) {
    await board.updateMember(f.id, { name: 'dev', patch: { taskState }, env: f.env });
    wake({}); assert.equal(count(), 0);
  }
  wake({ sender: 'coordinator', done: true }); assert.equal(count(), 1);
  await board.updateMember(f.id, { name: 'dev', patch: { taskState: 'queued' }, env: f.env });
  wake({ done: true }); assert.equal(count(), 2);
  await board.updateMember(f.id, { name: 'dev', patch: { taskState: 'review' }, env: f.env });
  const stateFile = path.join(f.dir, 'members.json');
  const state = JSON.parse(readFileSync(stateFile, 'utf8'));
  state.channels.discuss = { name: 'discuss', kind: 'huddle', archived: false, roundCount: 0, maxRounds: 3 };
  state.members.dev.activeChannel = 'discuss';
  writeJsonAtomic(stateFile, state);
  wake({ channel: 'discuss', done: true }); assert.equal(count(), 3);
  wake({ channel: 'discuss', text: '[checkpoint] @dev progress' }); assert.equal(count(), 3);
  wake({ sender: 'coordinator', taskUpdates: { dev: 'done' } }); assert.equal(count(), 3);
  await board.updateMember(f.id, { name: 'dev', patch: { taskState: 'cancelled' }, env: f.env });
  wake({ sender: 'coordinator' }); assert.equal(count(), 3);
});
