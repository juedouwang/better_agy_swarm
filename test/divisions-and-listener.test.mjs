import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import * as board from '../src/l1-board/board.mjs';
import { upsertVariant } from '../src/l2-providers/registry.mjs';
import {
  divisionSummary, saveDivisionAssignment, resetDivisionAssignments,
  resolveDepartmentDefaults, enforceDivisionPolicy, divisionConfigPath,
} from '../src/l2-providers/divisions.mjs';
import {
  readListenerChat, stopWorkerProcess, parseListenerChatEntries,
} from '../src/l2-providers/runner.mjs';
import { createMcpHandler } from '../src/l3-surfaces/mcp-server.mjs';
import { createBoardApiHandler, createWakeWatcher } from '../sidecars/board/main.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function makeFixture(t) {
  mkdirSync(path.join(root, '.bswarm-tmp'), { recursive: true });
  const temp = mkdtempSync(path.join(root, '.bswarm-tmp/div-test-'));
  const home = path.join(temp, 'home');
  const repo = path.join(temp, 'repo');
  const bin = path.join(temp, 'bin');
  mkdirSync(repo); mkdirSync(bin); mkdirSync(home);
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
    PATH: bin + path.delimiter + process.env.PATH,
  };
  const git = args => execFileSync('git', ['-C', repo, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  git(['init']); git(['config', 'user.name', 'Tester']); git(['config', 'user.email', 'tester@localhost']);
  writeFileSync(path.join(repo, 'app.txt'), 'init\n'); git(['add', '.']); git(['commit', '-m', 'init']);

  const installStub = (name, js) => {
    const file = path.join(bin, `${name}.cjs`);
    writeFileSync(file, js);
    if (process.platform === 'win32') {
      writeFileSync(path.join(bin, `${name}.cmd`), '@echo off\r\n"' + process.execPath + '" "' + file + '" %*\r\n');
    } else {
      writeFileSync(path.join(bin, name), '#!/bin/sh\nexec "' + process.execPath + '" "' + file + '" "$@"\n', { mode: 0o755 });
    }
  };

  // Mock agy CLI supporting `models` discovery and headless `--output-format stream-json -p ...` listener turns
  installStub('agy', [
    "const args = process.argv.slice(2);",
    "if (args[0] === 'models') { console.log('gemini-4-neon-low\\tGemini 4 Neon (Low)'); process.exit(0); }",
    "const pIdx = args.indexOf('-p');",
    "const prompt = pIdx >= 0 ? String(args[pIdx + 1] || '') : '';",
    "const seqs = [...prompt.matchAll(/--- 消息 #(\\d+) ---\\nsender: @([^\\n]+)\\ntarget: ([^\\n]+)/g)].map(m => ({",
    "  seq: Number(m[1]), speaker: m[2].trim(), to: m[3].trim(), mood: 'progress', text: '人话翻译：' + m[2].trim() + ' 发来一条最新协同进展（#' + m[1] + '）'",
    "}));",
    "const payload = JSON.stringify(seqs.length ? seqs : [{ seq: 1, speaker: 'coordinator', to: 'all', mood: 'dispatch', text: '人话翻译：开始协同干活' }]);",
    "console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: 'agy-lis-1', step_type: 'agent_response', text_delta: payload, state: 'DONE', usage: { input_tokens: 40, output_tokens: 24 } } }));",
    "console.log(JSON.stringify({ event: 'result', result: { conversation_id: 'agy-lis-1', status: 'SUCCESS', response: payload, usage: { input_tokens: 40, output_tokens: 24 } } }));",
  ].join('\n'));

  // Mock codex CLI for normal worker runs
  installStub('codex', [
    "const fs = require('node:fs'); fs.readFileSync(0, 'utf8');",
    "console.log(JSON.stringify({ type: 'thread.started', thread_id: 'cx-1' }));",
    "console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: '[done] codex finished task' } }));",
    "console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 12, output_tokens: 6 } }));",
  ].join('\n'));

  t.after(async () => {
    for (const swarm of board.listSwarms({ env })) {
      for (const name of Object.keys(swarm.members || {})) {
        if (name !== 'coordinator') await stopWorkerProcess({ swarmId: swarm.swarmId, memberName: name, env }).catch(() => {});
      }
    }
    rmSync(temp, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 });
  });

  return { temp, home, repo, env, api: createBoardApiHandler({ env }), mcp: createMcpHandler({ env }) };
}

async function eventually(check, label) {
  for (let i = 0; i < 240; i++) {
    const val = check();
    if (val) return val;
    await delay(25);
  }
  assert.fail(`Timed out waiting for ${label}`);
}

test('divisions defaults, validation, persistence, reset, and department auto-resolution', async t => {
  const f = makeFixture(t);

  // Default state: business departments -> queen, listener -> off
  const initial = divisionSummary({ repoRoot: f.repo, env: f.env });
  assert.equal(initial.length, 4);
  const byId = Object.fromEntries(initial.map(d => [d.id, d]));
  assert.equal(byId.idea.effectiveMode, 'queen');
  assert.equal(byId.builder.effectiveMode, 'queen');
  assert.equal(byId.inspector.effectiveMode, 'queen');
  assert.equal(byId.listener.effectiveMode, 'off');

  // Create custom codex variant & assign to builder, assign antigravity-flash_lite to listener
  await upsertVariant('codex', { id: 'codex-sol', label: '6.2-sol', model: 'gpt-6.2-sol', reasoningEffort: 'high' }, { env: f.env });
  await saveDivisionAssignment('builder', { engine: 'codex', variant: 'codex-sol' }, { repoRoot: f.repo, env: f.env });
  const afterListener = await saveDivisionAssignment('listener', { engine: 'antigravity', variant: 'antigravity-flash_lite' }, { repoRoot: f.repo, env: f.env });
  const afterById = Object.fromEntries(afterListener.map(d => [d.id, d]));
  assert.equal(afterById.builder.effectiveMode, 'assigned');
  assert.equal(afterById.builder.resolved.variant, 'codex-sol');
  assert.equal(afterById.listener.effectiveMode, 'assigned');
  assert.equal(afterById.listener.resolved.engine, 'antigravity');

  const persisted = JSON.parse(readFileSync(divisionConfigPath({ env: f.env }), 'utf8'));
  assert.deepEqual(persisted.assignments.builder, { engine: 'codex', variant: 'codex-sol' });

  // resolveDepartmentDefaults applies assigned strain + recommended guardrails when omitted
  const builderDefaults = resolveDepartmentDefaults('builder', {}, { repoRoot: f.repo, env: f.env });
  assert.equal(builderDefaults.engine, 'codex');
  assert.equal(builderDefaults.variant, 'codex-sol');
  assert.equal(builderDefaults.capability, 'workspace');
  assert.equal(builderDefaults.workspace, 'share');

  const inspectorDefaults = resolveDepartmentDefaults('inspector', {}, { repoRoot: f.repo, env: f.env });
  assert.equal(inspectorDefaults.engine, undefined);
  assert.equal(inspectorDefaults.capability, 'readonly');
  assert.equal(inspectorDefaults.workspace, 'inherit');

  // Validation rejects invalid department or unknown variant
  await assert.rejects(() => saveDivisionAssignment('runner', { engine: 'codex' }, { env: f.env }), /Invalid department/);
  await assert.rejects(() => saveDivisionAssignment('idea', { engine: 'codex', variant: 'nonexistent' }, { env: f.env }), /Unknown or disabled variant/);

  // Sidecar API round-trip + reset
  const apiRes = await f.api.saveDivision({ department: 'idea', engine: 'antigravity', variant: 'antigravity-pro' });
  assert.equal(apiRes.divisions.find(d => d.id === 'idea').effectiveMode, 'assigned');
  const resetRes = await f.api.saveDivision({ reset: true });
  assert.equal(resetRes.divisions.find(d => d.id === 'idea').effectiveMode, 'queen');
  assert.equal(resetRes.divisions.find(d => d.id === 'builder').effectiveMode, 'queen');
  assert.equal(resetRes.divisions.find(d => d.id === 'listener').effectiveMode, 'off');

  // Cleanup check for reset helper
  await saveDivisionAssignment('idea', { engine: 'antigravity', variant: 'antigravity-pro' }, { env: f.env });
  const cleared = await resetDivisionAssignments({ env: f.env });
  assert.equal(cleared.find(d => d.id === 'idea').effectiveMode, 'queen');
});

test('listener bee auto-attaches when enabled, translates human group chat without board/task/wake pollution, and supports closed-swarm translate', async t => {
  const f = makeFixture(t);
  const callTool = async (name, args) => {
    const res = await f.mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(res.result.isError, undefined, JSON.stringify(res.result));
    return res.result.structuredContent;
  };

  // Enable listener with antigravity-flash_lite (and assign builder to codex)
  await saveDivisionAssignment('listener', { engine: 'antigravity', variant: 'antigravity-flash_lite' }, { repoRoot: f.repo, env: f.env });
  await saveDivisionAssignment('builder', { engine: 'codex', variant: 'codex-default' }, { repoRoot: f.repo, env: f.env });

  const init = await callTool('bswarm_init', { title: 'Division Swarm', repo_root: f.repo, conversation_id: 'conv-div-1' });
  const swarmId = init.swarm.swarmId;
  assert.ok(init.swarm.members.listener, 'listener should attach on bswarm_init when configured');
  assert.equal(init.swarm.members.listener.role, 'listener');
  assert.equal(init.swarm.members.listener.taskState, null);
  assert.equal(board.readMessages(swarmId, { all: true, env: f.env }).length, 0, 'attaching listener must not emit board post');

  // Add a builder worker via department: auto-picks codex + workspace: share + keeps @all away from listener
  const added = await callTool('bswarm_add', {
    swarm_id: swarmId,
    name: 'sol-worker',
    department: 'builder',
    brief: 'Implement login handler',
    no_spawn: true,
  });
  assert.equal(added.member.engine, 'codex');
  assert.equal(added.member.department, 'builder');
  assert.equal(added.member.mode, 'share');
  assert.equal(added.member.capability, 'workspace');

  // Broadcast @all: recipients must NOT include listener
  const bcast = await callTool('bswarm_post', { swarm_id: swarmId, text: '@all 请同步各自进度，准备进入审查阶段。' });
  assert.ok(bcast.recipients.includes('sol-worker'));
  assert.ok(!bcast.recipients.includes('listener'), '@all must never add listener as recipient');

  // Snapshot / taskSummary / workstreams / WakeWatcher ignore listener completely
  const snap = f.api.getSwarm({ swarmId });
  assert.equal(snap.taskSummary.total, 1, 'listener must never increment task denominator');
  assert.equal(snap.workstreams.length, 1);
  assert.ok(snap.members.some(m => m.name === 'listener' && m.role === 'listener'));

  const wake = createWakeWatcher({ env: f.env, agentApiBin: 'echo' });
  assert.doesNotThrow(() => wake.scan());

  // Wait for detached listener process to translate the board messages into listener.chat.jsonl
  const chat = await eventually(() => {
    const rows = readListenerChat(swarmId, { env: f.env });
    return rows.length >= 2 ? rows : null;
  }, 'listener.chat.jsonl translation');
  assert.ok(chat.some(c => c.seq === added.briefPost.seq && c.text.includes('人话翻译：')));
  assert.ok(chat.some(c => c.seq === bcast.seq && c.text.includes('人话翻译：')));
  assert.equal(board.readMessages(swarmId, { all: true, env: f.env }).some(m => m.sender === 'listener'), false, 'listener must never post to board.jsonl');

  const detail = f.api.getWorkerDetail({ swarmId, name: 'listener', include_diff: '1' });
  assert.equal(detail.diff, null);
  assert.ok(detail.listenerChat.length >= 2);

  // Toggling listener off stops/kills it on open swarm, toggling back revives cleanly
  await f.api.saveDivision({ swarmId, department: 'listener', engine: '', variant: '' });
  assert.equal(board.getSwarmState(swarmId, { env: f.env }).members.listener.status, 'killed');
  await f.api.saveDivision({ swarmId, department: 'listener', engine: 'antigravity', variant: 'antigravity-flash_lite' });
  assert.equal(board.getSwarmState(swarmId, { env: f.env }).members.listener.status, 'waiting');

  // Close swarm, post legacy-style swarm without listener, and verify 1-click closed-swarm translation
  await callTool('bswarm_manage', { swarm_id: swarmId, action: 'task', name: 'sol-worker', task_state: 'done' });
  await callTool('bswarm_manage', { swarm_id: swarmId, action: 'close' });

  const closedOnly = await board.createSwarm({ swarmId: 'legacy-closed', title: 'Archived Without Listener', repoRoot: f.repo, env: f.env });
  await board.addMember(closedOnly.swarmId, { name: 'dev-1', engine: 'codex', brief: 'Finish widget', department: 'builder', env: f.env });
  await board.postMessage(closedOnly.swarmId, { sender: 'dev-1', text: '@coordinator [done] widget passes all tests', env: f.env });
  await board.closeSwarm(closedOnly.swarmId, { env: f.env });

  const tr = await f.api.translateListener({ swarmId: closedOnly.swarmId, force: true });
  assert.equal(tr.mode, 'sync');
  assert.equal(tr.translated, 2);

  const closedSnap = f.api.getSwarm({ swarmId: closedOnly.swarmId });
  assert.equal(closedSnap.taskSummary.total, 1);
  assert.ok(closedSnap.members.some(m => m.name === 'listener' && m.syntheticListener && m.listenerChatCount === 2));
  const closedDetail = f.api.getWorkerDetail({ swarmId: closedOnly.swarmId, name: 'listener' });
  assert.equal(closedDetail.listenerChat.length, 2);
});

test('parseListenerChatEntries anchors authoritative seq/speaker and handles malformed LLM output', () => {
  const msgs = [
    { seq: 1, sender: 'coordinator', recipients: ['w1'], text: '@w1 Fix auth bug', timestamp: '2026-12-10T01:00:00Z' },
    { seq: 2, sender: 'w1', recipients: ['coordinator'], text: '@coordinator [done] Fixed null check', done: true, timestamp: '2026-12-10T01:01:00Z' },
  ];
  const entries = parseListenerChatEntries('not valid json at all', msgs, { w1: { department: 'builder', engine: 'codex' } });
  assert.equal(entries.length, 2);
  assert.equal(entries[0].seq, 1);
  assert.equal(entries[0].speaker, 'coordinator');
  assert.equal(entries[0].mood, 'dispatch');
  assert.equal(entries[1].seq, 2);
  assert.equal(entries[1].speaker, 'w1');
  assert.equal(entries[1].department, 'builder');
  assert.equal(entries[1].mood, 'review');
  assert.match(entries[1].text, /Fixed null check/);
});

test('hive-view.js renders peer-only without coord tethers, issues-only filter, and Observer Perch outside worker counts', () => {
  const creaturesSrc = readFileSync(path.join(root, 'sidecars/board/ui/creatures.js'), 'utf8');
  const hiveSrc = readFileSync(path.join(root, 'sidecars/board/ui/hive-view.js'), 'utf8');
  const makeNode = (tag = 'div') => {
    const subs = new Map();
    const node = {
      tagName: tag.toUpperCase(), _html: '', children: [], dataset: {}, className: '', style: {}, hidden: false,
      title: '', tabIndex: 0, isConnected: true, clientWidth: 960, clientHeight: 600,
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
            width: 0, height: 0,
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
    head: 4,
    closed: false,
    members: [
      { name: 'coordinator', role: 'coordinator', engine: 'antigravity', status: 'waiting' },
      { name: 'listener', role: 'listener', department: 'listener', engine: 'antigravity', status: 'waiting', listenerChatCount: 3 },
      { name: 'w1', role: 'worker', department: 'builder', engine: 'codex', status: 'waiting', taskState: 'done' },
      { name: 'w2', role: 'worker', department: 'inspector', engine: 'claude', status: 'working', taskState: 'blocked', blockedOn: 'w1', taskNote: 'Waiting on w1' },
    ],
    messages: [
      { seq: 1, sender: 'coordinator', recipients: ['w1'], mentions: ['w1'], text: '@w1 build' },
      { seq: 2, sender: 'coordinator', recipients: ['w2'], mentions: ['w2'], text: '@w2 audit' },
      { seq: 3, sender: 'w1', recipients: ['w2'], mentions: ['w2'], text: '@w2 ready for review' },
    ],
    taskSummary: { done: 1, blocked: 1, total: 2 },
    taskEvents: [],
  };

  const counts = win.SwarmHive.edgeCounts(snap);
  assert.equal(counts.peerCount, 1);
  assert.equal(counts.issueCount, 1);

  const host = makeNode('div');
  win.SwarmHive.map(snap, host, { linkMode: 'peer' });
  const rootEl = host.firstElementChild;
  const svgPeer = rootEl.querySelector('.hv-svg').innerHTML;
  assert.equal(svgPeer.includes('data-edge-a="coordinator"'), false, 'peer mode must hide all coordinator tethers');
  assert.match(svgPeer, /data-edge-a="w1".*data-edge-b="w2"|data-edge-a="w2".*data-edge-b="w1"/);
  assert.match(svgPeer, /1\/2 已完成/);

  const beeEls = new Map(rootEl.querySelector('.hv-bees').children.map(b => [b.dataset.n, b]));
  assert.match(beeEls.get('listener').className, /\bis-listener\b/);
  assert.match(beeEls.get('w1').innerHTML, /力工/);
  assert.match(beeEls.get('w2').innerHTML, /督察/);

  win.SwarmHive.map(snap, host, { linkMode: 'issues' });
  const svgIssues = rootEl.querySelector('.hv-svg').innerHTML;
  assert.match(svgIssues, /等待 @w1/);
  assert.equal(svgIssues.includes('data-edge-b="w1"'), false, 'issues mode hides healthy w1 coord tether');
});

test('strict Division Lock enforces assigned strains across MCP, Sidecar API, direct model picks, switch, and queen reset', async t => {
  const f = makeFixture(t);
  const callTool = async (name, args) => {
    return f.mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  };
  const callOk = async (name, args) => {
    const res = await callTool(name, args);
    assert.equal(res.result.isError, undefined, JSON.stringify(res.result));
    return res.result.structuredContent;
  };

  // Direct catalog model + effort persistence without pre-saved variant
  const directSaved = await f.api.saveDivision({
    department: 'builder',
    engine: 'codex',
    model: 'gpt-6.2-sol',
    reasoningEffort: 'xhigh',
    label: 'gpt-6.2-sol',
  });
  const builderDiv = directSaved.divisions.find(d => d.id === 'builder');
  assert.equal(builderDiv.effectiveMode, 'assigned');
  assert.equal(builderDiv.resolved.engine, 'codex');
  assert.equal(builderDiv.resolved.variant, null);
  assert.equal(builderDiv.resolved.model, 'gpt-6.2-sol');
  assert.equal(builderDiv.resolved.reasoningEffort, 'xhigh');
  assert.equal(builderDiv.resolved.locked, true);

  // Assign inspector too, keep idea as queen
  await saveDivisionAssignment('inspector', { engine: 'antigravity', variant: 'antigravity-pro' }, { repoRoot: f.repo, env: f.env });

  const init = await callOk('bswarm_init', { title: 'Lock Test', repo_root: f.repo, conversation_id: 'conv-lock' });
  const swarmId = init.swarm.swarmId;

  // Rejects omitting department while a business department is locked (zero worktrees created)
  const omittedDept = await callTool('bswarm_add', {
    swarm_id: swarmId, name: 'rogue-dev', engine: 'antigravity', brief: 'Should fail', no_spawn: true,
  });
  assert.equal(omittedDept.result.isError, true);
  assert.match(JSON.stringify(omittedDept.result), /Division lock active/);

  // Rejects conflicting engine / variant / model / reasoningEffort on locked builder
  for (const bad of [
    { name: 'bad-eng', department: 'builder', engine: 'antigravity', brief: 'Conflict engine', workspace: 'share', no_spawn: true },
    { name: 'bad-var', department: 'builder', variant: 'codex-default', brief: 'Conflict variant', workspace: 'share', no_spawn: true },
    { name: 'bad-mod', department: 'builder', engine: 'codex', model: 'gpt-5-mini', brief: 'Conflict model', workspace: 'share', no_spawn: true },
    { name: 'bad-eff', department: 'builder', engine: 'codex', model: 'gpt-6.2-sol', reasoning_effort: 'low', brief: 'Conflict effort', workspace: 'share', no_spawn: true },
  ]) {
    const errRes = await callTool('bswarm_add', { swarm_id: swarmId, ...bad });
    assert.equal(errRes.result.isError, true);
    assert.match(JSON.stringify(errRes.result), /Division lock:/);
    assert.equal(board.getSwarmState(swarmId, { env: f.env }).members[bad.name], undefined);
  }
  const worktreeCountAfterReject = execFileSync('git', ['-C', f.repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' })
    .split(/\r?\n/).filter(l => l.startsWith('worktree ')).length;
  assert.equal(worktreeCountAfterReject, 1, 'rejected locked adds must not allocate worktrees');

  // Batch lock failure must reject before creating earlier valid worker worktrees
  const batchFail = await callTool('bswarm_add', {
    swarm_id: swarmId,
    workers: [
      { name: 'ok-one', department: 'builder', brief: 'Valid locked builder', no_spawn: true },
      { name: 'bad-two', department: 'inspector', engine: 'codex', brief: 'Mismatched inspector', no_spawn: true },
    ],
  });
  assert.equal(batchFail.result.isError, true);
  assert.equal(board.getSwarmState(swarmId, { env: f.env }).members['ok-one'], undefined);
  assert.equal(
    execFileSync('git', ['-C', f.repo, 'worktree', 'list', '--porcelain'], { encoding: 'utf8' }).split(/\r?\n/).filter(l => l.startsWith('worktree ')).length,
    1,
  );

  // Accepts omitted engine on locked builder & inherits model + xhigh + share
  const lockedOk = await callOk('bswarm_add', {
    swarm_id: swarmId, name: 'sol-1', department: 'builder', brief: 'Implement feature', no_spawn: true,
  });
  assert.equal(lockedOk.member.engine, 'codex');
  assert.equal(lockedOk.member.model, 'gpt-6.2-sol');
  assert.equal(lockedOk.member.reasoningEffort, 'xhigh');
  assert.equal(lockedOk.member.mode, 'share');

  // Accepts exact match and queen department free choice
  const exactOk = await callOk('bswarm_add', {
    swarm_id: swarmId, name: 'qa-1', department: 'inspector', engine: 'antigravity', variant: 'antigravity-pro', brief: 'Audit feature', no_spawn: true,
  });
  assert.equal(exactOk.member.engine, 'antigravity');
  const ideaOk = await callOk('bswarm_add', {
    swarm_id: swarmId, name: 'idea-1', department: 'idea', engine: 'codex', brief: 'Brainstorm plan', no_spawn: true,
  });
  assert.equal(ideaOk.member.engine, 'codex');

  // bswarm_manage switch rejects engine/model swap on locked builder, allows capability-only change
  const switchBlocked = await callTool('bswarm_manage', {
    swarm_id: swarmId, action: 'switch', name: 'sol-1', engine: 'antigravity',
  });
  assert.equal(switchBlocked.result.isError, true);
  assert.match(JSON.stringify(switchBlocked.result), /Division lock:/);
  const capSwitch = await callOk('bswarm_manage', {
    swarm_id: swarmId, action: 'switch', name: 'sol-1', capability: 'readonly',
  });
  assert.equal(capSwitch.capability, 'readonly');

  // Sidecar addWorker enforces lock symmetrically (rejects omitted department AND mismatched department)
  await assert.rejects(() => f.api.addWorker({
    swarmId, name: 'sidecar-omit', engine: 'antigravity', brief: 'Bypass attempt', no_spawn: '1',
  }), /Division lock active/);
  await assert.rejects(() => f.api.addWorker({
    swarmId, name: 'sidecar-bad', department: 'builder', engine: 'antigravity', brief: 'Conflict', no_spawn: '1',
  }), /Division lock:/);
  const sidecarOk = await f.api.addWorker({
    swarmId, name: 'sidecar-ok', department: 'builder', brief: 'Sidecar builder', no_spawn: '1',
  });
  assert.equal(sidecarOk.member.model, 'gpt-6.2-sol');

  // CLI bin/bswarm add and switch must also strictly enforce Division Lock
  const cliBin = path.join(root, 'bin', 'bswarm');
  const runCli = args => spawnSync(process.execPath, [cliBin, ...args, '--swarm', swarmId, '--json'], {
    env: f.env, cwd: f.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  const cliOmit = runCli(['add', '--name', 'cli-omit', '--engine', 'antigravity', '--brief', 'CLI bypass', '--no-spawn']);
  assert.equal(cliOmit.status, 1);
  assert.match(JSON.parse(cliOmit.stdout).error, /Division lock active/);

  const cliConflict = runCli(['add', '--name', 'cli-bad', '--department', 'builder', '--engine', 'antigravity', '--brief', 'CLI conflict', '--no-spawn']);
  assert.equal(cliConflict.status, 1);
  assert.match(JSON.parse(cliConflict.stdout).error, /Division lock:/);

  const cliOk = runCli(['add', '--name', 'cli-ok', '--department', 'builder', '--brief', 'CLI builder', '--no-spawn']);
  assert.equal(cliOk.status, 0, cliOk.stdout + cliOk.stderr);
  const cliMember = JSON.parse(cliOk.stdout).member;
  assert.equal(cliMember.engine, 'codex');
  assert.equal(cliMember.model, 'gpt-6.2-sol');
  assert.equal(cliMember.reasoningEffort, 'xhigh');
  assert.equal(cliMember.mode, 'share');

  const cliSwitchConflict = runCli(['switch', '--name', 'cli-ok', '--engine', 'antigravity']);
  assert.equal(cliSwitchConflict.status, 1);
  assert.match(JSON.parse(cliSwitchConflict.stdout).error, /Division lock:/);
  const cliSwitchCap = runCli(['switch', '--name', 'cli-ok', '--capability', 'readonly']);
  assert.equal(cliSwitchCap.status, 0, cliSwitchCap.stdout + cliSwitchCap.stderr);
  assert.equal(JSON.parse(cliSwitchCap.stdout).capability, 'readonly');

  // Direct unit check on enforceDivisionPolicy when resetting all business depts (even if listener is active)
  await resetDivisionAssignments({ env: f.env });
  await saveDivisionAssignment('listener', { engine: 'antigravity', variant: 'antigravity-flash_lite' }, { repoRoot: f.repo, env: f.env });
  const relaxed = enforceDivisionPolicy({ engine: 'codex' }, { repoRoot: f.repo, env: f.env });
  assert.equal(relaxed.locked, false);
  const afterResetAdd = await callOk('bswarm_add', {
    swarm_id: swarmId, name: 'free-dev', engine: 'codex', brief: 'Free selection after queen reset', no_spawn: true,
  });
  assert.equal(afterResetAdd.member.engine, 'codex');

  await callOk('bswarm_manage', { swarm_id: swarmId, action: 'close' });
});
