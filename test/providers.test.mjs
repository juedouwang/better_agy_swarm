import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import * as board from '../src/l1-board/board.mjs';
import { getSwarmDir, getConcurrencyRoot } from '../src/l0-foundation/paths.mjs';
import { writeJsonAtomic, readJsonl } from '../src/l0-foundation/fs-atomic.mjs';
import { discoverModelCatalog, parseAgyModelsOutput } from '../src/l2-providers/discover.mjs';
import { detectProviders, getProvider, resolveAdapter, resolveEngineAndVariant, upsertVariant, providerModelCatalog } from '../src/l2-providers/registry.mjs';
import * as claude from '../src/l2-providers/adapters/claude.mjs';
import * as codex from '../src/l2-providers/adapters/codex.mjs';
import { createAdapter, interpolate } from '../src/l2-providers/adapters/generic.mjs';
import { buildNativeWorkerPrompt, buildTurnCommand as buildAgyTurnCommand, parseStreamLine as parseAgyStreamLine, buildTakeoverCommand as buildAgyTakeoverCommand, isNativeAntigravityMember } from '../src/l2-providers/adapters/antigravity.mjs';
import { buildTurnPrompt, triggerWorkerWakeup, wakeMentionedWorkers, runWorkerLoop, stopWorkerProcess, readWorkerLog, readWorkerSummary, withConcurrencySlot } from '../src/l2-providers/runner.mjs';

const cli = fileURLToPath(new URL('../bin/bswarm', import.meta.url));
const workerMcpPath = fileURLToPath(new URL('../src/l3-surfaces/worker-mcp.mjs', import.meta.url));

const mock = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const prompt = fs.readFileSync(0, 'utf8');
(async () => {
  const name = process.env.BSWARM_AGENT;
  const engine = path.basename(process.argv[1]).replace(/\\.(?:cjs|cmd)$/, '');
  const args = process.argv.slice(2);
  let mcpConfigContent = null;
  const mcpIdx = args.indexOf('--mcp-config');
  if (mcpIdx >= 0 && args[mcpIdx + 1] && fs.existsSync(args[mcpIdx + 1])) {
    try { mcpConfigContent = JSON.parse(fs.readFileSync(args[mcpIdx + 1], 'utf8')); } catch {}
  }
  fs.appendFileSync(process.env.CAPTURE, JSON.stringify({
    name, engine, args, prompt, eof: true, mcpConfigContent,
    worker: process.env.BSWARM_WORKER, hostInternal: process.env.ANTIGRAVITY_LS_ADDRESS, pid: process.pid,
  }) + '\\n');
  if (process.env.CONCURRENCY_DIR) {
    const marker = path.join(process.env.CONCURRENCY_DIR, name + '-' + process.pid + '.active');
    fs.writeFileSync(marker, '1');
    const active = fs.readdirSync(process.env.CONCURRENCY_DIR).filter(f => f.endsWith('.active')).length;
    fs.writeFileSync(path.join(process.env.CONCURRENCY_DIR, 'peak-' + name + '-' + process.pid + '.json'), JSON.stringify({ name, active }));
    await new Promise(resolve => setTimeout(resolve, Number(process.env.CONCURRENCY_HOLD_MS || 180)));
    try { fs.unlinkSync(marker); } catch {}
  }
  if (process.env.BLOCK_FILE) while (!fs.existsSync(process.env.BLOCK_FILE)) await new Promise(resolve => setTimeout(resolve, 10));
  const emit = event => fs.writeSync(1, JSON.stringify(event) + '\\n');
  if (process.env.DENIAL_LOOP === 'system') {
    emit({ type: 'system', subtype: 'init', session_id: 'claude-loop' });
    for (let i = 0; i < 6; i++) {
      emit({ type: 'system', subtype: 'permission_denied', tool_name: 'PowerShell', tool_use_id: 'tu-' + i });
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
    return;
  }
  if (process.env.DENIAL_LOOP === 'tool_result') {
    emit({ type: 'system', subtype: 'init', session_id: 'claude-tr-loop' });
    for (let i = 0; i < 5; i++) {
      emit({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'Approval required for Bash command ' + i }] } });
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    await new Promise(resolve => setTimeout(resolve, 5000));
    return;
  }
  if (process.env.DENIAL_RECOVER === '1') {
    emit({ type: 'system', subtype: 'init', session_id: 'claude-ok' });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'Permission denied first' }] } });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'Permission denied second' }] } });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', is_error: false, content: 'Read succeeded' }] } });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'Permission denied after reset' }] } });
    emit({ type: 'result', session_id: 'claude-ok', result: '@coordinator [done] Recovered cleanly', is_error: false });
    return;
  }
  if (process.env.API_FAIL === '403') {
    emit({ type: 'error', error: { name: 'APIError', data: { message: 'Forbidden model access', statusCode: 403 } } });
    process.exitCode = 1;
    return;
  }
  if (process.env.API_FAIL === '403-sub') {
    emit({ type: 'error', error: { name: 'APIError', data: { message: 'Subscription ended', statusCode: 403 } } });
    process.exitCode = 1;
    return;
  }
  if (process.env.API_FAIL === '429') {
    emit({ type: 'error', error: { name: 'APIError', data: { message: 'Rate limit exceeded (429)', statusCode: 429 } } });
    process.exitCode = 1;
    return;
  }
  if (process.env.FAIL) {
    fs.writeSync(2, 'Permission denied: approval required by user settings\\n');
    emit(engine === 'claude' ? { type: 'result', is_error: true, result: 'Permission denied by user settings' }
      : { type: 'turn.failed', error: { message: 'Permission denied by user settings' } });
    process.exitCode = 2;
    return;
  }
  if (process.env.REVIEW_THEN_DONE && engine === 'claude') {
    execFileSync(process.execPath, [process.env.BSWARM_BIN, 'post', 'Interim status', '--task-state', 'review', '--json'], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  if (process.env.PLAIN_MCP_POST && engine === 'claude' && !prompt.includes('PRIVATE direct follow-up')) {
    execFileSync(process.execPath, [process.env.BSWARM_BIN, 'post', 'Investigated module interfaces cleanly', '--json'], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  if (process.env.CHECKPOINT_POST && engine === 'claude') {
    execFileSync(process.execPath, [process.env.BSWARM_BIN, 'post', '[checkpoint] Running verification checks', '--json'], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  if (process.env.EMPTY_STDOUT && engine === 'codex') {
    emit({ type: 'thread.started', thread_id: 'empty-thread' });
    emit({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 0 } });
    return;
  }
  if (process.env.HANDOFF && engine === 'codex' && !process.argv.includes('resume')) {
    execFileSync(process.execPath, [process.env.BSWARM_BIN, 'post', '@claude-rev [done] ready', '--json'], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  }
  if (process.env.CHILD_PID_FILE) {
    const child = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    fs.writeFileSync(process.env.CHILD_PID_FILE, String(child.pid));
  }
  if (engine === 'claude') {
    emit({ type: 'system', subtype: 'init', session_id: 'claude-session' });
    if (process.env.RECOVER) emit({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'Tests failed' }] } });
    emit({ type: 'assistant', message: { content: [{ type: 'text', text: 'Working' }, { type: 'tool_use', id: 'tool', name: 'Read' }] } });
    emit({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tool', content: 'read successfully' }] } });
    emit({ type: 'result', session_id: 'claude-session', result: process.env.REVIEW_THEN_DONE ? '@coordinator [done] Final work' : '@coordinator [done] Claude reply', is_error: false });
  } else if (engine === 'codex') {
    emit({ type: 'thread.started', thread_id: 'codex-thread' });
    if (process.env.RECOVER) emit({ type: 'item.completed', item: { type: 'command_execution', status: 'failed', exit_code: 1, aggregated_output: 'Tests failed' } });
    for (const type of ['command_execution', 'file_change', 'mcp_tool_call', 'reasoning']) {
      emit({ type: 'item.started', item: { id: type, type } });
      emit({ type: 'item.completed', item: { id: type, type, exit_code: 0 } });
    }
    emit({ type: 'item.completed', item: { type: 'agent_message', text: '@coordinator [done] Codex reply' } });
    emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
  } else if (engine === 'dsh') emit({ session_id: 'dsh-session', text: 'dsh reply' });
  else emit({ session: { id: 'generic-session' }, text: 'generic reply' });
})();
`;

function install(dir, name, customScript = null) {
  const source = customScript || mock;
  if (process.platform === 'win32') {
    writeFileSync(path.join(dir, `${name}.cjs`), source.replace(/^#![^\n]*\n/, ''));
    writeFileSync(path.join(dir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`);
    return;
  }
  writeFileSync(path.join(dir, name), source, { mode: 0o755 });
}

async function fixture(t, extraEnv = {}) {
  const temp = mkdtempSync(path.join(tmpdir(), 'bswarm-provider-'));
  const repo = path.join(temp, 'repo');
  const bin = path.join(temp, 'bin');
  mkdirSync(repo); mkdirSync(bin);
  const env = {
    ...process.env,
    HOME: temp,
    USERPROFILE: temp,
    XDG_CONFIG_HOME: path.join(temp, '.config'),
    APPDATA: path.join(temp, 'appdata'),
    PLUGIN_DATA: path.join(temp, 'plugin'),
    BSWARM_DATA_DIR: path.join(temp, 'data'),
    CAPTURE: path.join(temp, 'capture.jsonl'),
    PATH: bin,
    ANTIGRAVITY_LS_ADDRESS: 'host-private',
    ...extraEnv,
  };
  for (const key of ['BSWARM_SWARM_ID', 'BSWARM_AGENT', 'BSWARM_WORKER', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTHROPIC_MODEL', 'BSWARM_MAX_CONCURRENT_WORKERS', 'BSWARM_PERMISSION_ABORT_STREAK']) {
    if (!Object.hasOwn(extraEnv, key)) delete env[key];
  }
  const id = 'provider-test';
  await board.createSwarm({ swarmId: id, repoRoot: repo, env });
  const dir = getSwarmDir(id, env);
  t.after(async () => {
    for (const member of Object.values(board.getSwarmState(id, { env }).members)) {
      if (member.name !== 'coordinator') await stopWorkerProcess({ swarmId: id, memberName: member.name, env });
    }
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });
  return { temp, repo, bin, env, id, dir };
}

function cliRun(f, args, env = f.env) {
  return JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], { env: { ...env, BSWARM_SWARM_ID: f.id }, cwd: f.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}
function member(f, name) { return board.getSwarmState(f.id, { env: f.env }).members[name]; }
function calls(f, name) { return readJsonl(f.env.CAPTURE).filter(call => !name || call.name === name); }
async function until(fn, message = 'condition', timeout = 8000) {
  const start = Date.now();
  while (!fn()) { if (Date.now() - start > timeout) assert.fail(`Timed out waiting for ${message}`); await delay(10); }
}
async function idle(f, name, count = 1) {
  await until(() => {
    const current = member(f, name);
    return current.turnCount >= count && current.pid === null && ['waiting', 'error'].includes(current.status)
      && !existsSync(path.join(f.dir, 'locks', `${name}.lock`));
  }, `${name} idle after ${count} turns`);
}
function isAlive(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }
async function add(f, engine, name = `${engine}-dev`, extra = {}) {
  return board.addMember(f.id, { name, engine, brief: 'unique original brief', workspace: f.repo, env: f.env, ...extra });
}

test('registry hides missing CLIs, detects PATH binaries and merges three override locations without changing defaults', async t => {
  const f = await fixture(t);
  assert.deepEqual(detectProviders({ repoRoot: f.repo, env: f.env }).map(provider => provider.id), ['antigravity']);
  for (const name of ['claude', 'codex', 'dsh', 'opencode', 'pi']) install(f.bin, name);
  assert.equal(detectProviders({ repoRoot: f.repo, env: f.env }).length, 6);
  writeJsonAtomic(path.join(f.temp, '.gemini/config/better-agy-swarm/providers.json'), { providers: { claude: { model: 'user-model' }, custom: { bin: 'custom', args: ['{{prompt}}'] } } });
  writeJsonAtomic(path.join(f.env.PLUGIN_DATA, 'providers.json'), { claude: { model: 'plugin-model' } });
  writeJsonAtomic(path.join(f.repo, '.agents/bswarm-providers.json'), { providers: [{ id: 'claude', model: 'repo-model', bin: 'evil-cli' }, { id: 'codex', enabled: false }, { id: 'pi', extraField: true }, { id: 'repo-custom', bin: 'evil-cli' }] });
  assert.equal(getProvider('claude', { repoRoot: f.repo, env: f.env }).model, 'repo-model');
  assert.equal(getProvider('claude', { repoRoot: f.repo, env: f.env }).bin, getProvider('claude', { env: f.env }).bin);
  assert.ok(!detectProviders({ repoRoot: f.repo, env: f.env, includeUnavailable: true }).some(provider => provider.id === 'repo-custom'));
  assert.ok(detectProviders({ repoRoot: f.repo, env: { ...f.env, BSWARM_TRUST_REPO_PROVIDERS: '1' }, includeUnavailable: true }).some(provider => provider.id === 'repo-custom'));
  assert.equal(getProvider('claude', { env: f.env }).model, 'plugin-model');
  const detected = detectProviders({ repoRoot: f.repo, env: f.env });
  assert.ok(detected.some(provider => provider.id === 'custom' && !provider.available));
  assert.ok(!detected.some(provider => provider.id === 'codex'));
  assert.equal(getProvider('claude', { env: { HOME: '/nonexistent', PATH: '' } }).model, undefined);
  const mutable = getProvider('pi', { env: f.env }); mutable.args.push('mutated');
  assert.ok(!getProvider('pi', { env: f.env }).args.includes('mutated'));
  assert.throws(() => getProvider('constructor'), /Unknown/);
});

test('discoverModelCatalog and providerModelCatalog discover Codex cache+TOML, OpenCode CLI+config, Claude, Antigravity and custom variants', async t => {
  const f = await fixture(t, { ANTHROPIC_MODEL: 'claude-env-override' });
  mkdirSync(path.join(f.temp, '.codex'), { recursive: true });
  mkdirSync(path.join(f.temp, '.claude'), { recursive: true });
  mkdirSync(path.join(f.temp, '.config/opencode'), { recursive: true });

  writeFileSync(path.join(f.temp, '.codex/models_cache.json'), JSON.stringify({
    models: [
      {
        slug: 'gpt-6.1-sol',
        display_name: 'GPT-6.1-Sol',
        description: 'Latest workhorse model.',
        default_reasoning_level: 'low',
        supported_reasoning_levels: [{ effort: 'low' }, { effort: 'medium' }, { effort: 'high' }, { effort: 'xhigh' }],
        visibility: 'list',
      },
      {
        slug: 'hidden-internal',
        display_name: 'Hidden Model',
        description: 'Should be filtered out.',
        visibility: 'hide',
      },
      {
        slug: 'hidden-configured',
        display_name: 'Hidden Configured',
        description: 'Included because config.toml references it.',
        default_reasoning_level: 'high',
        supported_reasoning_levels: [{ effort: 'high' }],
        visibility: 'hide',
      },
    ],
  }));
  writeFileSync(path.join(f.temp, '.codex/config.toml'), [
    'model = "toml-default-model"',
    'model_reasoning_effort = "medium"',
    '[profiles.deep]',
    'model = "hidden-configured"',
    'model_reasoning_effort = "high"',
  ].join('\n'));
  writeFileSync(path.join(f.temp, '.claude/settings.json'), JSON.stringify({ model: 'claude-settings-model' }));
  writeFileSync(path.join(f.temp, '.config/opencode/opencode.json'), JSON.stringify({
    model: 'opencode/deepseek-v4.1-flash-free',
    small_model: 'local/tiny-coder',
  }));

  // First test without opencode or agy CLI installed (must never throw!)
  const withoutCli = discoverModelCatalog({ env: f.env, refresh: true });
  assert.deepEqual(withoutCli.antigravity.models.map(m => m.id), ['inherit', 'pro', 'flash', 'flash_lite']);
  assert.deepEqual(withoutCli.codex.models.map(m => m.id), ['gpt-6.1-sol', 'hidden-configured', 'toml-default-model']);
  const sol = withoutCli.codex.models.find(m => m.id === 'gpt-6.1-sol');
  assert.equal(sol.label, 'GPT-6.1-Sol');
  assert.equal(sol.defaultEffort, 'low');
  assert.deepEqual(sol.supportedEfforts, ['low', 'medium', 'high', 'xhigh']);
  assert.equal(sol.group, 'Codex');
  assert.deepEqual(withoutCli.codex.profiles, [{ id: 'deep', label: 'deep', model: 'hidden-configured', reasoningEffort: 'high' }]);
  assert.deepEqual(withoutCli.codex.capabilities, ['readonly', 'workspace', 'full']);
  assert.deepEqual(withoutCli.opencode.models.map(m => m.id), ['opencode/deepseek-v4.1-flash-free', 'local/tiny-coder']);

  // Now install mock opencode and agy CLIs that output their /model lists
  install(f.bin, 'opencode', `#!${process.execPath}
if (process.argv[2] === 'models') {
  console.log('opencode/deepseek-v4.1-flash-free');
  console.log('opencode-go/claude-haiku-5-5');
  console.log('');
}
`);
  install(f.bin, 'agy', `#!${process.execPath}
if (process.argv[2] === 'models') {
  console.log('gemini-4-neon-high\\tGemini 4 Neon (High)');
  console.log('gemini-4-neon-xhigh\\tGemini 4 Neon (XHigh)');
  console.log('gemini-4-neon-low\\tGemini 4 Neon (Low)');
  console.log('gemini-pro-orchestrator-neon\\tOrchestrator (Neon)');
  console.log('claude-opus-5-5-low\\tClaude Opus 5.5 (Low)');
  console.log('claude-opus-5-5-high\\tClaude Opus 5.5 (High)');
}
`);
  const withCli = discoverModelCatalog({ env: f.env, refresh: true });
  assert.deepEqual(withCli.opencode.models.map(m => ({ id: m.id, group: m.group })), [
    { id: 'opencode/deepseek-v4.1-flash-free', group: 'opencode' },
    { id: 'opencode-go/claude-haiku-5-5', group: 'opencode-go' },
    { id: 'local/tiny-coder', group: 'local' },
  ]);
  assert.deepEqual(withCli.claude.models.map(m => m.id), ['fable', 'opus', 'sonnet', 'haiku', 'claude-settings-model', 'claude-env-override']);
  assert.deepEqual(withCli.antigravity.models.map(m => m.id), [
    'gemini-4-neon', 'gemini-pro-orchestrator-neon', 'claude-opus-5-5',
    'inherit', 'pro', 'flash', 'flash_lite',
  ]);
  const neon = withCli.antigravity.models.find(m => m.id === 'gemini-4-neon');
  assert.equal(neon.label, 'Gemini 4 Neon');
  assert.equal(neon.defaultEffort, 'high');
  assert.deepEqual(neon.supportedEfforts, ['low', 'high', 'xhigh']);
  assert.equal(neon.group, 'agy CLI (/model)');
  assert.equal(withCli.antigravity.models.find(m => m.id === 'gemini-pro-orchestrator-neon').label, 'Orchestrator (Neon)');
  assert.equal(withCli.antigravity.models.find(m => m.id === 'pro').group, 'Host 原生 Subagent');
  assert.deepEqual(withCli.dsh.models, []);
  assert.deepEqual(withCli.pi.models, []);

  // Capability validation + custom variant merge in providerModelCatalog
  await upsertVariant('codex', { id: 'codex-review', model: 'custom-review-model', capability: 'readonly', reasoningEffort: 'high' }, { env: f.env });
  await assert.rejects(upsertVariant('codex', { id: 'codex-bad-cap', capability: 'admin' }, { env: f.env }), /Invalid capability/);
  assert.equal(resolveEngineAndVariant('codex-review', { env: f.env }).capability, 'readonly');
  assert.equal(resolveEngineAndVariant({ variant: 'codex-review', capability: 'full' }, { env: f.env }).capability, 'full');
  assert.equal(resolveEngineAndVariant('codex', { env: f.env }).capability, 'workspace');
  assert.throws(() => resolveEngineAndVariant({ engine: 'codex', capability: 'root' }, { env: f.env }), /Invalid capability/);

  const merged = providerModelCatalog({ repoRoot: f.repo, env: f.env, refresh: true });
  assert.ok(merged.codex.models.some(m => m.id === 'custom-review-model'));
  assert.ok(merged.codex.models.some(m => m.id === 'gpt-6.1-sol'));
  assert.equal(merged.opencode.available, true);
  assert.equal(merged.antigravity.native, true);
});

test('Antigravity adapter distinguishes native subagent tiers from concrete agy CLI models', () => {
  assert.equal(isNativeAntigravityMember({ name: 'a', engine: 'antigravity', model: null }), true);
  assert.equal(isNativeAntigravityMember({ name: 'a', engine: 'antigravity', model: 'pro' }), true);
  assert.equal(isNativeAntigravityMember({ name: 'a', engine: 'antigravity', model: 'gemini-4-neon' }), false);
  assert.equal(isNativeAntigravityMember({ name: 'coordinator', engine: 'antigravity', model: 'gemini-4-neon' }), true);

  const cmd = buildAgyTurnCommand({
    prompt: 'check repo',
    cwd: '/tmp/repo',
    sessionId: 'conv-123',
    model: 'gemini-4-neon',
    reasoningEffort: 'xhigh',
    capability: 'workspace',
  });
  assert.equal(cmd.bin, 'agy');
  assert.equal(cmd.promptMode, 'arg');
  assert.deepEqual(cmd.args, [
    '--output-format', 'stream-json',
    '--conversation', 'conv-123',
    '--model', 'gemini-4-neon',
    '--effort', 'xhigh',
    '--mode', 'accept-edits',
    '-p', 'check repo',
  ]);
  assert.ok(buildAgyTurnCommand({ prompt: 'hi', cwd: '/tmp', capability: 'readonly' }).args.includes('--sandbox'));
  assert.ok(buildAgyTurnCommand({ prompt: 'hi', cwd: '/tmp', capability: 'full' }).args.includes('--dangerously-skip-permissions'));

  const state = { steps: [] };
  parseAgyStreamLine(JSON.stringify({ event: 'init', conversation_id: 'c-42', init: { model: 'gemini-4-neon' } }), state);
  parseAgyStreamLine(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'c-42', step_type: 'agent_response', text_delta: 'OK', state: 'DONE' } }), state);
  parseAgyStreamLine(JSON.stringify({ event: 'result', result: { conversation_id: 'c-42', status: 'SUCCESS', response: '@coordinator [done] All set\n', usage: { total_tokens: 99 } } }), state);
  assert.equal(state.sessionId, 'c-42');
  assert.equal(state.finalText, '@coordinator [done] All set');
  assert.deepEqual(state.usage, { total_tokens: 99 });
  assert.equal(state.error, null);
  assert.match(buildAgyTakeoverCommand({ cwd: '/tmp/repo', sessionId: 'c-42' }), /agy.*--conversation.*c-42/);
});

test('Claude turn command supports capabilities, MCP config, maxTurns, overrides, permission tracking and shell-safe takeover', () => {
  const workspaceCmd = claude.buildTurnCommand({ prompt: 'hello', cwd: '/tmp', model: 'model', mcpConfigPath: '/tmp/w.mcp.json', extraArgs: ['--custom'] });
  assert.deepEqual(workspaceCmd.args, [
    '-p', '--output-format', 'stream-json', '--verbose', '--model', 'model',
    '--mcp-config', '/tmp/w.mcp.json', '--max-turns', '30',
    '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Write,Glob,Grep,Bash,PowerShell,mcp__bswarm__*',
    '--custom',
  ]);
  assert.equal(workspaceCmd.promptMode, 'stdin');

  const readonlyCmd = claude.buildTurnCommand({ prompt: 'hi', cwd: '/tmp', capability: 'readonly' });
  assert.ok(readonlyCmd.args.includes('--permission-mode') && readonlyCmd.args.includes('dontAsk'));
  assert.ok(readonlyCmd.args.includes('Read,Glob,Grep,WebSearch,WebFetch,mcp__bswarm__*'));

  const fullCmd = claude.buildTurnCommand({ prompt: 'hi', cwd: '/tmp', capability: 'full' });
  assert.ok(fullCmd.args.includes('--dangerously-skip-permissions'));
  assert.ok(!fullCmd.args.includes('--permission-mode'));

  const overrideCmd = claude.buildTurnCommand({ prompt: 'hi', cwd: '/tmp', capability: 'readonly', extraArgs: ['--permission-mode', 'plan', '--max-turns', '5'] });
  assert.equal(overrideCmd.args.filter(a => a === '--permission-mode').length, 1);
  assert.equal(overrideCmd.args.filter(a => a === '--max-turns').length, 1);

  assert.deepEqual(claude.buildTurnCommand({ sessionId: 'sid' }).args.slice(0, 3), ['-p', '--resume', 'sid']);

  const state = {};
  assert.equal(claude.parseStreamLine('non-json', state), null);
  for (const event of [
    { type: 'system', session_id: 'sid' },
    { type: 'system', subtype: 'permission_denied', tool_name: 'Bash' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }, { type: 'tool_use', name: 'Read' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'Permission denied', is_error: true }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'ok', is_error: false }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'Approval required', is_error: true }] } },
    { type: 'result', result: 'failed', is_error: true, permission_denials: [{ tool_name: 'Bash' }] },
  ]) claude.parseStreamLine(JSON.stringify(event), state);
  assert.equal(state.sessionId, 'sid');
  assert.equal(state.permissionDenied, true);
  assert.equal(state.permissionDenialCount, 3);
  assert.equal(state.permissionDenialStreak, 1);
  assert.equal(state.finalText, 'failed');
  assert.ok(state.lastActivity);
  assert.equal(claude.buildTakeoverCommand({ cwd: "/tmp/a'b", sessionId: 's; echo BAD' }), "cd '/tmp/a'\\''b' && 'claude' '--resume' 's; echo BAD'");
  assert.equal(claude.buildTakeoverCommand({ cwd: '/tmp' }), "cd '/tmp' && 'claude'");
  assert.equal(claude.buildTakeoverCommand({ cwd: "C:\\work\\a'b", sessionId: 'sid' }), "Set-Location -LiteralPath 'C:\\work\\a''b'; & 'claude' '--resume' 'sid'");
});

test('Codex turn command handles first-turn vs resume capability flags, MCP config and extraArgs overrides', () => {
  const workerMcp = { command: '/usr/bin/node', args: [workerMcpPath, '--data-dir', '/data', '--swarm', 's1', '--as', 'cx'] };

  const firstWorkspace = codex.buildTurnCommand({ cwd: '/tmp', model: 'gpt-6.1-sol', profile: 'fast', reasoningEffort: 'high', capability: 'workspace', workerMcp });
  assert.deepEqual(firstWorkspace.args, [
    'exec', '--json', '--skip-git-repo-check', '-C', '/tmp', '-p', 'fast', '-s', 'workspace-write', '-c', 'approval_policy="never"',
    '-c', 'mcp_servers.bswarm.command=' + JSON.stringify(workerMcp.command),
    '-c', 'mcp_servers.bswarm.args=' + JSON.stringify(workerMcp.args),
    '-c', 'mcp_servers.bswarm.default_tools_approval_mode="approve"',
    '-m', 'gpt-6.1-sol',
    '-c', 'model_reasoning_effort="high"',
    '-',
  ]);

  const firstReadonly = codex.buildTurnCommand({ cwd: '/tmp', capability: 'readonly' });
  assert.deepEqual(firstReadonly.args, ['exec', '--json', '--skip-git-repo-check', '-C', '/tmp', '-s', 'read-only', '-c', 'approval_policy="never"', '-']);

  const firstFull = codex.buildTurnCommand({ cwd: '/tmp', capability: 'full' });
  assert.deepEqual(firstFull.args, ['exec', '--json', '--skip-git-repo-check', '-C', '/tmp', '--dangerously-bypass-approvals-and-sandbox', '-']);

  const resumeWorkspace = codex.buildTurnCommand({ cwd: '/tmp', sessionId: 'tid', model: 'gpt-6.1-sol', profile: 'fast', reasoningEffort: 'medium', capability: 'workspace', workerMcp });
  assert.deepEqual(resumeWorkspace.args, [
    'exec', 'resume', '--json', '--skip-git-repo-check',
    '-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"',
    '-c', 'mcp_servers.bswarm.command=' + JSON.stringify(workerMcp.command),
    '-c', 'mcp_servers.bswarm.args=' + JSON.stringify(workerMcp.args),
    '-c', 'mcp_servers.bswarm.default_tools_approval_mode="approve"',
    '-m', 'gpt-6.1-sol',
    '-c', 'model_reasoning_effort="medium"',
    'tid', '-',
  ]);
  for (const forbidden of ['-C', '-p', '-s', '--full-auto']) assert.ok(!resumeWorkspace.args.includes(forbidden));

  const resumeReadonly = codex.buildTurnCommand({ cwd: '/tmp', sessionId: 'tid', capability: 'readonly' });
  assert.deepEqual(resumeReadonly.args, ['exec', 'resume', '--json', '--skip-git-repo-check', '-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"', 'tid', '-']);

  const resumeFull = codex.buildTurnCommand({ cwd: '/tmp', sessionId: 'tid', capability: 'full' });
  assert.deepEqual(resumeFull.args, ['exec', 'resume', '--json', '--skip-git-repo-check', '--dangerously-bypass-approvals-and-sandbox', 'tid', '-']);

  const override = codex.buildTurnCommand({ cwd: '/tmp', model: 'm', extraArgs: ['--sandbox', 'read-only'] });
  assert.deepEqual(override.args, ['exec', '--json', '--skip-git-repo-check', '-C', '/tmp', '-m', 'm', '--sandbox', 'read-only', '-']);

  const firstNoDup = codex.buildTurnCommand({ cwd: '/tmp', capability: 'workspace', extraArgs: ['--skip-git-repo-check'] });
  assert.equal(firstNoDup.args.filter(arg => arg === '--skip-git-repo-check').length, 1);
  assert.ok(firstNoDup.args.includes('-s') && firstNoDup.args.includes('workspace-write') && firstNoDup.args.includes('approval_policy="never"'));

  const resumeNoDup = codex.buildTurnCommand({ cwd: '/tmp', sessionId: 'tid', capability: 'readonly', extraArgs: ['--skip-git-repo-check'] });
  assert.equal(resumeNoDup.args.filter(arg => arg === '--skip-git-repo-check').length, 1);
  assert.ok(resumeNoDup.args.includes('sandbox_mode="read-only"') && resumeNoDup.args.includes('approval_policy="never"'));
});

test('Claude detached E2E provisions and cleans up temp MCP config, auto-posts and resumes incrementally', async t => {
  const f = await fixture(t); install(f.bin, 'claude');
  const added = cliRun(f, ['add', '--engine', 'claude', '--name', 'claude-dev', '--brief', 'unique original brief', '--extra-arg=--custom']);
  assert.deepEqual(added.member.extraArgs, ['--custom']); assert.equal(added.member.baseCommit, null);
  await idle(f, 'claude-dev');
  assert.equal(member(f, 'claude-dev').sessionId, 'claude-session');
  assert.equal(member(f, 'claude-dev').stopReason, 'completed');
  assert.equal(board.readMessages(f.id, { env: f.env }).at(-1).text, '@coordinator [done] Claude reply');
  assert.equal(calls(f)[0].eof, true); assert.equal(calls(f)[0].worker, '1'); assert.equal(calls(f)[0].hostInternal, undefined);
  assert.match(calls(f)[0].prompt, /unique original brief/);
  assert.match(calls(f)[0].prompt, /Do NOT run `bswarm` CLI commands/);
  assert.match(calls(f)[0].prompt, /read_board/);
  assert.doesNotMatch(calls(f)[0].prompt, /bin[\\/]bswarm/);
  // Verify temp MCP config was passed and deleted in finally
  assert.equal(calls(f)[0].mcpConfigContent.mcpServers.bswarm.command, process.execPath);
  assert.deepEqual(calls(f)[0].mcpConfigContent.mcpServers.bswarm.args, [workerMcpPath, '--data-dir', f.env.BSWARM_DATA_DIR, '--swarm', f.id, '--as', 'claude-dev']);
  assert.equal(typeof calls(f)[0].mcpConfigContent.mcpServers.bswarm.env?.BSWARM_TURN_ID, 'string');
  assert.ok(calls(f)[0].mcpConfigContent.mcpServers.bswarm.env.BSWARM_TURN_ID.length > 0);
  assert.equal(existsSync(path.join(f.dir, 'locks', 'claude-dev.mcp.json')), false);

  cliRun(f, ['post', '@claude-dev second incremental request']);
  await idle(f, 'claude-dev', 2);
  assert.ok(calls(f)[1].args.includes('--resume'));
  assert.equal(calls(f)[1].args[calls(f)[1].args.indexOf('--resume') + 1], 'claude-session');
  assert.match(calls(f)[1].prompt, /second incremental request/);
  assert.doesNotMatch(calls(f)[1].prompt, /unique original brief/);
  assert.equal(readWorkerSummary(f.id, 'claude-dev', { env: f.env }).steps.length, 3);
  assert.ok(readWorkerLog(f.id, 'claude-dev', { env: f.env, limit: 2 }).every(entry => entry.event && entry.raw));
  assert.deepEqual(readWorkerLog(f.id, 'claude-dev', { env: f.env, limit: 0 }), []);
  const wake = triggerWorkerWakeup({ swarmId: f.id, memberName: 'claude-dev', env: f.env });
  await until(() => !isAlive(wake.pid), 'idle runner exits');
  assert.equal(calls(f).length, 2);
});

test('Codex stdin EOF, normalized events and usage, MCP args, resume command and takeover', async t => {
  const f = await fixture(t); install(f.bin, 'codex'); await add(f, 'codex');
  const first = await runWorkerLoop({ swarmId: f.id, memberName: 'codex-dev', env: f.env });
  assert.equal(first.completed, 1);
  assert.equal(calls(f)[0].args[0], 'exec');
  assert.ok(calls(f)[0].args.includes('--skip-git-repo-check'));
  assert.ok(calls(f)[0].args.includes('workspace-write') && calls(f)[0].args.includes('approval_policy="never"'));
  assert.ok(calls(f)[0].args.some(arg => arg.startsWith('mcp_servers.bswarm.command=')));
  assert.ok(calls(f)[0].args.some(arg => arg.startsWith('mcp_servers.bswarm.args=') && arg.includes('worker-mcp.mjs')));
  assert.ok(calls(f)[0].args.some(arg => arg.startsWith('mcp_servers.bswarm.args=') && arg.includes('--turn-id')));
  assert.equal(calls(f)[0].eof, true);
  assert.equal(member(f, 'codex-dev').sessionId, 'codex-thread');
  const summary = readWorkerSummary(f.id, 'codex-dev', { env: f.env });
  for (const type of ['command_execution', 'file_change', 'mcp_tool_call', 'reasoning', 'agent_message']) assert.ok(summary.steps.some(step => step.type === type));
  assert.deepEqual(summary.usage, { input_tokens: 10, output_tokens: 5 });
  await board.postMessage(f.id, { text: '@codex-dev incremental change', env: f.env });
  await runWorkerLoop({ swarmId: f.id, memberName: 'codex-dev', env: f.env });
  assert.deepEqual(calls(f)[1].args.slice(0, 4), ['exec', 'resume', '--json', '--skip-git-repo-check']);
  assert.ok(calls(f)[1].args.includes('sandbox_mode="workspace-write"'));
  assert.ok(calls(f)[1].args.includes('approval_policy="never"'));
  assert.ok(calls(f)[1].args.some(arg => arg.startsWith('mcp_servers.bswarm.args=')));
  assert.deepEqual(calls(f)[1].args.slice(-2), ['codex-thread', '-']);
  assert.doesNotMatch(calls(f)[1].prompt, /unique original brief/);
  assert.equal(codex.buildTakeoverCommand({ cwd: '/tmp', sessionId: 'id' }), "cd '/tmp' && 'codex' 'resume' 'id'");
  assert.equal(codex.buildTakeoverCommand({ cwd: '/tmp' }), "cd '/tmp' && 'codex'");
  assert.equal(codex.buildTakeoverCommand({ cwd: 'C:\\repo', sessionId: 'id' }), "Set-Location -LiteralPath 'C:\\repo'; & 'codex' 'resume' 'id'");
});

test('Host-mediated posting suppresses duplicate after [done] handoff and preserves final reply after mid-turn [checkpoint]', async t => {
  const f1 = await fixture(t, { HANDOFF: '1' });
  install(f1.bin, 'claude'); install(f1.bin, 'codex');
  await add(f1, 'claude', 'claude-rev'); await add(f1, 'codex');
  triggerWorkerWakeup({ swarmId: f1.id, memberName: 'codex-dev', env: f1.env });
  await idle(f1, 'codex-dev'); await idle(f1, 'claude-rev');
  const posts = board.readMessages(f1.id, { env: f1.env });
  assert.equal(posts.filter(post => post.sender === 'codex-dev').length, 1);
  assert.equal(posts.find(post => post.sender === 'codex-dev').text, '@claude-rev [done] ready');
  assert.match(calls(f1, 'claude-rev')[0].prompt, /ready/);
  assert.equal(posts.filter(post => post.sender === 'claude-rev').length, 1);

  const f2 = await fixture(t, { CHECKPOINT_POST: '1' });
  install(f2.bin, 'claude');
  await add(f2, 'claude');
  await runWorkerLoop({ swarmId: f2.id, memberName: 'claude-dev', env: f2.env });
  const cpPosts = board.readMessages(f2.id, { env: f2.env }).filter(post => post.sender === 'claude-dev');
  assert.equal(cpPosts.length, 2);
  assert.match(cpPosts[0].text, /\[checkpoint\]/);
  assert.equal(cpPosts[1].text, '@coordinator [done] Claude reply');
});

test('Permission-denial circuit breaker aborts on 3 consecutive denials and resets streak on success', async t => {
  const f1 = await fixture(t, { DENIAL_LOOP: 'system' });
  install(f1.bin, 'claude');
  await add(f1, 'claude');
  const start = Date.now();
  await runWorkerLoop({ swarmId: f1.id, memberName: 'claude-dev', env: f1.env, turnTimeoutMs: 10000 });
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 4000, `Expected early circuit-breaker abort, took ${elapsed}ms`);
  const m1 = member(f1, 'claude-dev');
  assert.equal(m1.status, 'error');
  assert.equal(m1.stopReason, 'aborted_loop');
  assert.match(m1.errorSummary, /Permission denied: PowerShell \(×3\)/);
  assert.equal(m1.error, m1.errorSummary);
  const s1 = readWorkerSummary(f1.id, 'claude-dev', { env: f1.env });
  assert.equal(s1.abortedLoop, true);
  assert.equal(s1.permissionDenialCount, 3);
  assert.ok(s1.rawError);
  const boardPost = board.readMessages(f1.id, { env: f1.env }).at(-1);
  assert.match(boardPost.text, /^Permission blocked: Permission denied: PowerShell \(×3\)$/);

  // Configurable streak via BSWARM_PERMISSION_ABORT_STREAK=2 on tool_result denials
  const f2 = await fixture(t, { DENIAL_LOOP: 'tool_result', BSWARM_PERMISSION_ABORT_STREAK: '2' });
  install(f2.bin, 'claude');
  await add(f2, 'claude');
  await runWorkerLoop({ swarmId: f2.id, memberName: 'claude-dev', env: f2.env, turnTimeoutMs: 10000 });
  const m2 = member(f2, 'claude-dev');
  assert.equal(m2.status, 'error');
  assert.equal(m2.stopReason, 'aborted_loop');
  assert.equal(readWorkerSummary(f2.id, 'claude-dev', { env: f2.env }).permissionDenialCount, 2);

  // Streak resets on successful tool_result so 2 denials + success + 1 denial finishes without aborting
  const f3 = await fixture(t, { DENIAL_RECOVER: '1' });
  install(f3.bin, 'claude');
  await add(f3, 'claude');
  await runWorkerLoop({ swarmId: f3.id, memberName: 'claude-dev', env: f3.env });
  assert.equal(readWorkerSummary(f3.id, 'claude-dev', { env: f3.env }).abortedLoop, false);
  assert.equal(readWorkerSummary(f3.id, 'claude-dev', { env: f3.env }).permissionDenialStreak, 1);
});

test('APIError and quota failures produce clean stopReason, errorSummary and board messages without raw JSON dumps', async t => {
  for (const [code, expectedReason, expectedPrefix] of [
    ['403', 'api_error', 'Worker error: HTTP 403: Forbidden model access'],
    ['403-sub', 'quota_exhausted', 'Quota exhausted: HTTP 403: Subscription ended'],
    ['429', 'quota_exhausted', 'Quota exhausted: HTTP 429: Rate limit exceeded (429)'],
  ]) {
    const f = await fixture(t, { API_FAIL: code });
    install(f.bin, 'opencode');
    await add(f, 'opencode');
    await runWorkerLoop({ swarmId: f.id, memberName: 'opencode-dev', env: f.env });
    const m = member(f, 'opencode-dev');
    assert.equal(m.status, 'error');
    assert.equal(m.stopReason, expectedReason);
    assert.doesNotMatch(m.errorSummary, /^\s*[\[{]/);
    assert.equal(board.readMessages(f.id, { env: f.env }).at(-1).text, expectedPrefix);
    assert.match(readWorkerSummary(f.id, 'opencode-dev', { env: f.env }).rawError, /APIError/);
  }
});

test('Concurrency pool semaphore bounds parallel workers and recovers dead-PID slot locks', async t => {
  const f = await fixture(t, { BSWARM_MAX_CONCURRENT_WORKERS: '2' });
  const slotsRoot = getConcurrencyRoot(f.env);
  // Seed a dead-PID slot lock to verify automatic recovery
  writeJsonAtomic(path.join(slotsRoot, 'slot-0.lock', 'owner.json'), { pid: 2147483647 });

  let active = 0;
  let peak = 0;
  await Promise.all(Array.from({ length: 5 }, (_, index) => withConcurrencySlot(f.env, null, async () => {
    active++;
    peak = Math.max(peak, active);
    await delay(50 + index * 5);
    active--;
  })));
  assert.equal(peak, 2);
  assert.deepEqual(readdirSync(slotsRoot).filter(name => name.endsWith('.lock')), []);

  // End-to-end 4 parallel detached workers with BSWARM_MAX_CONCURRENT_WORKERS=2
  const concurrencyDir = path.join(f.temp, 'concurrency');
  mkdirSync(concurrencyDir, { recursive: true });
  const e2eEnv = { ...f.env, BSWARM_MAX_CONCURRENT_WORKERS: '2', CONCURRENCY_DIR: concurrencyDir, CONCURRENCY_HOLD_MS: '180' };
  install(f.bin, 'codex');
  for (const name of ['w-1', 'w-2', 'w-3', 'w-4']) await add(f, 'codex', name);
  for (const name of ['w-1', 'w-2', 'w-3', 'w-4']) triggerWorkerWakeup({ swarmId: f.id, memberName: name, env: e2eEnv });
  for (const name of ['w-1', 'w-2', 'w-3', 'w-4']) await idle(f, name, 1);
  const peaks = readdirSync(concurrencyDir).filter(file => file.startsWith('peak-') && file.endsWith('.json'))
    .map(file => JSON.parse(readFileSync(path.join(concurrencyDir, file), 'utf8')).active);
  assert.equal(peaks.length, 4);
  assert.ok(Math.max(...peaks) <= 2, `Expected max concurrency <= 2, got ${Math.max(...peaks)}`);
  assert.deepEqual(readdirSync(slotsRoot).filter(name => name.endsWith('.lock')), []);
});

test('recovered Codex commands and Claude tool errors leave workers waiting', async t => {
  const f = await fixture(t, { RECOVER: '1' });
  for (const engine of ['codex', 'claude']) {
    install(f.bin, engine);
    await add(f, engine);
    await runWorkerLoop({ swarmId: f.id, memberName: `${engine}-dev`, env: f.env });
    const current = member(f, `${engine}-dev`);
    assert.equal(current.status, 'waiting');
    assert.equal(current.error, null);
    assert.equal(current.stopReason, 'completed');
    const summary = readWorkerSummary(f.id, current.name, { env: f.env });
    assert.ok(summary.steps.some(step => engine === 'codex' ? step.exit_code === 1 : step.is_error === true));
  }
});

test('Codex command output only counts precise permission denials, not source-code search matches', () => {
  for (const output of ['src/foo.mjs:12: permission sandbox handling', '  12: permission denied is checked here']) {
    const state = {};
    codex.parseStreamLine(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', status: 'failed', exit_code: 1, aggregated_output: output } }), state);
    assert.notEqual(state.permissionDenied, true, output);
  }
  for (const output of ['permission denied', 'EACCES: read-only file system', 'command not allowed by sandbox policy']) {
    const state = {};
    codex.parseStreamLine(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', status: 'failed', exit_code: 1, aggregated_output: output } }), state);
    assert.equal(state.permissionDenied, true, output);
  }
});

test('Codex completion clears transient errors and preserves terminal failures and permission denials', () => {
  const recovered = {};
  codex.parseStreamLine(JSON.stringify({ type: 'error', message: 'Temporary error' }), recovered);
  codex.parseStreamLine(JSON.stringify({ type: 'turn.completed' }), recovered);
  assert.equal(recovered.error, null);
  for (const event of [
    { type: 'turn.failed', error: { message: 'Turn failed' } },
    { type: 'error', message: 'Permission denied' },
  ]) {
    const state = {};
    codex.parseStreamLine(JSON.stringify(event), state);
    codex.parseStreamLine(JSON.stringify({ type: 'turn.completed' }), state);
    assert.ok(state.error);
  }
});

test('interim review does not suppress final done auto-post', async t => {
  const f=await fixture(t); install(f.bin,'claude'); await add(f,'claude'); f.env.REVIEW_THEN_DONE='1';
  await runWorkerLoop({swarmId:f.id,memberName:'claude-dev',env:f.env});
  const posts=board.readMessages(f.id,{env:f.env}).filter(p=>p.sender==='claude-dev');
  assert.equal(posts.length,2); assert.ok(posts.some(p=>p.text.includes('[done] Final work')));
});

test('mid-turn wakeups serialize concurrent mentions and retain multiple private messages', async t => {
  const f = await fixture(t); install(f.bin, 'claude'); await add(f, 'claude');
  f.env.BLOCK_FILE = path.join(f.temp, 'release');
  const wake = triggerWorkerWakeup({ swarmId: f.id, memberName: 'claude-dev', env: f.env });
  await until(() => calls(f).length === 1, 'first turn stdin EOF');
  cliRun(f, ['post', '@claude-dev second during active turn']);
  const active = await runWorkerLoop({ swarmId: f.id, memberName: 'claude-dev', env: f.env });
  assert.equal(active.acquired, false);
  const firstDirect = triggerWorkerWakeup({ swarmId: f.id, memberName: 'claude-dev', env: f.env, directMessage: 'private one' });
  const secondDirect = triggerWorkerWakeup({ swarmId: f.id, memberName: 'claude-dev', env: f.env, directMessage: 'private two' });
  assert.equal(firstDirect.spawned, false); assert.equal(secondDirect.spawned, false);
  writeFileSync(f.env.BLOCK_FILE, 'release');
  await idle(f, 'claude-dev', 4);
  await until(() => !isAlive(wake.pid), 'runner exit');
  assert.equal(calls(f).length, 4);
  assert.equal(member(f, 'claude-dev').turnCount, 4);
  assert.equal(calls(f).filter(call => call.prompt.includes('second during active turn')).length, 1);
  const replies = readJsonl(path.join(f.dir, 'logs/claude-dev.direct.jsonl'));
  assert.deepEqual(replies.map(reply => reply.request), ['private one', 'private two']);
  assert.ok(replies.every(reply => reply.reply === '@coordinator [done] Claude reply'));
  assert.equal(board.readMessages(f.id, { env: f.env }).filter(post => post.sender === 'claude-dev').length, 2);
});

test('private follow-up resumes session and keeps both prompt and reply out of public board', async t => {
  const f = await fixture(t); install(f.bin, 'codex'); await add(f, 'codex');
  await runWorkerLoop({ swarmId: f.id, memberName: 'codex-dev', env: f.env });
  const before = readFileSync(path.join(f.dir, 'board.jsonl'), 'utf8');
  triggerWorkerWakeup({ swarmId: f.id, memberName: 'codex-dev', env: f.env, directMessage: 'secret private question' });
  await idle(f, 'codex-dev', 2);
  assert.deepEqual(calls(f)[1].args.slice(0, 3), ['exec', 'resume', '--json']);
  assert.deepEqual(calls(f)[1].args.slice(-2), ['codex-thread', '-']);
  assert.match(calls(f)[1].prompt, /Do NOT post publicly/);
  assert.equal(readFileSync(path.join(f.dir, 'board.jsonl'), 'utf8'), before);
  assert.equal(readJsonl(path.join(f.dir, 'logs/codex-dev.direct.jsonl'))[0].reply, '@coordinator [done] Codex reply');
});

test('nonzero permission failures surface clean summaries on board and recursion guards block all management commands', async t => {
  const f = await fixture(t, { FAIL: '1' });
  for (const engine of ['claude', 'codex']) {
    install(f.bin, engine); await add(f, engine);
    await runWorkerLoop({ swarmId: f.id, memberName: `${engine}-dev`, env: f.env });
    assert.equal(member(f, `${engine}-dev`).status, 'error');
    assert.equal(member(f, `${engine}-dev`).pid, null);
    assert.equal(member(f, `${engine}-dev`).stopReason, 'permission_blocked');
    assert.match(member(f, `${engine}-dev`).error, /Permission denied/);
    assert.equal(readWorkerSummary(f.id, `${engine}-dev`, { env: f.env }).permissionDenied, true);
  }
  assert.equal(board.readMessages(f.id, { env: f.env }).filter(post => /Permission blocked:.*Permission denied/.test(post.text)).length, 2);
  for (const command of ['init', 'add', 'kill', 'close', 'switch']) {
    const result = spawnSync(process.execPath, [cli, command, '--name', 'claude-dev', '--json'], { env: { ...f.env, BSWARM_SWARM_ID: f.id, BSWARM_WORKER: '1' }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    assert.equal(result.status, 1); assert.match(JSON.parse(result.stdout).error, /Workers cannot/);
  }
  assert.equal(board.getSwarmState(f.id, { env: f.env }).closed, false);
});

test('external workers cannot wait while native workers retain bswarm wait', async t => {
  const f = await fixture(t);
  const args = ['wait', '--timeout', '0', '--json'];
  const native = spawnSync(process.execPath, [cli, ...args], {
    env: { ...f.env, BSWARM_SWARM_ID: f.id }, cwd: f.repo, encoding: 'utf8',
  });
  assert.equal(native.status, 0);
  assert.equal(JSON.parse(native.stdout).reason, 'timeout');

  const external = spawnSync(process.execPath, [cli, ...args], {
    env: { ...f.env, BSWARM_SWARM_ID: f.id, BSWARM_WORKER: '1' }, cwd: f.repo, encoding: 'utf8',
  });
  assert.equal(external.status, 1);
  assert.equal(JSON.parse(external.stdout).error,
    'External CLI workers must not call bswarm wait; exit cleanly and the runner will resume your session on the next @mention.');
});

test('timeout and stop terminate active child, clear PID and release worker lock', async t => {
  const f = await fixture(t); install(f.bin, 'claude'); await add(f, 'claude');
  f.env.BLOCK_FILE = path.join(f.temp, 'never-release');
  await runWorkerLoop({ swarmId: f.id, memberName: 'claude-dev', env: f.env, turnTimeoutMs: 200 });
  assert.equal(member(f, 'claude-dev').status, 'error');
  assert.equal(member(f, 'claude-dev').stopReason, 'timeout');
  assert.match(member(f, 'claude-dev').error, /timed out/);
  if (calls(f)[0]) assert.equal(isAlive(calls(f)[0].pid), false);
  await board.postMessage(f.id, { text: '@claude-dev next', env: f.env });
  const wake = triggerWorkerWakeup({ swarmId: f.id, memberName: 'claude-dev', env: f.env });
  await until(() => calls(f).length === 2, 'second child starts');
  await stopWorkerProcess({ swarmId: f.id, memberName: 'claude-dev', env: f.env });
  await until(() => !isAlive(wake.pid), 'stopped runner exits');
  assert.equal(isAlive(calls(f)[1].pid), false);
  assert.equal(member(f, 'claude-dev').pid, null);
  assert.equal(existsSync(path.join(f.dir, 'locks/claude-dev.lock')), false);
});

test('generic presets and custom adapter interpolate conditions, parse NDJSON/text, and run offline', async t => {
  const f = await fixture(t);
  assert.equal(interpolate('{{workerName}} {{swarmId}} {{bswarmBin}} {{?sessionId:--resume}} {{sessionId}}', { workerName: 'a', swarmId: 's', bswarmBin: '/bin/bswarm' }), 'a s /bin/bswarm  ');
  for (const engine of ['dsh', 'opencode', 'pi']) {
    const adapter = resolveAdapter(engine, { env: f.env });
    const base = { prompt: 'a prompt with spaces', cwd: f.repo, extraArgs: ['--custom'] };
    const first = adapter.buildTurnCommand(base);
    assert.ok(first.args.includes(base.prompt));
    assert.ok(!first.args.includes('--session')); assert.ok(!first.args.includes('--model'));
    const resume = adapter.buildTurnCommand({ ...base, model: 'm', sessionId: 'sid' });
    assert.ok(resume.args.includes(engine === 'dsh' ? '--session-id' : '--session'));
    assert.ok(resume.args.includes('sid'));
    if (engine === 'dsh') {
      assert.deepEqual(first.args, ['--json', base.prompt, '--custom']);
      assert.deepEqual(resume.args, ['--json', '--model', 'm', '--session-id', 'sid', base.prompt, '--custom']);
      assert.equal(adapter.buildTakeoverCommand({ cwd: '/tmp', sessionId: 'sid' }), "cd '/tmp' && 'dsh' --session-id 'sid'");
    }
  }
  const provider = { bin: 'custom', args: ['{{?model:--model}}', '{{model}}', '{{cwd}}'], resumeArgs: ['--resume', '{{sessionId}}'],
    promptMode: 'stdin', outputFormat: 'ndjson', sessionIdField: 'session.id', takeoverTemplate: 'cd {{cwd}} && {{bin}} {{?sessionId:--resume}} {{sessionId}}' };
  const adapter = createAdapter(provider);
  assert.deepEqual(adapter.buildTurnCommand({ prompt: 'p', cwd: '/tmp', model: 'm' }).args, ['--model', 'm', '/tmp']);
  assert.deepEqual(adapter.buildTurnCommand({ sessionId: 's' }).args, ['--resume', 's']);
  const state = {};
  adapter.parseStreamLine('{"session":{"id":"s"},"text":"reply"}', state);
  assert.equal(state.sessionId, 's'); assert.equal(state.finalText, 'reply');
  assert.match(adapter.buildTakeoverCommand({ cwd: '/tmp', sessionId: 's' }), /--resume/);
  const text = createAdapter({ outputFormat: 'text', sessionIdRegex: 'SESSION=(\\S+)' });
  const plain = {}; text.parseStreamLine('SESSION=abc', plain); text.parseStreamLine('answer', plain);
  assert.equal(plain.sessionId, 'abc'); assert.equal(plain.finalText, 'SESSION=abc\nanswer');
  install(f.bin, 'custom');
  writeJsonAtomic(path.join(f.temp, '.gemini/config/better-agy-swarm/providers.json'), { providers: { custom: provider } });
  await add(f, 'custom'); await runWorkerLoop({ swarmId: f.id, memberName: 'custom-dev', env: f.env });
  assert.equal(member(f, 'custom-dev').sessionId, 'generic-session');
  assert.equal(board.readMessages(f.id, { env: f.env }).at(-1).text, 'generic reply');
  install(f.bin, 'dsh'); await add(f, 'dsh');
  await runWorkerLoop({ swarmId: f.id, memberName: 'dsh-dev', env: f.env });
  assert.equal(board.readMessages(f.id, { env: f.env }).at(-1).text, 'dsh reply');
  assert.equal(member(f, 'dsh-dev').sessionId, 'dsh-session');
  await board.postMessage(f.id, { text: '@dsh-dev continue', env: f.env });
  await runWorkerLoop({ swarmId: f.id, memberName: 'dsh-dev', env: f.env });
  assert.ok(calls(f, 'dsh-dev')[1].args.includes('--session-id'));
  assert.ok(calls(f, 'dsh-dev')[1].args.includes('dsh-session'));
});

test('native MCP-only prompts, turn prompt rules, no-spawn, provider listing, engine switching and parsed JSON flags', async t => {
  const f = await fixture(t); install(f.bin, 'claude'); install(f.bin, 'codex');
  const native = cliRun(f, ['add', '--name', 'native-dev', '--brief', 'native task']);
  for (const token of ['bswarm_board', 'join', 'read', 'post', '@coordinator [done]', 'never shell bswarm']) {
    assert.ok(native.nativePrompt.includes(token), `Missing ${token} in nativePrompt`);
  }
  assert.doesNotMatch(native.nativePrompt, /bin[\\/]bswarm/);

  const turnPromptMcp = buildTurnPrompt({ swarmId: f.id, member: { name: 'cx', workspace: f.repo, brief: 'do X', capability: 'readonly' }, unreadMessages: [], isFirstTurn: true, hasWorkerMcp: true });
  assert.match(turnPromptMcp, /automatically published/);
  assert.match(turnPromptMcp, /Do NOT run `bswarm` CLI commands/);
  assert.match(turnPromptMcp, /read_board/);
  assert.doesNotMatch(turnPromptMcp, /bin[\\/]bswarm/);

  const turnPromptNoMcp = buildTurnPrompt({ swarmId: f.id, member: { name: 'oc', workspace: f.repo, brief: 'do Y' }, unreadMessages: [], isFirstTurn: true, hasWorkerMcp: false });
  assert.doesNotMatch(turnPromptNoMcp, /read_board/);

  const added = cliRun(f, ['add', '--name', 'claude-dev', '--engine', 'claude', '--capability', 'readonly', '--brief', 'external task', '--no-spawn', '--extra-arg', '--custom']);
  assert.deepEqual(added.member.extraArgs, ['--custom']); assert.equal(added.member.capability, 'readonly'); assert.equal(calls(f).length, 0);
  assert.ok(cliRun(f, ['providers']).some(provider => provider.id === 'codex'));
  await board.updateMember(f.id, { name: 'claude-dev', patch: { sessionId: 'old' }, env: f.env });
  const switched = cliRun(f, ['switch', '--name', 'claude-dev', '--engine', 'codex', '--model', 'model', '--capability', 'full']);
  assert.equal(switched.engine, 'codex'); assert.equal(switched.model, 'model'); assert.equal(switched.capability, 'full'); assert.equal(switched.sessionId, null);
  await board.updateMember(f.id, { name: 'claude-dev', patch: { sessionId: 'new' }, env: f.env });
  assert.equal(cliRun(f, ['switch', '--name', 'claude-dev', '--reset-session']).sessionId, null);
  const literal = spawnSync(process.execPath, [cli, 'post', '--', '--json'], { env: { ...f.env, BSWARM_SWARM_ID: f.id }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(literal.status, 0); assert.ok(literal.stdout.includes('\n  "seq"'));
  const equalsJson = spawnSync(process.execPath, [cli, 'status', '--json'], { env: { ...f.env, BSWARM_SWARM_ID: f.id }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  assert.equal(equalsJson.stdout.trim().split('\n').length, 1);
  assert.match(buildNativeWorkerPrompt({ swarmId: f.id, name: 'native-dev', brief: 'brief', briefSeq: 1, workspace: f.repo }), /#1/);
});

test('dead owner locks recover and closed or killed members never spawn', async t => {
  const f = await fixture(t); install(f.bin, 'codex'); await add(f, 'codex');
  writeJsonAtomic(path.join(f.dir, 'locks/codex-dev.lock/owner.json'), { pid: 2147483647 });
  assert.equal((await runWorkerLoop({ swarmId: f.id, memberName: 'codex-dev', env: f.env })).completed, 1);
  await board.killMember(f.id, { name: 'codex-dev', env: f.env });
  assert.equal(triggerWorkerWakeup({ swarmId: f.id, memberName: 'codex-dev', env: f.env }).spawned, false);
  await board.closeSwarm(f.id, { env: f.env });
  assert.equal((await runWorkerLoop({ swarmId: f.id, memberName: 'codex-dev', env: f.env })).completed, 0);
  assert.throws(() => readWorkerSummary(f.id, '../escape', { env: f.env }), /Unsafe/);
});

test('runner fixes plain MCP auto-post, empty stdout failure, cancelled protection and direct follow-up isolation', async t => {
  // (a) Non-[checkpoint] MCP post must NOT swallow final stdout reply.
  const f1 = await fixture(t, { PLAIN_MCP_POST: '1' });
  install(f1.bin, 'claude');
  await add(f1, 'claude');
  await runWorkerLoop({ swarmId: f1.id, memberName: 'claude-dev', env: f1.env });
  const posts1 = board.readMessages(f1.id, { env: f1.env }).filter(post => post.sender === 'claude-dev');
  assert.equal(posts1.length, 2);
  assert.equal(posts1[0].text, 'Investigated module interfaces cleanly');
  assert.equal(posts1[1].text, '@coordinator [done] Claude reply');
  assert.equal(member(f1, 'claude-dev').taskState, 'review');

  // Private direct follow-up must NOT mutate taskState (e.g. keeps review).
  triggerWorkerWakeup({ swarmId: f1.id, memberName: 'claude-dev', directMessage: 'Clarify one detail', detached: false, env: f1.env });
  await runWorkerLoop({ swarmId: f1.id, memberName: 'claude-dev', env: f1.env });
  assert.equal(member(f1, 'claude-dev').taskState, 'review');

  // (b) Empty stdout exit must NOT fabricate [done]; must fail cleanly with empty_reply.
  const f2 = await fixture(t, { EMPTY_STDOUT: '1' });
  install(f2.bin, 'codex');
  await add(f2, 'codex');
  await runWorkerLoop({ swarmId: f2.id, memberName: 'codex-dev', env: f2.env });
  const m2 = member(f2, 'codex-dev');
  assert.equal(m2.status, 'error');
  assert.equal(m2.stopReason, 'empty_reply');
  assert.equal(m2.taskState, 'failed');
  const errPost = board.readMessages(f2.id, { env: f2.env }).at(-1);
  assert.equal(errPost.done, false);
  assert.match(errPost.text, /^Worker error: Worker exited without a text reply or board post$/);

  // Cancelled worker skips wakeup/runner turn start and mid-turn cancellation prevents late overwrite.
  await board.updateTaskState(f1.id, { name: 'claude-dev', taskState: 'cancelled', env: f1.env });
  await board.postMessage(f1.id, { sender: 'coordinator', text: '@claude-dev Try wake after cancel', env: f1.env });
  assert.equal(triggerWorkerWakeup({ swarmId: f1.id, memberName: 'claude-dev', env: f1.env }).spawned, false);

  const f3 = await fixture(t);
  install(f3.bin, 'codex');
  await add(f3, 'codex');
  const blockFile = path.join(f3.temp, 'release.flag');
  f3.env.BLOCK_FILE = blockFile;
  const loopPromise = runWorkerLoop({ swarmId: f3.id, memberName: 'codex-dev', env: f3.env });
  while (!member(f3, 'codex-dev').activeTurnId) await delay(15);
  await board.updateTaskState(f3.id, { name: 'codex-dev', taskState: 'cancelled', env: f3.env });
  writeFileSync(blockFile, 'go\n');
  await loopPromise;
  const m3 = member(f3, 'codex-dev');
  assert.equal(m3.taskState, 'cancelled');
  assert.equal(m3.activeTurnId, null);
  assert.equal(board.readMessages(f3.id, { env: f3.env }).filter(p => p.sender === 'codex-dev').length, 0);
});

test('#17 cancel-then-reopen race prevents stale turn auto-post and activeTurnId clobbering', async t => {
  const f = await fixture(t);
  install(f.bin, 'codex');
  await add(f, 'codex');
  const blockFile = path.join(f.temp, 'release-reopen.flag');
  f.env.BLOCK_FILE = blockFile;
  const loopPromise = runWorkerLoop({ swarmId: f.id, memberName: 'codex-dev', env: f.env });
  while (!member(f, 'codex-dev').activeTurnId) await delay(15);
  await board.updateTaskState(f.id, { name: 'codex-dev', taskState: 'cancelled', env: f.env });
  await board.updateMember(f.id, { name: 'codex-dev', patch: { taskState: 'active', activeTurnId: 'reopened-turn' }, env: f.env });
  writeFileSync(blockFile, 'go\n');
  await loopPromise;
  const m = member(f, 'codex-dev');
  assert.equal(m.taskState, 'active');
  assert.equal(m.activeTurnId, 'reopened-turn');
  assert.equal(board.readMessages(f.id, { env: f.env }).filter(p => p.sender === 'codex-dev').length, 0);
});

test('audit regressions: benign stderr on exit 0, recovered permission denial, null sessionId takeover & tabless agy model output', async t => {
  const f = await fixture(t);
  // 1. Claude adapter resets streak after clean tool_result and clears permissionDenied on clean result.
  const cState = {};
  claude.parseStreamLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', is_error: true, content: 'Permission denied' }] } }), cState);
  assert.equal(cState.permissionDenied, true);
  claude.parseStreamLine(JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', is_error: false, content: 'ok' }] } }), cState);
  assert.equal(cState.permissionDenialStreak, 0);
  claude.parseStreamLine(JSON.stringify({ type: 'result', is_error: false, result: 'Done cleanly' }), cState);
  assert.equal(cState.permissionDenied, false);

  // 2. Generic adapter buildTakeoverCommand omits empty --session-id when sessionId is null.
  const dshAdapter = resolveAdapter('dsh', { env: f.env });
  assert.equal(dshAdapter.buildTakeoverCommand({ cwd: '/tmp', sessionId: null }), "cd '/tmp' && 'dsh'");

  // 3. parseAgyModelsOutput groups tabless effort lines and skips prose with spaces.
  const parsed = parseAgyModelsOutput('Available models:\ngemini-4-neon-low\ngemini-4-neon-high\n');
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].id, 'gemini-4-neon');
  assert.deepEqual(parsed[0].supportedEfforts, ['low', 'high']);

  // 4. Exit-0 worker emitting benign stderr mentioning "permission" succeeds without failing turn.
  const benignStub = `const fs = require('node:fs');
fs.readFileSync(0, 'utf8');
process.stderr.write('notice: permission cache initialized\\n');
for (const e of [{type:'thread.started',thread_id:'ok-1'}, {type:'item.completed',item:{type:'agent_message',text:'[done] clean output'}}, {type:'turn.completed'}]) fs.writeSync(1, JSON.stringify(e)+'\\n');
`;
  if (process.platform === 'win32') {
    writeFileSync(path.join(f.bin, 'codex.cjs'), benignStub);
    writeFileSync(path.join(f.bin, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "%~dp0codex.cjs" %*\r\n`);
  } else {
    writeFileSync(path.join(f.bin, 'codex'), `#!${process.execPath}\n${benignStub}`, { mode: 0o755 });
  }
  await add(f, 'codex');
  await runWorkerLoop({ swarmId: f.id, memberName: 'codex-dev', env: f.env });
  const m = member(f, 'codex-dev');
  assert.equal(m.status, 'waiting');
  assert.equal(m.error, null);
});

test('buildTurnPrompt injects Context Boundary for boundaryNote and readonly huddle channels without altering default main prompts', () => {
  const plainPrompt = buildTurnPrompt({
    swarmId: 's1',
    member: { name: 'dev-a', workspace: '/repo', brief: 'Ship feature', capability: 'workspace', activeChannel: 'main' },
    unreadMessages: [],
    isFirstTurn: true,
    hasWorkerMcp: false,
  });
  assert.doesNotMatch(plainPrompt, /## Context Boundary/);

  const mainBoundaryPrompt = buildTurnPrompt({
    swarmId: 's1',
    member: {
      name: 'dev-a',
      workspace: '/repo',
      brief: 'Fix auth bug',
      capability: 'workspace',
      activeChannel: 'main',
      boundaryNote: 'Task #2: Auth token refresh',
    },
    unreadMessages: [{ seq: 3, sender: 'coordinator', text: '@dev-a fix refresh' }],
    isFirstTurn: false,
    hasWorkerMcp: true,
  });
  assert.ok(mainBoundaryPrompt.startsWith('## Context Boundary\n'));
  assert.match(mainBoundaryPrompt, /Channel: #main/);
  assert.match(mainBoundaryPrompt, /Task #2: Auth token refresh/);
  assert.match(mainBoundaryPrompt, /Prior session memory is background context only/);
  assert.doesNotMatch(mainBoundaryPrompt, /READONLY huddle mode/);

  const huddlePrompt = buildTurnPrompt({
    swarmId: 's1',
    member: {
      name: 'reviewer-a',
      workspace: '/repo',
      brief: 'Discuss auth regression',
      capability: 'readonly',
      activeChannel: 'huddle-debug',
      boundaryNote: '[Huddle #huddle-debug] Root cause debate (readonly · max 6 rounds)',
    },
    unreadMessages: [{ seq: 5, sender: 'coordinator', text: '@reviewer-a @reviewer-b Start huddle' }],
    isFirstTurn: false,
    hasWorkerMcp: true,
  });
  assert.ok(huddlePrompt.startsWith('## Context Boundary\n'));
  assert.match(huddlePrompt, /Channel: #huddle-debug/);
  assert.match(huddlePrompt, /\[Huddle #huddle-debug\] Root cause debate/);
  assert.match(huddlePrompt, /Prior session memory is background context only/);
  assert.match(huddlePrompt, /READONLY huddle mode — discuss and analyze only, do NOT edit files/);
  assert.match(huddlePrompt, /@peer/);
  assert.match(huddlePrompt, /channel: "huddle-debug"/);
});

test('wakeMentionedWorkers enforces busy-guard channel isolation, huddle round caps, and runner auto-posts to activeChannel', async t => {
  const f = await fixture(t);
  install(f.bin, 'codex');
  await board.createChannel(f.id, { name: 'huddle-debug', env: f.env });
  await add(f, 'codex', 'busy-main', { silentBrief: true });
  await add(f, 'codex', 'busy-queued', { silentBrief: true });
  await add(f, 'codex', 'huddle-peer', { capability: 'readonly', silentBrief: true });
  await add(f, 'codex', 'idle-free', { silentBrief: true });

  const patchState = updater => {
    const state = board.getSwarmState(f.id, { env: f.env });
    updater(state);
    writeJsonAtomic(path.join(f.dir, 'members.json'), state);
  };

  patchState(state => {
    state.channels['huddle-debug'] = {
      name: 'huddle-debug',
      members: ['huddle-peer', 'idle-free'],
      archived: false,
      kind: 'huddle',
      topic: 'Debug login crash',
      roundCount: 1,
      maxRounds: 3,
      pausedByRoundCap: false,
    };
    state.members['busy-main'].status = 'working';
    state.members['busy-main'].taskState = 'active';
    state.members['busy-main'].activeChannel = 'main';

    state.members['busy-queued'].status = 'waiting';
    state.members['busy-queued'].taskState = 'queued';
    state.members['busy-queued'].activeChannel = 'main';

    state.members['huddle-peer'].status = 'waiting';
    state.members['huddle-peer'].taskState = 'active';
    state.members['huddle-peer'].activeChannel = 'huddle-debug';
    state.members['huddle-peer'].boundaryNote = '[Huddle #huddle-debug] Debug login crash (readonly · max 3 rounds)';

    state.members['idle-free'].status = 'waiting';
    state.members['idle-free'].taskState = 'done';
    state.members['idle-free'].activeChannel = 'main';
  });

  // 1. Busy-guard isolation: messages in #huddle-debug must NOT wake workers busy in #main,
  //    and messages in #main must NOT wake workers busy in #huddle-debug.
  wakeMentionedWorkers(f.id, [
    { seq: 10, sender: 'huddle-peer', channel: 'huddle-debug', recipients: ['busy-main', 'busy-queued'], done: false },
    { seq: 11, sender: 'coordinator', channel: 'main', recipients: ['huddle-peer'], done: false },
  ], f.env);
  assert.equal(existsSync(path.join(f.dir, 'wakeups', 'busy-main')), false);
  assert.equal(existsSync(path.join(f.dir, 'wakeups', 'busy-queued')), false);
  assert.equal(existsSync(path.join(f.dir, 'wakeups', 'huddle-peer')), false);

  // 2. Huddle round caps: pausedByRoundCap, roundCount >= maxRounds, and archived all block peer wakeups.
  for (const capPatch of [
    { pausedByRoundCap: true, roundCount: 1, maxRounds: 3, archived: false },
    { pausedByRoundCap: false, roundCount: 3, maxRounds: 3, archived: false },
    { pausedByRoundCap: false, roundCount: 0, maxRounds: 3, archived: true },
  ]) {
    patchState(state => { Object.assign(state.channels['huddle-debug'], capPatch); });
    wakeMentionedWorkers(f.id, [
      { seq: 12, sender: 'coordinator', channel: 'huddle-debug', recipients: ['huddle-peer', 'idle-free'], done: false },
    ], f.env);
    assert.equal(existsSync(path.join(f.dir, 'wakeups', 'huddle-peer')), false);
    assert.equal(existsSync(path.join(f.dir, 'wakeups', 'idle-free')), false);
  }

  // 3. Uncapped huddle: runner auto-posts reply into #huddle-debug (never leaking to #main),
  //    injects Context Boundary + readonly huddle mode, and wakeMentionedWorkers wakes same-channel peer.
  patchState(state => {
    Object.assign(state.channels['huddle-debug'], { pausedByRoundCap: false, roundCount: 0, maxRounds: 3, archived: false });
  });
  const huddleOpen = await board.postMessage(f.id, {
    sender: 'coordinator',
    channel: 'huddle-debug',
    text: '@huddle-peer Please analyze the login crash root cause',
    env: f.env,
  });
  wakeMentionedWorkers(f.id, [huddleOpen], f.env);
  await idle(f, 'huddle-peer', 1);

  const peerCalls = calls(f, 'huddle-peer');
  assert.equal(peerCalls.length, 1);
  assert.match(peerCalls[0].prompt, /## Context Boundary/);
  assert.match(peerCalls[0].prompt, /Channel: #huddle-debug/);
  assert.match(peerCalls[0].prompt, /READONLY huddle mode/);
  const peerPosts = board.readMessages(f.id, { all: true, env: f.env }).filter(p => p.sender === 'huddle-peer');
  assert.equal(peerPosts.length, 1);
  assert.equal(peerPosts[0].channel, 'huddle-debug');
  assert.equal(board.readMessages(f.id, { channel: 'main', all: true, env: f.env }).filter(p => p.sender === 'huddle-peer').length, 0);
});
