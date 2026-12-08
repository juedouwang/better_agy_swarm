import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import * as board from '../src/l1-board/board.mjs';
import { getSwarmDir } from '../src/l0-foundation/paths.mjs';
import { writeJsonAtomic, readJsonl } from '../src/l0-foundation/fs-atomic.mjs';
import { detectProviders, getProvider, resolveAdapter } from '../src/l2-providers/registry.mjs';
import * as claude from '../src/l2-providers/adapters/claude.mjs';
import * as codex from '../src/l2-providers/adapters/codex.mjs';
import { createAdapter, interpolate } from '../src/l2-providers/adapters/generic.mjs';
import { buildNativeWorkerPrompt } from '../src/l2-providers/adapters/antigravity.mjs';
import { triggerWorkerWakeup, runWorkerLoop, stopWorkerProcess, readWorkerLog, readWorkerSummary } from '../src/l2-providers/runner.mjs';

const cli = fileURLToPath(new URL('../bin/bswarm', import.meta.url));
const mock = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const prompt = fs.readFileSync(0, 'utf8');
(async () => {
  const name = process.env.BSWARM_AGENT;
  const engine = path.basename(process.argv[1]).replace(/\.(?:cjs|cmd)$/, '');
  fs.appendFileSync(process.env.CAPTURE, JSON.stringify({ name, engine, args: process.argv.slice(2), prompt, eof: true,
    worker: process.env.BSWARM_WORKER, hostInternal: process.env.ANTIGRAVITY_LS_ADDRESS, pid: process.pid }) + '\\n');
  if (process.env.BLOCK_FILE) while (!fs.existsSync(process.env.BLOCK_FILE)) await new Promise(resolve => setTimeout(resolve, 10));
  const emit = event => fs.writeSync(1, JSON.stringify(event) + '\\n');
  if (process.env.FAIL) {
    fs.writeSync(2, 'Permission denied: approval required by user settings\\n');
    emit(engine === 'claude' ? { type: 'result', is_error: true, result: 'Permission denied by user settings' }
      : { type: 'turn.failed', error: { message: 'Permission denied by user settings' } });
    process.exitCode = 2;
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
    emit({ type: 'result', session_id: 'claude-session', result: '[done] Claude reply', is_error: false });
  } else if (engine === 'codex') {
    emit({ type: 'thread.started', thread_id: 'codex-thread' });
    if (process.env.RECOVER) emit({ type: 'item.completed', item: { type: 'command_execution', status: 'failed', exit_code: 1, aggregated_output: 'Tests failed' } });
    for (const type of ['command_execution', 'file_change', 'mcp_tool_call', 'reasoning']) {
      emit({ type: 'item.started', item: { id: type, type } });
      emit({ type: 'item.completed', item: { id: type, type, exit_code: 0 } });
    }
    emit({ type: 'item.completed', item: { type: 'agent_message', text: '[done] Codex reply' } });
    emit({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 } });
  } else if (engine === 'dsh') emit({ session_id: 'dsh-session', text: 'dsh reply' });
  else emit({ session: { id: 'generic-session' }, text: 'generic reply' });
})();
`;
function install(dir, name) {
  if (process.platform === 'win32') {
    writeFileSync(path.join(dir, `${name}.cjs`), mock.replace(/^#![^\n]*\n/, ''));
    writeFileSync(path.join(dir, `${name}.cmd`), `@echo off\r\n"${process.execPath}" "%~dp0${name}.cjs" %*\r\n`);
    return;
  }
  writeFileSync(path.join(dir, name), mock, { mode: 0o755 });
}
async function fixture(t, extraEnv = {}) {
  const temp = mkdtempSync(path.join(tmpdir(), 'bswarm-provider-'));
  const repo = path.join(temp, 'repo');
  const bin = path.join(temp, 'bin');
  mkdirSync(repo); mkdirSync(bin);
  const env = { ...process.env, HOME: temp, PLUGIN_DATA: path.join(temp, 'plugin'), BSWARM_DATA_DIR: path.join(temp, 'data'),
    CAPTURE: path.join(temp, 'capture.jsonl'), PATH: bin, ANTIGRAVITY_LS_ADDRESS: 'host-private', ...extraEnv };
  for (const key of ['BSWARM_SWARM_ID', 'BSWARM_AGENT', 'BSWARM_WORKER', 'ANTIGRAVITY_CONVERSATION_ID']) delete env[key];
  const id = 'provider-test';
  await board.createSwarm({ swarmId: id, repoRoot: repo, env });
  const dir = getSwarmDir(id, env);
  t.after(async () => {
    for (const member of Object.values(board.getSwarmState(id, { env }).members)) {
      if (member.name !== 'coordinator') await stopWorkerProcess({ swarmId: id, memberName: member.name, env });
    }
    rmSync(temp, { recursive: true, force: true });
  });
  return { temp, repo, bin, env, id, dir };
}
function cliRun(f, args, env = f.env) {
  return JSON.parse(execFileSync(process.execPath, [cli, ...args, '--json'], { env: { ...env, BSWARM_SWARM_ID: f.id }, cwd: f.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }));
}
function member(f, name) { return board.getSwarmState(f.id, { env: f.env }).members[name]; }
function calls(f, name) { return readJsonl(f.env.CAPTURE).filter(call => !name || call.name === name); }
async function until(fn, message = 'condition', timeout = 6000) {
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
async function add(f, engine, name = `${engine}-dev`) {
  return board.addMember(f.id, { name, engine, brief: 'unique original brief', workspace: f.repo, env: f.env });
}

test('registry hides missing CLIs, detects PATH binaries and merges three override locations without changing defaults', async t => {
  const f = await fixture(t);
  assert.deepEqual(detectProviders({ repoRoot: f.repo, env: f.env }).map(provider => provider.id), ['antigravity']);
  for (const name of ['claude', 'codex', 'dsh', 'opencode', 'pi']) install(f.bin, name);
  assert.equal(detectProviders({ repoRoot: f.repo, env: f.env }).length, 6);
  writeJsonAtomic(path.join(f.temp, '.gemini/config/better-agy-swarm/providers.json'), { providers: { claude: { model: 'user-model' }, custom: { bin: 'custom', args: ['{{prompt}}'] } } });
  writeJsonAtomic(path.join(f.env.PLUGIN_DATA, 'providers.json'), { claude: { model: 'plugin-model' } });
  writeJsonAtomic(path.join(f.repo, '.agents/bswarm-providers.json'), { providers: [{ id: 'claude', model: 'repo-model' }, { id: 'codex', enabled: false }] });
  assert.equal(getProvider('claude', { repoRoot: f.repo, env: f.env }).model, 'repo-model');
  assert.equal(getProvider('claude', { env: f.env }).model, 'plugin-model');
  const detected = detectProviders({ repoRoot: f.repo, env: f.env });
  assert.ok(detected.some(provider => provider.id === 'custom' && !provider.available));
  assert.ok(!detected.some(provider => provider.id === 'codex'));
  assert.equal(getProvider('claude', { env: { HOME: '/nonexistent', PATH: '' } }).model, undefined);
  const mutable = getProvider('pi', { env: f.env }); mutable.args.push('mutated');
  assert.ok(!getProvider('pi', { env: f.env }).args.includes('mutated'));
  assert.throws(() => getProvider('constructor'), /Unknown/);
});

test('Claude turn command and parser preserve permissions, model, tool results, errors and shell-safe takeover', () => {
  const command = claude.buildTurnCommand({ prompt: 'hello', cwd: '/tmp', model: 'model', extraArgs: ['--custom'] });
  assert.deepEqual(command.args, ['-p', '--output-format', 'stream-json', '--verbose', '--model', 'model', '--custom']);
  assert.equal(command.promptMode, 'stdin');
  assert.deepEqual(claude.buildTurnCommand({ sessionId: 'sid' }).args.slice(0, 3), ['-p', '--resume', 'sid']);
  const state = {};
  assert.equal(claude.parseStreamLine('non-json', state), null);
  for (const event of [
    { type: 'system', session_id: 'sid' },
    { type: 'assistant', message: { content: [{ type: 'text', text: 'hello' }, { type: 'tool_use', name: 'Read' }] } },
    { type: 'user', message: { content: [{ type: 'tool_result', content: 'Permission denied', is_error: true }] } },
    { type: 'result', result: 'failed', is_error: true },
  ]) claude.parseStreamLine(JSON.stringify(event), state);
  assert.equal(state.sessionId, 'sid'); assert.equal(state.steps.length, 3); assert.equal(state.permissionDenied, true);
  assert.equal(state.finalText, 'failed'); assert.ok(state.lastActivity);
  assert.equal(claude.buildTakeoverCommand({ cwd: "/tmp/a'b", sessionId: 's; echo BAD' }), "cd '/tmp/a'\\''b' && 'claude' '--resume' 's; echo BAD'");
  assert.equal(claude.buildTakeoverCommand({ cwd: '/tmp' }), "cd '/tmp' && 'claude'");
  assert.equal(claude.buildTakeoverCommand({ cwd: "C:\\work\\a'b", sessionId: 'sid' }), "Set-Location -LiteralPath 'C:\\work\\a''b'; & 'claude' '--resume' 'sid'");
});

test('Claude detached E2E captures session, auto-posts and resumes only incremental messages with no idle process', async t => {
  const f = await fixture(t); install(f.bin, 'claude');
  const added = cliRun(f, ['add', '--engine', 'claude', '--name', 'claude-dev', '--brief', 'unique original brief', '--extra-arg=--custom']);
  assert.deepEqual(added.member.extraArgs, ['--custom']); assert.equal(added.member.baseCommit, null);
  await idle(f, 'claude-dev');
  assert.equal(member(f, 'claude-dev').sessionId, 'claude-session');
  assert.equal(board.readMessages(f.id, { env: f.env }).at(-1).text, '[done] Claude reply');
  assert.equal(calls(f)[0].eof, true); assert.equal(calls(f)[0].worker, '1'); assert.equal(calls(f)[0].hostInternal, undefined);
  assert.match(calls(f)[0].prompt, /unique original brief/);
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

test('Codex stdin EOF, normalized events and usage, resume command and takeover', async t => {
  const f = await fixture(t); install(f.bin, 'codex'); await add(f, 'codex');
  const first = await runWorkerLoop({ swarmId: f.id, memberName: 'codex-dev', env: f.env });
  assert.equal(first.completed, 1);
  assert.deepEqual(calls(f)[0].args, ['exec', '--json', '-C', f.repo, '-']); assert.equal(calls(f)[0].eof, true);
  assert.equal(member(f, 'codex-dev').sessionId, 'codex-thread');
  const summary = readWorkerSummary(f.id, 'codex-dev', { env: f.env });
  for (const type of ['command_execution', 'file_change', 'mcp_tool_call', 'reasoning', 'agent_message']) assert.ok(summary.steps.some(step => step.type === type));
  assert.deepEqual(summary.usage, { input_tokens: 10, output_tokens: 5 });
  await board.postMessage(f.id, { text: '@codex-dev incremental change', env: f.env });
  await runWorkerLoop({ swarmId: f.id, memberName: 'codex-dev', env: f.env });
  assert.deepEqual(calls(f)[1].args, ['exec', 'resume', '--json', 'codex-thread', '-']);
  assert.doesNotMatch(calls(f)[1].prompt, /unique original brief/);
  assert.equal(codex.buildTakeoverCommand({ cwd: '/tmp', sessionId: 'id' }), "cd '/tmp' && 'codex' 'resume' 'id'");
  assert.equal(codex.buildTakeoverCommand({ cwd: '/tmp' }), "cd '/tmp' && 'codex'");
  assert.equal(codex.buildTakeoverCommand({ cwd: 'C:\\repo', sessionId: 'id' }), "Set-Location -LiteralPath 'C:\\repo'; & 'codex' 'resume' 'id'");
  assert.deepEqual(codex.buildTurnCommand({ cwd: '/tmp', model: 'm', extraArgs: ['--sandbox', 'read-only'] }).args,
    ['exec', '--json', '-C', '/tmp', '-m', 'm', '--sandbox', 'read-only', '-']);
});

test('Codex peer post wakes Claude automatically and suppresses duplicate auto-post', async t => {
  const f = await fixture(t, { HANDOFF: '1' });
  install(f.bin, 'claude'); install(f.bin, 'codex');
  await add(f, 'claude', 'claude-rev'); await add(f, 'codex');
  triggerWorkerWakeup({ swarmId: f.id, memberName: 'codex-dev', env: f.env });
  await idle(f, 'codex-dev'); await idle(f, 'claude-rev');
  const posts = board.readMessages(f.id, { env: f.env });
  assert.equal(posts.filter(post => post.sender === 'codex-dev').length, 1);
  assert.equal(posts.find(post => post.sender === 'codex-dev').text, '@claude-rev [done] ready');
  assert.match(calls(f, 'claude-rev')[0].prompt, /ready/);
  assert.equal(posts.filter(post => post.sender === 'claude-rev').length, 1);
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
    const summary = readWorkerSummary(f.id, current.name, { env: f.env });
    assert.ok(summary.steps.some(step => engine === 'codex' ? step.exit_code === 1 : step.is_error === true));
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
  assert.ok(replies.every(reply => reply.reply === '[done] Claude reply'));
  assert.equal(board.readMessages(f.id, { env: f.env }).filter(post => post.sender === 'claude-dev').length, 2);
});

test('private follow-up resumes session and keeps both prompt and reply out of public board', async t => {
  const f = await fixture(t); install(f.bin, 'codex'); await add(f, 'codex');
  await runWorkerLoop({ swarmId: f.id, memberName: 'codex-dev', env: f.env });
  const before = readFileSync(path.join(f.dir, 'board.jsonl'), 'utf8');
  triggerWorkerWakeup({ swarmId: f.id, memberName: 'codex-dev', env: f.env, directMessage: 'secret private question' });
  await idle(f, 'codex-dev', 2);
  assert.deepEqual(calls(f)[1].args, ['exec', 'resume', '--json', 'codex-thread', '-']);
  assert.match(calls(f)[1].prompt, /Do NOT post publicly/);
  assert.equal(readFileSync(path.join(f.dir, 'board.jsonl'), 'utf8'), before);
  assert.equal(readJsonl(path.join(f.dir, 'logs/codex-dev.direct.jsonl'))[0].reply, '[done] Codex reply');
});

test('nonzero permission failures surface on board and recursion guards block all management commands', async t => {
  const f = await fixture(t, { FAIL: '1' });
  for (const engine of ['claude', 'codex']) {
    install(f.bin, engine); await add(f, engine);
    await runWorkerLoop({ swarmId: f.id, memberName: `${engine}-dev`, env: f.env });
    assert.equal(member(f, `${engine}-dev`).status, 'error');
    assert.equal(member(f, `${engine}-dev`).pid, null);
    assert.match(member(f, `${engine}-dev`).error, /Permission denied/);
    assert.equal(readWorkerSummary(f.id, `${engine}-dev`, { env: f.env }).permissionDenied, true);
  }
  assert.equal(board.readMessages(f.id, { env: f.env }).filter(post => /Permission denied/.test(post.text)).length, 2);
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
  assert.equal(member(f, 'claude-dev').status, 'error'); assert.match(member(f, 'claude-dev').error, /timed out/);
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
  writeJsonAtomic(path.join(f.repo, '.agents/bswarm-providers.json'), { custom: provider });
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

test('native prompts, no-spawn, provider listing, engine switching and parsed JSON flag handling', async t => {
  const f = await fixture(t); install(f.bin, 'claude'); install(f.bin, 'codex');
  const native = cliRun(f, ['add', '--name', 'native-dev', '--brief', 'native task']);
  for (const command of ['join', 'read', 'post', 'wait']) assert.match(native.nativePrompt, new RegExp(command));
  assert.match(native.nativePrompt, /background/);
  const added = cliRun(f, ['add', '--name', 'claude-dev', '--engine', 'claude', '--brief', 'external task', '--no-spawn', '--extra-arg', '--custom']);
  assert.deepEqual(added.member.extraArgs, ['--custom']); assert.equal(calls(f).length, 0);
  assert.ok(cliRun(f, ['providers']).some(provider => provider.id === 'codex'));
  await board.updateMember(f.id, { name: 'claude-dev', patch: { sessionId: 'old' }, env: f.env });
  const switched = cliRun(f, ['switch', '--name', 'claude-dev', '--engine', 'codex', '--model', 'model']);
  assert.equal(switched.engine, 'codex'); assert.equal(switched.model, 'model'); assert.equal(switched.sessionId, null);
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
