import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import childProcess from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { buildNativeWorkerPrompt } from '../src/l2-providers/adapters/antigravity.mjs';
import { buildTurnCommand as codexCommand } from '../src/l2-providers/adapters/codex.mjs';
import { buildTurnCommand as claudeCommand } from '../src/l2-providers/adapters/claude.mjs';
import { createAdapter } from '../src/l2-providers/adapters/generic.mjs';
import { getProvider, saveProviderConfig, supportsNativeFork, mapPiThinking, buildForkIdentityHeader } from '../src/l2-providers/registry.mjs';
import { getSwarmDir } from '../src/l0-foundation/paths.mjs';
import { readJsonSafe, writeJsonAtomic } from '../src/l0-foundation/fs-atomic.mjs';
import * as board from '../src/l1-board/board.mjs';

// Capture actual watcher delivery arguments without launching native processes.
const deliveries = [];
const originalExecFile = childProcess.execFile;
childProcess.execFile = (file, args, options, callback) => {
  deliveries.push({ file, args, options });
  queueMicrotask(() => callback(null, '', ''));
  return {};
};
syncBuiltinESMExports();
const { createWakeWatcher } = await import('../sidecars/board/main.mjs?v07-wake-tests');
childProcess.execFile = originalExecFile;
syncBuiltinESMExports();

function fixture(t) {
  const temp = mkdtempSync(path.join(tmpdir(), 'bswarm-v07-'));
  const repo = path.join(temp, 'repo');
  mkdirSync(repo);
  const env = { ...process.env, HOME: temp, USERPROFILE: temp, BSWARM_DATA_DIR: path.join(temp, 'data') };
  for (const key of ['BSWARM_WORKER', 'BSWARM_SWARM_ID', 'BSWARM_AGENT', 'ANTIGRAVITY_CONVERSATION_ID', 'ANTIGRAVITY_EXECUTABLE_DATA_DIR']) delete env[key];
  t.after(() => rmSync(temp, { recursive: true, force: true, maxRetries: 6, retryDelay: 40 }));
  return { temp, repo, env };
}
async function makeSwarm(f, swarmId = 'wake') {
  await board.createSwarm({ swarmId, repoRoot: f.repo, conversationId: `conv-${swarmId}`, env: f.env });
  await board.addMember(swarmId, { name: 'worker', engine: 'antigravity', brief: 'Work', env: f.env });
}
function watcher(t, f) {
  const wake = createWakeWatcher({ env: f.env, agentApiBin: process.execPath, debounceMs: 5 });
  t.after(() => wake.stop());
  return wake;
}
async function settle(wake) { wake.scan(); await delay(45); }
const cursorFile = (f, id = 'wake') => path.join(getSwarmDir(id, f.env), 'wake-cursors.json');

const basePrompt = { swarmId: 'hive', name: 'worker', brief: 'Deliver parser', briefSeq: 12, workspace: '/work', mode: 'share', branch: 'worker', channels: ['main'], capability: 'readonly' };
test('native prompt retains identity and MCP invariants with bounded optional recent context', () => {
  const empty = buildNativeWorkerPrompt(basePrompt);
  for (const text of ['worker in swarm hive', 'Brief #12: Deliver parser', '/work', 'share', 'branch worker', 'readonly', 'Channels: main', 'never shell bswarm', 'action:"join"', 'action:"read"', 'since_seq:0', 'conversation_id:"<your-conv-id>"', '@coordinator [done]', 'implicit auto-join', 'skip join/read']) assert.ok(empty.includes(text), text);
  assert.ok(!empty.includes('Recent context:'));
  const messages = Array.from({ length: 8 }, (_, i) => ({ seq: i, sender: 'peer', text: `message-${i}` }));
  const prompt = buildNativeWorkerPrompt({ ...basePrompt, recentMessages: messages, maxMessages: 99 });
  assert.ok(!prompt.includes('message-2'));
  assert.ok(prompt.includes('message-3') && prompt.includes('message-7'));
  const long = buildNativeWorkerPrompt({ ...basePrompt, recentMessages: [{ text: 'x'.repeat(10000) }], maxChars: 9000 });
  const block = long.slice(long.indexOf('Recent context:'), long.indexOf('\nUse bswarm_board'));
  assert.equal(block.length, 1500);
  const short = buildNativeWorkerPrompt({ ...basePrompt, recentMessages: messages, maxMessages: 1, maxChars: 40 });
  assert.equal(short.slice(short.indexOf('Recent context:'), short.indexOf('\nUse bswarm_board')).length <= 40, true);
  assert.ok(!buildNativeWorkerPrompt({ ...basePrompt, recentMessages: messages, maxMessages: 0 }).includes('Recent context:'));
});

test('Codex native fork uses stdin and exec-fork compatible capability, MCP and model flags', () => {
  for (const capability of ['readonly', 'workspace', 'full']) {
    const cmd = codexCommand({ cwd: '/work', prompt: 'Do work', forkFromSessionId: 'source', profile: 'ignored', capability, model: 'model', reasoningEffort: 'high', workerMcp: { command: 'node', args: ['worker.mjs'] }, extraArgs: ['--color', 'never'] });
    assert.deepEqual(cmd.args.slice(0, 4), ['exec', 'fork', '--json', '--skip-git-repo-check']);
    assert.deepEqual(cmd.args.slice(-4), ['--color', 'never', 'source', '-']);
    for (const forbidden of ['-C', '-s', '-p']) assert.ok(!cmd.args.includes(forbidden));
    assert.equal(cmd.promptMode, 'stdin');
    assert.equal(cmd.prompt, 'Do work');
    assert.ok(cmd.args.includes('mcp_servers.bswarm.command="node"'));
    assert.ok(cmd.args.includes('model_reasoning_effort="high"'));
    if (capability !== 'full') assert.ok(cmd.args.includes(`sandbox_mode="${capability === 'readonly' ? 'read-only' : 'workspace-write'}"`));
  }
  const resumed = codexCommand({ sessionId: 'existing', forkFromSessionId: 'source', extraArgs: ['--skip-git-repo-check'] });
  assert.deepEqual(resumed.args.slice(0, 3), ['exec', 'resume', '--json']);
  assert.deepEqual(resumed.args.slice(-2), ['existing', '-']);
  assert.equal(resumed.args.filter(arg => arg === '--skip-git-repo-check').length, 1);
});

test('Claude native fork preserves stdin and resume takes priority', () => {
  const cmd = claudeCommand({ prompt: 'Work', cwd: '/work', forkFromSessionId: 'source', model: 'model', reasoningEffort: 'high' });
  assert.deepEqual(cmd.args.slice(0, 7), ['-p', '--resume', 'source', '--fork-session', '--output-format', 'stream-json', '--verbose']);
  assert.equal(cmd.promptMode, 'stdin');
  assert.ok(cmd.args.includes('--effort'));
  const resumed = claudeCommand({ sessionId: 'existing', forkFromSessionId: 'source' });
  assert.equal(resumed.args[2], 'existing');
  assert.ok(!resumed.args.includes('--fork-session'));
});

test('OpenCode and Pi native fork templates, identity headers and supported providers', t => {
  const f = fixture(t);
  for (const id of ['codex', 'claude', 'opencode', 'pi']) assert.equal(supportsNativeFork(id), true);
  for (const id of ['antigravity', 'dsh', 'unknown']) assert.equal(supportsNativeFork(id), false);
  assert.equal(supportsNativeFork({ id: 'custom', forkArgs: ['fork'] }), true);
  const options = { env: f.env };
  const oc = createAdapter(getProvider('opencode', options)).buildTurnCommand({ forkFromSessionId: 'source', model: 'model', prompt: 'Work' });
  assert.deepEqual(oc.args, ['run', '--format', 'json', '--session', 'source', '--fork', '--model', 'model', 'Work']);
  const pi = createAdapter(getProvider('pi', options));
  assert.deepEqual(pi.buildTurnCommand({ forkFromSessionId: 'source', model: 'model', reasoningEffort: 'high', prompt: 'Work' }).args, ['-p', '--mode', 'json', '--fork', 'source', '--model', 'model', '--thinking', 'high', 'Work']);
  const resume = pi.buildTurnCommand({ sessionId: 'existing', forkFromSessionId: 'source', prompt: 'Work' });
  assert.ok(resume.args.includes('existing') && !resume.args.includes('--fork'));
  const header = buildForkIdentityHeader({ memberName: 'new-worker', sourceMember: 'old-worker', workspace: '/new-work' });
  assert.equal(header.split('\n').length, 2);
  assert.match(header, /new-worker/);
  assert.match(header, /Do not impersonate old-worker/);
  assert.match(header, /\/new-work/);
});

test('Pi maps all reasoning levels and honors explicit thinking overrides', t => {
  const f = fixture(t);
  const pi = createAdapter(getProvider('pi', { env: f.env }));
  for (const [effort, expected] of Object.entries({ none: 'off', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh', ultra: 'xhigh' })) {
    assert.equal(mapPiThinking(effort), expected);
    for (const forkFromSessionId of [undefined, 'source']) {
      const args = pi.buildTurnCommand({ reasoningEffort: effort, forkFromSessionId, prompt: 'Work' }).args;
      assert.equal(args[args.indexOf('--thinking') + 1], expected);
    }
  }
  assert.equal(mapPiThinking('unknown'), undefined);
  assert.ok(!pi.buildTurnCommand({ prompt: 'Work' }).args.includes('--thinking'));
  const args = pi.buildTurnCommand({ reasoningEffort: 'high', thinking: 'low', prompt: 'Work' }).args;
  assert.equal(args[args.indexOf('--thinking') + 1], 'low');
});

test('registry accepts forkArgs and applies argument validation', t => {
  const f = fixture(t);
  const save = forkArgs => saveProviderConfig({ providers: { custom: { id: 'custom', bin: 'custom', args: ['{{prompt}}'], forkArgs } } }, { env: f.env });
  assert.doesNotThrow(() => save(['fork', '{{forkFromSessionId}}']));
  for (const invalid of ['fork', [4], ['bad\narg'], ['--api-key'], ['x'.repeat(2049)]]) assert.throws(() => save(invalid));
});

test('argument prompts use unique private files above threshold while stdin and short prompts remain unchanged', t => {
  const f = fixture(t);
  for (const id of ['dsh', 'opencode', 'pi']) {
    const adapter = createAdapter(getProvider(id, { env: f.env }));
    const prompt = '������ʾ\n'.repeat(1000);
    const first = adapter.buildTurnCommand({ prompt, promptDir: path.join(f.temp, 'prompts') });
    const second = adapter.buildTurnCommand({ prompt, promptDir: path.join(f.temp, 'prompts') });
    assert.notEqual(first.promptFile, second.promptFile);
    assert.equal(readFileSync(first.promptFile, 'utf8'), prompt);
    assert.equal(first.prompt, prompt);
    assert.ok(first.args.includes(`Read and execute the full instructions from file: ${first.promptFile}`));
    assert.ok(!first.args.includes(prompt));
    if (process.platform !== 'win32') assert.equal(statSync(first.promptFile).mode & 0o777, 0o600);
    assert.equal(adapter.buildTurnCommand({ prompt: 'x'.repeat(4000) }).promptFile, undefined);
    assert.equal(adapter.buildTurnCommand({ prompt: 'short' }).args.at(-1), 'short');
    assert.ok(adapter.buildTurnCommand({ prompt: '12345', maxArgPromptChars: 4, promptDir: f.temp }).promptFile);
  }
  const stdin = createAdapter({ bin: 'custom', args: [], promptMode: 'stdin' }).buildTurnCommand({ prompt: 'x'.repeat(5000) });
  assert.equal(stdin.promptFile, undefined);
});

test('wake watcher suppresses explicit checkpoints and still wakes help, blocked, failed and completion', async t => {
  const f = fixture(t);
  await makeSwarm(f);
  const wake = watcher(t, f);
  let count = deliveries.length;
  await board.postMessage('wake', { sender: 'worker', text: '@coordinator [checkpoint] progress update', taskState: 'active', env: f.env });
  await settle(wake);
  assert.equal(deliveries.length, count);
  for (const [text, taskState] of [['@coordinator please help', 'active'], ['Need access', 'blocked'], ['Operation failed', 'failed'], ['@coordinator [done] Finished', 'review']]) {
    const posted = await board.postMessage('wake', { sender: 'worker', text, taskState, env: f.env });
    await settle(wake);
    assert.equal(deliveries.length, ++count);
    assert.ok(deliveries.at(-1).args.at(-1).includes(text));
    assert.ok(!deliveries.at(-1).args.at(-1).includes('progress update'));
    assert.equal(readJsonSafe(cursorFile(f)).cursors['wake::conv-wake'].lastWokenSeq, posted.seq);
    assert.equal(readJsonSafe(wake.stateFile).wake.lastWokenSeq, posted.seq);
  }
  await settle(wake);
  assert.equal(deliveries.length, count);
});

test('legacy initialization seeds immediately, restart preserves cursor and initialized swarms wake from zero', async t => {
  const f = fixture(t);
  await makeSwarm(f);
  const old = await board.postMessage('wake', { sender: 'worker', text: '@coordinator historical', env: f.env });
  rmSync(cursorFile(f), { force: true });
  const wake = watcher(t, f);
  assert.equal(readJsonSafe(cursorFile(f)).initialized, true);
  assert.equal(readJsonSafe(cursorFile(f)).cursors['wake::conv-wake'].lastWokenSeq, old.seq);
  const initial = deliveries.length;
  await settle(wake);
  assert.equal(deliveries.length, initial);
  const fresh = await board.postMessage('wake', { sender: 'worker', text: '@coordinator fresh', env: f.env });
  await settle(wake);
  assert.equal(deliveries.length, initial + 1);
  await wake.stop();
  const restart = watcher(t, f);
  await settle(restart);
  assert.equal(deliveries.length, initial + 1);
  assert.equal(readJsonSafe(cursorFile(f)).cursors['wake::conv-wake'].lastWokenSeq, fresh.seq);
  await restart.stop();
  writeJsonAtomic(cursorFile(f), { initialized: true, cursors: { 'wake::conv-wake': { lastWokenSeq: 0, lastErrorKey: '' } } });
  const initialized = watcher(t, f);
  await settle(initialized);
  assert.equal(deliveries.length, initial + 2);
  assert.ok(deliveries.at(-1).args.at(-1).includes('historical'));
});

test('swarms created after watcher initialization wake normally and late-discovered legacy swarms seed', async t => {
  const f = fixture(t);
  const wake = watcher(t, f);
  await makeSwarm(f, 'new');
  const count = deliveries.length;
  const posted = await board.postMessage('new', { sender: 'worker', text: '@coordinator new swarm', env: f.env });
  await settle(wake);
  assert.equal(deliveries.length, count + 1);
  assert.equal(readJsonSafe(cursorFile(f, 'new')).cursors['new::conv-new'].lastWokenSeq, posted.seq);
  await makeSwarm(f, 'legacy');
  const historical = await board.postMessage('legacy', { sender: 'worker', text: '@coordinator old swarm', env: f.env });
  rmSync(cursorFile(f, 'legacy'), { force: true });
  const stateFile = path.join(getSwarmDir('legacy', f.env), 'members.json');
  const state = readJsonSafe(stateFile);
  state.createdAt = '2020-01-01T00:00:00.000Z';
  writeJsonAtomic(stateFile, state);
  await settle(wake);
  assert.equal(deliveries.length, count + 1);
  assert.equal(readJsonSafe(cursorFile(f, 'legacy')).cursors['legacy::conv-legacy'].lastWokenSeq, historical.seq);
});

test('legacy wake-state cursor migrates without losing pending messages', async t => {
  const f = fixture(t);
  await makeSwarm(f);
  const first = await board.postMessage('wake', { sender: 'worker', text: '@coordinator first', env: f.env });
  const pending = await board.postMessage('wake', { sender: 'worker', text: '@coordinator pending', env: f.env });
  writeJsonAtomic(path.join(f.env.BSWARM_DATA_DIR, 'wake-state.json'), { wake: { lastWokenSeq: first.seq, lastErrorKey: '' } });
  const count = deliveries.length;
  const wake = watcher(t, f);
  assert.equal(readJsonSafe(cursorFile(f)).cursors['wake::conv-wake'].lastWokenSeq, first.seq);
  await settle(wake);
  assert.equal(deliveries.length, count + 1);
  assert.ok(!deliveries.at(-1).args.at(-1).includes(' first'));
  assert.equal(readJsonSafe(cursorFile(f)).cursors['wake::conv-wake'].lastWokenSeq, pending.seq);
});

test('guest huddle cursors persist independently and checkpoint chatter never wakes either session', async t => {
  const f = fixture(t);
  await makeSwarm(f);
  await board.addMember('wake', { name: 'guest', engine: 'antigravity', brief: 'Discuss', env: f.env });
  await board.updateTaskState('wake', { name: 'guest', taskState: 'done', env: f.env });
  await board.updateMember('wake', { name: 'guest', patch: { status: 'waiting' }, env: f.env });
  await board.openHuddle('wake', { name: 'huddle-guest', topic: 'Guest issue', ownerConversationId: 'conv-guest', memberNames: ['guest'], maxRounds: 10, env: f.env });
  const wake = watcher(t, f);
  const count = deliveries.length;
  await board.postMessage('wake', { sender: 'guest', channel: 'huddle-guest', text: '[checkpoint] working', env: f.env });
  await settle(wake);
  assert.equal(deliveries.length, count);
  const guest = await board.postMessage('wake', { sender: 'guest', channel: 'huddle-guest', text: 'Guest result', env: f.env });
  await settle(wake);
  assert.equal(deliveries.length, count + 1);
  assert.equal(deliveries.at(-1).args[1], 'conv-guest');
  const main = await board.postMessage('wake', { sender: 'worker', text: '@coordinator main result', env: f.env });
  await settle(wake);
  assert.equal(deliveries.length, count + 2);
  assert.equal(deliveries.at(-1).args[1], 'conv-wake');
  assert.ok(!deliveries.at(-1).args.at(-1).includes('Guest result'));
  const stored = readJsonSafe(cursorFile(f));
  assert.equal(stored.cursors['wake::huddle-guest'].lastWokenSeq, guest.seq);
  assert.equal(stored.cursors['wake::conv-wake'].lastWokenSeq, main.seq);
});
