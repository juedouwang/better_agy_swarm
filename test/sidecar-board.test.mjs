import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync, statSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { discoverVariants, extractCodexModels, extractModelFields } from '../src/l2-providers/discover.mjs';
import { providerConfigPath, providerSummary, resolveEngineAndVariant, upsertVariant, deleteVariant, upsertCustomProvider } from '../src/l2-providers/registry.mjs';
import { buildTurnCommand } from '../src/l2-providers/adapters/codex.mjs';
import { createBoardApiHandler, createStandaloneServer } from '../sidecars/board/main.mjs';
import { createMcpHandler } from '../src/l3-surfaces/mcp-server.mjs';
import * as board from '../src/l1-board/board.mjs';
import * as batchStore from '../src/l1-board/batch-store.mjs';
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
  const installStub = (name, js) => {
    const file = path.join(bin, `${name}.cjs`);
    writeFileSync(file, js);
    if (process.platform === 'win32') writeFileSync(path.join(bin, `${name}.cmd`), '@echo off\r\n"' + process.execPath + '" "' + file + '" %*\r\n');
    else writeFileSync(path.join(bin, name), '#!/bin/sh\nexec "' + process.execPath + '" "' + file + '" "$@"\n', { mode: 0o755 });
  };
  installStub('codex', [
    "const fs = require('node:fs'); fs.readFileSync(0, 'utf8'); fs.appendFileSync(process.env.CAPTURE, JSON.stringify(process.argv.slice(2))+'\\n');",
    "console.log(JSON.stringify({type:'thread.started',thread_id:'toy-session'}));",
    "console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'[done] toy delivery'}}));",
    "console.log(JSON.stringify({type:'turn.completed',usage:{input_tokens:2,output_tokens:1}}));",
  ].join('\n'));
  installStub('agy', "if (process.argv[2] === 'models') { console.log('gemini-4-neon-high\\tGemini 4 Neon (High)\\ngemini-4-neon-low\\tGemini 4 Neon (Low)\\ngemini-pro-orchestrator-neon\\tOrchestrator (Neon)'); }");
  installStub('opencode', "if (process.argv[2] === 'models') { console.log('opencode/mock-model'); }");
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

test('discovery extracts approved models and Codex profiles and leaves CLI files untouched', t => {
  const f = fixture(t);
  const secret = 'FAKE_SECRET_DO_NOT_RETURN_7391';
  const files = [
    f.put('.codex/config.toml', 'model = "astra6"\nmodel_catalog_json = "custom-catalog.json"\nmodel_reasoning_effort = "high"\napi_key = "' + secret + '"\n[profiles."sol6.2"]\nmodel = "sol6.2"\nmodel_reasoning_effort = "xhigh"\n[model_providers.private]\nmodel = "' + secret + '"\nheaders = { key = "' + secret + '" }\n'),
    f.put('.codex/custom-catalog.json', JSON.stringify({
      models: [
        { slug: 'gpt-6.2-astra', display_name: 'gpt-6.2-astra', visibility: 'list', default_reasoning_level: 'high', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }, { effort: 'ultra' }] },
        { slug: 'hidden-model', display_name: 'Hidden', visibility: 'hide', default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }] },
      ],
    })),
    f.put('.codex/models_cache.json', JSON.stringify({
      models: [
        { slug: 'stale-cache-model', display_name: 'Stale Cache', visibility: 'list', default_reasoning_level: 'medium', supported_reasoning_levels: [{ effort: 'medium' }] },
      ],
    })),
    f.put('.claude/settings.json', JSON.stringify({
      model: 'sonnet-local',
      env: {
        model: secret,
        ANTHROPIC_AUTH_TOKEN: secret,
        ANTHROPIC_MODEL: 'deepseek-flash[1M]',
        ANTHROPIC_DEFAULT_FABLE_MODEL: 'deepseek-v4-pro[1M]',
      },
      apiKeyHelper: secret,
    })),
    f.put('.config/opencode/opencode.jsonc', '{ // local config\n"model":"local/large", "small_model":"local/small", "provider":{"model":"' + secret + '"}, "token":"' + secret + '" }'),
  ];
  const before = files.map(file => readFileSync(file, 'utf8'));
  const result = discoverVariants({ env: f.env });
  assert.equal(result.codex.find(v => v.id === 'codex-sol6.2').profile, 'sol6.2');
  assert.equal(result.codex.find(v => v.id === 'codex-astra6').reasoningEffort, 'high');
  assert.equal(result.codex.find(v => v.id === 'codex-gpt-6.2-astra').model, 'gpt-6.2-astra');
  assert.equal(result.codex.find(v => v.id === 'codex-gpt-6.2-astra').reasoningEffort, 'high');
  assert.equal(result.codex.find(v => v.model === 'hidden-model'), undefined);
  assert.equal(result.claude[0].model, 'sonnet-local');
  assert.ok(result.claude.some(v => v.model === 'deepseek-flash[1M]'));
  assert.ok(result.claude.some(v => v.model === 'deepseek-v4-pro[1M]'));
  const cat = f.api.getProviderModels({ engine: 'codex', refresh: '1' });
  const astra62 = cat.models.find(m => m.id === 'gpt-6.2-astra');
  assert.ok(astra62 && astra62.supportedEfforts.includes('ultra') && astra62.group === '自定义目录');
  assert.equal(cat.models.find(m => m.id === 'hidden-model'), undefined);
  assert.equal(cat.models.find(m => m.id === 'stale-cache-model'), undefined);
  const claudeCat = f.api.getProviderModels({ engine: 'claude', refresh: '1' });
  assert.ok(claudeCat.models.some(m => m.id === 'deepseek-flash[1M]'));
  assert.ok(claudeCat.models.find(m => m.id === 'fable')?.label.includes('deepseek-v4-pro[1M]'));
  assert.equal(result.opencode.length, 2);
  assert.ok(!JSON.stringify(providerSummary({ env: f.env, includeUnavailable: true })).includes(secret));
  assert.ok(!JSON.stringify(f.api.getProviderModels({ refresh: '1' })).includes(secret));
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

test('variant CRUD is atomic, validates fields including capability, supports custom engines and default passthrough', async t => {
  const f = fixture(t);
  await Promise.all([
    upsertVariant('codex', { id: 'codex-astra6', model: 'astra6', accent: '#aaccee', capability: 'readonly' }, { env: f.env }),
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
  const astra = resolveEngineAndVariant({ variant: 'codex-astra6' }, { env: f.env });
  assert.equal(astra.model, 'astra6');
  assert.equal(astra.capability, 'readonly');
  await upsertVariant('codex', { id: 'codex-astra6', enabled: false }, { env: f.env });
  assert.throws(() => resolveEngineAndVariant('codex-astra6', { env: f.env }), /disabled/);
  await upsertVariant('codex', { id: 'codex-astra6', enabled: true }, { env: f.env });
  const reenabled = resolveEngineAndVariant('codex-astra6', { env: f.env });
  assert.equal(reenabled.model, 'astra6');
  assert.equal(reenabled.variantAccent, '#aaccee');
  for (const value of [{ id: '../bad' }, { id: 'valid', env: { TOKEN: 'secret' } }, { id: 'valid', extraArgs: ['--api-key=secret'] }, { id: 'valid', accent: 'url(bad)' }, { id: 'valid', capability: 'root' }]) {
    await assert.rejects(upsertVariant('codex', value, { env: f.env }));
  }
  await upsertCustomProvider({ id: 'toy', bin: 'toy', args: ['{{prompt}}'], visual: { color: '#6699aa' } }, { env: f.env });
  assert.equal(resolveEngineAndVariant('toy', { env: f.env }).engine, 'toy');
  await deleteVariant('codex', 'codex-astra6', { env: f.env });
  assert.throws(() => resolveEngineAndVariant('codex-astra6', { env: f.env }), /Unknown/);

  // Engine-level quick toggle disables entire species while preserving variants for re-enabling
  const off = await f.api.toggleProvider({ engine: 'codex', enabled: false });
  assert.deepEqual(off, { engine: 'codex', enabled: false });
  assert.equal(f.api.getProviders().providers.find(p => p.id === 'codex').enabled, false);
  assert.throws(() => resolveEngineAndVariant('codex', { env: f.env }), /disabled/);
  assert.throws(() => resolveEngineAndVariant('codex-sol6.2', { env: f.env }), /disabled/);
  const on = await f.api.toggleProvider({ engine: 'codex', enabled: true });
  assert.deepEqual(on, { engine: 'codex', enabled: true });
  assert.equal(f.api.getProviders().providers.find(p => p.id === 'codex').enabled, true);
  assert.equal(resolveEngineAndVariant('codex-sol6.2', { env: f.env }).profile, 'sol6.2');
  await assert.rejects(async () => f.api.toggleProvider({ engine: 'codex' }), /enabled is required/);
  await assert.rejects(async () => f.api.toggleProvider({ engine: 'nonexistent', enabled: false }), /Unknown/);
});

test('Sidecar handler validates inputs and renders an empty board without an active swarm', async t => {
  const { api } = fixture(t);
  const empty = api.getSwarm();
  assert.equal(empty.activeSwarmId, null);
  assert.equal(empty.swarm, null);
  assert.equal(empty.id, null);
  assert.deepEqual(empty.members, []);
  assert.deepEqual(empty.messages, []);
  assert.deepEqual(api.getRaw(), { conversationId: null, swarmId: null, swarm: null, raw: { members: '', board: '', view: '', plan: '' } });
  assert.ok(api.getProviders().providers.some(provider => provider.id === 'codex'));
  assert.ok(api.getProviderModels().engines.codex);
  const bad = [
    ['getProviders', { unknown: 1 }], ['getProviderModels', { refresh: 'maybe' }],
    ['getSwarm', { since_seq: [] }], ['getSwarm', { since_seq: '-1' }],
    ['getSwarm', { omitRaw: 'maybe' }], ['getRaw', { swarmId: 4 }], ['getWorkerDetail', { name: 'worker', log_limit: null }],
    ['saveVariant', { engine: 'codex', variant: [] }], ['removeVariant', { engine: 'codex' }], ['saveCustomProvider', { provider: 'toy' }],
    ['addWorker', { name: 'worker', brief: '' }], ['addWorker', { name: 'worker', brief: 'toy', extra_args: 'one' }],
    ['addWorker', { name: 'worker', brief: 'toy', capability: 'invalid' }], ['addWorker', { name: 'worker', brief: 'toy', n: 99 }],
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

test('Sidecar handler supports strict conversation scoping, tailing, pagination, delta, plan, error shape, native transcript and worktree cleanup', async t => {
  const f = fixture(t);
  const { env, api } = f;
  f.put('.codex/models_cache.json', JSON.stringify({
    models: [
      { slug: 'gpt-5.4', display_name: 'GPT-5.4', description: 'Flagship coding model', default_reasoning_level: 'high', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] },
    ],
  }));
  const catalog = api.getProviderModels({ engine: 'codex', refresh: '1' });
  assert.ok(catalog.models.some(m => m.id === 'gpt-5.4' && m.supportedEfforts.includes('high')));

  const swarmId = 'toy-native';
  await board.createSwarm({ swarmId, title: 'Native fixture', repoRoot: f.repo, conversationId: 'coord-native', env });

  // Unbound conversation sees clean empty state with no cross-conversation history leakage and rawTab off by default.
  const unbound = api.getSwarm({ conversationId: 'other-conv' });
  assert.equal(unbound.swarm, null);
  assert.equal(unbound.activeSwarmId, null);
  assert.equal(unbound.swarms, undefined);
  assert.equal(unbound.rawTab, false);
  assert.equal(api.getSwarm({ conversationId: 'other-conv', raw: '1' }).rawTab, true);

  // Explicit swarmId overrides empty state for voluntary inspection.
  const explicitOther = api.getSwarm({ conversationId: 'other-conv', swarmId });
  assert.equal(explicitOther.swarm, swarmId);
  assert.equal(explicitOther.member, null);

  const initial = api.getSwarm({ conversationId: 'coord-native' });
  assert.equal(initial.swarm, swarmId);
  assert.equal(initial.id, swarmId);
  assert.equal(initial.activeSwarmId, swarmId);
  assert.equal(initial.member, 'coordinator');
  assert.equal(initial.head, 0);

  const added = await api.addWorker({ swarmId, name: 'native', brief: 'Check a toy document', engine: 'antigravity', variant: 'antigravity-pro', capability: 'readonly', workspace: 'share' });
  const { workspace, branch } = added.member;
  assert.equal(added.member.variant, 'antigravity-pro');
  assert.equal(added.member.capability, 'readonly');
  assert.equal(added.member.managed, true);
  assert.ok(existsSync(workspace));
  await board.joinMember(swarmId, { name: 'native', conversationId: 'native-conv', env });
  f.put('.gemini/fixture/brain/native-conv/.system_generated/logs/transcript.jsonl', '{"text":"first"}\n{"text":"last native message"}\n');
  writeFileSync(path.join(workspace, 'hello.txt'), 'edited in native worktree\n');

  const first = api.getSwarm({ conversationId: 'native-conv' });
  assert.equal(first.swarm, swarmId);
  assert.equal(first.member, 'native');
  assert.equal(first.messages.length, 1);
  assert.equal(first.messages[0].agent, 'coordinator');
  assert.equal(first.messages[0].sender, 'coordinator');
  const nativeMember = first.members.find(m => m.name === 'native');
  assert.equal(nativeMember.variant, 'antigravity-pro');
  assert.equal(nativeMember.capability, 'readonly');
  assert.equal(nativeMember.external, false);
  assert.equal(nativeMember.visual.creature, 'bee');
  assert.equal(nativeMember.changedFileCount, 1);
  assert.equal(first.edges[0].to, 'native');
  assert.equal(api.getSwarm({ conversationId: 'native-conv', etag: first.etag }).unchanged, true);

  // Write plan via workerAction and verify raw.plan & snap.plan.
  await api.workerAction({ swarmId, action: 'plan', plan: { goal: { title: 'Ship v0.4', line: 'All green' }, tasks: { native: 'Check toy' }, threads: [{ id: 't1', title: 'Main', tasks: ['native'] }] } });
  const withPlan = api.getSwarm({ swarmId });
  assert.equal(withPlan.plan.goal.title, 'Ship v0.4');
  assert.match(withPlan.raw.plan, /Ship v0\.4/);

  // Test error worker mapping: native status='waiting', rawStatus='error', failure + systemAttention (preferring summary.rawError for detail).
  const extAdd = await api.addWorker({ swarmId, name: 'ext-err', brief: 'Check rawError detail', engine: 'codex', no_spawn: '1' });
  const extSummaryPath = path.join(env.BSWARM_DATA_DIR, 'swarms', swarmId, 'logs', `${extAdd.member.name}.summary.json`);
  mkdirSync(path.dirname(extSummaryPath), { recursive: true });
  writeFileSync(extSummaryPath, JSON.stringify({ error: 'Permission denied: PowerShell (×3)', rawError: '[{"tool_name":"PowerShell","reason":"denied"}]' }));
  await board.updateMember(swarmId, {
    name: extAdd.member.name,
    patch: { status: 'error', stopReason: 'permission_blocked', errorSummary: 'Permission denied: PowerShell (×3)', error: 'Permission denied: PowerShell (×3)' },
    env,
  });
  const errored = api.getSwarm({ swarmId });
  const errMem = errored.members.find(m => m.name === extAdd.member.name);
  assert.equal(errMem.status, 'waiting');
  assert.equal(errMem.rawStatus, 'error');
  assert.equal(errMem.failure.kind, 'error');
  assert.equal(errMem.failure.text, 'Permission denied: PowerShell (×3)');
  assert.equal(errMem.failure.detail, '[{"tool_name":"PowerShell","reason":"denied"}]');
  assert.equal(errored.systemAttention.length, 1);
  assert.equal(errored.systemAttention[0].kind, 'permission');
  assert.equal(errored.systemAttention[0].text, 'Permission denied: PowerShell (×3)');
  assert.equal(errored.systemAttention[0].detail, '[{"tool_name":"PowerShell","reason":"denied"}]');
  await api.workerAction({ swarmId, action: 'kill', name: extAdd.member.name });

  // Test tail + /api/swarm/messages pagination + native cursor delta.
  for (let i = 3; i <= 6; i++) {
    await board.postMessage(swarmId, { sender: i % 2 === 0 ? 'native' : 'coordinator', text: i === 6 ? '[done] @coordinator See #1' : `Update ${i}`, env });
  }
  const tailed = api.getSwarm({ swarmId, tail: 2, omitRaw: '1' });
  assert.equal(tailed.messages.length, 2);
  assert.equal(tailed.messagesOffset, 4);
  assert.equal(tailed.totalMessages, 6);
  assert.equal(tailed.raw, undefined);
  assert.ok(tailed.rosterKey);
  assert.ok(Array.isArray(tailed.pinnedMessages));

  const page = api.getSwarmMessages({ swarmId, before: tailed.messagesOffset, beforeSeq: tailed.messages[0].seq, rosterKey: tailed.rosterKey, limit: 2 });
  assert.equal(page.offset, 2);
  assert.equal(page.before, 4);
  assert.equal(page.messages.length, 2);
  assert.equal(page.messages[1].seq + 1, tailed.messages[0].seq);

  const stalePage = api.getSwarmMessages({ swarmId, before: 4, beforeSeq: 999, rosterKey: tailed.rosterKey });
  assert.equal(stalePage.stale, true);

  const appended = await board.postMessage(swarmId, { sender: 'native', text: '@coordinator Post 7', env });
  const deltaNative = api.getSwarm({ swarmId, since: tailed.head, known: 6, rosterKey: tailed.rosterKey, omitRaw: '1' });
  assert.equal(deltaNative.delta, true);
  assert.equal(deltaNative.messages.length, 1);
  assert.equal(deltaNative.messages[0].seq, appended.seq);

  const detail = api.getWorkerDetail({ swarmId, name: 'native', log_limit: 1 });
  assert.deepEqual(detail.nativeTranscript, [{ text: 'last native message' }]);
  assert.deepEqual(detail.diff.changedFiles, ['hello.txt']);
  assert.match(detail.diff.diff, /edited in native worktree/);
  const minimal = api.getWorkerDetail({ swarmId, name: 'native', log_limit: 0, include_diff: '0' });
  assert.deepEqual(minimal.nativeTranscript, []);
  assert.equal(minimal.diff, null);
  const raw = api.getRaw({ swarmId });
  assert.equal(raw.swarm, swarmId);
  assert.equal(JSON.parse(raw.raw.members).members.native.variant, 'antigravity-pro');
  assert.match(raw.raw.board, /See #1/);
  assert.match(raw.raw.plan, /Ship v0\.4/);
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

test('Standalone HTTP serves all v0.4 assets and routes and dispatches actual mock CLI turns', async t => {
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
  for (const asset of ['/', '/preload.js', '/styles.css', '/bswarm-ext.css', '/creatures.js', '/hive-view.js', '/agents.js', '/inspector.js', '/app.js']) {
    const res = await fetch(base + asset);
    assert.equal(res.status, 200, asset);
    assert.ok((await res.text()).length > 30, asset);
  }
  const logoRes = await fetch(base + '/logo.svg');
  assert.equal(logoRes.status, 200, '/logo.svg');
  assert.match(logoRes.headers.get('content-type') || '', /image\/svg\+xml/);
  assert.equal(await logoRes.text(), readFileSync(path.join(root, 'assets/logo.svg'), 'utf8'));
  assert.equal((await fetch(base + '/logo.svg', { method: 'POST' })).status, 405);
  assert.equal((await request('/api/swarm')).swarm, null);
  assert.ok((await request('/api/providers')).providers.find(p => p.id === 'codex').available);
  assert.ok((await request('/api/providers/models')).engines.codex);
  assert.ok(Array.isArray((await request('/api/providers/models?engine=claude')).models));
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
  assert.equal(before.swarm, swarmId);
  assert.ok(before.messages.some(m => m.done));
  await request('/api/post', 'POST', { swarmId, text: '@' + worker + ' follow up' });
  await finished(2);
  const delta = await request('/api/swarm?swarmId=' + swarmId + '&since_seq=' + before.head + '&etag=' + before.etag);
  assert.ok(delta.messages.length >= 2 && delta.messages.every(m => m.seq > before.head));
  const paged = await request('/api/swarm/messages?swarmId=' + swarmId + '&before=1&beforeSeq=' + before.messages[1].seq + '&rosterKey=' + encodeURIComponent(before.rosterKey) + '&limit=1');
  assert.equal(paged.messages.length, 1);
  assert.equal(paged.offset, 0);
  assert.equal(paged.messages[0].seq, before.messages[0].seq);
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

test('Liveness reconciles zombie external/native workers, summarizes legacy JSON errors, and close cleans up clean worktrees and oversized logs', async t => {
  const f = fixture(t);
  const { env, api } = f;
  const swarmId = 'zombie-cleanup';
  await board.createSwarm({ swarmId, title: 'Cleanup fixture', repoRoot: f.repo, conversationId: 'conv-clean', env });

  // 1. Dead external PID claiming status='working' must NOT spin as working.
  await api.addWorker({ swarmId, name: 'dead-ext', brief: 'External worker', engine: 'codex', no_spawn: '1' });
  await board.updateMember(swarmId, { name: 'dead-ext', patch: { status: 'working', pid: 99999999 }, env });

  // 2. Native worker whose transcript ended a turn (final PLANNER_RESPONSE with empty tool_calls) must downgrade to waiting.
  await api.addWorker({ swarmId, name: 'done-tr', brief: 'Native transcript worker', engine: 'antigravity' });
  await board.joinMember(swarmId, { name: 'done-tr', conversationId: 'conv-done-tr', env });
  f.put('.gemini/antigravity/brain/conv-done-tr/.system_generated/logs/transcript.jsonl',
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'All checked.', tool_calls: [] }) + '\n');

  // 3. Legacy v0.3 native worker that posted @coordinator [done] with stored done=false and no transcript.
  await api.addWorker({ swarmId, name: 'legacy-agy', brief: 'Legacy smoke probe', engine: 'antigravity' });
  await board.postMessage(swarmId, { sender: 'legacy-agy', text: '@coordinator [done] finished probe', env });
  // Simulate v0.3 stuck status='working' in members.json.
  await board.updateMember(swarmId, { name: 'legacy-agy', patch: { status: 'working' }, env });

  // 4. Legacy v0.3 raw JSON error + truncated permission JSON error (no errorSummary stored).
  await api.addWorker({ swarmId, name: 'legacy-oc', brief: 'OpenCode probe', engine: 'opencode', no_spawn: '1' });
  await board.updateMember(swarmId, {
    name: 'legacy-oc',
    patch: {
      status: 'error',
      errorSummary: null,
      stopReason: null,
      error: '{"name":"APIError","data":{"message":"The OpenCode Go subscription for this API key\'s workspace has ended"}}',
    },
    env,
  });
  await api.addWorker({ swarmId, name: 'legacy-cl', brief: 'Claude probe', engine: 'claude', no_spawn: '1' });
  await board.updateMember(swarmId, {
    name: 'legacy-cl',
    patch: {
      status: 'error',
      errorSummary: null,
      stopReason: null,
      error: 'Permission denied: [{"tool_name":"PowerShell","tool_use_id":"abc',
    },
    env,
  });

  // 5. Managed worktrees: one clean (should be cleaned on close), one dirty (must be preserved).
  const cleanWt = await api.addWorker({ swarmId, name: 'wt-clean', brief: 'Clean worktree', engine: 'codex', workspace: 'share', no_spawn: '1' });
  const dirtyWt = await api.addWorker({ swarmId, name: 'wt-dirty', brief: 'Dirty worktree', engine: 'codex', workspace: 'share', no_spawn: '1' });
  writeFileSync(path.join(dirtyWt.member.workspace, 'hello.txt'), 'uncommitted user work\n');

  const snap = api.getSwarm({ conversationId: 'conv-clean' });
  assert.equal(snap.rawTab, false);
  assert.equal(snap.members.find(m => m.name === 'dead-ext').status, 'waiting');
  assert.equal(snap.members.find(m => m.name === 'done-tr').status, 'waiting');
  assert.equal(snap.members.find(m => m.name === 'legacy-agy').status, 'waiting');

  const oc = snap.members.find(m => m.name === 'legacy-oc');
  assert.equal(oc.stopReason, 'quota_exhausted');
  assert.match(oc.errorSummary, /subscription.*ended/i);
  assert.ok(!oc.errorSummary.startsWith('{'));
  assert.match(oc.failure.detail, /"APIError"/);

  const cl = snap.members.find(m => m.name === 'legacy-cl');
  assert.equal(cl.stopReason, 'permission_blocked');
  assert.match(cl.errorSummary, /Permission denied: PowerShell/i);
  assert.ok(!cl.errorSummary.includes('[{"tool_name"'));

  // Per-engine health advisories: 1x quota_exhausted -> unhealthy, 1x permission_blocked -> advisory, 2x errors -> degraded.
  assert.equal(snap.engineHealth.opencode.status, 'unhealthy');
  assert.equal(snap.engineHealth.opencode.reason, 'quota_exhausted');
  assert.equal(snap.engineHealth.claude.status, 'advisory');
  assert.equal(snap.engineHealth.claude.reason, 'permission_blocked');
  assert.equal(snap.engineHealth.codex, undefined);

  await board.updateMember(swarmId, { name: 'wt-clean', patch: { status: 'error', stopReason: 'api_error', errorSummary: 'HTTP 502: Bad Gateway' }, env });
  await board.updateMember(swarmId, { name: 'wt-dirty', patch: { status: 'error', stopReason: 'timeout', errorSummary: 'Turn timed out' }, env });
  const degradedSnap = api.getSwarm({ conversationId: 'conv-clean' });
  assert.equal(degradedSnap.engineHealth.codex.status, 'degraded');
  assert.equal(degradedSnap.engineHealth.codex.reason, 'repeated_error');
  assert.equal(degradedSnap.engineHealth.codex.count, 2);

  // Clearing errors automatically clears the engine health advisory.
  await board.updateMember(swarmId, { name: 'wt-clean', patch: { status: 'waiting', stopReason: null, errorSummary: null, error: null }, env });
  await board.updateMember(swarmId, { name: 'wt-dirty', patch: { status: 'waiting', stopReason: null, errorSummary: null, error: null }, env });
  assert.equal(api.getSwarm({ conversationId: 'conv-clean' }).engineHealth.codex, undefined);

  // MCP bswarm_status also exposes engine_health and surfaces unhealthy engine warning in summary.
  const mcp = createMcpHandler({ env: { ...env, ANTIGRAVITY_CONVERSATION_ID: 'conv-clean' } });
  const mcpStatusRes = await mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bswarm_status', arguments: { include_providers: false } } });
  const mcpStatus = mcpStatusRes.result.structuredContent;
  assert.equal(mcpStatus.engine_health.opencode.status, 'unhealthy');
  assert.match(mcpStatus.summary, /engine warning: opencode: quota_exhausted/);

  const ocDetail = api.getWorkerDetail({ swarmId, name: 'legacy-oc', include_diff: '0', log_limit: 0 });
  assert.equal(ocDetail.member.stopReason, 'quota_exhausted');
  assert.ok(!ocDetail.member.errorSummary.startsWith('{'));

  // Write an oversized >256KB log file before close to verify pruning.
  const hugeLog = path.join(env.BSWARM_DATA_DIR, 'swarms', swarmId, 'logs', 'dead-ext.jsonl');
  mkdirSync(path.dirname(hugeLog), { recursive: true });
  writeFileSync(hugeLog, Array.from({ length: 600 }, (_, i) => JSON.stringify({ seq: i, pad: 'x'.repeat(600) })).join('\n') + '\n');
  assert.ok(statSync(hugeLog).size > 256 * 1024);

  const closed = await api.workerAction({ swarmId, action: 'close' });
  assert.equal(closed.closed, true);
  assert.ok(closed.cleanup.cleanedWorktrees.includes('wt-clean'));
  assert.ok(closed.cleanup.preservedWorktrees.includes('wt-dirty'));
  assert.ok(closed.cleanup.prunedLogs.includes('dead-ext.jsonl'));
  assert.equal(existsSync(cleanWt.member.workspace), false);
  assert.equal(existsSync(dirtyWt.member.workspace), true);
  assert.equal(readFileSync(hugeLog, 'utf8').trim().split('\n').length, 200);
});

test('Standalone server enforces loopback Host, CSP, optional token, and ETag response-shape sensitivity', async t => {
  const f = fixture(t);
  // Catalog path traversal outside ~/.codex must be ignored.
  f.put('outside-secret.json', JSON.stringify({ models: [{ slug: 'escaped-model', display_name: 'Escaped', visibility: 'list' }] }));
  f.put('.codex/config.toml', 'model_catalog_json = "../outside-secret.json"\n');
  const codexModels = f.api.getProviderModels({ engine: 'codex', refresh: '1' }).models;
  assert.equal(codexModels.find(m => m.id === 'escaped-model'), undefined);

  // ETag must change when response-shape parameters (omitRaw / tail) change.
  await board.createSwarm({ swarmId: 'etag-shape', title: 'ETag shape', repoRoot: f.repo, conversationId: 'conv-etag', env: f.env });
  const fullSnap = f.api.getSwarm({ conversationId: 'conv-etag', omitRaw: '0' });
  const slimSnap = f.api.getSwarm({ conversationId: 'conv-etag', omitRaw: '1', etag: fullSnap.etag });
  assert.equal(slimSnap.unchanged, undefined);
  assert.notEqual(slimSnap.etag, fullSnap.etag);

  // Standalone HTTP security: CSP header, token check on mutations, and non-loopback Host blocked.
  const token = 'test-standalone-token-999';
  const server = createStandaloneServer({ env: { ...f.env, BSWARM_STANDALONE_TOKEN: token } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const htmlRes = await fetch(base + '/');
  assert.equal(htmlRes.status, 200);
  assert.match(htmlRes.headers.get('content-security-policy') || '', /script-src 'self'/);

  const blockedMut = await fetch(base + '/api/providers/toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ engine: 'codex', enabled: false }),
  });
  assert.equal(blockedMut.status, 403);

  const okMut = await fetch(base + '/api/providers/toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Bswarm-Token': token },
    body: JSON.stringify({ engine: 'codex', enabled: false }),
  });
  assert.equal(okMut.status, 200);

  const crossSite = await fetch(base + '/api/providers/toggle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Bswarm-Token': token, 'Sec-Fetch-Site': 'cross-site' },
    body: JSON.stringify({ engine: 'codex', enabled: true }),
  });
  assert.equal(crossSite.status, 403);
});

test('Sidecar single source of truth reconciles resolvePlan, zero-post delta acceptance, same-seq replay and hive-view.js without regex fakes', async t => {
  const f = fixture(t);
  const { api, env } = f;
  await board.createSwarm({ swarmId: 'sot', title: 'Single Source', repoRoot: f.repo, conversationId: 'conv-sot', env });
  await api.addWorker({ swarmId: 'sot', name: 'w1', brief: 'First task', engine: 'codex', no_spawn: '1' });
  await api.addWorker({ swarmId: 'sot', name: 'w2', brief: 'Second task', engine: 'antigravity', no_spawn: '1' });
  await api.addWorker({ swarmId: 'sot', name: 'w3', brief: 'Third task', engine: 'codex', no_spawn: '1' });

  // Waiting after non-done checkpoint must NOT count as done in resolvePlan or taskSummary.
  await board.postMessage('sot', { sender: 'w1', text: 'Checkpoint update', taskState: 'review', env });
  const p2 = await board.postMessage('sot', { sender: 'w2', text: '@w2 progress without done', taskState: 'active', env });
  await board.updateMember('sot', { name: 'w2', patch: { status: 'waiting' }, env });
  await board.updateTaskState('sot', { name: 'w3', taskState: 'cancelled', env });

  const s1 = api.getSwarm({ conversationId: 'conv-sot', tail: 2, omitRaw: '1' });
  assert.equal(s1.taskSummary.review, 1);
  assert.equal(s1.taskSummary.active, 1);
  assert.equal(s1.taskSummary.cancelled, 1);
  assert.equal(s1.taskSummary.done, 0);
  assert.match(s1.plan.goal.line, /1 待审查/);
  assert.doesNotMatch(s1.plan.goal.line, /1 已完成/);

  // Acceptance via action:'task' adds ZERO board messages but MUST change ETag and update delta snapshot.
  await api.workerAction({ swarmId: 'sot', action: 'task', name: 'w1', task_state: 'done' });
  const delta = api.getSwarm({ conversationId: 'conv-sot', since: s1.head, known: s1.totalMessages, rosterKey: s1.rosterKey, etag: s1.etag, omitRaw: '1' });
  assert.equal(delta.unchanged, undefined);
  assert.notEqual(delta.etag, s1.etag);
  assert.equal(delta.taskSummary.done, 1);
  assert.ok(delta.taskEvents.some(ev => ev.member === 'w1' && ev.from === 'review' && ev.to === 'done'));

  // Multiple transitions at same seq preserve append order cleanly.
  await api.workerAction({ swarmId: 'sot', action: 'task', name: 'w2', task_state: 'review' });
  await api.workerAction({ swarmId: 'sot', action: 'task', name: 'w2', task_state: 'done' });
  await api.workerAction({ swarmId: 'sot', action: 'close' });
  const closedSnap = api.getSwarm({ conversationId: 'conv-sot' });
  assert.equal(closedSnap.closed, true);
  assert.equal(closedSnap.workstreams.find(w => w.id === 'w1').rawState, 'done');
  assert.equal(closedSnap.workstreams.find(w => w.id === 'w2').rawState, 'done');
  assert.equal(closedSnap.workstreams.find(w => w.id === 'w3').rawState, 'cancelled');

  // Verify hive-view.js removed duplicate regex inference and killed/closed -> done hacks, and renders real live & same-seq replay in VM.
  const creaturesSrc = readFileSync(path.join(root, 'sidecars/board/ui/creatures.js'), 'utf8');
  const hiveSrc = readFileSync(path.join(root, 'sidecars/board/ui/hive-view.js'), 'utf8');
  for (const forbidden of ['isDoneText', 'isDonePost', 'fallbackState', 'x.killed ? \'done\'']) {
    assert.ok(!hiveSrc.includes(forbidden), `hive-view.js must remove ${forbidden}`);
  }
  const makeNode = (tag = 'div') => {
    const subs = new Map();
    const node = {
      tagName: tag.toUpperCase(), _html: '', children: [], dataset: {}, className: '', style: {}, hidden: false,
      title: '', tabIndex: 0, isConnected: true, clientWidth: 960, clientHeight: 600, scrollLeft: 0, scrollTop: 0,
      offsetParent: {},
      classList: {
        _set: new Set(),
        toggle(k, on) { if (on === undefined) { if (this._set.has(k)) this._set.delete(k); else this._set.add(k); } else if (on) this._set.add(k); else this._set.delete(k); },
        add(...ks) { ks.forEach(k => this._set.add(k)); },
        remove(...ks) { ks.forEach(k => this._set.delete(k)); },
        contains(k) { return this._set.has(k); },
      },
      setAttribute(k, v) { if (k.startsWith('data-')) this.dataset[k.slice(5)] = String(v); },
      getAttribute() { return ''; },
      closest() { return null; },
      addEventListener() {},
      removeEventListener() {},
      appendChild(c) { c.parentNode = this; this.children.push(c); return c; },
      remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(x => x !== this); },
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
        return [...subs.values()].filter(s => s._matchSel === sel);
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
    ImageData: class { constructor(w, h) { this.data = new Uint8ClampedArray(w * h * 4); } },
  };
  win.window = win;
  const ctx = {
    ...win,
    document: {
      createElement: t => {
        if (t === 'canvas') {
          return {
            width: 0, height: 0,
            getContext: () => ({
              createImageData: (w, h) => ({ data: new Uint8ClampedArray(w * h * 4) }),
              putImageData() {},
              fillRect() {},
            }),
            toDataURL: () => 'data:image/png;base64,stub',
          };
        }
        return makeNode(t);
      },
      querySelector: () => null,
      querySelectorAll: () => [],
      addEventListener() {},
    },
    console, Date, Math, Array, Object, Map, Set, Number, String, Boolean, JSON, RegExp, encodeURIComponent, URLSearchParams, setTimeout, clearTimeout,
  };
  vm.runInNewContext(creaturesSrc, ctx);
  vm.runInNewContext(hiveSrc, ctx);
  const ovHost = makeNode('div');
  win.SwarmHive.update(closedSnap, ovHost, { view: 'overview' });
  const ovHtml = ovHost.children[0].innerHTML;
  assert.match(ovHtml, /2 \/ 3/);
  assert.match(ovHtml, /已取消/);

  const hvHost = makeNode('div');
  win.SwarmHive.map(closedSnap, hvHost, { seq: p2.seq - 1 });
  const hvRoot = hvHost.firstElementChild;
  const beesAtP1 = new Map(hvRoot.querySelector('.hv-bees').children.map(b => [b.dataset.n, b.className]));
  assert.match(beesAtP1.get('w1'), /\breview\b/);
  assert.match(beesAtP1.get('w2'), /\bidle\b/);
  assert.match(hvRoot.querySelector('.hv-svg').innerHTML, /0\/3 已完成/);

  win.SwarmHive.map(closedSnap, hvHost, { seq: p2.seq });
  const beesAtEnd = new Map(hvRoot.querySelector('.hv-bees').children.map(b => [b.dataset.n, b.className]));
  assert.match(beesAtEnd.get('w1'), /\bdone\b/);
  assert.match(beesAtEnd.get('w2'), /\bdone\b/);
  assert.match(beesAtEnd.get('w3'), /\bretired\b/);
  assert.match(hvRoot.querySelector('.hv-svg').innerHTML, /2\/3 已完成/);

  // #17 regressions: cancelled sender mention keeps peer in review; object taskUpdates & same-state meta updates replay identically; rawStatus=error keeps stored review.
  await board.createSwarm({ swarmId: 'sot-edge', title: 'Replay Parity', repoRoot: f.repo, conversationId: 'conv-sot-edge', env });
  await api.addWorker({ swarmId: 'sot-edge', name: 'w1', brief: 'Task 1', engine: 'codex', no_spawn: '1' });
  await api.addWorker({ swarmId: 'sot-edge', name: 'w2', brief: 'Task 2', engine: 'antigravity', no_spawn: '1' });
  await api.addWorker({ swarmId: 'sot-edge', name: 'w3', brief: 'Task 3', engine: 'codex', no_spawn: '1' });
  await api.workerAction({ swarmId: 'sot-edge', action: 'task', name: 'w3', task_state: 'cancelled' });
  await board.postMessage('sot-edge', { sender: 'w2', text: '@coordinator [done] w2 ready', env });
  await board.postMessage('sot-edge', { sender: 'w3', text: '@w2 late ping from cancelled worker', env });
  const pBlock = await api.postCoordinator({
    swarmId: 'sot-edge',
    text: '@w1 waiting on w2',
    task_updates: { w1: { state: 'blocked', blockedOn: 'w2', note: 'wait w2' } },
  });

  const midSnap = api.getSwarm({ conversationId: 'conv-sot-edge' });
  const hv2 = makeNode('div');
  win.SwarmHive.map(midSnap, hv2, { seq: pBlock.seq });
  const midBees = new Map(hv2.firstElementChild.querySelector('.hv-bees').children.map(b => [b.dataset.n, b]));
  assert.match(midBees.get('w2').className, /\breview\b/);
  assert.match(midBees.get('w1').className, /\bwait\b/);
  assert.match(midBees.get('w1').title, /等待 @w2/);

  await api.workerAction({ swarmId: 'sot-edge', action: 'task', name: 'w1', task_state: 'blocked', blocked_on: 'w3', note: 'wait w3' });
  await board.updateMember('sot-edge', { name: 'w2', patch: { status: 'error', stopReason: 'timeout', errorSummary: 'Timed out' }, env });
  const endSnap = api.getSwarm({ conversationId: 'conv-sot-edge' });
  assert.equal(endSnap.members.find(m => m.name === 'w2').taskState, 'review');

  win.SwarmHive.map(endSnap, hv2, { seq: endSnap.head });
  const replayEnd = new Map(hv2.firstElementChild.querySelector('.hv-bees').children.map(b => [b.dataset.n, b]));
  assert.match(replayEnd.get('w2').className, /\breview\b/);
  assert.match(replayEnd.get('w1').className, /\bwait\b/);
  assert.match(replayEnd.get('w1').title, /等待 @w3/);

  win.SwarmHive.map(endSnap, hv2);
  const liveEnd = new Map(hv2.firstElementChild.querySelector('.hv-bees').children.map(b => [b.dataset.n, b]));
  assert.match(liveEnd.get('w1').className, /\bwait\b/);
  assert.match(liveEnd.get('w1').title, /等待 @w3/);
});

test('audit regressions: no-store headers, Sec-Fetch-Site rejection, delta overview/ETag stability, disabled provider workerDetail & cleared error', async t => {
  const f = fixture(t);
  const { env, api } = f;
  const srv = createStandaloneServer({ env });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => srv.close(resolve)));
  const base = `http://127.0.0.1:${srv.address().port}`;

  // 1. Static UI assets & root HTML send Cache-Control: no-store and nosniff.
  for (const p of ['/', '/app.js', '/styles.css', '/logo.svg']) {
    const res = await fetch(base + p);
    assert.equal(res.status, 200, p);
    assert.equal(res.headers.get('cache-control'), 'no-store', p);
    assert.equal(res.headers.get('x-content-type-options'), 'nosniff', p);
  }

  // 2. Standalone Sec-Fetch-Site blocks same-site cross-origin requests.
  const blocked = await fetch(base + '/api/swarm', { headers: { 'Sec-Fetch-Site': 'same-site' } });
  assert.equal(blocked.status, 403);

  // 3. Delta snapshot keeps overview milestones & stable ETag on unchanged polls.
  const swarmId = 'audit-sidecar';
  await board.createSwarm({ swarmId, title: 'Sidecar Audit', repoRoot: f.repo, conversationId: 'conv-audit-sc', env });
  await api.addWorker({ swarmId, name: 'w1', brief: 'Work', engine: 'codex', no_spawn: '1' });
  await board.postMessage(swarmId, { sender: 'w1', text: '@coordinator [done] delivered', env });
  const full = api.getSwarm({ conversationId: 'conv-audit-sc' });
  assert.ok(full.overview.milestones.length >= 1);
  assert.equal(api.getSwarm({ conversationId: 'conv-audit-sc', since_seq: full.head, etag: full.etag }).unchanged, true);
  const delta = api.getSwarm({ conversationId: 'conv-audit-sc', since_seq: full.head });
  assert.equal(delta.overview.milestones.length, full.overview.milestones.length);

  // 4. Stale summary.json error does not resurrect after switch/retry when member is waiting.
  const logDir = path.join(env.BSWARM_DATA_DIR, 'swarms', swarmId, 'logs');
  mkdirSync(logDir, { recursive: true });
  writeFileSync(path.join(logDir, 'w1.summary.json'), JSON.stringify({ error: 'old failure', steps: [] }));
  await api.workerAction({ swarmId, action: 'switch', name: 'w1', engine: 'codex', resetSession: true });
  const afterSwitch = api.getSwarm({ conversationId: 'conv-audit-sc' }).members.find(m => m.name === 'w1');
  assert.equal(afterSwitch.errorSummary, null);

  // 5. Disabling the worker provider must not crash getWorkerDetail.
  const cfgPath = providerConfigPath({ env });
  mkdirSync(path.dirname(cfgPath), { recursive: true });
  writeFileSync(cfgPath, JSON.stringify({ providers: { codex: { enabled: false } } }));
  const detail = await api.getWorkerDetail({ swarmId, name: 'w1', include_diff: '0' });
  assert.equal(detail.member.name, 'w1');

  // 6. Sidecar CSS defeats sidecar_sdk/preload.js inline body background, paints .bs-shell, and index.html busts CSS/JS cache.
  const cssText = readFileSync(path.join(root, 'sidecars/board/ui/styles.css'), 'utf8');
  const extCssText = readFileSync(path.join(root, 'sidecars/board/ui/bswarm-ext.css'), 'utf8');
  assert.match(cssText, /background:\s*var\(--sw-bg\)\s*!important/);
  assert.match(cssText, /--sw-fill:\s*rgb\(var\(--edge-rgb\)\s*\/\s*\.075\)/);
  assert.match(extCssText, /\.bs-shell\s*\{[^}]*background:\s*var\(--sw-bg\)/);
  const rootHtml = await (await fetch(base + '/')).text();
  assert.match(rootHtml, /href="\/styles\.css\?v=\d+-\d+"/);
  assert.match(rootHtml, /src="\/app\.js\?v=\d+-\d+"/);
});

test('Sidecar getSwarm invalidates ETag when batch job progress changes without new board messages', async t => {
  const f = fixture(t);
  const { env, api } = f;
  const swarmId = 'batch-etag';
  const conversationId = 'conv-batch-etag';
  await board.createSwarm({ swarmId, title: 'Batch ETag', repoRoot: f.repo, conversationId, env });
  const created = await batchStore.createJob(swarmId, {
    jobId: 'job-etag-1',
    title: 'ETag progress job',
    prompt: 'Process each item',
    items: [{ id: 'item-a', payload: 'A' }, { id: 'item-b', payload: 'B' }],
    batchSize: 1,
    mode: 'native',
    env,
  });

  const before = api.getSwarm({ conversationId, omitRaw: '1' });
  assert.equal(before.jobs.length, 1);
  assert.equal(before.jobs[0].job_id, created.job_id);
  assert.equal(before.jobs[0].done, 0);
  assert.equal(before.jobs[0].total, 2);

  // Advance job from 0 done -> 1 done without posting any new board messages.
  const claim1 = await batchStore.claimShard(swarmId, created.job_id, { worker: 'etag-worker', env });
  assert.equal(claim1.claimed, true);
  await batchStore.submitShardResults(swarmId, created.job_id, {
    shardId: claim1.shard_id,
    worker: 'etag-worker',
    results: [{ item_id: claim1.item_ids[0], status: 'done', result: 'ok-1' }],
    env,
  });

  const after1 = api.getSwarm({ conversationId, since_seq: before.head, etag: before.etag, omitRaw: '1' });
  assert.notEqual(after1.unchanged, true);
  assert.notEqual(after1.etag, before.etag);
  assert.equal(after1.head, before.head);
  assert.equal(after1.jobs[0].done, 1);
  assert.equal(after1.jobs[0].status, 'running');

  // Complete remaining item (1 done -> 2 done) and confirm ETag stabilizes once finished.
  const claim2 = await batchStore.claimShard(swarmId, created.job_id, { worker: 'etag-worker', env });
  assert.equal(claim2.claimed, true);
  await batchStore.submitShardResults(swarmId, created.job_id, {
    shardId: claim2.shard_id,
    worker: 'etag-worker',
    results: [{ item_id: claim2.item_ids[0], status: 'done', result: 'ok-2' }],
    env,
  });

  const after2 = api.getSwarm({ conversationId, since_seq: after1.head, etag: after1.etag, omitRaw: '1' });
  assert.notEqual(after2.unchanged, true);
  assert.notEqual(after2.etag, after1.etag);
  assert.equal(after2.jobs[0].done, 2);
  assert.equal(after2.jobs[0].status, 'done');
  assert.equal(api.getSwarm({ conversationId, since_seq: after2.head, etag: after2.etag, omitRaw: '1' }).unchanged, true);
});
