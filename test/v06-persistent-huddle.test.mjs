import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { getRepoIndexPath, normalizeRepoKey, getSwarmDir, isSafeId, deriveProjectSwarmId, deriveProjectSwarmName } from '../src/l0-foundation/paths.mjs';
import { prepareSpawn, resolveNodeExecutable } from '../src/l0-foundation/process-exec.mjs';
import { CALLSIGN_POOL, pickCallsign } from '../src/l0-foundation/board-routing.mjs';
import * as board from '../src/l1-board/board.mjs';
import { getHeadCommit } from '../src/l1-board/worktree.mjs';
import { buildTurnPrompt, wakeMentionedWorkers, stopWorkerProcess } from '../src/l2-providers/runner.mjs';
import { createMcpHandler } from '../src/l3-surfaces/mcp-server.mjs';
import { createBoardApiHandler, createWakeWatcher } from '../sidecars/board/main.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function makeFixture(t) {
  mkdirSync(path.join(root, '.bswarm-tmp'), { recursive: true });
  const temp = mkdtempSync(path.join(root, '.bswarm-tmp/v06-test-'));
  const home = path.join(temp, 'home');
  const repo = path.join(temp, 'repo');
  const bin = path.join(temp, 'bin');
  const wakeLog = path.join(temp, 'wake-log.jsonl');
  const codexLog = path.join(temp, 'codex-invocations.jsonl');
  mkdirSync(home);
  mkdirSync(repo);
  mkdirSync(bin);

  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'appdata'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    BSWARM_DATA_DIR: path.join(temp, 'data'),
    PLUGIN_DATA: '',
    ANTIGRAVITY_CONVERSATION_ID: '',
    BSWARM_SWARM_ID: '',
    BSWARM_WORKER: '',
    BSWARM_AGENT: '',
    WAKE_LOG_FILE: wakeLog,
    CODEX_LOG_FILE: codexLog,
    PATH: bin + path.delimiter + process.env.PATH,
  };

  const git = (args, cwd = repo) => execFileSync('git', ['-C', cwd, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  }).trim();

  git(['init']);
  git(['config', 'user.name', 'Tester']);
  git(['config', 'user.email', 'tester@localhost']);
  writeFileSync(path.join(repo, 'app.txt'), 'v1\n');
  git(['add', '.']);
  git(['commit', '-m', 'init v1']);

  const installStub = (name, js) => {
    const file = path.join(bin, `${name}.cjs`);
    writeFileSync(file, js);
    if (process.platform === 'win32') {
      const cmdPath = path.join(bin, `${name}.cmd`);
      writeFileSync(cmdPath, `@echo off\r\n"${process.execPath}" "${file}" %*\r\n`);
      return cmdPath;
    }
    const shPath = path.join(bin, name);
    writeFileSync(shPath, `#!/bin/sh\nexec "${process.execPath}" "${file}" "$@"\n`, { mode: 0o755 });
    return shPath;
  };

  const agentApiBin = installStub('fake-agent-api', [
    "const fs = require('node:fs');",
    "const file = process.env.WAKE_LOG_FILE;",
    "if (file) fs.appendFileSync(file, JSON.stringify({ argv: process.argv.slice(2) }) + '\\n');",
  ].join('\n'));

  installStub('codex', [
    "const fs = require('node:fs');",
    "const input = fs.readFileSync(0, 'utf8');",
    "if (process.env.CODEX_LOG_FILE) fs.appendFileSync(process.env.CODEX_LOG_FILE, JSON.stringify({ argv: process.argv.slice(2), promptLen: input.length }) + '\\n');",
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-v06-1' }));",
    "console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '[checkpoint] ack' } }));",
    "console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } }));",
  ].join('\n'));

  const mcp = createMcpHandler({ env });
  const api = createBoardApiHandler({ env });

  const callRaw = async (name, args) => {
    const res = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return res.result;
  };
  const callOk = async (name, args) => {
    const res = await callRaw(name, args);
    assert.equal(res.isError, undefined, JSON.stringify(res));
    return res.structuredContent;
  };

  t.after(async () => {
    for (const swarm of board.listSwarms({ env })) {
      for (const name of Object.keys(swarm.members || {})) {
        if (name !== 'coordinator') {
          await stopWorkerProcess({ swarmId: swarm.swarmId, memberName: name, env }).catch(() => {});
        }
      }
    }
    rmSync(temp, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 });
  });

  return { temp, repo, env, git, wakeLog, codexLog, agentApiBin, api, mcp, callRaw, callOk };
}

function readJsonl(file) {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
}

async function eventually(check, label, maxAttempts = 120) {
  for (let i = 0; i < maxAttempts; i++) {
    const val = check();
    if (val) return val;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

function countGitWorktrees(git, repo) {
  return git(['worktree', 'list', '--porcelain'], repo)
    .split(/\r?\n/)
    .filter(line => line.startsWith('worktree '))
    .length;
}

test('persistent repo swarm: repo-index registration, English callsigns, idle handover, and reopen', async t => {
  const f = makeFixture(t);

  const initA = await f.callOk('bswarm', {
    action: 'init',
    persistent: true,
    title: 'Repo Persistent Hive',
    repo_root: f.repo,
    conversation_id: 'conv-session-a',
  });
  const swarmId = initA.swarm_id;
  assert.ok(swarmId);

  const indexPath = getRepoIndexPath(f.env);
  assert.equal(existsSync(indexPath), true);
  const repoIndex = JSON.parse(readFileSync(indexPath, 'utf8'));
  assert.equal(repoIndex[normalizeRepoKey(f.repo)], swarmId);

  const state0 = board.getSwarmState(swarmId, { env: f.env });
  assert.equal(state0.persistent, true);
  assert.equal(state0.members.coordinator.callsign, 'Queen');
  assert.equal(board.findPersistentSwarmByRepo(f.repo, { env: f.env })?.swarmId, swarmId);

  // Add workers -> automatic unique Codex callsigns + explicit override
  await f.callOk('bswarm', {
    action: 'add',
    swarm_id: swarmId,
    name: 'dev-alpha',
    engine: 'antigravity',
    brief: 'Build module A',
    conversation_id: 'conv-session-a',
  });
  await f.callOk('bswarm', {
    action: 'add',
    swarm_id: swarmId,
    name: 'dev-beta',
    engine: 'antigravity',
    brief: 'Build module B',
    callsign: 'Athena',
    conversation_id: 'conv-session-a',
  });

  const stateAfterAdd = board.getSwarmState(swarmId, { env: f.env });
  assert.equal(stateAfterAdd.members['dev-alpha'].callsign, pickCallsign([], { seed: swarmId }));
  assert.ok(CALLSIGN_POOL.includes(stateAfterAdd.members['dev-alpha'].callsign));
  assert.equal(stateAfterAdd.members['dev-beta'].callsign, 'Athena');

  // Accept both workers as done -> persistent swarm transitions them into 0-token idle standby pool
  await f.callOk('bswarm', {
    action: 'task',
    swarm_id: swarmId,
    names: ['dev-alpha', 'dev-beta'],
    task_state: 'done',
    conversation_id: 'conv-session-a',
  });
  await board.updateMember(swarmId, { name: 'dev-alpha', patch: { status: 'waiting' }, env: f.env });
  await board.updateMember(swarmId, { name: 'dev-beta', patch: { status: 'waiting' }, env: f.env });

  const idleState = board.getSwarmState(swarmId, { env: f.env });
  assert.equal(idleState.members['dev-alpha'].activeChannel, null);
  assert.equal(idleState.members['dev-beta'].activeChannel, null);
  assert.equal(board.isMainQueenBusy(idleState, { excludeConversationId: 'conv-session-b' }), false);

  // Session B attaches to persistent swarm -> v0.7 peer lane (no implicit hijacking); explicit takeover still hands over
  const attached = await f.callOk('bswarm', {
    action: 'init',
    repo_root: f.repo,
    conversation_id: 'conv-session-b',
  });
  assert.equal(attached.mode, 'lane_attached');
  assert.equal(attached.created, false);
  assert.equal(attached.swarm_id, swarmId);
  assert.equal(attached.persistent, true);
  assert.deepEqual([...attached.idle_members].sort(), ['dev-alpha', 'dev-beta']);
  assert.equal(board.getSwarmState(swarmId, { env: f.env }).conversationId, 'conv-session-a');

  const handover = await f.callOk('bswarm', {
    action: 'init',
    repo_root: f.repo,
    takeover: true,
    conversation_id: 'conv-session-b',
  });
  assert.equal(handover.mode, 'handover');

  const afterHandover = board.getSwarmState(swarmId, { env: f.env });
  assert.equal(afterHandover.conversationId, 'conv-session-b');
  assert.equal(afterHandover.members.coordinator.conversationId, 'conv-session-b');

  // Close project & reopen persistent swarm -> restores closed=false and repo-index entry
  await f.callOk('bswarm_admin', { action: 'close_project', swarm_id: swarmId, conversation_id: 'conv-session-b' });
  assert.equal(board.findPersistentSwarmByRepo(f.repo, { env: f.env }), null);
  await f.callOk('bswarm', { action: 'reopen', swarm_id: swarmId, conversation_id: 'conv-session-c' });
  const reopened = board.getSwarmState(swarmId, { env: f.env });
  assert.equal(reopened.closed, false);
  assert.equal(reopened.conversationId, 'conv-session-c');
  assert.equal(board.findPersistentSwarmByRepo(f.repo, { env: f.env })?.swarmId, swarmId);
});

test('busy main queen conflict attaches guest session without hijacking, runs readonly huddle with idle-first reuse + auto-expand, and concludes with decision card', async t => {
  const f = makeFixture(t);

  const initA = await f.callOk('bswarm', {
    action: 'init',
    persistent: true,
    title: 'Main Line Project',
    repo_root: f.repo,
    conversation_id: 'conv-a',
  });
  const swarmId = initA.swarm_id;

  // Add one actively working builder in #main and one idle builder
  await f.callOk('bswarm', {
    action: 'add',
    swarm_id: swarmId,
    name: 'main-busy',
    department: 'builder',
    engine: 'antigravity',
    capability: 'workspace',
    workspace: 'share',
    brief: 'Refactor core engine',
    conversation_id: 'conv-a',
  });
  await f.callOk('bswarm', {
    action: 'add',
    swarm_id: swarmId,
    name: 'idle-vet',
    department: 'builder',
    engine: 'antigravity',
    capability: 'workspace',
    workspace: 'inherit',
    brief: 'Previous completed task',
    conversation_id: 'conv-a',
  });
  await f.callOk('bswarm', { action: 'task', swarm_id: swarmId, name: 'main-busy', task_state: 'active', conversation_id: 'conv-a' });
  await board.updateMember(swarmId, { name: 'main-busy', patch: { status: 'working' }, env: f.env });
  await f.callOk('bswarm', { action: 'task', swarm_id: swarmId, name: 'idle-vet', task_state: 'done', conversation_id: 'conv-a' });
  await board.updateMember(swarmId, { name: 'idle-vet', patch: { status: 'waiting' }, env: f.env });

  // Session B calls init without takeover -> v0.7 peer lane; Session A keeps primary conversationId!
  const conflict = await f.callOk('bswarm', {
    action: 'init',
    repo_root: f.repo,
    title: 'Session B Side Investigation',
    conversation_id: 'conv-b',
  });
  assert.equal(conflict.mode, 'lane_attached');
  assert.equal(conflict.created, false);
  assert.equal(conflict.swarm_id, swarmId);
  assert.ok(conflict.active_lanes.includes('conv-a'));
  assert.ok(conflict.active_lanes.includes('conv-b'));
  assert.ok(conflict.idle_members.includes('idle-vet'));

  const stateConflict = board.getSwarmState(swarmId, { env: f.env });
  assert.equal(stateConflict.conversationId, 'conv-a', 'Session B must never hijack Session A queen');
  assert.ok(stateConflict.sessionLanes['conv-b']?.active);

  // Peer Session B cannot mutate Session A's busy worker
  const crossMutate = await f.callRaw('bswarm', { action: 'task', swarm_id: swarmId, name: 'main-busy', task_state: 'cancelled', conversation_id: 'conv-b' });
  assert.equal(crossMutate.isError, true);

  // Busy guard: trying to pull busy #main worker into huddle MUST fail
  const stealBusy = await f.callRaw('bswarm', {
    action: 'huddle_open',
    swarm_id: swarmId,
    channel: 'huddle-steal',
    topic: 'Should reject busy member',
    members: ['main-busy'],
    conversation_id: 'conv-b',
  });
  assert.equal(stealBusy.isError, true);

  // Guest Session B opens a 2-bee readonly huddle: draws idle-vet first, auto-expands 1 readonly bee, creates 0 new worktrees
  const wtBefore = countGitWorktrees(f.git, f.repo);
  const opened = await f.callOk('bswarm', {
    action: 'huddle_open',
    swarm_id: swarmId,
    channel: 'huddle-auth',
    topic: 'Audit auth token rotation',
    count: 2,
    max_rounds: 3,
    conversation_id: 'conv-b',
  });
  assert.equal(opened.ok, true);
  assert.equal(opened.channel, 'huddle-auth');
  assert.equal(opened.members.length, 2);
  assert.ok(opened.members.includes('idle-vet'), 'idle permanent employee must be drafted first');
  assert.equal(opened.members.includes('main-busy'), false, 'busy #main employee must never be drafted');
  assert.equal(countGitWorktrees(f.git, f.repo), wtBefore, 'huddle_open must not allocate git worktrees');

  const autoBeeName = opened.members.find(n => n !== 'idle-vet');
  const stateHuddle = board.getSwarmState(swarmId, { env: f.env });
  assert.equal(stateHuddle.members['idle-vet'].capability, 'readonly');
  assert.equal(stateHuddle.members['idle-vet'].savedCapability, 'workspace');
  assert.equal(stateHuddle.members['idle-vet'].activeChannel, 'huddle-auth');
  assert.equal(stateHuddle.members['idle-vet'].sessionOwner, 'conv-b');
  assert.equal(stateHuddle.members[autoBeeName].capability, 'readonly');
  assert.equal(stateHuddle.members[autoBeeName].managed, false);
  assert.equal(stateHuddle.members[autoBeeName].activeChannel, 'huddle-auth');
  assert.equal(stateHuddle.members['main-busy'].activeChannel, 'main');

  // Peer Session B posts to its own huddle and carries its sessionId on main posts
  const guestPostHuddle = await f.callOk('bswarm_board', {
    action: 'post',
    swarm_id: swarmId,
    channel: 'huddle-auth',
    text: '@idle-vet focus on refresh-token replay window',
    conversation_id: 'conv-b',
  });
  assert.equal(guestPostHuddle.channel, 'huddle-auth');
  const peerPostMain = await f.callOk('bswarm_board', {
    action: 'post',
    swarm_id: swarmId,
    channel: 'main',
    text: 'Peer session update',
    conversation_id: 'conv-b',
  });
  assert.equal(peerPostMain.sessionId, 'conv-b');

  // Sidecar snapshot exposes sessions + callsigns + sessionGroup while huddle is active
  const activeSnap = f.api.getSwarm({ conversationId: 'conv-b', omitRaw: '1' });
  assert.equal(activeSnap.activeSwarmId, swarmId);
  assert.equal(activeSnap.persistent, true);
  assert.equal(activeSnap.queenBusy, true);
  assert.ok(activeSnap.sessions.some(s => s.id === 'main'));
  assert.ok(activeSnap.sessions.some(s => s.id === 'huddle-auth'));
  assert.equal(activeSnap.members.find(m => m.name === 'idle-vet').sessionGroup, 'huddle-auth');
  assert.equal(activeSnap.members.find(m => m.name === 'main-busy').sessionGroup, 'main');

  // Conclude huddle -> archives channel, posts decision card to #main, restores capability & releases back to standby
  const concluded = await f.callOk('bswarm', {
    action: 'huddle_conclude',
    swarm_id: swarmId,
    channel: 'huddle-auth',
    summary: 'Adopt rotating refresh tokens with 15m expiry and reuse detection.',
    conversation_id: 'conv-b',
  });
  assert.equal(concluded.ok, true);
  assert.equal(concluded.decision.huddle, 'huddle-auth');
  assert.match(concluded.decision.summary, /rotating refresh tokens/);

  const stateConcluded = board.getSwarmState(swarmId, { env: f.env });
  assert.equal(stateConcluded.channels['huddle-auth'].archived, true);
  assert.equal(stateConcluded.decisions.length, 1);
  assert.equal(stateConcluded.members['idle-vet'].capability, 'workspace', 'original workspace capability must be restored');
  assert.equal(stateConcluded.members['idle-vet'].savedCapability, null);
  assert.equal(stateConcluded.members['idle-vet'].activeChannel, null);
  assert.equal(stateConcluded.members['idle-vet'].status, 'waiting');
  assert.equal(stateConcluded.members['idle-vet'].taskState, 'done');

  const mainMsgs = board.readMessages(swarmId, { all: true, channel: 'main', env: f.env });
  assert.ok(mainMsgs.some(m => m.text.includes('[decision] #huddle-auth') && m.text.includes('rotating refresh tokens')));
  assert.equal(mainMsgs.some(m => m.text.includes('refresh-token replay window')), false, 'raw huddle chatter must never leak to #main');

  // ETag invalidates and snapshot reflects concluded decision + idle standby
  const afterSnap = f.api.getSwarm({ conversationId: 'conv-a', etag: activeSnap.etag, omitRaw: '1' });
  assert.notEqual(afterSnap.unchanged, true);
  assert.equal(afterSnap.decisions.length, 1);
  assert.equal(afterSnap.members.find(m => m.name === 'idle-vet').sessionGroup, 'idle');
});

test('reuse_idle protects dirty builder worktree and cleanly refreshes clean builder worktree to latest HEAD', async t => {
  const f = makeFixture(t);

  const init = await f.callOk('bswarm', {
    action: 'init',
    persistent: true,
    title: 'Worktree Safety Hive',
    repo_root: f.repo,
    conversation_id: 'conv-wt',
  });
  const swarmId = init.swarm_id;

  // Create two share-worktree builders
  await f.callOk('bswarm', {
    action: 'add',
    swarm_id: swarmId,
    name: 'dirty-builder',
    department: 'builder',
    engine: 'antigravity',
    workspace: 'share',
    brief: 'Task 1',
    conversation_id: 'conv-wt',
  });
  await f.callOk('bswarm', {
    action: 'add',
    swarm_id: swarmId,
    name: 'clean-builder',
    department: 'builder',
    engine: 'antigravity',
    workspace: 'share',
    brief: 'Task 2',
    conversation_id: 'conv-wt',
  });

  // Mark both idle, but leave uncommitted edits in dirty-builder's worktree
  await f.callOk('bswarm', {
    action: 'task',
    swarm_id: swarmId,
    names: ['dirty-builder', 'clean-builder'],
    task_state: 'done',
    conversation_id: 'conv-wt',
  });
  await board.updateMember(swarmId, { name: 'dirty-builder', patch: { status: 'waiting' }, env: f.env });
  await board.updateMember(swarmId, { name: 'clean-builder', patch: { status: 'waiting' }, env: f.env });

  const beforeState = board.getSwarmState(swarmId, { env: f.env });
  const dirtyWt = beforeState.members['dirty-builder'].workspace;
  const cleanWt = beforeState.members['clean-builder'].workspace;
  const dirtyFile = path.join(dirtyWt, 'wip-unmerged.txt');
  writeFileSync(dirtyFile, 'DO NOT WIPE ME\n');

  // Advance main repo HEAD to v2
  writeFileSync(path.join(f.repo, 'app.txt'), 'v2\n');
  f.git(['add', '.']);
  f.git(['commit', '-m', 'advance to v2']);
  const newHead = getHeadCommit(f.repo);

  // Request reuse_idle -> MUST skip dirty-builder and reuse clean-builder refreshed to newHead
  const reused = await f.callOk('bswarm', {
    action: 'add',
    swarm_id: swarmId,
    name: 'fallback-name',
    department: 'builder',
    brief: 'Implement v2 endpoint',
    reuse_idle: true,
    conversation_id: 'conv-wt',
  });
  assert.equal(reused.reused, true);
  assert.equal(reused.members?.[0]?.name || reused.member?.name, 'clean-builder');

  // Verify dirty worktree was completely untouched!
  assert.equal(readFileSync(dirtyFile, 'utf8'), 'DO NOT WIPE ME\n');
  assert.notEqual(getHeadCommit(dirtyWt), newHead);

  // Verify clean worktree was refreshed to latest HEAD and taskEvent recorded
  assert.equal(getHeadCommit(cleanWt), newHead);
  assert.equal(readFileSync(path.join(cleanWt, 'app.txt'), 'utf8').trim(), 'v2');
  const events = board.readTaskEvents(swarmId, { env: f.env });
  assert.ok(events.some(ev => ev.member === 'clean-builder' && ev.reason === 'reuse_assign' && ev.to === 'active'));

  // Direct busy-guard check on assignMemberToTask
  await assert.rejects(
    () => board.assignMemberToTask(swarmId, { name: 'clean-builder', brief: 'Steal busy worker', env: f.env }),
    /busy/i,
  );
});

test('bounded huddle round cap stops peer auto-wakeup, injects readonly context boundary, and blocks cross-channel interruption', async t => {
  const f = makeFixture(t);

  const swarm = await board.createSwarm({
    swarmId: 'huddle-cap-test',
    title: 'Round Cap Hive',
    repoRoot: f.repo,
    conversationId: 'conv-cap-a',
    persistent: true,
    env: f.env,
  });
  const swarmId = swarm.swarmId;

  await board.addMembers(swarmId, [
    { name: 'peer-a', engine: 'codex', capability: 'workspace', mode: 'inherit', workspace: f.repo, brief: 'Done A' },
    { name: 'peer-b', engine: 'codex', capability: 'workspace', mode: 'inherit', workspace: f.repo, brief: 'Done B' },
    { name: 'main-dev', engine: 'codex', capability: 'workspace', mode: 'inherit', workspace: f.repo, brief: 'Busy main task' },
  ], { env: f.env });

  await board.updateTaskState(swarmId, { names: ['peer-a', 'peer-b'], taskState: 'done', env: f.env });
  await board.updateMember(swarmId, { name: 'peer-a', patch: { status: 'waiting' }, env: f.env });
  await board.updateMember(swarmId, { name: 'peer-b', patch: { status: 'waiting' }, env: f.env });
  await board.updateTaskState(swarmId, { name: 'main-dev', taskState: 'active', env: f.env });
  await board.updateMember(swarmId, { name: 'main-dev', patch: { status: 'working' }, env: f.env });

  await board.openHuddle(swarmId, {
    name: 'huddle-cap',
    topic: 'Evaluate cache invalidation',
    ownerConversationId: 'conv-cap-b',
    memberNames: ['peer-a', 'peer-b'],
    maxRounds: 2,
    env: f.env,
  });

  // Verify buildTurnPrompt injects Context Boundary + READONLY huddle rules
  const huddleMember = board.getSwarmState(swarmId, { env: f.env }).members['peer-a'];
  const prompt = buildTurnPrompt({
    swarmId,
    member: huddleMember,
    unreadMessages: [{ seq: 1, sender: 'coordinator', channel: 'huddle-cap', text: '@peer-a @peer-b start' }],
    isFirstTurn: false,
    hasWorkerMcp: false,
  });
  assert.match(prompt, /## Context Boundary/);
  assert.match(prompt, /Channel: #huddle-cap/);
  assert.match(prompt, /READONLY huddle mode/i);

  // Round 1: peer-a -> @peer-b (under cap)
  const r1 = await board.postMessage(swarmId, {
    sender: 'peer-a',
    channel: 'huddle-cap',
    text: '@peer-b @main-dev round 1 thoughts',
    env: f.env,
  });
  let st = board.getSwarmState(swarmId, { env: f.env });
  assert.equal(st.channels['huddle-cap'].roundCount, 1);
  assert.equal(st.channels['huddle-cap'].pausedByRoundCap, false);

  // Cross-channel busy guard: mentioning busy #main worker from #huddle-cap must NOT wake main-dev
  wakeMentionedWorkers(swarmId, [{ ...r1, recipients: ['main-dev'] }], f.env);
  await delay(60);
  const mainWakeFile = path.join(getSwarmDir(swarmId, f.env), 'logs', 'main-dev.wake');
  assert.equal(existsSync(mainWakeFile), false, 'must never wake busy #main worker from huddle mention');

  // Round 2: peer-b -> @peer-a hits maxRounds (2) -> pausedByRoundCap = true
  const r2 = await board.postMessage(swarmId, {
    sender: 'peer-b',
    channel: 'huddle-cap',
    text: '@peer-a round 2 counter-proposal',
    env: f.env,
  });
  st = board.getSwarmState(swarmId, { env: f.env });
  assert.equal(st.channels['huddle-cap'].roundCount, 2);
  assert.equal(st.channels['huddle-cap'].pausedByRoundCap, true);

  // Once pausedByRoundCap is true, wakeMentionedWorkers must NOT wake peers
  wakeMentionedWorkers(swarmId, [r2], f.env);
  await delay(80);
  const peerAWakeFile = path.join(getSwarmDir(swarmId, f.env), 'logs', 'peer-a.wake');
  assert.equal(existsSync(peerAWakeFile), false, 'capped huddle must stop waking peers to prevent infinite loop');
  assert.equal(readJsonl(f.codexLog).length, 0);
});

test('createWakeWatcher routes #main wakes to Session A and guest huddle wakes to Session B without cross-talk', async t => {
  const f = makeFixture(t);

  const swarm = await board.createSwarm({
    swarmId: 'wake-route-test',
    title: 'Per-Session Wake Hive',
    repoRoot: f.repo,
    conversationId: 'conv-session-a',
    persistent: true,
    env: f.env,
  });
  const swarmId = swarm.swarmId;

  await board.addMembers(swarmId, [
    { name: 'main-w', engine: 'antigravity', capability: 'workspace', mode: 'inherit', workspace: f.repo, brief: 'Main task' },
    { name: 'huddle-w', engine: 'antigravity', capability: 'readonly', mode: 'inherit', workspace: f.repo, brief: 'Standby' },
  ], { env: f.env });
  await board.updateTaskState(swarmId, { name: 'huddle-w', taskState: 'done', env: f.env });
  await board.updateMember(swarmId, { name: 'huddle-w', patch: { status: 'waiting' }, env: f.env });

  await board.openHuddle(swarmId, {
    name: 'huddle-b',
    topic: 'Debug Session B issue',
    ownerConversationId: 'conv-session-b',
    memberNames: ['huddle-w'],
    maxRounds: 2,
    env: f.env,
  });

  const wake = createWakeWatcher({ env: f.env, agentApiBin: f.agentApiBin, debounceMs: 20, pollMs: 5000 });
  t.after(() => wake.stop?.());

  // 1. Huddle update from huddle-w -> must wake ONLY conv-session-b
  await board.postMessage(swarmId, {
    sender: 'huddle-w',
    channel: 'huddle-b',
    text: 'Found root cause in session B parser',
    env: f.env,
  });
  wake.scan();

  const afterHuddle = await eventually(() => {
    const rows = readJsonl(f.wakeLog);
    return rows.length >= 1 ? rows : null;
  }, 'Session B huddle wake');
  assert.equal(afterHuddle.length, 1);
  assert.equal(afterHuddle[0].argv[0], 'send-message');
  assert.equal(afterHuddle[0].argv[1], 'conv-session-b');
  assert.match(afterHuddle[0].argv[2], /Found root cause in session B parser/);

  // 2. Main channel update from main-w -> must wake ONLY conv-session-a (with zero huddle-b leak)
  await board.postMessage(swarmId, {
    sender: 'main-w',
    channel: 'main',
    text: '@coordinator [review] Main deliverable ready',
    env: f.env,
  });
  wake.scan();

  const afterMain = await eventually(() => {
    const rows = readJsonl(f.wakeLog);
    return rows.length >= 2 ? rows : null;
  }, 'Session A main wake');
  assert.equal(afterMain.length, 2);
  assert.equal(afterMain[1].argv[1], 'conv-session-a');
  assert.match(afterMain[1].argv[2], /Main deliverable ready/);
  assert.doesNotMatch(afterMain[1].argv[2], /Found root cause in session B parser/);
});

test('hive-view.js v0.6 renders minimalist callsign hexes, spatial session clustering, session filter dimming, and overview decisions', () => {
  const creaturesSrc = readFileSync(path.join(root, 'sidecars/board/ui/creatures.js'), 'utf8');
  const hiveSrc = readFileSync(path.join(root, 'sidecars/board/ui/hive-view.js'), 'utf8');

  const makeNode = (tag = 'div') => {
    const subs = new Map();
    const props = {};
    const node = {
      tagName: tag.toUpperCase(),
      _html: '',
      children: [],
      dataset: {},
      className: '',
      style: {
        setProperty(k, v) { props[k] = v; this[k] = v; },
        getPropertyValue(k) { return props[k] || ''; },
      },
      hidden: false,
      title: '',
      tabIndex: 0,
      isConnected: true,
      clientWidth: 960,
      clientHeight: 600,
      classList: {
        _set: new Set(),
        toggle(k, on) {
          if (on === undefined) { if (this._set.has(k)) this._set.delete(k); else this._set.add(k); }
          else if (on) this._set.add(k);
          else this._set.delete(k);
        },
        add(...ks) { ks.forEach(k => this._set.add(k)); },
        remove(...ks) { ks.forEach(k => this._set.delete(k)); },
        contains(k) { return this._set.has(k); },
      },
      setAttribute(k, v) { if (k.startsWith('data-')) this.dataset[k.slice(5)] = String(v); },
      getAttribute(k) { return k.startsWith('data-') ? (this.dataset[k.slice(5)] || '') : ''; },
      closest() { return null; },
      addEventListener() {},
      removeEventListener() {},
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      remove() {},
      querySelector(sel) {
        if (['.hv-stage', '.hv-svg', '.hv-bees', '.hv-sum', '.hv-view', '.hv', '.hv-zoom', '.hv-card'].includes(sel)) {
          if (!subs.has(sel)) {
            const sub = makeNode('div');
            if (sel === '.hv-zoom') sub._btns = [makeNode('button'), makeNode('button'), makeNode('button')];
            subs.set(sel, sub);
          }
          return subs.get(sel);
        }
        return null;
      },
      querySelectorAll(sel) {
        if (sel === 'button' && this._btns) return this._btns;
        return [];
      },
      get firstElementChild() {
        if (!this.children.length && this._html) {
          if (!subs.has('__root')) subs.set('__root', makeNode('div'));
          return subs.get('__root');
        }
        return this.children[0] || null;
      },
      get innerHTML() { return this._html; },
      set innerHTML(v) { this._html = String(v || ''); this.children = []; },
    };
    return node;
  };

  const win = {
    SwarmHive: {},
    addEventListener() {},
    removeEventListener() {},
    matchMedia: () => ({ matches: false }),
    location: { search: '' },
    requestAnimationFrame() {},
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  win.window = win;
  const ctx = {
    ...win,
    document: {
      createElement: t => t === 'canvas'
        ? {
            width: 0,
            height: 0,
            getContext: () => ({ createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }), putImageData() {}, fillRect() {} }),
            toDataURL: () => 'data:image/png;base64,stub',
          }
        : makeNode(t),
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    console, Date, Math, Array, Object, Map, Set, Number, String, Boolean, JSON, RegExp, encodeURIComponent, URLSearchParams, setTimeout, clearTimeout,
  };
  vm.runInNewContext(creaturesSrc, ctx);
  vm.runInNewContext(hiveSrc, ctx);

  const snap = {
    id: 'hive-v06-ui',
    activeSwarmId: 'hive-v06-ui',
    title: 'Persistent Hive UI Test',
    persistent: true,
    closed: false,
    head: 4,
    sessions: [
      { id: 'main', label: '主群', short: '主群', rgb: 'var(--sw-session-amber-rgb)' },
      { id: 'huddle-auth', label: '#huddle-auth', short: '#huddle-auth', topic: 'Auth review', roundCount: 2, maxRounds: 6, rgb: 'var(--sw-session-teal-rgb)' },
    ],
    decisions: [
      { id: 'd1', huddle: 'h1', topic: 'Topic 1', summary: 'Oldest decision 1', participants: ['kepler'], concludedAt: '2026-12-14T10:00:00Z' },
      { id: 'd2', huddle: 'h2', topic: 'Topic 2', summary: 'Decision 2', participants: ['curie'], concludedAt: '2026-12-14T10:10:00Z' },
      { id: 'd3', huddle: 'h3', topic: 'Topic 3', summary: 'Decision 3', participants: ['kepler', 'curie'], concludedAt: '2026-12-14T10:20:00Z' },
      { id: 'd4', huddle: 'h4', topic: 'Topic 4', summary: 'Newest decision 4', participants: ['euler'], concludedAt: '2026-12-14T10:30:00Z' },
    ],
    members: [
      { name: 'coordinator', callsign: 'Queen', role: 'coordinator', engine: 'antigravity', status: 'working', sessionGroup: 'main' },
      // Deliberately interleaved order to verify computeTacticalLayout clusters by session!
      { name: 'euler', callsign: 'Euler', role: 'worker', department: 'builder', engine: 'claude', capability: 'workspace', status: 'waiting', taskState: 'done', sessionGroup: 'idle' },
      { name: 'kepler', callsign: 'Kepler', role: 'worker', department: 'idea', engine: 'codex', capability: 'readonly', status: 'working', taskState: 'active', sessionGroup: 'huddle-auth', boundaryNote: '[Huddle #huddle-auth] Auth review (readonly)' },
      { name: 'turing', callsign: 'Turing', role: 'worker', department: 'builder', engine: 'codex', capability: 'workspace', status: 'working', taskState: 'active', sessionGroup: 'main' },
      { name: 'planck', callsign: 'Planck', role: 'worker', department: 'inspector', engine: 'codex', capability: 'readonly', status: 'waiting', taskState: 'done', sessionGroup: 'idle' },
      { name: 'curie', callsign: 'Curie', role: 'worker', department: 'inspector', engine: 'codex', capability: 'readonly', status: 'working', taskState: 'active', sessionGroup: 'huddle-auth' },
      { name: 'lovelace', callsign: 'Lovelace', role: 'worker', department: 'builder', engine: 'antigravity', capability: 'workspace', status: 'working', taskState: 'active', sessionGroup: 'main' },
    ],
    messages: [
      { seq: 1, sender: 'coordinator', channel: 'main', recipients: ['turing', 'lovelace'], text: '@turing @lovelace ship main' },
      { seq: 2, sender: 'kepler', channel: 'huddle-auth', recipients: ['curie'], text: '@curie check refresh window' },
    ],
    taskSummary: { active: 4, done: 2, total: 6 },
    taskEvents: [],
  };

  // 1. Spatial session clustering & axial hex edge adjacency
  const layout = win.SwarmHive.computeTacticalLayout(snap.members, false);
  assert.deepEqual(Array.from(layout.clusteredOrder), ['lovelace', 'turing', 'curie', 'kepler', 'euler', 'planck']);
  const hexDist = (a, b) => {
    const dq = a[0] - b[0];
    const dr = a[1] - b[1];
    return Math.max(Math.abs(dq), Math.abs(dr), Math.abs(dq + dr));
  };
  assert.equal(hexDist(layout.axialOf.get('lovelace'), layout.axialOf.get('turing')), 1, 'main session peers must be edge-adjacent');
  assert.equal(hexDist(layout.axialOf.get('curie'), layout.axialOf.get('kepler')), 1, 'huddle session peers must be edge-adjacent');
  assert.equal(hexDist(layout.axialOf.get('euler'), layout.axialOf.get('planck')), 1, 'idle standby pool must be edge-adjacent');

  // 2. Minimalist callsign hexes, session auras, huddle arcs & session pills
  const host = makeNode('div');
  win.SwarmHive.map(snap, host, { focus: { mode: 'member', name: 'kepler' } });
  const rootEl = host.firstElementChild;
  const sumHtml = rootEl.querySelector('.hv-sum').innerHTML;
  assert.match(sumHtml, /常驻 LIVE/);
  assert.match(sumHtml, /hv-session-pills/);
  assert.match(sumHtml, /data-session-filter="huddle-auth"/);
  assert.match(sumHtml, /data-session-filter="idle"/);

  const svgHtml = rootEl.querySelector('.hv-svg').innerHTML;
  assert.match(svgHtml, /hv-aura-main/);
  assert.match(svgHtml, /hv-aura-huddle_auth/);
  assert.match(svgHtml, /hv-huddle-arc/);
  assert.match(svgHtml, /活跃 4 · 空闲 2/);

  const bees = new Map(rootEl.querySelector('.hv-bees').children.map(b => [b.dataset.n, b]));
  assert.match(bees.get('coordinator').innerHTML, />Queen</);
  assert.match(bees.get('turing').innerHTML, /is-minimal/);
  assert.match(bees.get('turing').innerHTML, />Turing</);
  assert.equal(bees.get('turing').innerHTML.includes('hv-bee-sub-row'), false, 'minimalist hex must not render multi-row clutter');
  assert.equal(bees.get('turing').style.getPropertyValue('--hv-s-rgb'), 'var(--sw-session-amber-rgb)');
  assert.equal(bees.get('kepler').style.getPropertyValue('--hv-s-rgb'), 'var(--sw-session-teal-rgb)');
  assert.match(bees.get('euler').className, /\bis-standby\b/);
  assert.equal(bees.get('euler').style.getPropertyValue('--hv-s-rgb'), 'var(--sw-session-idle-rgb)');

  // Focus Chronicle shows callsign, @name, session badge, capability & boundaryNote
  const chronicleHtml = rootEl.children.find(c => c.className === 'hv-chronicle')?.innerHTML || '';
  assert.match(chronicleHtml, /Kepler/);
  assert.match(chronicleHtml, /@kepler/);
  assert.match(chronicleHtml, /hv-ch-sess/);
  assert.match(chronicleHtml, /只读/);
  assert.match(chronicleHtml, /Auth review/);

  // 3. Session filter dims other clusters cleanly
  win.SwarmHive.map(snap, host, { sessionFilter: 'huddle-auth' });
  const filteredBees = new Map(rootEl.querySelector('.hv-bees').children.map(b => [b.dataset.n, b]));
  assert.doesNotMatch(filteredBees.get('kepler').className, /\bis-dimmed\b/);
  assert.doesNotMatch(filteredBees.get('curie').className, /\bis-dimmed\b/);
  assert.match(filteredBees.get('turing').className, /\bis-dimmed\b/);
  assert.match(filteredBees.get('euler').className, /\bis-dimmed\b/);

  // 4. Overview renders recent 3 pinned decisions (newest first)
  const ovHost = makeNode('div');
  win.SwarmHive.update(snap, ovHost, { view: 'overview' });
  const ovHtml = ovHost.children[0].innerHTML;
  assert.match(ovHtml, /ov-decisions/);
  assert.match(ovHtml, /已沉淀结论/);
  assert.match(ovHtml, /Newest decision 4/);
  assert.match(ovHtml, /Decision 3/);
  assert.match(ovHtml, /Decision 2/);
  assert.doesNotMatch(ovHtml, /Oldest decision 1/, 'overview must cap to latest 3 decisions');

  // 5. Completed/standby hive stops all flowing line animations in live view, while replay still shows historical flow
  const settledSnap = {
    ...snap,
    sessions: [{ id: 'main', label: '主群', short: '主群', rgb: 'var(--sw-session-amber-rgb)' }],
    members: snap.members.map(m => m.name === 'coordinator'
      ? { ...m, status: 'waiting' }
      : { ...m, status: 'waiting', taskState: 'done', sessionGroup: 'idle' }),
  };
  win.SwarmHive.map(settledSnap, host, { focus: { mode: 'swarm' } });
  const settledSvg = host.firstElementChild.querySelector('.hv-svg').innerHTML;
  assert.doesNotMatch(settledSvg, /hv-flow-pulse/, 'finished/standby bees must not keep flowing pulses in live view');
  assert.doesNotMatch(settledSvg, /hv-huddle-arc/, 'concluded huddles must not render active huddle arcs');

  win.SwarmHive.map(settledSnap, host, { seq: 2, focus: { mode: 'swarm' } });
  const replaySvg = host.firstElementChild.querySelector('.hv-svg').innerHTML;
  assert.match(replaySvg, /hv-flow-pulse/, 'time-scrubber replay should still animate historical message flow');
});

test('init defaults to persistent for repo_root, handover keeps previous session attached, and legacy swarms get English callsigns + idle standby', async t => {
  const f = makeFixture(t);

  // 1. Legacy closed non-persistent swarm in repo without persisted callsigns
  const legacy = await f.callOk('bswarm', {
    action: 'init',
    persistent: false,
    title: 'Legacy Pre-v0.6 Run',
    repo_root: f.repo,
    conversation_id: 'conv-legacy',
  });
  assert.equal(legacy.persistent, false);
  await f.callOk('bswarm', {
    action: 'add',
    swarm_id: legacy.swarm_id,
    name: 'astra-track-a-protocol',
    department: 'inspector',
    engine: 'antigravity',
    capability: 'readonly',
    workspace: 'inherit',
    brief: 'Legacy audit A',
    conversation_id: 'conv-legacy',
  });
  await f.callOk('bswarm', {
    action: 'add',
    swarm_id: legacy.swarm_id,
    name: 'astra-track-b-codereview',
    department: 'inspector',
    engine: 'antigravity',
    capability: 'readonly',
    workspace: 'inherit',
    brief: 'Legacy audit B',
    conversation_id: 'conv-legacy',
  });
  // Strip callsigns on disk to simulate pre-v0.6 persisted state
  await board.updateMember(legacy.swarm_id, { name: 'astra-track-a-protocol', patch: { callsign: null, status: 'waiting', taskState: 'done' }, env: f.env });
  await board.updateMember(legacy.swarm_id, { name: 'astra-track-b-codereview', patch: { callsign: null, status: 'waiting', taskState: 'done' }, env: f.env });

  const legacySnap = f.api.getSwarm({ conversationId: 'conv-legacy', omitRaw: '1' });
  assert.equal(legacySnap.activeSwarmId, legacy.swarm_id);
  const legA = legacySnap.members.find(m => m.name === 'astra-track-a-protocol');
  const legB = legacySnap.members.find(m => m.name === 'astra-track-b-codereview');
  const expectedA = pickCallsign([], { seed: legacy.swarm_id });
  const expectedB = pickCallsign([expectedA], { seed: legacy.swarm_id });
  assert.equal(legA.callsign, expectedA);
  assert.equal(legB.callsign, expectedB);
  assert.notEqual(legA.callsign, legB.callsign);
  assert.equal(legA.sessionGroup, 'idle');
  assert.equal(legB.sessionGroup, 'idle');

  // Seeded callsign shuffling gives distinct rosters across swarms while remaining deterministic per swarm
  const rosterA = [pickCallsign([], { seed: 'swarm-proj-a' }), pickCallsign([pickCallsign([], { seed: 'swarm-proj-a' })], { seed: 'swarm-proj-a' })];
  const rosterB = [pickCallsign([], { seed: 'swarm-proj-b' }), pickCallsign([pickCallsign([], { seed: 'swarm-proj-b' })], { seed: 'swarm-proj-b' })];
  assert.deepEqual(rosterA, [pickCallsign([], { seed: 'swarm-proj-a' }), pickCallsign([rosterA[0]], { seed: 'swarm-proj-a' })]);
  assert.notDeepEqual(rosterA, rosterB);

  // Close the legacy swarm
  await f.callOk('bswarm', { action: 'close', swarm_id: legacy.swarm_id, conversation_id: 'conv-legacy' });

  // 2. Session A calls init with repo_root and WITHOUT explicit persistent flag -> defaults to persistent=true!
  const initA = await f.callOk('bswarm', {
    action: 'init',
    title: 'Shared Repo Swarm',
    repo_root: f.repo,
    conversation_id: 'conv-shared-a',
  });
  assert.equal(initA.created, true);
  assert.equal(initA.persistent, true);
  assert.equal(board.findPersistentSwarmByRepo(f.repo, { env: f.env })?.swarmId, initA.swarm_id);

  await f.callOk('bswarm', {
    action: 'add',
    swarm_id: initA.swarm_id,
    name: 'worker-one',
    department: 'idea',
    engine: 'antigravity',
    capability: 'readonly',
    workspace: 'inherit',
    brief: 'Analyze baseline',
    conversation_id: 'conv-shared-a',
  });
  await f.callOk('bswarm', { action: 'task', swarm_id: initA.swarm_id, name: 'worker-one', task_state: 'done', conversation_id: 'conv-shared-a' });

  // 3. Closed legacy conversation automatically redirects Sidecar view to live persistent repo swarm
  const redirectedSnap = f.api.getSwarm({ conversationId: 'conv-legacy', omitRaw: '1' });
  assert.equal(redirectedSnap.activeSwarmId, initA.swarm_id);

  // 4. Session B calls init with same repo_root (no persistent flag) -> attaches peer lane to same swarm!
  const initB = await f.callOk('bswarm', {
    action: 'init',
    repo_root: f.repo,
    conversation_id: 'conv-shared-b',
  });
  assert.equal(initB.mode, 'lane_attached');
  assert.equal(initB.swarm_id, initA.swarm_id);

  // BOTH Session A and Session B see the SAME shared persistent swarm in Sidecar!
  const snapA = f.api.getSwarm({ conversationId: 'conv-shared-a', omitRaw: '1' });
  const snapB = f.api.getSwarm({ conversationId: 'conv-shared-b', omitRaw: '1' });
  assert.equal(snapA.activeSwarmId, initA.swarm_id);
  assert.equal(snapB.activeSwarmId, initA.swarm_id);
  assert.equal(snapB.members.find(m => m.name === 'worker-one').sessionGroup, 'idle');
});

test('project-named singleton swarm: uses project folder as ID & title (including Chinese), auto-reopens after close, disambiguates duplicate basenames, and unwraps codex.exe directly on Windows', async t => {
  const f = makeFixture(t);

  // 1. Chinese project folder gets its exact folder name as both swarm_id and title
  const cnRepo = path.join(f.temp, '自学习缺陷检测');
  mkdirSync(cnRepo, { recursive: true });
  f.git(['init'], cnRepo);
  f.git(['config', 'user.name', 'Tester'], cnRepo);
  f.git(['config', 'user.email', 'tester@localhost'], cnRepo);
  writeFileSync(path.join(cnRepo, 'main.py'), 'print("ok")\n');
  f.git(['add', '.'], cnRepo);
  f.git(['commit', '-m', 'init cn'], cnRepo);

  assert.equal(isSafeId('自学习缺陷检测'), true);
  assert.equal(isSafeId('ar眼镜职业规划'), true);
  assert.equal(deriveProjectSwarmName(cnRepo), '自学习缺陷检测');
  assert.equal(deriveProjectSwarmId(cnRepo), '自学习缺陷检测');

  const init1 = await f.callOk('bswarm', {
    action: 'init',
    title: 'Ad-hoc Task Title Should Not Override Project Name',
    repo_root: cnRepo,
    conversation_id: 'conv-cn-1',
  });
  assert.equal(init1.created, true);
  assert.equal(init1.persistent, true);
  assert.equal(init1.swarm_id, '自学习缺陷检测');
  assert.equal(init1.title, '自学习缺陷检测');

  // Share worktree on a Chinese-named project swarm uses an ASCII-safe git branch!
  const addShare = await f.callOk('bswarm', {
    action: 'add',
    swarm_id: init1.swarm_id,
    name: 'cn-builder',
    department: 'builder',
    engine: 'antigravity',
    workspace: 'share',
    brief: 'Build feature on Chinese repo',
    conversation_id: 'conv-cn-1',
  });
  assert.equal(addShare.added_count, 1);
  const cnState = board.getSwarmState(init1.swarm_id, { env: f.env });
  assert.match(cnState.members['cn-builder'].branch, /^bswarm\/[a-z0-9._-]+\/cn-builder-L1$/);

  // 2. Even if someone closes the project swarm, a new conversation in the same project auto-reopens the SAME fixed swarm (never forks a 2nd UUID!)
  await f.callOk('bswarm', { action: 'close', swarm_id: init1.swarm_id, conversation_id: 'conv-cn-1' });
  const init2 = await f.callOk('bswarm', {
    action: 'init',
    title: 'Another Random Title',
    repo_root: cnRepo,
    conversation_id: 'conv-cn-2',
  });
  assert.equal(init2.created, false);
  assert.equal(init2.mode, 'reopened');
  assert.equal(init2.swarm_id, '自学习缺陷检测');
  assert.equal(init2.title, '自学习缺陷检测');
  assert.equal(board.getSwarmState('自学习缺陷检测', { env: f.env }).closed, false);

  // 3. Two different folders on disk with the same basename get disambiguated cleanly without collision
  const dupA = path.join(f.temp, 'dir-a', 'demo-app');
  const dupB = path.join(f.temp, 'dir-b', 'demo-app');
  mkdirSync(dupA, { recursive: true });
  mkdirSync(dupB, { recursive: true });
  const initDupA = await f.callOk('bswarm', { action: 'init', repo_root: dupA, conversation_id: 'conv-dup-a' });
  const initDupB = await f.callOk('bswarm', { action: 'init', repo_root: dupB, conversation_id: 'conv-dup-b' });
  assert.equal(initDupA.swarm_id, 'demo-app');
  assert.equal(initDupA.title, 'demo-app');
  assert.notEqual(initDupB.swarm_id, initDupA.swarm_id);
  assert.match(initDupB.swarm_id, /^demo-app-[a-f0-9]{6}$/);
  assert.equal(initDupB.title, 'demo-app');

  // 4. Windows direct native codex.exe unwrap avoids intermediate node codex.js wrapper (which omits windowsHide)
  assert.ok(resolveNodeExecutable(f.env));
  if (process.platform === 'win32') {
    const fakeNpm = path.join(f.temp, 'fake-npm');
    const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
    const pkgDir = path.join(fakeNpm, 'node_modules', '@openai', process.arch === 'arm64' ? 'codex-win32-arm64' : 'codex-win32-x64');
    const codexBinDir = path.join(fakeNpm, 'node_modules', '@openai', 'codex', 'bin');
    const nativeExe = path.join(pkgDir, 'vendor', triple, 'bin', 'codex.exe');
    mkdirSync(path.dirname(nativeExe), { recursive: true });
    mkdirSync(codexBinDir, { recursive: true });
    writeFileSync(path.join(pkgDir, 'package.json'), '{"name":"fake-codex-bin"}');
    writeFileSync(nativeExe, 'stub');
    writeFileSync(path.join(codexBinDir, 'codex.js'), '// stub\n');
    writeFileSync(path.join(fakeNpm, 'codex.cmd'), '@echo off\r\n"%_prog%" "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n');
    const prepared = prepareSpawn(path.join(fakeNpm, 'codex.cmd'), ['--version'], f.env);
    assert.equal(prepared.command.toLowerCase(), nativeExe.toLowerCase());
    assert.deepEqual(prepared.args, ['--version']);
    assert.equal(prepared.options.windowsHide, true);
  }
});
