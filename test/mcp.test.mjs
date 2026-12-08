import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { createMcpHandler } from '../src/l3-surfaces/mcp-server.mjs';
import { createWakeWatcher } from '../sidecars/wake/main.mjs';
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
  const env = { ...process.env, HOME: temp, BSWARM_DATA_DIR: path.join(temp, 'data'), PLUGIN_DATA: path.join(temp, 'plugin'), PATH: `${bin}${path.delimiter}${process.env.PATH}`, CAPTURE: path.join(temp, 'calls.jsonl') };
  for (const key of ['BSWARM_WORKER', 'BSWARM_SWARM_ID', 'BSWARM_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'BSWARM_BOARD_HTML', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR']) delete env[key];
  execFileSync('git', ['init', '-q', repo], { stdio: ['ignore', 'pipe', 'pipe'] });
  execFileSync('git', ['-C', repo, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--allow-empty', '-qm', 'initial'], { stdio: ['ignore', 'pipe', 'pipe'] });
  writeFileSync(path.join(bin, 'codex'), `#!${process.execPath}
const fs = require('node:fs');
fs.appendFileSync(process.env.CAPTURE, JSON.stringify({ args: process.argv.slice(2), worker: process.env.BSWARM_WORKER }) + '\\n');
for (const event of [{type:'thread.started',thread_id:'mock-thread'}, {type:'item.completed',item:{type:'agent_message',text:'[done] mock reply'}}, {type:'turn.completed'}]) fs.writeSync(1, JSON.stringify(event)+'\\n');
`, { mode: 0o755 });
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

test('MCP stdio initialization, exact tool visibility, entrypoints and HTML resource', async t => {
  const f = fixture(t);
  const rpc = stdio(t, f.env);
  const initialized = (await rpc('initialize', { protocolVersion: '2025-11-25' })).result;
  assert.equal(initialized.protocolVersion, '2025-11-25');
  assert.deepEqual(initialized.serverInfo, { name: 'better-agy-swarm', version: '0.1.0' });
  assert.deepEqual(initialized.capabilities, { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': {} } });
  assert.deepEqual((await rpc('ping')).result, {});
  const tools = (await rpc('tools/list')).result.tools;
  assert.deepEqual(tools.filter(tool => !tool._meta?.ui?.visibility).map(tool => tool.name), ['bswarm_init', 'bswarm_add', 'bswarm_post', 'bswarm_read', 'bswarm_status', 'bswarm_wait', 'bswarm_manage']);
  assert.deepEqual(tools.filter(tool => tool._meta?.ui?.visibility).map(tool => tool.name), ['ui_snapshot', 'ui_worker_detail', 'ui_direct_message', 'ui_worker_action', 'ui_post_coordinator']);
  for (const tool of tools.slice(7)) assert.deepEqual(tool._meta, { ui: { visibility: ['app'] } });
  assert.deepEqual(tools[0]._meta['com.google.antigravity/ui'].entrypoints, [{ type: 'aux_pane', title: 'Better Swarm' }, { type: 'global', title: 'Better Swarm' }]);
  const resource = (await rpc('resources/list')).result.resources[0];
  assert.equal(resource.uri, tools[0]._meta.ui.resourceUri);
  assert.equal(resource.mimeType, 'text/html;profile=mcp-app');
  const content = (await rpc('resources/read', { uri: resource.uri })).result.contents[0];
  assert.equal(content.mimeType, resource.mimeType);
  assert.match(content.text, /<!doctype html>/i);
  assert.deepEqual(content._meta, { ui: { csp: {} } });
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

test('MCP stdio full workflow including shards, external CLI, channels and Markdown export', async t => {
  const f = fixture(t);
  const call = toolCaller(stdio(t, f.env));
  const empty = await call('bswarm_init');
  assert.equal(empty.swarm, null);
  assert.equal(board.listSwarms({ env: f.env }).length, 0);
  const created = await call('bswarm_init', { title: 'MCP run', repo_root: f.repo, swarm_id: 'mcp-run', conversation_id: 'conv-run' });
  const id = created.swarm.swarmId;
  assert.equal((await call('bswarm_init')).swarm.swarmId, id);
  const renamed = await call('bswarm_init', { title: 'Renamed', conversation_id: 'conv-run' });
  assert.equal(renamed.swarm.swarmId, id);
  assert.equal(board.listSwarms({ env: f.env }).length, 1);
  const native = await call('bswarm_add', { name: 'native', brief: 'Review the changes' });
  assert.match(native.nativePrompt, /Review the changes/);
  const shard = await call('bswarm_add', { name: 'review', brief: 'Review', tasks: ['One', 'Two'], workspace: 'share', no_spawn: true });
  assert.deepEqual(shard.members.map(result => result.member.name), ['review-1', 'review-2']);
  assert.notEqual(shard.members[0].member.workspace, shard.members[1].member.workspace);
  const external = await call('bswarm_add', { name: 'external', engine: 'codex', brief: 'Implement', extra_args: ['--example'] });
  assert.equal(external.wakeup.spawned, true);
  await eventually(() => board.getSwarmState(id, { env: f.env }).members.external.status === 'waiting');
  assert.equal(readJsonl(f.env.CAPTURE)[0].worker, '1');
  const posted = await call('bswarm_post', { text: '@native first' });
  assert.equal(posted.sender, 'coordinator');
  assert.ok((await call('bswarm_read', { since_seq: posted.seq - 1 })).messages.some(message => message.seq === posted.seq));
  const status = await call('bswarm_status');
  assert.equal(status.roster.length, 5);
  assert.ok(status.providers.some(provider => provider.id === 'codex' && provider.available));
  assert.equal((await call('bswarm_status', { include_providers: false })).providers, undefined);
  const switched = await call('bswarm_manage', { action: 'switch', name: 'external', engine: 'claude', model: 'test-model', reset_session: true });
  assert.equal(switched.engine, 'claude');
  assert.equal(switched.sessionId, null);
  writeFileSync(path.join(f.repo, 'new.txt'), 'change\n');
  assert.ok((await call('bswarm_manage', { action: 'diff', name: 'native' })).changedFiles.includes('new.txt'));
  for (const action of ['channel_create', 'channel_join', 'channel_leave', 'channel_archive']) await call('bswarm_manage', { action, channel: 'review', name: 'native' });
  const archive = (await call('bswarm_manage', { action: 'export' })).markdown;
  for (const text of ['# Renamed', '## Roster', '## Diffs', '## Board transcript', '@native first', 'mock reply']) assert.ok(archive.includes(text));
  assert.equal((await call('bswarm_manage', { action: 'kill', name: 'review-1' })).status, 'killed');
  assert.equal((await call('bswarm_manage', { action: 'close' })).closed, true);
});

test('MCP app tools include weighted graph, ETag, live logs, transcript, diff and direct follow-up', async t => {
  const f = fixture(t);
  const call = toolCaller(programmatic(f.env));
  await call('bswarm_init', { title: 'App', swarm_id: 'app', repo_root: f.repo });
  await call('bswarm_add', { name: 'worker', engine: 'codex', brief: 'Work' });
  await eventually(() => board.getSwarmState('app', { env: f.env }).members.worker.status === 'waiting');
  await call('ui_post_coordinator', { swarm_id: 'app', text: '@worker continue' });
  await eventually(() => board.getSwarmState('app', { env: f.env }).members.worker.turnCount === 2 && board.getSwarmState('app', { env: f.env }).members.worker.status === 'waiting');
  await stopWorkerProcess({ swarmId: 'app', memberName: 'worker', env: f.env });
  const snap = await call('ui_snapshot', { swarm_id: 'app' });
  assert.equal(snap.graph.edges.find(edge => edge.from === 'coordinator' && edge.to === 'worker').count, 2);
  assert.equal(snap.graph.edges[0].seqs.length, 2);
  assert.equal((await call('ui_snapshot', { swarm_id: 'app', etag: snap.etag })).unchanged, true);
  assert.equal((await call('ui_snapshot', { swarm_id: 'app', since_seq: snap.swarm.lastSeq })).messages.length, 0);
  writeFileSync(path.join(f.repo, 'changed.txt'), 'changed');
  const detail = await call('ui_worker_detail', { swarm_id: 'app', name: 'worker', log_limit: 3 });
  assert.equal(detail.logs.length, 3);
  assert.equal(detail.member.sessionId, 'mock-thread');
  assert.ok(detail.summary.steps);
  assert.match(detail.takeoverCommand, /codex.*resume.*mock-thread/);
  assert.ok(detail.diff.changedFiles.includes('changed.txt'));
  assert.deepEqual(detail.nativeTranscript, []);
  const count = board.getSwarmState('app', { env: f.env }).lastSeq;
  assert.equal((await call('ui_direct_message', { swarm_id: 'app', name: 'worker', text: 'Private follow-up' })).queued, true);
  await eventually(() => readJsonl(path.join(f.env.BSWARM_DATA_DIR, 'swarms/app/logs/worker.direct.jsonl')).length === 1);
  await eventually(() => board.getSwarmState('app', { env: f.env }).members.worker.status === 'waiting');
  assert.equal(board.getSwarmState('app', { env: f.env }).lastSeq, count);
  assert.equal((await call('ui_worker_detail', { swarm_id: 'app', name: 'worker' })).directMessages[0].request, 'Private follow-up');
  await call('bswarm_add', { name: 'native', brief: 'Native work' });
  await board.joinMember('app', { name: 'native', conversationId: 'native-conv', env: f.env });
  const transcriptDir = path.join(f.temp, '.gemini/antigravity/brain/native-conv/.system_generated/logs');
  mkdirSync(transcriptDir, { recursive: true });
  writeFileSync(path.join(transcriptDir, 'transcript.jsonl'), '{"text":"hello"}\n{"text":"last"}\n');
  assert.deepEqual((await call('ui_worker_detail', { swarm_id: 'app', name: 'native', log_limit: 1, include_diff: false })).nativeTranscript, [{ text: 'last' }]);
  await call('ui_worker_action', { swarm_id: 'app', action: 'retry', name: 'worker' });
  await eventually(() => board.getSwarmState('app', { env: f.env }).members.worker.turnCount === 4
    && board.getSwarmState('app', { env: f.env }).members.worker.status === 'waiting');
  await call('ui_direct_message', { swarm_id: 'app', name: 'worker', text: 'Again' });
  await eventually(() => readJsonl(path.join(f.env.BSWARM_DATA_DIR, 'swarms/app/logs/worker.direct.jsonl')).length === 2);
  assert.equal((await call('ui_worker_action', { swarm_id: 'app', action: 'switch', name: 'worker', engine: 'antigravity' })).engine, 'antigravity');
  assert.equal((await call('ui_worker_action', { swarm_id: 'app', action: 'kill', name: 'worker' })).status, 'killed');
  assert.equal((await call('ui_worker_action', { swarm_id: 'app', action: 'close' })).closed, true);
});

test('MCP recursion guard covers management and app mutations, with read-only access', async t => {
  const f = fixture(t);
  await board.createSwarm({ swarmId: 'guard', repoRoot: f.repo, env: f.env });
  const rpc = programmatic({ ...f.env, BSWARM_WORKER: '1', BSWARM_SWARM_ID: 'guard' });
  for (const [name, args] of [
    ['bswarm_init', {}], ['bswarm_add', { name: 'nested', brief: 'Nested' }],
    ...['switch', 'kill', 'close', 'channel_create', 'channel_join', 'channel_leave', 'channel_archive'].map(action => ['bswarm_manage', { action }]),
    ['ui_worker_action', { swarm_id: 'guard', action: 'retry', name: 'nested' }],
  ]) {
    const result = (await rpc('tools/call', { name, arguments: args })).result;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /Recursion guard/);
  }
  const unbound = programmatic({ ...f.env, BSWARM_WORKER: '1', BSWARM_SWARM_ID: '' });
  assert.match((await unbound('tools/call', { name: 'bswarm_manage', arguments: { action: 'close' } })).result.content[0].text, /Recursion guard/);
  assert.ok((await toolCaller(rpc)('bswarm_manage', { action: 'export' })).markdown);
  assert.equal((await toolCaller(rpc)('bswarm_status')).roster.length, 1);
});

test('MCP protocol errors, schema validation, HTML override and reactive wait', async t => {
  const f = fixture(t);
  const html = path.join(f.temp, 'board.html');
  writeFileSync(html, '<!doctype html><title>Custom</title>');
  const handle = createMcpHandler({ env: { ...f.env, BSWARM_BOARD_HTML: html } });
  assert.equal((await handle({})).error.code, -32600);
  assert.equal(await handle({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
  assert.equal((await handle({ jsonrpc: '2.0', id: 1, method: 'missing' })).error.code, -32601);
  assert.match((await handle({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri: 'ui://better-agy-swarm/board.html' } })).result.contents[0].text, /Custom/);
  const rpc = programmatic(f.env);
  const call = toolCaller(rpc);
  await call('bswarm_init', { swarm_id: 'wait', repo_root: f.repo });
  for (const args of [{ text: 1 }, { text: 'valid', extra: true }, {}]) assert.equal((await rpc('tools/call', { name: 'bswarm_post', arguments: args })).result.isError, true);
  await call('bswarm_add', { name: 'native', brief: 'Work' });
  const waiting = call('bswarm_wait', { swarm_id: 'wait', since_seq: 1, timeout_ms: 0 });
  await delay(25);
  await board.postMessage('wait', { sender: 'native', text: '@coordinator [done] Finished', env: f.env });
  assert.equal((await waiting).reason, 'messages');
});

function installAgentApi(f) {
  const file = path.join(f.bin, 'agentapi');
  writeFileSync(file, `#!${process.execPath}
require('node:fs').appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2))+'\\n');
`, { mode: 0o755 });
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
test('Wake sidecar debounces, deduplicates, persists cursor and ignores closed swarms', async t => {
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
  await board.updateMember('wake', { name: 'worker', patch: { status: 'error', error: 'Permission denied' }, env: f.env });
  await eventually(() => readJsonl(f.env.CAPTURE).length === 2);
  assert.match(readJsonl(f.env.CAPTURE)[1][2], /Permission denied/);
  await delay(150);
  assert.equal(readJsonl(f.env.CAPTURE).length, 2);
  await board.updateMember('wake', { name: 'worker', patch: { status: 'error', error: 'Different error' }, env: f.env });
  await eventually(() => readJsonl(f.env.CAPTURE).length === 3);
  await board.addMember('wake', { name: 'second', engine: 'codex', brief: 'Work', env: f.env });
  await board.updateMember('wake', { name: 'second', patch: { status: 'error', error: 'Second error' }, env: f.env });
  await eventually(() => readJsonl(f.env.CAPTURE).length === 4);
  assert.doesNotMatch(readJsonl(f.env.CAPTURE)[3][2], /Different error/);
  await board.updateMember('wake', { name: 'second', patch: { status: 'waiting', error: null }, env: f.env });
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
