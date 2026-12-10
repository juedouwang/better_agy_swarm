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
  readTranslatorConfig, saveTranslatorConfig, readDivisionConfig, selectDivisionSlot, removeDivisionSlot,
} from '../src/l2-providers/divisions.mjs';
import {
  readListenerChat, stopWorkerProcess, stopTranslatorProcess, parseListenerChatEntries,
} from '../src/l2-providers/runner.mjs';
import { createMcpHandler } from '../src/l3-surfaces/mcp-server.mjs';
import { createBoardApiHandler, createWakeWatcher, createStandaloneServer } from '../sidecars/board/main.mjs';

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
      await stopTranslatorProcess(swarm.swarmId, { env }).catch(() => {});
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

test('divisions defaults (3 business departments), translator preference persistence, validation, and reset', async t => {
  const f = makeFixture(t);

  // Default state: 3 business departments -> queen, built-in translator -> off
  const initial = divisionSummary({ repoRoot: f.repo, env: f.env });
  assert.equal(initial.length, 3);
  const byId = Object.fromEntries(initial.map(d => [d.id, d]));
  assert.equal(byId.idea.effectiveMode, 'queen');
  assert.equal(byId.builder.effectiveMode, 'queen');
  assert.equal(byId.inspector.effectiveMode, 'queen');
  assert.equal(byId.listener, undefined);
  assert.equal(readTranslatorConfig({ env: f.env }).enabled, false);

  // Create custom codex variant & assign to builder; toggle translator preference on
  await upsertVariant('codex', { id: 'codex-sol', label: '6.2-sol', model: 'gpt-6.2-sol', reasoningEffort: 'high' }, { env: f.env });
  await saveDivisionAssignment('builder', { engine: 'codex', variant: 'codex-sol' }, { repoRoot: f.repo, env: f.env });
  const trOn = await saveTranslatorConfig(true, { env: f.env });
  assert.equal(trOn.enabled, true);
  assert.equal(readTranslatorConfig({ env: f.env }).enabled, true);

  const afterById = Object.fromEntries(divisionSummary({ repoRoot: f.repo, env: f.env }).map(d => [d.id, d]));
  assert.equal(afterById.builder.effectiveMode, 'assigned');
  assert.equal(afterById.builder.resolved.variant, 'codex-sol');

  const persisted = JSON.parse(readFileSync(divisionConfigPath({ env: f.env }), 'utf8'));
  assert.equal(persisted.assignments.builder.slots[0].engine, 'codex');
  assert.equal(persisted.assignments.builder.slots[0].variant, 'codex-sol');
  assert.equal(persisted.translator.enabled, true);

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

  // Validation rejects listener, unknown departments, or unknown variants
  await assert.rejects(() => saveDivisionAssignment('listener', { engine: 'codex' }, { env: f.env }), /Invalid department/);
  await assert.rejects(() => saveDivisionAssignment('runner', { engine: 'codex' }, { env: f.env }), /Invalid department/);
  await assert.rejects(() => saveDivisionAssignment('idea', { engine: 'codex', variant: 'nonexistent' }, { env: f.env }), /Unknown or disabled variant/);

  // Sidecar API round-trip + reset (resetting divisions preserves translator preference)
  const apiRes = await f.api.saveDivision({ department: 'idea', engine: 'antigravity', variant: 'antigravity-pro' });
  assert.equal(apiRes.divisions.find(d => d.id === 'idea').effectiveMode, 'assigned');
  const resetRes = await f.api.saveDivision({ reset: true });
  assert.equal(resetRes.divisions.length, 3);
  assert.equal(resetRes.divisions.find(d => d.id === 'idea').effectiveMode, 'queen');
  assert.equal(resetRes.divisions.find(d => d.id === 'builder').effectiveMode, 'queen');
  assert.equal(resetRes.divisions.find(d => d.id === 'inspector').effectiveMode, 'queen');
  assert.equal(readTranslatorConfig({ env: f.env }).enabled, true, 'division reset must preserve translator toggle preference');

  // Direct reset helper preserves translator preference; explicit saveTranslatorConfig(false) turns it off
  await saveDivisionAssignment('idea', { engine: 'antigravity', variant: 'antigravity-pro' }, { env: f.env });
  const cleared = await resetDivisionAssignments({ env: f.env });
  assert.equal(cleared.find(d => d.id === 'idea').effectiveMode, 'queen');
  assert.equal(readTranslatorConfig({ env: f.env }).enabled, true);
  await saveTranslatorConfig(false, { env: f.env });
  assert.equal(readTranslatorConfig({ env: f.env }).enabled, false);
});

test('built-in agy flash translator: default off zero cost, pill toggle persistence, background translation & closed swarm support', async t => {
  const f = makeFixture(t);
  const callTool = async (name, args) => {
    const res = await f.mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(res.result.isError, undefined, JSON.stringify(res.result));
    return res.result.structuredContent;
  };

  await saveDivisionAssignment('builder', { engine: 'codex', variant: 'codex-default' }, { repoRoot: f.repo, env: f.env });

  const init = await callTool('bswarm_init', { title: 'Division Swarm', repo_root: f.repo, conversation_id: 'conv-div-1' });
  const swarmId = init.swarm.swarmId;
  assert.equal(init.swarm.members.listener, undefined, 'no listener swarm member may be created');

  // Add a builder worker via department: auto-picks codex + workspace: share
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

  // Broadcast @all: only worker receives it, default translator OFF produces 0 translations
  const bcast = await callTool('bswarm_post', { swarm_id: swarmId, text: '@all 请同步各自进度，准备进入审查阶段。' });
  assert.deepEqual(bcast.recipients, ['sol-worker']);

  const offSnap = f.api.getSwarm({ swarmId });
  assert.equal(offSnap.translator.enabled, false);
  assert.equal(offSnap.taskSummary.total, 1);
  assert.equal(offSnap.workstreams.length, 1);
  assert.equal(offSnap.members.some(m => m.name === 'listener' || m.role === 'listener'), false);
  assert.equal(readListenerChat(swarmId, { env: f.env }).length, 0);
  assert.equal(offSnap.messages.some(m => Boolean(m.translation)), false);

  const wake = createWakeWatcher({ env: f.env, agentApiBin: 'echo' });
  assert.doesNotThrow(() => wake.scan());

  // Enable built-in agy flash translator via Sidecar capsule endpoint -> triggers async background translation
  const onRes = await f.api.setTranslator({ swarmId, enabled: true });
  assert.equal(onRes.translator.enabled, true);
  assert.equal(readTranslatorConfig({ env: f.env }).enabled, true);

  const chat = await eventually(() => {
    const rows = readListenerChat(swarmId, { env: f.env });
    return rows.length >= 2 ? rows : null;
  }, 'logs/listener.chat.jsonl built-in translation');
  assert.ok(chat.some(c => c.seq === added.briefPost.seq && c.text.includes('人话翻译：')));
  assert.ok(chat.some(c => c.seq === bcast.seq && c.text.includes('人话翻译：')));
  assert.equal(board.readMessages(swarmId, { all: true, env: f.env }).some(m => m.sender === 'listener'), false);

  const onSnap = f.api.getSwarm({ swarmId });
  assert.equal(onSnap.translator.enabled, true);
  assert.equal(onSnap.translator.engine, 'antigravity');
  assert.equal(onSnap.translator.model, 'flash');
  assert.ok(onSnap.translator.translatedCount >= 2);
  assert.equal(onSnap.members.some(m => m.name === 'listener' || m.role === 'listener'), false);
  assert.ok(onSnap.messages.find(m => m.seq === added.briefPost.seq).translation.text.includes('人话翻译：'));
  assert.ok(onSnap.messages.find(m => m.seq === bcast.seq).text.includes('@all'));

  // Delta poll exposes `translations` array so UI sync patches older seqs without missing translations
  const deltaSnap = f.api.getSwarm({ swarmId, since_seq: String(onSnap.head) });
  assert.ok(Array.isArray(deltaSnap.translations));
  assert.ok(deltaSnap.translations.some(t => t.seq === bcast.seq && t.text.includes('人话翻译：')));

  // Toggling translator OFF stops future translation immediately while keeping original board intact
  await f.api.setTranslator({ swarmId, enabled: false });
  assert.equal(readTranslatorConfig({ env: f.env }).enabled, false);
  const postAfterOff = await callTool('bswarm_post', { swarm_id: swarmId, text: '@sol-worker keep original only' });
  await delay(80);
  const afterOffSnap = f.api.getSwarm({ swarmId });
  assert.equal(afterOffSnap.translator.enabled, false);
  assert.equal(afterOffSnap.messages.find(m => m.seq === postAfterOff.seq).translation, undefined);

  // Close swarms and verify 1-click closed-swarm translation without synthetic listener member
  await callTool('bswarm_manage', { swarm_id: swarmId, action: 'task', name: 'sol-worker', task_state: 'done' });
  await callTool('bswarm_manage', { swarm_id: swarmId, action: 'close' });

  const closedOnly = await board.createSwarm({ swarmId: 'legacy-closed', title: 'Archived Swarm', repoRoot: f.repo, env: f.env });
  await board.addMember(closedOnly.swarmId, { name: 'dev-1', engine: 'codex', brief: 'Finish widget', department: 'builder', env: f.env });
  await board.postMessage(closedOnly.swarmId, { sender: 'dev-1', text: '@coordinator [done] widget passes all tests', env: f.env });
  await board.closeSwarm(closedOnly.swarmId, { env: f.env });

  const tr = await f.api.translateListener({ swarmId: closedOnly.swarmId, force: true });
  assert.equal(tr.mode, 'sync');
  assert.equal(tr.translated, 2);

  await saveTranslatorConfig(true, { env: f.env });
  const closedSnap = f.api.getSwarm({ swarmId: closedOnly.swarmId });
  assert.equal(closedSnap.taskSummary.total, 1);
  assert.equal(closedSnap.members.some(m => m.name === 'listener' || m.role === 'listener'), false);
  assert.ok(closedSnap.messages.every(m => m.translation && m.translation.text.includes('人话翻译：')));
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

test('hive-view.js renders peer-only without coord tethers, issues-only filter, and 3-department badges', () => {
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
  assert.equal(beeEls.has('listener'), false);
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

  // Direct unit check on enforceDivisionPolicy when resetting all business depts (even if translator is enabled)
  await resetDivisionAssignments({ env: f.env });
  await saveTranslatorConfig(true, { env: f.env });
  const relaxed = enforceDivisionPolicy({ engine: 'codex' }, { repoRoot: f.repo, env: f.env });
  assert.equal(relaxed.locked, false);
  const afterResetAdd = await callOk('bswarm_add', {
    swarm_id: swarmId, name: 'free-dev', engine: 'codex', brief: 'Free selection after queen reset', no_spawn: true,
  });
  assert.equal(afterResetAdd.member.engine, 'codex');

  await callOk('bswarm_manage', { swarm_id: swarmId, action: 'close' });
});

test('agents.js division picker assigns row slots, skips identical poll re-renders, and preserves reset clicks', async () => {
  const agentsSrc = readFileSync(path.join(root, 'sidecars/board/ui/agents.js'), 'utf8');
  let html = '';
  let renderCount = 0;
  const gridListeners = {};
  const docListeners = {};
  const gridEl = {
    get innerHTML() { return html; },
    set innerHTML(v) { html = String(v || ''); renderCount += 1; },
    addEventListener(type, fn) { (gridListeners[type] ||= []).push(fn); },
    querySelector() { return null; },
  };
  const win = {
    SwarmHive: {
      tileBgForEngine: () => 'background:transparent',
      beeSrcForEngine: () => 'data:image/png;base64,',
    },
  };
  win.window = win;
  const ctx = {
    ...win,
    document: {
      addEventListener(type, fn) { (docListeners[type] ||= []).push(fn); },
    },
    JSON, Math, Number, String, Boolean, Array, Object, Set, Map, Promise, RegExp,
  };
  vm.runInNewContext(agentsSrc, ctx, { filename: 'agents.js' });

  const divList = [
    { id: 'idea', name: '点子蜂', dept: '策划与架构部', icon: '💡', effectiveMode: 'queen', summary: 'Idea', recommendedCapability: 'readonly' },
    { id: 'builder', name: '力工蜂', dept: '施工与搬砖部', icon: '🔨', effectiveMode: 'assigned', summary: 'Build', recommendedCapability: 'workspace',
      assignment: { engine: 'codex', variant: 'codex-sol' }, resolved: { engine: 'codex', model: 'gpt-6.2-sol', variantLabel: 'gpt-6.2-sol' } },
    { id: 'inspector', name: '督察蜂', dept: '审查与风控部', icon: '⚖️', effectiveMode: 'queen', summary: 'Inspect', recommendedCapability: 'readonly' },
  ];
  const provList = [
    { id: 'codex', available: true, enabled: true, variants: [{ id: 'codex-sol', model: 'gpt-6.2-sol', enabled: true }], visual: { color: '#f4f1e8' } },
  ];

  const divisions = ctx.window.BetterSwarmAgents.createDivisions({
    $: id => (id === 'bs-divisions-grid' ? gridEl : null),
    esc: s => String(s ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch])),
    request: async () => ({ engines: {} }),
    scoped: p => p,
    toast: () => {},
    ask: async () => true,
    query: u => u,
    getSnap: () => null,
    forcePoll: async () => {},
  });

  divisions.update(divList, provList);
  assert.equal(renderCount, 1);

  // Open slot-0 (idea) shelf via click
  const makeTarget = (matches) => ({
    isConnected: true,
    dataset: matches.dataset || {},
    closest(sel) {
      return sel.split(',').some(part => matches[part.trim()]) ? this : null;
    },
  });
  for (const fn of gridListeners.click) {
    await fn({ target: makeTarget({ '[data-div-toggle]': true, dataset: { divToggle: 'idea' } }) });
  }
  assert.match(gridEl.innerHTML, /data-div-id="idea"\s+data-div-slot="0"/);
  assert.match(gridEl.innerHTML, /data-div-id="builder"\s+data-div-slot="1"/);
  assert.match(gridEl.innerHTML, /data-div-shelf="idea"\s+data-shelf-slot="0"/);

  // Identical poll update must NOT clobber open picker DOM
  const beforePollCount = renderCount;
  divisions.update(structuredClone(divList), structuredClone(provList));
  assert.equal(renderCount, beforePollCount, 'identical poll update must be a no-op');

  // Outside listener uses click (never mousedown) and preserves [data-div-reset] clicks
  assert.equal(docListeners.mousedown, undefined);
  assert.equal(docListeners.click?.length, 1);
  docListeners.click[0]({ target: makeTarget({ '[data-div-reset]': true }) });
  assert.match(gridEl.innerHTML, /data-div-shelf="idea"/, 'reset button click must not dismiss before click runs');

  // Genuine outside click closes shelf cleanly
  docListeners.click[0]({ target: makeTarget({}) });
  assert.equal(gridEl.innerHTML.includes('data-div-shelf='), false);
});


test('multi-bee slots normalize legacy config and route deterministically', async t => {
  mkdirSync(path.join(root, '.bswarm-tmp'), { recursive: true });
  const home = mkdtempSync(path.join(root, '.bswarm-tmp/multibee-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, PLUGIN_DATA: '' };
  const file = divisionConfigPath({ env });
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ assignments: { builder: { engine: 'antigravity', variant: 'antigravity-pro' } }, translator: { enabled: true } }));
  const legacy = readDivisionConfig({ env }).assignments.builder.slots[0];
  assert.equal(legacy.id, 'default');
  assert.equal(legacy.label, '默认蜂位');
  assert.equal(legacy.isDefault, true);
  await saveDivisionAssignment('builder', { slotId: 'frontend', engine: 'antigravity', variant: 'antigravity-pro' }, { env });
  await saveDivisionAssignment('builder', { slotId: 'backend', engine: 'antigravity', variant: 'antigravity-pro', isDefault: true }, { env });
  await saveDivisionAssignment('builder', { slotId: 'frontend', slotLabel: 'Web', keywords: ['css', '前端'] }, { env });
  const providers = [{ id: 'antigravity', native: true, enabled: true, variants: [{ id: 'antigravity-pro', model: 'pro' }] }];
  const item = divisionSummary({ env, providers }).find(d => d.id === 'builder');
  assert.equal(item.slots.length, 3);
  assert.equal(selectDivisionSlot(item, { brief: '实现前端 css' }).id, 'frontend');
  assert.equal(selectDivisionSlot(item, { specialty: 'backend api' }).id, 'backend');
  assert.equal(selectDivisionSlot(item, { role_slot: 'Web' }).id, 'frontend');
  assert.equal(selectDivisionSlot(item, {}).id, 'backend');
  assert.throws(() => selectDivisionSlot(item, { role_slot: 'missing' }), /unknown slot/);
  assert.throws(() => selectDivisionSlot(item, { variant: 'other' }), /Division lock/);
  assert.equal(enforceDivisionPolicy({ department: 'builder', role_slot: 'frontend' }, { env, providers }).slotId, 'frontend');
  assert.throws(() => enforceDivisionPolicy({}, { env, providers }), /builder.*frontend.*backend/);
  await removeDivisionSlot('builder', 'backend', { env });
  const after = divisionSummary({ env, providers }).find(d => d.id === 'builder');
  assert.equal(after.slots.find(s => s.id === 'default').isDefault, true);
  assert.equal(readTranslatorConfig({ env }).enabled, true);
  await assert.rejects(() => saveDivisionAssignment('builder', { slotId: 'absent', slotLabel: 'X' }, { env }), /Unknown division slot/);
  await saveDivisionAssignment('builder', null, { env });
  assert.equal(divisionSummary({ env, providers }).find(d => d.id === 'builder').effectiveMode, 'queen');
});


test('multi-bee routing is consistent across MCP, Sidecar and CLI switches', async t => {
  const f = makeFixture(t);
  for (const slotId of ['backend', 'frontend']) {
    await f.api.saveDivision({ department: 'builder', slotId, engine: 'antigravity', variant: 'antigravity-pro' });
  }
  const call = async (name, args) => {
    const response = await f.mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(response.result.isError, undefined, JSON.stringify(response.result));
    return response.result.structuredContent;
  };
  const init = await call('bswarm_init', { title: 'Multi-bee parity', repo_root: f.repo, conversation_id: 'multibee-parity' });
  const swarmId = init.swarm.swarmId;
  assert.equal(init.divisionRoster.find(d => d.id === 'builder').slots.length, 2);
  const mcpWorker = await call('bswarm_add', { swarm_id: swarmId, name: 'mcp-web', department: 'builder', specialty: 'frontend css', brief: 'Implement UI', workspace: 'inherit', no_spawn: true });
  assert.equal(mcpWorker.member.slotId, 'frontend');
  const switched = await call('bswarm_manage', { swarm_id: swarmId, action: 'switch', name: 'mcp-web', role_slot: 'backend' });
  assert.equal(switched.slotId, 'backend');
  const sidecarWorker = await f.api.addWorker({ swarmId, name: 'sidecar-web', department: 'builder', role_slot: 'frontend', brief: 'Implement UI', workspace: 'inherit', no_spawn: true });
  assert.equal(sidecarWorker.member.slotId, 'frontend');
  const sidecarSwitch = await f.api.workerAction({ swarmId, action: 'switch', name: 'sidecar-web', roleSlot: 'backend' });
  assert.equal(sidecarSwitch.slotId, 'backend');
  const cli = spawnSync(process.execPath, [path.join(root, 'bin', 'bswarm'), 'add', '--swarm', swarmId, '--name', 'cli-web', '--department', 'builder', '--role-slot', 'frontend', '--brief', 'Implement UI', '--workspace', 'inherit', '--no-spawn', '--json'], { env: f.env, encoding: 'utf8' });
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(JSON.parse(cli.stdout).member.slotId, 'frontend');
  const status = await call('bswarm_status', { swarm_id: swarmId });
  assert.equal(status.divisionRoster.find(d => d.id === 'builder').slots.length, 2);
});


test('multi-bee explicit variants select unique ready slots and reject unavailable slots', () => {
  const item = { id: 'builder', slots: [
    { id: 'backend', label: 'API', keywords: ['api'], engine: 'codex', variant: 'codex-api', model: 'api-model', ready: true, isDefault: true },
    { id: 'frontend', label: 'Web', keywords: ['ui'], engine: 'codex', variant: 'codex-ui', model: 'ui-model', ready: true, isDefault: false },
    { id: 'offline', label: 'Offline', keywords: [], engine: 'codex', variant: 'offline', ready: false },
  ] };
  assert.equal(selectDivisionSlot(item, { variant: 'codex-ui', brief: 'api' }).id, 'frontend');
  assert.equal(selectDivisionSlot(item, { model: 'ui-model' }).id, 'frontend');
  assert.equal(selectDivisionSlot(item, { brief: 'Build a service' }).id, 'backend');
  assert.throws(() => selectDivisionSlot(item, { roleSlot: 'offline' }), /unavailable/);
  assert.throws(() => selectDivisionSlot(item, { roleSlot: 'frontend', variant: 'codex-api' }), /conflicts/);
});

test('locked division guardrails block escalation on add and switch across policy, MCP, and Sidecar', async t => {
  const f = makeFixture(t);
  await f.api.saveDivision({ department: 'inspector', slotId: 'security', engine: 'antigravity', variant: 'antigravity-pro' });
  await f.api.saveDivision({ department: 'inspector', slotId: 'logic', engine: 'codex', variant: 'codex-default' });
  await f.api.saveDivision({ department: 'builder', slotId: 'backend', engine: 'antigravity', variant: 'antigravity-pro' });

  // Unit policy checks
  assert.throws(() => enforceDivisionPolicy({ department: 'inspector', capability: 'full' }, { repoRoot: f.repo, env: f.env }), /exceeds department "inspector" guardrail/);
  assert.throws(() => enforceDivisionPolicy({ department: 'inspector', capability: 'workspace' }, { repoRoot: f.repo, env: f.env }), /exceeds department "inspector" guardrail/);
  assert.throws(() => enforceDivisionPolicy({ department: 'inspector', workspace: 'share' }, { repoRoot: f.repo, env: f.env }), /conflicts with read-only department "inspector" guardrail/);
  assert.throws(() => enforceDivisionPolicy({ department: 'builder', capability: 'full' }, { repoRoot: f.repo, env: f.env }), /exceeds department "builder" guardrail/);
  assert.equal(enforceDivisionPolicy({ department: 'builder', capability: 'readonly', workspace: 'inherit' }, { repoRoot: f.repo, env: f.env }).defaults.capability, 'readonly');

  const call = async (name, args) => {
    const response = await f.mcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    return response.result;
  };
  const init = (await call('bswarm_init', { title: 'Guardrail check', repo_root: f.repo, conversation_id: 'guardrail-check' })).structuredContent;
  const swarmId = init.swarm.swarmId;

  // MCP add rejections & switch guardrail enforcement
  const badMcpInspCap = await call('bswarm_add', { swarm_id: swarmId, name: 'bad-insp-cap', department: 'inspector', capability: 'full', brief: 'Audit', no_spawn: true });
  assert.equal(badMcpInspCap.isError, true);
  assert.match(badMcpInspCap.content[0].text, /guardrail/);
  const badMcpInspWs = await call('bswarm_add', { swarm_id: swarmId, name: 'bad-insp-ws', department: 'inspector', workspace: 'share', brief: 'Audit', no_spawn: true });
  assert.equal(badMcpInspWs.isError, true);
  assert.match(badMcpInspWs.content[0].text, /guardrail/);

  const okInsp = (await call('bswarm_add', { swarm_id: swarmId, name: 'ok-insp', department: 'inspector', brief: 'Security review', no_spawn: true })).structuredContent;
  assert.equal(okInsp.member.capability, 'readonly');
  assert.equal(okInsp.member.mode, 'inherit');

  const badSwitchInsp = await call('bswarm_manage', { swarm_id: swarmId, action: 'switch', name: 'ok-insp', capability: 'full' });
  assert.equal(badSwitchInsp.isError, true);
  assert.match(badSwitchInsp.content[0].text, /guardrail/);

  const okSwitchInsp = (await call('bswarm_manage', { swarm_id: swarmId, action: 'switch', name: 'ok-insp', role_slot: 'logic' })).structuredContent;
  assert.equal(okSwitchInsp.slotId, 'logic');
  assert.equal(okSwitchInsp.capability, 'readonly');

  // Sidecar add & switch rejections
  await assert.rejects(() => f.api.addWorker({ swarmId, name: 'bad-sidecar-insp', department: 'inspector', capability: 'workspace', brief: 'Audit', no_spawn: true }), /guardrail/);
  await assert.rejects(() => f.api.addWorker({ swarmId, name: 'bad-sidecar-bld', department: 'builder', capability: 'full', brief: 'Build', no_spawn: true }), /guardrail/);
  const okBld = await f.api.addWorker({ swarmId, name: 'ok-sidecar-bld', department: 'builder', workspace: 'inherit', brief: 'Build API', no_spawn: true });
  assert.equal(okBld.member.capability, 'workspace');
  await assert.rejects(() => f.api.workerAction({ swarmId, action: 'switch', name: 'ok-sidecar-bld', capability: 'full' }), /guardrail/);
});

test('audit regressions: POST /api/divisions accepts keywords array, empty slotId remove guard, model-only engine preserve, null effort & listener JSON extraction', async t => {
  const f = makeFixture(t);
  const srv = createStandaloneServer({ env: f.env });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => srv.close(resolve)));
  const port = srv.address().port;

  // 1. HTTP POST /api/divisions with keywords array must succeed (arrayFields validator fix).
  const res = await fetch(`http://127.0.0.1:${port}/api/divisions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      department: 'builder',
      slotId: 'backend',
      slotLabel: '后端施工',
      keywords: ['api', 'backend'],
      engine: 'codex',
      variant: 'codex-default',
    }),
  });
  assert.equal(res.status, 200);
  const body = await res.json();
  const slot = body.divisions.find(d => d.id === 'builder').slots.find(s => s.id === 'backend');
  assert.deepEqual(slot.keywords, ['api', 'backend']);

  // 2. Empty slotId removal must reject without wiping the department.
  await assert.rejects(() => removeDivisionSlot('builder', '', { repoRoot: f.repo, env: f.env }), /Invalid division slot/);
  assert.equal(divisionSummary({ repoRoot: f.repo, env: f.env }).find(d => d.id === 'builder').slots.length, 1);

  // 3. Updating model/reasoningEffort without engine preserves existing slot engine.
  await saveDivisionAssignment('builder', { slotId: 'backend', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh' }, { repoRoot: f.repo, env: f.env });
  const updatedSlot = divisionSummary({ repoRoot: f.repo, env: f.env }).find(d => d.id === 'builder').slots.find(s => s.id === 'backend');
  assert.equal(updatedSlot.engine, 'codex');
  assert.equal(updatedSlot.model, 'gpt-6.2-sol');
  assert.equal(updatedSlot.reasoningEffort, 'xhigh');

  // 4. Null/empty reasoningEffort must not falsely conflict with slot reasoningEffort.
  const picked = selectDivisionSlot(
    { id: 'builder', slots: [{ id: 'backend', label: 'API', keywords: ['api'], engine: 'codex', model: 'gpt-6.2-sol', reasoningEffort: 'xhigh', ready: true, isDefault: true }] },
    { roleSlot: 'backend', reasoningEffort: null },
  );
  assert.equal(picked.id, 'backend');

  // 5. parseListenerChatEntries extracts JSON array even when prose contains brackets like [done].
  const parsed = parseListenerChatEntries('Here is the [done] digest:\n[{"seq":1,"text":"后端搞定了","to":"coordinator","mood":"done"}]', [{ seq: 1 }]);
  assert.equal(parsed.length, 1);
  assert.equal(parsed[0].seq, 1);
  assert.equal(parsed[0].text, '后端搞定了');
});
