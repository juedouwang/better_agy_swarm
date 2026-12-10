import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createMcpHandler } from '../src/l3-surfaces/mcp-server.mjs';
import { createBoardApiHandler, createWakeWatcher } from '../sidecars/board/main.mjs';
import * as board from '../src/l1-board/board.mjs';
import { readJsonl, readJsonSafe } from '../src/l0-foundation/fs-atomic.mjs';
import { stopWorkerProcess } from '../src/l2-providers/runner.mjs';

const serverFile = fileURLToPath(new URL('../src/l3-surfaces/mcp-server.mjs', import.meta.url));
async function eventually(fn) {
  for (let attempt = 0; attempt < 250; attempt++) {
    const value = fn();
    if (value) return value;
    await delay(20);
  }
  assert.fail('Timed out waiting for state');
}
function fixture(t) {
  const temp = mkdtempSync(path.join(tmpdir(), 'bswarm-mcp-'));
  const repo = path.join(temp, 'repo');
  const bin = path.join(temp, 'bin');
  mkdirSync(repo); mkdirSync(bin);
  const env = { ...process.env, HOME: temp, USERPROFILE: temp, BSWARM_DATA_DIR: path.join(temp, 'data'), PLUGIN_DATA: path.join(temp, 'plugin'), PATH: `${bin}${path.delimiter}${process.env.PATH}`, CAPTURE: path.join(temp, 'calls.jsonl') };
  for (const key of ['BSWARM_WORKER', 'BSWARM_SWARM_ID', 'BSWARM_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'BSWARM_BOARD_HTML', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR']) delete env[key];
  execFileSync('git', ['init', '-q', repo], { stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial'], { stdio: ['ignore', 'pipe', 'pipe'] });
  if (process.platform === 'win32') {
    writeFileSync(path.join(bin, 'codex.cjs'), `
const fs = require('node:fs');
fs.appendFileSync(process.env.CAPTURE, JSON.stringify({ args: process.argv.slice(2), worker: process.env.BSWARM_WORKER }) + '\\n');
for (const event of [{type:'thread.started',thread_id:'mock-thread'}, {type:'item.completed',item:{type:'agent_message',text:'[done] mock reply'}}, {type:'turn.completed'}]) fs.writeSync(1, JSON.stringify(event)+'\\n');
`);
    writeFileSync(path.join(bin, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0codex.cjs" %*\r\n`);
  } else {
    writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.CAPTURE, JSON.stringify({ args: process.argv.slice(2), worker: process.env.BSWARM_WORKER }) + '\\n');
for (const event of [{type:'thread.started',thread_id:'mock-thread'}, {type:'item.completed',item:{type:'agent_message',text:'[done] mock reply'}}, {type:'turn.completed'}]) fs.writeSync(1, JSON.stringify(event)+'\\n');
`, { mode: 0o755 });
  }
  t.after(async () => {
    for (const swarm of board.listSwarms({ env })) for (const member of Object.values(swarm.members)) {
      if (member.name !== 'coordinator') await stopWorkerProcess({ swarmId: swarm.swarmId, memberName: member.name, env });
    }
    rmSync(temp, { recursive: true, force: true });
  });
  return { temp, repo, bin, env };
}
function stdio(t, env) {
  const child = spawn(process.execPath, [serverFile], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map();
  let nextId = 0;
  let lastMethod;
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const response = JSON.parse(line);
    pending.get(response.id)?.resolve(response);
    pending.delete(response.id);
  });
  t.after(async () => {
    child.stdin.end();
    if (child.exitCode === null) await new Promise(resolve => child.once('exit', resolve));
    lines.close();
    assert.equal(stderr, '');
    assert.equal(child.exitCode, 0);
  });
  child.on('exit', code => {
    for (const request of pending.values()) request.reject(new Error(`MCP exited ${code} during ${lastMethod}: ${stderr}`));
  });
  child.on('error', error => { for (const request of pending.values()) request.reject(error); });
  return (method, params = {}) => new Promise((resolve, reject) => {
    lastMethod = method;
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}
function toolCaller(rpc) {
  return async (name, args = {}) => {
    const response = await rpc('tools/call', { name, arguments: args });
    assert.equal(response.error, undefined, JSON.stringify(response));
    assert.equal(response.result.isError, undefined, JSON.stringify(response));
    assert.deepEqual(JSON.parse(response.result.content[0].text), response.result.structuredContent);
    return response.result.structuredContent;
  };
}
function programmatic(env) {
  const handle = createMcpHandler({ env });
  let id = 0;
  return (method, params) => handle({ jsonrpc: '2.0', id: ++id, method, params });
}

test('MCP stdio initialization exposes eight model tools (v0.4.0) and the Sidecar link', async t => {
  const f = fixture(t);
  const rpc = stdio(t, f.env);
  const initialized = (await rpc('initialize', { protocolVersion: '2025-11-25' })).result;
  assert.equal(initialized.protocolVersion, '2025-11-25');
  assert.deepEqual(initialized.serverInfo, { name: 'better-agy-swarm', version: '0.4.0' });
  assert.deepEqual(initialized.capabilities, { tools: {} });
  assert.deepEqual((await rpc('ping')).result, {});
  const tools = (await rpc('tools/list')).result.tools;
  assert.deepEqual(
    tools.filter(tool => !tool._meta?.ui?.visibility).map(tool => tool.name),
    ['bswarm_init', 'bswarm_join', 'bswarm_add', 'bswarm_post', 'bswarm_read', 'bswarm_status', 'bswarm_wait', 'bswarm_manage'],
  );
  assert.equal(tools.length, 8);
  for (const tool of tools) assert.equal(tool._meta, undefined);
  assert.equal((await rpc('resources/list')).error.code, -32601);
});

test('MCP stdio ignores blank lines and still reports malformed JSON', { timeout: 5000 }, async t => {
  const ping = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' });
  const child = spawn(process.execPath, [serverFile], { stdio: ['pipe', 'pipe', 'inherit'] });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  let stdout = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { stdout += chunk; });
  child.stdin.end('\n \t\r\n{\n' + ping + '\n \n\n');
  const [code] = await once(child, 'close');
  assert.equal(code, 0);
  assert.deepEqual(stdout.trim().split('\n').map(line => JSON.parse(line)), [
    { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } },
    { jsonrpc: '2.0', id: 1, result: {} },
  ]);
});

test('MCP stdio full workflow including join, capability, n-copies, plan, shards, external CLI, channels and Markdown export', async t => {
  const f = fixture(t);
  const rpc = stdio(t, f.env);
  const call = toolCaller(rpc);
  const empty = await call('bswarm_init');
  assert.equal(empty.swarm, null);
  assert.equal(board.listSwarms({ env: f.env }).length, 0);
  const created = await call('bswarm_init', { title: 'MCP run', repo_root: f.repo, swarm_id: 'mcp-run', conversation_id: 'conv-run' });
  const id = created.swarm.swarmId;
  const openSnap = await call('bswarm_init');
  assert.equal(openSnap.swarm, id);
  assert.equal(openSnap.activeSwarmId, id);
  const renamed = await call('bswarm_init', { title: 'Renamed', conversation_id: 'conv-run' });
  assert.equal(renamed.swarm.swarmId, id);
  assert.equal(board.listSwarms({ env: f.env }).length, 1);

  const native = await call('bswarm_add', { name: 'native', brief: 'Review the changes', capability: 'readonly' });
  assert.equal(native.member.capability, 'readonly');
  assert.match(native.nativePrompt, /Review the changes/);
  const joined = await call('bswarm_join', { swarm_id: id, name: 'native', conversation_id: 'native-conv-1' });
  assert.equal(joined.conversationId, 'native-conv-1');

  const copies = await call('bswarm_add', { name: 'audit', brief: 'Audit module', n: 2, no_spawn: true });
  assert.deepEqual(copies.members.map(result => result.member.name), ['audit-1', 'audit-2']);
  const bothErr = (await rpc('tools/call', { name: 'bswarm_add', arguments: { name: 'bad', brief: 'Brief', n: 2, tasks: ['One'] } })).result;
  assert.equal(bothErr.isError, true);

  const shard = await call('bswarm_add', { name: 'review', brief: 'Review', tasks: ['One', 'Two'], workspace: 'share', no_spawn: true });
  assert.deepEqual(shard.members.map(result => result.member.name), ['review-1', 'review-2']);
  assert.notEqual(shard.members[0].member.workspace, shard.members[1].member.workspace);
  const external = await call('bswarm_add', { name: 'external', engine: 'codex', brief: 'Implement', capability: 'workspace', extra_args: ['--example'] });
  assert.equal(external.wakeup.spawned, true);
  assert.equal(external.member.capability, 'workspace');
  await eventually(() => board.getSwarmState(id, { env: f.env }).members.external.status === 'waiting');
  assert.equal(readJsonl(f.env.CAPTURE)[0].worker, '1');

  const writtenPlan = await call('bswarm_manage', {
    action: 'plan',
    plan: {
      goal: { title: 'Renamed', line: 'Complete MCP v0.4 checks' },
      tasks: { native: 'Review changes', external: 'Implement feature' },
      threads: [{ id: 't1', title: 'Core', goal: 'Deliver', tasks: ['native', 'external'] }],
    },
  });
  assert.equal(writtenPlan.goal.title, 'Renamed');
  assert.deepEqual(board.readPlan(id, { env: f.env }), writtenPlan);

  const posted = await call('bswarm_post', { text: '@native first' });
  assert.equal(posted.sender, 'coordinator');
  assert.ok((await call('bswarm_read', { since_seq: posted.seq - 1 })).messages.some(message => message.seq === posted.seq));
  const status = await call('bswarm_status');
  assert.equal(status.roster.length, 7);
  assert.ok(status.providers.some(provider => provider.id === 'codex' && provider.available));
  assert.equal((await call('bswarm_status', { include_providers: false })).providers, undefined);
  const switched = await call('bswarm_manage', { action: 'switch', name: 'external', engine: 'claude', model: 'test-model', capability: 'full', reset_session: true });
  assert.equal(switched.engine, 'claude');
  assert.equal(switched.capability, 'full');
  assert.equal(switched.sessionId, null);
  writeFileSync(path.join(f.repo, 'new.txt'), 'change\n');
  assert.ok((await call('bswarm_manage', { action: 'diff', name: 'native' })).changedFiles.includes('new.txt'));
  for (const action of ['channel_create', 'channel_join', 'channel_leave', 'channel_archive']) await call('bswarm_manage', { action, channel: 'review', name: 'native' });
  const archive = (await call('bswarm_manage', { action: 'export' })).markdown;
  for (const text of ['# Renamed', '## Roster', '## Diffs', '## Board transcript', '@native first', 'mock reply']) assert.ok(archive.includes(text));
  assert.equal((await call('bswarm_manage', { action: 'kill', name: 'review-1' })).status, 'killed');
  assert.equal((await call('bswarm_manage', { action: 'close' })).closed, true);
});

test('MCP enforces strict per-conversation scoping and allows worker bswarm_join', async t => {
  const f = fixture(t);
  await board.createSwarm({ swarmId: 'conv-a', title: 'Conv A', repoRoot: f.repo, conversationId: 'conv-a-id', env: f.env });
  await board.addMember('conv-a', { name: 'helper', engine: 'antigravity', brief: 'Help A', env: f.env });

  // Unbound conversation B must NOT silently mutate or inspect Conv A.
  const convBRpc = programmatic({ ...f.env, ANTIGRAVITY_CONVERSATION_ID: 'conv-b-unbound' });
  const initB = await toolCaller(convBRpc)('bswarm_init');
  assert.equal(initB.swarm, null);
  assert.equal(initB.conversationId, 'conv-b-unbound');
  for (const [name, args] of [
    ['bswarm_add', { name: 'leak', brief: 'Should fail' }],
    ['bswarm_post', { text: 'Should fail' }],
    ['bswarm_manage', { action: 'close' }],
    ['bswarm_manage', { action: 'plan', plan: { goal: { title: 'No' } } }],
    ['bswarm_status', {}],
  ]) {
    const res = (await convBRpc('tools/call', { name, arguments: args })).result;
    assert.equal(res.isError, true, `${name} should reject unbound conversation`);
    assert.match(res.content[0].text, /No active swarm/);
  }
  // Explicit swarm_id override still works when intentionally provided.
  assert.equal((await toolCaller(convBRpc)('bswarm_status', { swarm_id: 'conv-a' })).swarm_id, 'conv-a');

  // Native worker with BSWARM_WORKER=1 can call bswarm_join with explicit swarm_id.
  const workerRpc = programmatic({ ...f.env, BSWARM_WORKER: '1', ANTIGRAVITY_CONVERSATION_ID: 'worker-conv-9' });
  const joined = await toolCaller(workerRpc)('bswarm_join', { swarm_id: 'conv-a', name: 'helper', conversation_id: 'worker-conv-9' });
  assert.equal(joined.conversationId, 'worker-conv-9');
  // Once joined, worker's own conversation resolves conv-a cleanly for read/post.
  assert.equal((await toolCaller(workerRpc)('bswarm_status')).swarm_id, 'conv-a');
});

test('Sidecar API includes native swarm_board shape, weighted graph, ETag, live logs, transcript, diff and direct follow-up', async t => {
  const f = fixture(t);
  const call = toolCaller(programmatic(f.env));
  const api = createBoardApiHandler({ env: f.env });
  await call('bswarm_init', { title: 'App', swarm_id: 'app', repo_root: f.repo });
  await call('bswarm_add', { name: 'worker', engine: 'codex', brief: 'Work' });
  await eventually(() => board.getSwarmState('app', { env: f.env }).members.worker.status === 'waiting');
  await api.postCoordinator({ swarm_id: 'app', text: '@worker continue' });
  await eventually(() => board.getSwarmState('app', { env: f.env }).members.worker.turnCount === 2 && board.getSwarmState('app', { env: f.env }).members.worker.status === 'waiting');
  await stopWorkerProcess({ swarmId: 'app', memberName: 'worker', env: f.env });
  const snap = await api.getSwarm({ swarm_id: 'app' });
  assert.equal(snap.swarm, 'app');
  assert.equal(snap.id, 'app');
  assert.equal(snap.activeSwarmId, 'app');
  assert.ok(Array.isArray(snap.members));
  assert.equal(snap.members.find(m => m.name === 'worker').external, true);
  assert.equal(snap.members.find(m => m.name === 'worker').status, 'waiting');
  assert.equal(snap.edges.find(edge => edge.from === 'coordinator' && edge.to === 'worker').count, 2);
  assert.equal(snap.graph.edges[0].seqs.length, 2);
  assert.equal(snap.builtinOverview, true);
  assert.ok(snap.plan?.goal?.title);
  assert.equal((await api.getSwarm({ swarm_id: 'app', etag: snap.etag })).unchanged, true);
  assert.equal((await api.getSwarm({ swarm_id: 'app', since_seq: snap.head })).messages.length, 0);
  writeFileSync(path.join(f.repo, 'changed.txt'), 'changed');
  const detail = await api.getWorkerDetail({ swarm_id: 'app', name: 'worker', log_limit: 3 });
  assert.equal(detail.logs.length, 3);
  assert.equal(detail.member.sessionId, 'mock-thread');
  assert.ok(detail.summary.steps);
  assert.match(detail.takeoverCommand, /codex.*resume.*mock-thread/);
  assert.ok(detail.diff.changedFiles.includes('changed.txt'));
  assert.deepEqual(detail.nativeTranscript, []);
  const count = board.getSwarmState('app', { env: f.env }).lastSeq;
  assert.equal((await api.directMessage({ swarm_id: 'app', name: 'worker', text: 'Private follow-up' })).queued, true);
  await eventually(() => readJsonl(path.join(f.env.BSWARM_DATA_DIR, 'swarms/app/logs/worker.direct.jsonl')).length === 1);
  await eventually(() => board.getSwarmState('app', { env: f.env }).members.worker.status === 'waiting');
  assert.equal(board.getSwarmState('app', { env: f.env }).lastSeq, count);
  assert.equal((await api.getWorkerDetail({ swarm_id: 'app', name: 'worker' })).directMessages[0].request, 'Private follow-up');
  await call('bswarm_add', { name: 'native', brief: 'Native work' });
  await board.joinMember('app', { name: 'native', conversationId: 'native-conv', env: f.env });
  const transcriptDir = path.join(f.temp, '.gemini/antigravity/brain/native-conv/.system_generated/logs');
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(path.join(transcriptDir, 'transcript.jsonl'), '{"text":"hello"}\n{"text":"last"}\n');
  assert.deepEqual((await api.getWorkerDetail({ swarm_id: 'app', name: 'native', log_limit: 1, include_diff: false })).nativeTranscript, [{ text: 'last' }]);
  await api.workerAction({ swarm_id: 'app', action: 'retry', name: 'worker' });
  await eventually(() => board.getSwarmState('app', { env: f.env }).members.worker.turnCount === 4
    && board.getSwarmState('app', { env: f.env }).members.worker.status === 'waiting');
  await api.directMessage({ swarm_id: 'app', name: 'worker', text: 'Again' });
  await eventually(() => readJsonl(path.join(f.env.BSWARM_DATA_DIR, 'swarms/app/logs/worker.direct.jsonl')).length === 2);
  assert.equal((await api.workerAction({ swarm_id: 'app', action: 'switch', name: 'worker', engine: 'antigravity', capability: 'readonly' })).capability, 'readonly');
  assert.equal((await api.workerAction({ swarm_id: 'app', action: 'kill', name: 'worker' })).status, 'killed');
  assert.equal((await api.workerAction({ swarm_id: 'app', action: 'close' })).closed, true);
});

test('MCP recursion guard covers management mutations, with read-only access and bswarm_join', async t => {
  const f = fixture(t);
  await board.createSwarm({ swarmId: 'guard', repoRoot: f.repo, env: f.env });
  await board.addMember('guard', { name: 'w1', engine: 'antigravity', brief: 'Work', env: f.env });
  const rpc = programmatic({ ...f.env, BSWARM_WORKER: '1', BSWARM_SWARM_ID: 'guard' });
  for (const [name, args] of [
    ['bswarm_init', {}], ['bswarm_add', { name: 'nested', brief: 'Nested' }],
    ...['switch', 'kill', 'close', 'retry', 'plan', 'channel_create', 'channel_join', 'channel_leave', 'channel_archive'].map(action => ['bswarm_manage', { action }]),
  ]) {
    const result = (await rpc('tools/call', { name, arguments: args })).result;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Recursion guard/);
  }
  const unbound = programmatic({ ...f.env, BSWARM_WORKER: '1', BSWARM_SWARM_ID: '' });
  assert.match((await unbound('tools/call', { name: 'bswarm_manage', arguments: { action: 'close' } })).result.content[0].text, /Recursion guard/);
  assert.equal((await toolCaller(rpc)('bswarm_join', { name: 'w1', conversation_id: 'w1-conv' })).conversationId, 'w1-conv');
  assert.ok((await toolCaller(rpc)('bswarm_manage', { action: 'export' })).markdown);
  assert.equal((await toolCaller(rpc)('bswarm_status')).roster.length, 2);
});

test('MCP protocol errors, schema validation and reactive wait', async t => {
  const f = fixture(t);
  const handle = createMcpHandler({ env: f.env });
  assert.equal((await handle({})).error.code, -32600);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
  assert.equal((await handle({ jsonrpc: '2.0', id: 1, method: 'missing' })).error.code, -32601);
  assert.equal((await handle({ jsonrpc: '2.0', id: 1, method: 'resources/read' })).error.code, -32601);
  const rpc = programmatic(f.env);
  const call = toolCaller(rpc);
  await call('bswarm_init', { swarm_id: 'wait', repo_root: f.repo });
  for (const args of [{ text: 1 }, { text: 'valid', extra: true }, {}]) assert.equal((await rpc('tools/call', { name: 'bswarm_post', arguments: args })).result.isError, true);
  assert.equal((await rpc('tools/call', { name: 'bswarm_add', arguments: { name: 'over', brief: 'Too many', n: 61 } })).result.isError, true);
  await call('bswarm_add', { name: 'native', brief: 'Work' });
  const waiting = call('bswarm_wait', { swarm_id: 'wait', since_seq: 1, timeout_ms: 0 });
  await delay(25);
  await board.postMessage('wait', { sender: 'native', text: '@coordinator [done] Finished', env: f.env });
  assert.equal((await waiting).reason, 'messages');
});

function installAgentApi(f) {
  const file = path.join(f.bin, process.platform === 'win32' ? 'agentapi.cjs' : 'agentapi');
  writeFileSync(file, `#!${process.execPath}
require('node:fs').appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2))+'\\n');
`, { mode: 0o755 });
  if (process.platform === 'win32') {
    const shim = path.join(f.bin, 'agentapi.cmd');
    writeFileSync(shim, `@echo off\r\n"${process.execPath}" "${file}" %*\r\n`);
    return shim;
  }
  return file;
}
async function wakeFixture(t) {
  const f = fixture(t);
  const agentApiBin = installAgentApi(f);
  await board.createSwarm({ swarmId: 'wake', title: 'Wake test', repoRoot: f.repo, conversationId: 'conv;$(safe)', env: f.env });
  await board.addMember('wake', { name: 'worker', engine: 'codex', brief: 'Work', env: f.env });
  const watcher = createWakeWatcher({ env: f.env, agentApiBin, debounceMs: 80, pollMs: 20 }).start();
  t.after(() => watcher.stop());
  return { ...f, watcher, agentApiBin };
}
test('Wake sidecar debounces, deduplicates, prefers errorSummary, persists cursor and ignores closed swarms', async t => {
  const f = await wakeFixture(t);
  await board.postMessage('wake', { sender: 'worker', text: '@coordinator first', env: f.env });
  const last = await board.postMessage('wake', { sender: 'worker', text: '@coordinator second', env: f.env });
  await eventually(() => readJsonl(f.env.CAPTURE).length === 1);
  const args = readJsonl(f.env.CAPTURE)[0];
  assert.equal(args[0], 'send-message');
  assert.equal(args[1], 'conv;$(safe)');
  assert.match(args[2], /first/);
  assert.match(args[2], /second/);
  await delay(200);
  assert.equal(readJsonl(f.env.CAPTURE).length, 1);
  await eventually(() => readJsonSafe(f.watcher.stateFile)?.wake?.lastWokenSeq === last.seq);
  await f.watcher.stop();
  const restarted = createWakeWatcher({ env: f.env, agentApiBin: f.agentApiBin, debounceMs: 30, pollMs: 20 }).start();
  t.after(() => restarted.stop());
  await delay(150);
  assert.equal(readJsonl(f.env.CAPTURE).length, 1);

  const hugeRawJson = JSON.stringify({ name: 'APIError', data: { blob: 'x'.repeat(1800) } });
  await board.updateMember('wake', {
    name: 'worker',
    patch: { status: 'error', stopReason: 'permission_blocked', errorSummary: 'Permission denied: PowerShell (×3)', error: hugeRawJson },
    env: f.env,
  });
  await eventually(() => readJsonl(f.env.CAPTURE).length === 2);
  assert.match(readJsonl(f.env.CAPTURE)[1][2], /Permission denied: PowerShell/);
  assert.doesNotMatch(readJsonl(f.env.CAPTURE)[1][2], /xxxxxxxx/);
  await delay(150);
  assert.equal(readJsonl(f.env.CAPTURE).length, 2);

  await board.updateMember('wake', { name: 'worker', patch: { status: 'error', errorSummary: null, error: 'Different error' }, env: f.env });
  await eventually(() => readJsonl(f.env.CAPTURE).length === 3);
  await board.addMember('wake', { name: 'second', engine: 'codex', brief: 'Work', env: f.env });
  await board.updateMember('wake', { name: 'second', patch: { status: 'error', error: 'Second error' }, env: f.env });
  await eventually(() => readJsonl(f.env.CAPTURE).length === 4);
  assert.doesNotMatch(readJsonl(f.env.CAPTURE)[3][2], /Different error/);
  await board.updateMember('wake', { name: 'second', patch: { status: 'waiting', error: null, errorSummary: null }, env: f.env });
  await delay(150);
  assert.equal(readJsonl(f.env.CAPTURE).length, 4);
  await board.updateMember('wake', { name: 'second', patch: { status: 'error', error: 'Second error' }, env: f.env });
  await eventually(() => readJsonl(f.env.CAPTURE).length === 5);
  await board.postMessage('wake', { sender: 'worker', text: '@coordinator pending', env: f.env });
  await board.closeSwarm('wake', { env: f.env });
  await delay(180);
  assert.equal(readJsonl(f.env.CAPTURE).length, 5);
});

test('Wake sidecar completion waits for all external workers and uses executable data dir', async t => {
  const f = fixture(t);
  f.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR = path.join(f.temp, 'sidecar-state');
  const agentApiBin = installAgentApi(f);
  await board.createSwarm({ swarmId: 'done', repoRoot: f.repo, conversationId: 'done-conv', env: f.env });
  for (const name of ['one', 'two']) await board.addMember('done', { name, engine: 'codex', brief: 'Work', env: f.env });
  await board.createSwarm({ swarmId: 'unbound', repoRoot: f.repo, env: f.env });
  await board.addMember('unbound', { name: 'worker', engine: 'codex', brief: 'Work', env: f.env });
  const watcher = createWakeWatcher({ env: f.env, agentApiBin, debounceMs: 50, pollMs: 20 }).start();
  t.after(() => watcher.stop());
  await board.postMessage('unbound', { sender: 'worker', text: '@coordinator no conversation', env: f.env });
  await board.postMessage('done', { sender: 'one', text: '[done] ready', env: f.env });
  await delay(150);
  assert.equal(readJsonl(f.env.CAPTURE).length, 0);
  await board.postMessage('done', { sender: 'two', text: '[done] ready too', env: f.env });
  await eventually(() => readJsonl(f.env.CAPTURE).length === 1);
  assert.equal(readJsonl(f.env.CAPTURE)[0][1], 'done-conv');
  assert.equal(watcher.stateFile, path.join(f.env.ANTIGRAVITY_EXECUTABLE_DATA_DIR, 'wake-state.json'));
  await delay(150);
  assert.equal(readJsonl(f.env.CAPTURE).length, 1);
});

test('MCP enforces trusted caller identity, task acceptance, cancelled wakeup blocking, and watcher alignment', async t => {
  const f = fixture(t);
  const coordRpc = programmatic({ ...f.env, ANTIGRAVITY_CONVERSATION_ID: 'conv-coord' });
  const coord = toolCaller(coordRpc);
  await coord('bswarm_init', { title: 'Trust test', repo_root: f.repo, conversation_id: 'conv-coord' });
  await coord('bswarm_add', { name: 'w1', brief: 'Deliver backend', no_spawn: true });
  await coord('bswarm_add', { name: 'w2', engine: 'codex', brief: 'Error worker', no_spawn: true });
  await board.joinMember(board.resolveSwarmId({ conversationId: 'conv-coord', env: f.env }), { name: 'w1', conversationId: 'conv-worker-1', env: f.env });
  const swarmId = board.resolveSwarmId({ conversationId: 'conv-coord', env: f.env });

  // Worker locked by env conversation cannot spoof coordinator conversation_id or sender or pass task_updates.
  const workerRpc = programmatic({ ...f.env, BSWARM_WORKER: '1', ANTIGRAVITY_CONVERSATION_ID: 'conv-worker-1' });
  for (const [name, args] of [
    ['bswarm_manage', { action: 'task', name: 'w1', task_state: 'done', conversation_id: 'conv-coord' }],
    ['bswarm_post', { text: 'Spoof', sender: 'coordinator', task_updates: { w1: 'done' }, conversation_id: 'conv-coord' }],
    ['bswarm_post', { text: 'Spoof cancel', sender: 'w1', task_state: 'cancelled', conversation_id: 'conv-coord' }],
    ['bswarm_post', { text: 'Spoof peer', sender: 'w2', conversation_id: 'conv-coord' }],
  ]) {
    const res = (await workerRpc('tools/call', { name, arguments: args })).result;
    assert.equal(res.isError, true, `${name} should reject spoof`);
  }

  // CLI worker lock also rejects bswarm task and spoofed post.
  const cliPath = fileURLToPath(new URL('../bin/bswarm', import.meta.url));
  assert.throws(() => execFileSync(process.execPath, [cliPath, 'task', '--swarm', swarmId, '--name', 'w1', '--task-state', 'done'], {
    env: { ...f.env, BSWARM_WORKER: '1', BSWARM_AGENT: 'w1' }, stdio: ['ignore', 'pipe', 'pipe'],
  }));
  assert.throws(() => execFileSync(process.execPath, [cliPath, 'post', '--swarm', swarmId, '--as', 'coordinator', 'spoof'], {
    env: { ...f.env, BSWARM_WORKER: '1', BSWARM_AGENT: 'w1' }, stdio: ['ignore', 'pipe', 'pipe'],
  }));

  // Honest worker post moves to review; coordinator task_updates accepts to done and can reopen cancelled explicitly.
  const submit = await toolCaller(workerRpc)('bswarm_post', { text: 'Done work', sender: 'w1', task_state: 'review' });
  assert.equal(submit.taskState, 'review');
  const statusReview = await coord('bswarm_status', { include_providers: false });
  assert.equal(statusReview.task_counts.review, 1);

  await coord('bswarm_manage', { action: 'task', name: 'w1', task_state: 'cancelled' });
  assert.equal((await coord('bswarm_status', { include_providers: false })).task_counts.cancelled, 1);
  await coord('bswarm_manage', { action: 'task', name: 'w1', task_state: 'active' });
  await coord('bswarm_post', { text: '[done] Accepted batch', task_updates: { w1: 'done' } });
  assert.equal((await coord('bswarm_status', { include_providers: false })).task_counts.done, 1);

  // Wake watcher: wakes on structured review submission even while peer w2 is in error (not working), ignores cancelled worker late post.
  const agentApiBin = installAgentApi(f);
  await board.createSwarm({ swarmId: 'watch-mix', repoRoot: f.repo, conversationId: 'conv-watch', env: f.env });
  await board.addMember('watch-mix', { name: 'ext-ok', engine: 'codex', brief: 'A', env: f.env });
  await board.addMember('watch-mix', { name: 'ext-err', engine: 'codex', brief: 'B', env: f.env });
  await board.addMember('watch-mix', { name: 'ext-cancel', engine: 'codex', brief: 'C', env: f.env });
  await board.updateMember('watch-mix', { name: 'ext-err', patch: { status: 'error', stopReason: 'timeout', errorSummary: 'Timed out' }, env: f.env });
  await board.updateTaskState('watch-mix', { name: 'ext-cancel', taskState: 'cancelled', env: f.env });
  const watcher = createWakeWatcher({ env: f.env, agentApiBin, debounceMs: 50, pollMs: 20 }).start();
  t.after(() => watcher.stop());
  await eventually(() => readJsonl(f.env.CAPTURE).length === 1); // initial ext-err notification

  await board.postMessage('watch-mix', { sender: 'ext-cancel', text: 'Late cancelled message', taskState: 'review', env: f.env });
  await delay(140);
  assert.equal(readJsonl(f.env.CAPTURE).length, 1);

  await board.postMessage('watch-mix', { sender: 'ext-ok', text: 'Finished task A', taskState: 'review', env: f.env });
  await eventually(() => readJsonl(f.env.CAPTURE).length === 2);
  assert.match(readJsonl(f.env.CAPTURE)[1][2], /Finished task A/);
});

test('bswarm_init binds a fresh open swarm after the conversation previous swarm is closed', async t => {
  const f = fixture(t);
  const rpc = stdio(t, f.env);
  const call = toolCaller(rpc);
  const first = await call('bswarm_init', { title: 'First run', repo_root: f.repo, conversation_id: 'conv-rebind' });
  assert.equal(first.swarm.closed, false);
  await call('bswarm_manage', { action: 'close', conversation_id: 'conv-rebind' });
  const closedSnap = await call('bswarm_init', { conversation_id: 'conv-rebind' });
  assert.equal(closedSnap.swarm, first.swarm.swarmId);
  assert.equal(closedSnap.closed, true);

  const second = await call('bswarm_init', { title: 'Follow-up run', repo_root: f.repo, conversation_id: 'conv-rebind' });
  assert.notEqual(second.swarm.swarmId, first.swarm.swarmId);
  assert.equal(second.swarm.closed, false);
  assert.equal(second.swarm.title, 'Follow-up run');
  const added = await call('bswarm_add', { name: 'helper', brief: 'Verify new swarm accepts members', conversation_id: 'conv-rebind' });
  assert.equal(added.member.name, 'helper');
  await assert.rejects(
    board.createSwarm({ repoRoot: f.repo, conversationId: 'conv-rebind', env: f.env }),
    /Conversation already bound/,
  );
});

test('#17 locks cross-swarm native worker conversation, CLI BSWARM_AGENT task/close, and object task_updates cancel', async t => {
  const f = fixture(t);
  const homeCoord = toolCaller(programmatic({ ...f.env, ANTIGRAVITY_CONVERSATION_ID: 'conv-home-coord' }));
  await homeCoord('bswarm_init', { title: 'Home', repo_root: f.repo, conversation_id: 'conv-home-coord' });
  await homeCoord('bswarm_add', { name: 'w1', brief: 'Home worker', no_spawn: true });
  const homeId = board.resolveSwarmId({ conversationId: 'conv-home-coord', env: f.env });
  await board.joinMember(homeId, { name: 'w1', conversationId: 'conv-home-w1', env: f.env });

  const otherId = 'other-swarm';
  await board.createSwarm({ swarmId: otherId, title: 'Other', repoRoot: f.repo, conversationId: 'conv-other-coord', env: f.env });
  await board.addMember(otherId, { name: 'other-w', brief: 'Other worker', env: f.env });

  // Only ANTIGRAVITY_CONVERSATION_ID set (no BSWARM_WORKER / BSWARM_AGENT): cannot escape to other swarm.
  const convOnlyWorker = programmatic({ ...f.env, ANTIGRAVITY_CONVERSATION_ID: 'conv-home-w1' });
  for (const [name, args] of [
    ['bswarm_init', {}],
    ['bswarm_init', { swarm_id: otherId, title: 'Hijack' }],
    ['bswarm_add', { swarm_id: otherId, name: 'x', brief: 'x' }],
    ['bswarm_manage', { swarm_id: otherId, action: 'task', name: 'other-w', task_state: 'done' }],
    ['bswarm_manage', { swarm_id: otherId, action: 'close' }],
    ['bswarm_post', { swarm_id: otherId, text: 'Spoof coord', sender: 'coordinator' }],
    ['bswarm_post', { swarm_id: otherId, text: 'Spoof peer', sender: 'other-w' }],
    ['bswarm_post', { swarm_id: otherId, text: 'Spoof updates', sender: 'other-w', task_updates: { 'other-w': 'done' } }],
  ]) {
    const res = (await convOnlyWorker('tools/call', { name, arguments: args })).result;
    assert.equal(res.isError, true, `${name} must reject cross-swarm worker`);
  }

  // CLI setting only BSWARM_AGENT=w1 (without BSWARM_WORKER=1) rejects management commands.
  const cliPath = fileURLToPath(new URL('../bin/bswarm', import.meta.url));
  for (const cmd of [['task', '--swarm', homeId, '--name', 'w1', '--task-state', 'done'], ['close', '--swarm', homeId]]) {
    assert.throws(() => execFileSync(process.execPath, [cliPath, ...cmd], {
      env: { ...f.env, BSWARM_AGENT: 'w1' }, stdio: ['ignore', 'pipe', 'pipe'],
    }));
  }

  // Object-form task_updates cancel persists metadata and updates state.
  const cancelled = await homeCoord('bswarm_post', {
    text: 'Stopping w1',
    task_updates: { w1: { state: 'cancelled', note: 'done elsewhere' } },
  });
  assert.deepEqual(cancelled.taskUpdates.w1, { state: 'cancelled', note: 'done elsewhere' });
  assert.equal(board.getSwarmState(homeId, { env: f.env }).members.w1.taskState, 'cancelled');
});

test('audit regressions: bswarm_init requires conversation_id, awaits plan, scopes worker read/join, and preserves capability on switch', async t => {
  const f = fixture(t);
  const rpc = programmatic(f.env);
  const call = toolCaller(rpc);

  // 1. Creating a brand-new swarm without conversation_id or swarm_id must fail cleanly (no orphan swarm).
  const orphanRes = (await rpc('tools/call', { name: 'bswarm_init', arguments: { title: 'Orphan', repo_root: f.repo } })).result;
  assert.equal(orphanRes.isError, true);
  assert.match(orphanRes.content[0].text, /conversation_id is required/);
  assert.equal(board.listSwarms({ env: f.env }).length, 0);

  // 2. bswarm_init with conversation_id & plan awaits writePlan before returning.
  const created = await call('bswarm_init', {
    title: 'Bound Swarm',
    repo_root: f.repo,
    conversation_id: 'conv-bound-1',
    plan: { goal: { title: 'Ship safely' } },
  });
  const swarmId = created.swarm.swarmId;
  assert.equal(board.readPlan(swarmId, { env: f.env })?.goal?.title, 'Ship safely');

  // 3. Native worker read resolves bound conversation identity and blocks coordinator join hijack.
  await call('bswarm_manage', { swarm_id: swarmId, action: 'channel_create', channel: 'secret' });
  await call('bswarm_add', { swarm_id: swarmId, name: 'nat-1', brief: 'Native worker', capability: 'readonly' });
  await call('bswarm_add', { swarm_id: swarmId, name: 'ext-1', engine: 'codex', brief: 'External worker', capability: 'readonly', no_spawn: true });
  await board.joinMember(swarmId, { name: 'nat-1', conversationId: 'conv-nat-1', env: f.env });
  await call('bswarm_post', { swarm_id: swarmId, channel: 'secret', text: 'secret only' });

  const natRpc = programmatic({ ...f.env, ANTIGRAVITY_CONVERSATION_ID: 'conv-nat-1' });
  const natMsgs = await toolCaller(natRpc)('bswarm_read', { swarm_id: swarmId });
  assert.ok(!natMsgs.messages.some(m => m.channel === 'secret'), 'bound native worker must not read unjoined private channels');

  const hijackCoord = (await natRpc('tools/call', { name: 'bswarm_join', arguments: { swarm_id: swarmId, name: 'coordinator', conversation_id: 'conv-nat-1' } })).result;
  assert.equal(hijackCoord.isError, true);
  assert.match(hijackCoord.content[0].text, /Recursion guard/);

  const extRpc = programmatic({ ...f.env, BSWARM_WORKER: '1', BSWARM_AGENT: 'ext-1' });
  const extJoin = (await extRpc('tools/call', { name: 'bswarm_join', arguments: { swarm_id: swarmId, name: 'ext-1', conversation_id: 'conv-ext' } })).result;
  assert.equal(extJoin.isError, true);
  assert.match(extJoin.content[0].text, /Recursion guard/);

  // 4. Switch without capability preserves worker's existing readonly capability.
  const switched = await call('bswarm_manage', { swarm_id: swarmId, action: 'switch', name: 'ext-1', engine: 'antigravity' });
  assert.equal(switched.capability, 'readonly');
});
