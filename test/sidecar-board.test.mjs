import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverVariants, extractCodexModels, extractModelFields } from '../src/l2-providers/discover.mjs';
import { providerConfigPath, providerSummary, resolveEngineAndVariant, upsertVariant, deleteVariant, upsertCustomProvider } from '../src/l2-providers/registry.mjs';
import { buildTurnCommand } from '../src/l2-providers/adapters/codex.mjs';
import { createBoardApiHandler, createStandaloneServer } from '../sidecars/board/main.mjs';
import { createMcpHandler } from '../src/l3-surfaces/mcp-server.mjs';
import * as board from '../src/l1-board/board.mjs';
import { stopWorkerProcess } from '../src/l2-providers/runner.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
function fixture(t) {
  mkdirSync(path.join(root, '.bswarm-tmp'), { recursive: true });
  const temp = mkdtempSync(path.join(root, '.bswarm-tmp/sidecar-test-'));
  const home = path.join(temp, 'home');
  const repo = path.join(temp, 'repo');
  const bin = path.join(temp, 'bin');
  mkdirSync(repo); mkdirSync(bin); mkdirSync(home);
  const env = { ...process.env, HOME: home, USERPROFILE: home, APPDATA: path.join(home, 'appdata'), XDG_CONFIG_HOME: path.join(home, '.config'),
    BSWARM_DATA_DIR: path.join(temp, 'data'), PLUGIN_DATA: '', ANTIGRAVITY_CONVERSATION_ID: '', BSWARM_SWARM_ID: '', BSWARM_WORKER: '',
    PATH: bin + path.delimiter + process.env.PATH, CAPTURE: path.join(temp, 'capture.jsonl') };
  const git = args => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init']); git(['config', 'user.name', 'Fixture']); git(['config', 'user.email', 'fixture@localhost']);
  writeFileSync(path.join(repo, 'hello.txt'), 'hello\n'); git(['add', '.']); git(['commit', '-m', 'initial']);
  t.after(async () => {
    for (const swarm of board.listSwarms({ env })) for (const name of Object.keys(swarm.members)) if (name !== 'coordinator') await stopWorkerProcess({ swarmId: swarm.swarmId, memberName: name, env });
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  function put(file, text) { const target = path.join(home, file); mkdirSync(path.dirname(target), { recursive: true }); writeFileSync(target, text); return target; }
  const script = path.join(bin, 'codex.cjs');
  writeFileSync(script, [
    "const fs = require('node:fs'); fs.readFileSync(0, 'utf8'); fs.appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2))+'\\n');",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'toy-session'}));",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'[done] toy delivery'}}));",
    "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:2,output_tokens:1}}));",
  ].join('\n'));
  if (process.platform === 'win32') writeFileSync(path.join(bin, 'codex.cmd'), '@echo off\r\n"' + process.execPath + '" "' + script + '" %*\r\n');
  else writeFileSync(path.join(bin, 'codex'), '#!/bin/sh\nexec "' + process.execPath + '" "' + script + '" "$@"\n', { mode: 0o755 });
  return { env, repo, git, put, api: createBoardApiHandler({ env }) };
}
async function eventually(check, label) {
  for (let attempt = 0; attempt < 320; attempt++) {
    const value = check();
    if (value) return value;
    await delay(25);
  }
  assert.fail('Timed out waiting for ' + label);
}

// Fake secrets expose accidental disclosure without consulting real credentials.
test('discovery extracts approved models and Codex profiles and leaves CLI files untouched', t => {
  const f = fixture(t);
  const secret = 'FAKE_SECRET_DO_NOT_RETURN_7391';
  const files = [
    f.put('.codex/config.toml', 'model = "astra6"\nmodel_reasoning_effort = "high"\napi_key = "' + secret + '"\n[profiles."sol6.2"]\nmodel = "sol6.2"\nmodel_reasoning_effort = "xhigh"\n[model_providers.private]\nmodel = "' + secret + '"\nheaders = { key = "' + secret + '" }\n'),
    f.put('.claude/settings.json', JSON.stringify({ model: 'sonnet-local', env: { model: secret, ANTHROPIC_AUTH_TOKEN: secret }, apiKeyHelper: secret })),
    f.put('.config/opencode/opencode.jsonc', '{ // local config\n"model":"local/large", "small_model":"local/small", "provider":{"model":"' + secret + '"}, "token":"' + secret + '" }'),
  ];
  const before = files.map(file => readFileSync(file, 'utf8'));
  const result = discoverVariants({ env: f.env });
  assert.equal(result.codex.find(v => v.id === 'codex-sol6.2').profile, 'sol6.2');
  assert.equal(result.codex.find(v => v.id === 'codex-astra6').reasoningEffort, 'high');
  assert.equal(result.claude[0].model, 'sonnet-local');
  assert.equal(result.opencode.length, 2);
  assert.ok(!JSON.stringify(providerSummary({ env: f.env, includeUnavailable: true })).includes(secret));
  assert.deepEqual(files.map(file => readFileSync(file, 'utf8')), before);
  assert.deepEqual(extractModelFields('{"env":{"nested":[{"model":"hidden"}]},"model":"visible"}'), { model: 'visible' });
  assert.deepEqual(extractModelFields('broken'), {});
  const toml = extractCodexModels([
    'model = "top-only"', 'notes = """', 'model = "' + secret + '"', '"""',
    'headers = [', '{ model = "' + secret + '" }', ']',
    '[[unrelated]]', 'model = "' + secret + '"', '[profiles.review]', 'model = "profile-only"',
    '[profiles.review.extra]', 'model = "' + secret + '"',
  ].join('\n'));
  assert.deepEqual(toml.default, { model: 'top-only' });
  assert.deepEqual(toml.profiles.review, { model: 'profile-only' });
  assert.ok(!JSON.stringify(toml).includes(secret));
  f.put('.codex/config.toml', 'model = invalid');
  assert.equal(discoverVariants({ env: f.env }).codex.length, 0);
});

test('variant CRUD is atomic, validates fields, supports custom engines and default passthrough', async t => {
  const f = fixture(t);
  await Promise.all([
    upsertVariant('codex', { id: 'codex-astra6', model: 'astra6', accent: '#aaccee' }, { env: f.env }),
    upsertVariant('codex', { id: 'codex-sol6.2', profile: 'sol6.2', reasoningEffort: 'high', extraArgs: ['--sandbox', 'workspace-write'] }, { env: f.env }),
  ]);
  const configPath = providerConfigPath({ env: f.env });
  assert.equal(JSON.parse(readFileSync(configPath)).providers.codex.variants.length, 2);
  if (process.platform !== 'win32') assert.equal(statSync(configPath).mode & 0o777, 0o600);
  assert.equal(resolveEngineAndVariant('codex', { env: f.env }).model, null);
  assert.ok(!buildTurnCommand({ cwd: f.repo, ...resolveEngineAndVariant('codex', { env: f.env }) }).args.includes('-m'));
  const selected = resolveEngineAndVariant('codex-sol6.2', { env: f.env });
  assert.equal(selected.engine, 'codex'); assert.equal(selected.profile, 'sol6.2');
  const command = buildTurnCommand({ cwd: f.repo, ...selected });
  assert.ok(command.args.includes('-p')); assert.ok(command.args.includes('model_reasoning_effort="high"'));
  assert.equal(resolveEngineAndVariant({ variant: 'codex-astra6' }, { env: f.env }).model, 'astra6');
  await upsertVariant('codex', { id: 'codex-astra6', enabled: false }, { env: f.env });
  assert.throws(() => resolveEngineAndVariant('codex-astra6', { env: f.env }), /disabled/);
  await upsertVariant('codex', { id: 'codex-astra6', enabled: true }, { env: f.env });
  const reenabled = resolveEngineAndVariant('codex-astra6', { env: f.env });
  assert.equal(reenabled.model, 'astra6');
  assert.equal(reenabled.variantAccent, '#aaccee');
  for (const value of [{ id: '../bad' }, { id: 'valid', env: { TOKEN: 'secret' } }, { id: 'valid', extraArgs: ['--api-key=secret'] }, { id: 'valid', accent: 'url(bad)' }]) await assert.rejects(upsertVariant('codex', value, { env: f.env }));
  await upsertCustomProvider({ id: 'toy', bin: 'toy', args: ['{{prompt}}'], visual: { color: '#6699aa' } }, { env: f.env });
  assert.equal(resolveEngineAndVariant('toy', { env: f.env }).engine, 'toy');
  await deleteVariant('codex', 'codex-astra6', { env: f.env });
  assert.throws(() => resolveEngineAndVariant('codex-astra6', { env: f.env }), /Unknown/);
});


test('Sidecar handler validates inputs and renders an empty board without an active swarm', async t => {
  const { api } = fixture(t);
  const empty = api.getSwarm();
  assert.equal(empty.activeSwarmId, null);
  assert.equal(empty.swarm, null);
  assert.deepEqual(empty.messages, []);
  assert.deepEqual(api.getRaw(), { swarmId: null, raw: { members: '', board: '' } });
  assert.ok(api.getProviders().providers.some(provider => provider.id === 'codex'));
  const bad = [
    ['getProviders', { unknown: 1 }], ['getSwarm', { since_seq: [] }], ['getSwarm', { since_seq: '-1' }],
    ['getSwarm', { omitRaw: 'maybe' }], ['getRaw', { swarmId: 4 }], ['getWorkerDetail', { name: 'worker', log_limit: null }],
    ['saveVariant', { engine: 'codex', variant: [] }], ['removeVariant', { engine: 'codex' }], ['saveCustomProvider', { provider: 'toy' }],
    ['addWorker', { name: 'worker', brief: '' }], ['addWorker', { name: 'worker', brief: 'toy', extra_args: 'one' }],
    ['postCoordinator', { text: ['invalid'] }], ['directMessage', { name: 'worker' }], ['workerAction', { action: 'unknown' }],
  ];
  for (const [name, data] of bad) await assert.rejects(async () => api[name](data), /Unknown field|Invalid|Expected|is required|Unsupported/);
  const missingSwarm = [
    ['getWorkerDetail', { name: 'worker' }], ['postCoordinator', { text: 'toy' }],
    ['directMessage', { name: 'worker', text: 'toy' }], ['workerAction', { action: 'close' }],
    ['addWorker', { name: 'worker', brief: 'toy' }],
  ];
  for (const [name, data] of missingSwarm) await assert.rejects(async () => api[name](data), /No active swarm/);
});

test('Sidecar handler supports incremental snapshots, native transcript, diff and worktree cleanup', async t => {
  const f = fixture(t);
  const { env, api } = f;
  const swarmId = 'toy-native';
  await board.createSwarm({ swarmId, title: 'Native fixture', repoRoot: f.repo, conversationId: 'coord-native', env });
  const initial = api.getSwarm({ conversationId: 'coord-native' });
  assert.equal(initial.activeSwarmId, swarmId);
  assert.equal(initial.head, 0);
  const added = await api.addWorker({ swarmId, name: 'native', brief: 'Check a toy document', engine: 'antigravity', variant: 'antigravity-pro', workspace: 'share' });
  const { workspace, branch } = added.member;
  assert.equal(added.member.variant, 'antigravity-pro');
  assert.equal(added.member.managed, true);
  assert.ok(existsSync(workspace));
  await board.joinMember(swarmId, { name: 'native', conversationId: 'native-conv', env });
  f.put('.gemini/fixture/brain/native-conv/.system_generated/logs/transcript.jsonl', '{"text":"first"}\n{"text":"last native message"}\n');
  writeFileSync(path.join(workspace, 'hello.txt'), 'edited in native worktree\n');
  const first = api.getSwarm({ swarmId });
  assert.equal(first.messages.length, 1);
  assert.equal(first.swarm.members.native.variant, 'antigravity-pro');
  assert.equal(first.swarm.members.native.visual.creature, 'bee');
  assert.equal(first.swarm.members.native.changedFileCount, 1);
  assert.equal(first.graph.edges[0].to, 'native');
  assert.equal(api.getSwarm({ swarmId, etag: first.etag }).unchanged, true);
  const done = await board.postMessage(swarmId, { sender: 'native', text: '[done] @coordinator See #1', env });
  const next = api.getSwarm({ swarmId, since_seq: first.head, etag: first.etag, omitRaw: '1' });
  assert.equal(next.delta, true);
  assert.deepEqual(next.messages, [done]);
  assert.equal(next.totalMessages, 2);
  assert.notEqual(next.etag, first.etag);
  assert.equal(next.raw, undefined);
  assert.equal(next.overview.milestones[0].seq, done.seq);
  const detail = api.getWorkerDetail({ swarmId, name: 'native', log_limit: 1 });
  assert.deepEqual(detail.nativeTranscript, [{ text: 'last native message' }]);
  assert.deepEqual(detail.diff.changedFiles, ['hello.txt']);
  assert.match(detail.diff.diff, /edited in native worktree/);
  const minimal = api.getWorkerDetail({ swarmId, name: 'native', log_limit: 0, include_diff: '0' });
  assert.deepEqual(minimal.nativeTranscript, []);
  assert.equal(minimal.diff, null);
  const raw = api.getRaw({ swarmId });
  assert.equal(JSON.parse(raw.raw.members).members.native.variant, 'antigravity-pro');
  assert.match(raw.raw.board, /See #1/);
  assert.match((await api.workerAction({ swarmId, action: 'export' })).markdown, /See #1/);
  assert.equal((await api.workerAction({ swarmId, action: 'kill', name: 'native' })).status, 'killed');
  assert.equal(existsSync(workspace), false);
  assert.ok(!f.git(['branch', '--list', branch]).trim());
  assert.equal((await api.workerAction({ swarmId, action: 'close' })).closed, true);
});

test('MCP and CLI dispatch a variant ID or explicit variant and persist switches', async t => {
  const f = fixture(t);
  const { env } = f;
  await upsertVariant('codex', { id: 'codex-astra6', model: 'astra6' }, { env });
  await upsertVariant('codex', { id: 'codex-sol6.2', profile: 'sol6.2' }, { env });
  const mcp = createMcpHandler({ env });
  async function tool(name, args) {
    const { result } = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.ok(!result.isError, JSON.stringify(result.content));
    return result.structuredContent;
  }
  const swarm_id = 'surface-toy';
  const initialized = await tool('bswarm_init', { swarm_id, repo_root: f.repo, title: 'Surface fixture' });
  assert.ok(initialized.providers.find(p => p.id === 'codex').variants.some(v => v.id === 'codex-astra6'));
  assert.match(initialized.open_board, /sidecar:\/\/better-agy-swarm\/board/);
  const added = await tool('bswarm_add', { swarm_id, name: 'from-mcp', brief: 'Toy task', engine: 'codex-astra6', no_spawn: true });
  assert.equal(added.member.model, 'astra6');
  const switched = await tool('bswarm_manage', { swarm_id, action: 'switch', name: 'from-mcp', variant: 'codex-sol6.2', reset_session: true });
  assert.equal(switched.engine, 'codex');
  assert.equal(switched.profile, 'sol6.2');
  assert.equal(switched.model, null);
  const status = await tool('bswarm_status', { swarm_id });
  assert.equal(status.roster.find(m => m.name === 'from-mcp').variant, 'codex-sol6.2');
  const cli = (...args) => JSON.parse(execFileSync(process.execPath, [path.join(root, 'bin/bswarm'), ...args, '--swarm', swarm_id, '--json'], { env, cwd: f.repo, encoding: 'utf8' }));
  assert.equal(cli('add', '--name', 'from-cli', '--brief', 'Toy task', '--variant', 'codex-sol6.2', '--no-spawn').member.profile, 'sol6.2');
  assert.equal(cli('switch', '--name', 'from-cli', '--engine', 'codex-astra6').model, 'astra6');
  assert.equal(cli('switch', '--name', 'from-cli', '--variant', 'antigravity-flash').engine, 'antigravity');
  const state = board.getSwarmState(swarm_id, { env });
  assert.equal(state.members['from-cli'].variant, 'antigravity-flash');
  assert.equal(state.members['from-mcp'].variant, 'codex-sol6.2');
});

test('Standalone HTTP serves all assets and routes and dispatches actual mock CLI turns', async t => {
  const f = fixture(t);
  const { env } = f;
  const swarmId = 'http-toy';
  const server = createStandaloneServer({ env });
  server.listen(0, '127.0.0.1');
  t.after(() => new Promise(resolve => server.close(resolve)));
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + server.address().port;
  async function request(route, method = 'GET', data, expected = 200, headers = {}) {
    const response = await fetch(base + route, { method, headers: { 'content-type': 'application/json', ...headers }, ...(data === undefined ? {} : { body: JSON.stringify(data) }) });
    const body = await response.json();
    assert.equal(response.status, expected, JSON.stringify(body));
    return body;
  }
  for (const asset of ['/', '/preload.js', '/styles.css', '/creatures.js', '/graph.js', '/agents.js', '/inspector.js', '/app.js']) {
    const res = await fetch(base + asset);
    assert.equal(res.status, 200, asset);
    assert.ok((await res.text()).length > 30, asset);
  }
  assert.equal((await request('/api/swarm')).swarm, null);
  assert.ok((await request('/api/providers')).providers.find(p => p.id === 'codex').available);
  await request('/api/providers/custom', 'POST', { provider: { id: 'toy', bin: 'toy', visual: { color: '#334455' } } });
  await request('/api/providers/variant', 'POST', { engine: 'toy', variant: { id: 'toy-small', model: 'small' } });
  await request('/api/providers/variant', 'DELETE', { engine: 'toy', id: 'toy-small' });
  await request('/api/providers/variant', 'POST', { engine: 'codex', variant: { id: 'codex-http', model: 'toy-model', profile: 'toy-profile', reasoningEffort: 'high', extraArgs: ['--sandbox', 'workspace-write'] } });
  assert.ok((await request('/api/providers')).providers.find(p => p.id === 'toy'));
  await request('/api/post', 'POST', { text: 'hello' }, 400);
  await request('/api/swarm?since_seq=bad', 'GET', undefined, 400);
  await request('/api/providers', 'POST', {}, 405);
  await request('/api/missing', 'GET', undefined, 404);
  await request('/api/providers', 'GET', undefined, 403, { origin: 'http://example.invalid' });
  await request('/api/post', 'POST', { text: 'hello' }, 415, { 'content-type': 'text/plain' });
  await request('/api/post', 'POST', { text: 'x'.repeat(66000) }, 413);
  assert.equal((await fetch(base + '/api/post', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{' })).status, 400);
  await board.createSwarm({ swarmId, title: 'HTTP fixture', repoRoot: f.repo, env });
  const worker = 'mock-codex';
  const { member } = await request('/api/worker/add', 'POST', { swarmId, name: worker, brief: 'Run the toy task', variant: 'codex-http', workspace: 'share' });
  assert.equal(member.engine, 'codex');
  assert.ok(member.managed);
  const finished = count => eventually(() => {
    const m = board.getSwarmState(swarmId, { env }).members[worker];
    return m.status === 'waiting' && m.turnCount >= count && m;
  }, 'mock CLI turn ' + count);
  assert.equal((await finished(1)).sessionId, 'toy-session');
  writeFileSync(path.join(member.workspace, 'hello.txt'), 'mock change\n');
  const detailRoute = '/api/worker?swarmId=' + swarmId + '&name=' + worker;
  const first = await request(detailRoute);
  assert.ok(first.logs.length);
  assert.match(first.diff.diff, /mock change/);
  assert.match(JSON.stringify(first.takeoverCommand), /toy-session/);
  const before = await request('/api/swarm?swarmId=' + swarmId);
  assert.ok(before.messages.some(m => m.done));
  await request('/api/post', 'POST', { swarmId, text: '@' + worker + ' follow up' });
  await finished(2);
  const delta = await request('/api/swarm?swarmId=' + swarmId + '&since_seq=' + before.head + '&etag=' + before.etag);
  assert.ok(delta.messages.length >= 2 && delta.messages.every(m => m.seq > before.head));
  await request('/api/direct', 'POST', { swarmId, name: worker, text: 'Private correction' });
  await finished(3);
  const direct = await request(detailRoute);
  assert.equal(direct.directMessages.at(-1).request, 'Private correction');
  assert.match(direct.directMessages.at(-1).reply, /toy delivery/);
  await request('/api/worker/action', 'POST', { swarmId, name: worker, action: 'switch', variant: 'codex-default', resetSession: true });
  await request('/api/worker/action', 'POST', { swarmId, name: worker, action: 'retry' });
  await finished(4);
  const capture = readFileSync(env.CAPTURE, 'utf8').trim().split('\n').map(JSON.parse);
  assert.equal(capture.length, 4);
  assert.ok(capture[0].includes('-p') && capture[0].includes('toy-profile'));
  assert.ok(capture[0].includes('-m') && capture[0].includes('toy-model'));
  assert.ok(capture[0].includes('model_reasoning_effort="high"') && capture[0].includes('workspace-write'));
  assert.ok(capture[1].includes('resume') && capture[1].includes('toy-session'));
  assert.ok(capture[2].includes('resume'));
  assert.ok(!['resume', '-p', '-m', '--sandbox'].some(arg => capture[3].includes(arg)));
  const raw = await request('/api/swarm/raw?swarmId=' + swarmId);
  assert.match(raw.raw.board, /toy delivery/);
  assert.equal(JSON.parse(raw.raw.members).members[worker].variant, 'codex-default');
  const archive = await request('/api/worker/action', 'POST', { swarmId, action: 'export' });
  assert.match(archive.markdown, /HTTP fixture/);
  assert.match(archive.markdown, /toy delivery/);
  await request('/api/worker/action', 'POST', { swarmId, name: worker, action: 'kill' });
  assert.equal(existsSync(member.workspace), false);
  assert.ok(!f.git(['branch', '--list', member.branch]).trim());
  assert.equal((await request('/api/worker/action', 'POST', { swarmId, action: 'close' })).closed, true);
});
