import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import * as board from '../src/l1-board/board.mjs';
import { repairJsonlTailAndReadLast } from '../src/l0-foundation/fs-atomic.mjs';
import { getSwarmDir } from '../src/l0-foundation/paths.mjs';
import { createMcpHandler } from '../src/l3-surfaces/mcp-server.mjs';
import { snapshot, summarizeNativeTranscript } from '../src/l3-surfaces/board-view-model.mjs';
import { runWorkerLoop } from '../src/l2-providers/runner.mjs';

function makeEnv(t) {
  const temp = mkdtempSync(path.join(tmpdir(), 'bswarm-v05-'));
  const repo = path.join(temp, 'repo');
  mkdirSync(repo, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: repo });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
  writeFileSync(path.join(repo, 'README.md'), '# test\n');
  execFileSync('git', ['add', '.'], { cwd: repo });
  execFileSync('git', ['commit', '-qm', 'init'], { cwd: repo });
  const env = {
    ...process.env,
    HOME: temp,
    USERPROFILE: temp,
    BSWARM_DATA_DIR: path.join(temp, 'data'),
    PLUGIN_DATA: '',
    ANTIGRAVITY_CONVERSATION_ID: '',
    BSWARM_SWARM_ID: '',
    BSWARM_AGENT: '',
    BSWARM_WORKER: '',
  };
  t.after(() => rmSync(temp, { recursive: true, force: true }));
  return { temp, repo, env };
}

async function callTool(handler, name, args) {
  const res = await handler({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
  assert.equal(res.error, undefined);
  return res.result;
}

test('v0.5 MCP strips host toolSummary, composes tasks+brief, enforces compact byte budgets, and supports flat accept/plan', async t => {
  const { repo, env } = makeEnv(t);
  const handle = createMcpHandler({ env });

  // 1. Host-injected toolSummary must be stripped before additionalProperties:false validation
  const initRes = await callTool(handle, 'bswarm', {
    action: 'init',
    title: 'v0.5 Eager Contract',
    repo_root: repo,
    conversation_id: 'conv-v05-1',
    toolSummary: 'Initialize swarm',
  });
  assert.equal(initRes.isError, undefined);
  const initBytes = Buffer.byteLength(initRes.content[0].text, 'utf8');
  assert.ok(initBytes <= 1200, `bswarm init response ${initBytes}B exceeds 1200B budget`);
  const swarmId = initRes.structuredContent.swarm_id;
  assert.equal(initRes.structuredContent.created, true);
  assert.ok(initRes.structuredContent.open_board.includes('sidecar://'));

  // 2. Empty tasks array must fail explicitly
  const emptyTasks = await callTool(handle, 'bswarm', {
    action: 'add',
    swarm_id: swarmId,
    name: 'paper',
    brief: 'Shared paper rubric',
    tasks: [],
    toolSummary: 'Add empty tasks',
  });
  assert.equal(emptyTasks.isError, true);

  // 3. tasks + shared brief must compose BOTH shared brief AND per-slice target
  const addTwo = await callTool(handle, 'bswarm', {
    action: 'add',
    swarm_id: swarmId,
    name: 'paper',
    brief: 'Extract method and limitations',
    tasks: ['Paper Alpha', 'Paper Beta'],
    workspace: 'inherit',
    capability: 'readonly',
    toolSummary: 'Add 2 paper readers',
  });
  assert.equal(addTwo.isError, undefined);
  const state = board.getSwarmState(swarmId, { env });
  assert.match(state.members['paper-1'].brief, /Extract method and limitations/);
  assert.match(state.members['paper-1'].brief, /Paper Alpha/);
  assert.match(state.members['paper-2'].brief, /Extract method and limitations/);
  assert.match(state.members['paper-2'].brief, /Paper Beta/);

  // 4. Flat accept shorthand on bswarm_board(action="post")
  const postRes = await callTool(handle, 'bswarm_board', {
    action: 'post',
    swarm_id: swarmId,
    text: '[done] Accepted paper readers',
    accept: ['paper-1', 'paper-2'],
    toolSummary: 'Accept readers',
  });
  assert.equal(postRes.isError, undefined);
  const afterAccept = board.getSwarmState(swarmId, { env });
  assert.equal(afterAccept.members['paper-1'].taskState, 'done');
  assert.equal(afterAccept.members['paper-2'].taskState, 'done');

  // 5. Large batch add (50 sharded tasks) stays under 2048B whole-response budget
  const fiftyTasks = Array.from({ length: 50 }, (_, i) => `ICML Paper #${i + 1}`);
  const add50 = await callTool(handle, 'bswarm', {
    action: 'add',
    swarm_id: swarmId,
    name: 'icml',
    brief: 'Read paper and output structured JSON',
    tasks: fiftyTasks,
    workspace: 'inherit',
    capability: 'readonly',
    toolSummary: 'Add 50 sharded readers',
  });
  assert.equal(add50.isError, undefined);
  const add50Bytes = Buffer.byteLength(add50.content[0].text, 'utf8');
  assert.ok(add50Bytes <= 2048, `bswarm add(50) response ${add50Bytes}B exceeds 2048B budget`);
  assert.equal(add50.structuredContent.added_count, 50);
  assert.equal(add50.structuredContent.truncated, true);

  // 6. Status with 52 members stays under 2560B and paginates cleanly
  const status1 = await callTool(handle, 'bswarm', {
    action: 'status',
    swarm_id: swarmId,
    limit: 25,
    toolSummary: 'Check swarm status',
  });
  assert.equal(status1.isError, undefined);
  const statusBytes = Buffer.byteLength(status1.content[0].text, 'utf8');
  assert.ok(statusBytes <= 2560, `bswarm status(52) response ${statusBytes}B exceeds 2560B budget`);
  assert.ok(Number.isInteger(status1.structuredContent.next_cursor));

  // 7. Bounded board read pagination
  const read1 = await callTool(handle, 'bswarm_board', {
    action: 'read',
    swarm_id: swarmId,
    since_seq: 0,
    limit: 5,
    max_chars: 2000,
    toolSummary: 'Read first 5 board messages',
  });
  assert.equal(read1.isError, undefined);
  assert.equal(read1.structuredContent.messages.length, 5);
  assert.equal(read1.structuredContent.has_more, true);
  assert.ok(read1.structuredContent.next_since_seq >= 5);

  // 8. Flat plan via bswarm_admin
  const planRes = await callTool(handle, 'bswarm_admin', {
    action: 'plan',
    swarm_id: swarmId,
    goal_title: 'ICML 2026 Spotlight',
    goal_line: 'Read 500 papers',
    toolSummary: 'Set flat plan',
  });
  assert.equal(planRes.isError, undefined);
  assert.equal(planRes.structuredContent.goal.title, 'ICML 2026 Spotlight');
});

test('v0.5 O(1) JSONL tail repair handles >8KB records and crash truncation, and checkpoint never becomes done', async t => {
  const { repo, env } = makeEnv(t);
  const swarm = await board.createSwarm({ swarmId: 'scale-o1', title: 'O1', repoRoot: repo, env });
  const specs = Array.from({ length: 200 }, (_, i) => ({
    name: `w-${i + 1}`,
    brief: `Task ${i + 1}`,
    engine: 'antigravity',
    capability: 'readonly',
    workspace: repo,
    mode: 'inherit',
  }));
  const t0 = Date.now();
  const added = await board.addMembers(swarm.swarmId, specs, { env });
  const elapsed = Date.now() - t0;
  assert.equal(added.length, 200);
  assert.ok(elapsed < 5000, `Batch addMembers(200) took too long: ${elapsed}ms`);

  // Append a >10KB message followed by a simulated crash-truncated trailing line
  const longText = `Big payload ${'X'.repeat(10000)}`;
  const bigMsg = await board.postMessage(swarm.swarmId, { sender: 'coordinator', text: longText, env });
  const boardFile = path.join(getSwarmDir(swarm.swarmId, env), 'board.jsonl');
  appendFileSync(boardFile, '{"seq":999999,"truncated":tru');
  const repaired = repairJsonlTailAndReadLast(boardFile);
  assert.equal(repaired.lastRecord.seq, bigMsg.seq);
  const nextMsg = await board.postMessage(swarm.swarmId, { sender: 'coordinator', text: 'After crash', env });
  assert.equal(nextMsg.seq, bigMsg.seq + 1);

  // Checkpoint with accidental taskState:'review' must stay active / done:false
  const cp = await board.postMessage(swarm.swarmId, {
    sender: 'w-1',
    text: '@coordinator [checkpoint] Still analyzing files',
    taskState: 'review',
    env,
  });
  assert.equal(cp.done, false);
  assert.equal(cp.taskState, 'active');
  assert.equal(board.getSwarmState(swarm.swarmId, { env }).members['w-1'].taskState, 'active');
});

test('v0.5 bswarm_batch MCP native workflow (create -> claim -> submit -> reduce) reflects in Sidecar snapshot', async t => {
  const { temp, repo, env } = makeEnv(t);
  const handle = createMcpHandler({ env });
  const init = await callTool(handle, 'bswarm', { action: 'init', title: 'Batch MCP', repo_root: repo, conversation_id: 'conv-batch-1' });
  const swarmId = init.structuredContent.swarm_id;

  const itemsFile = path.join(temp, 'papers.jsonl');
  writeFileSync(itemsFile, Array.from({ length: 6 }, (_, i) => JSON.stringify({ id: `p-${i + 1}`, title: `Paper ${i + 1}`, abstract: `Abstract ${i + 1}` })).join('\n') + '\n');
  const outFile = path.join(temp, 'merged-out.jsonl');

  const created = await callTool(handle, 'bswarm_batch', {
    action: 'create',
    swarm_id: swarmId,
    title: 'ICML Pilot',
    prompt: 'Summarize each paper',
    items_file: itemsFile,
    out_file: outFile,
    mode: 'native',
    concurrency: 3,
    batch_size: 2,
    toolSummary: 'Create native batch job',
  });
  assert.equal(created.isError, undefined);
  const jobId = created.structuredContent.job_id;
  assert.equal(created.structuredContent.total_items, 6);
  assert.equal(created.structuredContent.shard_count, 3);

  const runGuide = await callTool(handle, 'bswarm_batch', { action: 'run', swarm_id: swarmId, job_id: jobId });
  assert.equal(runGuide.isError, undefined);
  assert.equal(runGuide.structuredContent.mode, 'native');

  for (let w = 0; w < 3; w++) {
    const claim = await callTool(handle, 'bswarm_batch', { action: 'claim', swarm_id: swarmId, job_id: jobId, worker: `sub-${w + 1}` });
    assert.equal(claim.structuredContent.claimed, true);
    const items = JSON.parse(readFileSync(claim.structuredContent.items_path, 'utf8'));
    const results = items.map(it => ({ item_id: it.id, result: { summary: `Summary of ${it.title}` } }));
    const sub = await callTool(handle, 'bswarm_batch', {
      action: 'submit',
      swarm_id: swarmId,
      job_id: jobId,
      shard_id: claim.structuredContent.shard_id,
      results_json: JSON.stringify(results),
      worker: `sub-${w + 1}`,
    });
    assert.equal(sub.isError, undefined);
    assert.equal(sub.structuredContent.accepted, 2);
  }

  const reduced = await callTool(handle, 'bswarm_batch', { action: 'reduce', swarm_id: swarmId, job_id: jobId, out_file: outFile });
  assert.equal(reduced.isError, undefined);
  assert.equal(reduced.structuredContent.done, 6);
  assert.equal(reduced.structuredContent.failed, 0);
  const lines = readFileSync(outFile, 'utf8').trim().split('\n').map(l => JSON.parse(l));
  assert.equal(lines.length, 6);
  assert.equal(lines[0].item_id, 'p-1');

  const snap = snapshot({ swarm_id: swarmId }, env);
  assert.equal(snap.jobs.length, 1);
  assert.equal(snap.jobs[0].done, 6);
});

test('v0.5 runner enforces idle timeout without killing active workers, combines timeout+reconnect error, and auto-resumes once on sessionId', async t => {
  const { temp, repo, env } = makeEnv(t);
  const binDir = path.join(temp, 'bin');
  mkdirSync(binDir, { recursive: true });
  const scriptFile = path.join(binDir, 'codex.cjs');
  writeFileSync(scriptFile, `
const fs = require('node:fs');
const args = process.argv.slice(2);
const mode = process.env.MOCK_TIMEOUT_MODE || 'active';
const stateFile = process.env.MOCK_CALL_LOG;
const calls = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, 'utf8')) : [];
calls.push(args);
fs.writeFileSync(stateFile, JSON.stringify(calls));
const isResume = args.includes('resume');
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'sid-timeout-1' }));
if (mode === 'active') {
  let count = 0;
  const iv = setInterval(() => {
    count++;
    console.log(JSON.stringify({ type: 'item.completed', item: { id: 's' + count, type: 'reasoning', text: 'step ' + count } }));
    if (count >= 4) {
      clearInterval(iv);
      console.log(JSON.stringify({ type: 'item.completed', item: { id: 'msg', type: 'agent_message', text: '@coordinator [done] Active work survived past idle window' } }));
      console.log(JSON.stringify({ type: 'turn.completed' }));
      process.exit(0);
    }
  }, 220);
} else if (mode === 'stall-no-resume' || (mode === 'stall-then-resume' && !isResume)) {
  console.log(JSON.stringify({ type: 'error', message: 'Reconnecting... 2/5 (stream disconnected before completion)' }));
  setInterval(() => {
    console.log(JSON.stringify({ type: 'error', message: 'Reconnecting... 3/5 (stream disconnected before completion)' }));
  }, 120);
} else if (mode === 'stall-then-resume' && isResume) {
  console.log(JSON.stringify({ type: 'item.completed', item: { id: 'msg', type: 'agent_message', text: '@coordinator [done] Recovered via automatic resume' } }));
  console.log(JSON.stringify({ type: 'turn.completed' }));
  process.exit(0);
}
`, { mode: 0o755 });
  if (process.platform === 'win32') {
    writeFileSync(path.join(binDir, 'codex.cmd'), `@echo off\r\n"${process.execPath}" "${scriptFile}" %*\r\n`);
  } else {
    writeFileSync(path.join(binDir, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${scriptFile}" "$@"\n`, { mode: 0o755 });
  }
  const baseEnv = { ...env, PATH: `${binDir}${path.delimiter}${env.PATH || process.env.PATH || ''}` };
  const swarm = await board.createSwarm({ swarmId: 'timeout-v05', title: 'Timeout v0.5', repoRoot: repo, env: baseEnv });

  // Case 1: Active progress resets idle timer (4 * 220ms = 880ms > 750ms idleTimeoutMs)
  const log1 = path.join(temp, 'calls1.json');
  await board.addMember(swarm.swarmId, { name: 'cx-active', engine: 'codex', brief: 'work', workspace: repo, env: baseEnv });
  await runWorkerLoop({ swarmId: swarm.swarmId, memberName: 'cx-active', env: { ...baseEnv, MOCK_TIMEOUT_MODE: 'active', MOCK_CALL_LOG: log1 }, turnTimeoutMs: 5000, idleTimeoutMs: 750 });
  const m1 = board.getSwarmState(swarm.swarmId, { env: baseEnv }).members['cx-active'];
  assert.equal(m1.status, 'waiting');
  assert.equal(m1.taskState, 'review');

  // Case 2: Reconnect stall trips idle timeout AND preserves BOTH timeout + last Reconnecting detail
  const log2 = path.join(temp, 'calls2.json');
  await board.addMember(swarm.swarmId, { name: 'cx-stall', engine: 'codex', brief: 'stall', workspace: repo, env: baseEnv });
  await runWorkerLoop({
    swarmId: swarm.swarmId, memberName: 'cx-stall',
    env: { ...baseEnv, MOCK_TIMEOUT_MODE: 'stall-no-resume', MOCK_CALL_LOG: log2, BSWARM_AUTO_RESUME_ON_TIMEOUT: '0' },
    turnTimeoutMs: 5000, idleTimeoutMs: 750,
  });
  const m2 = board.getSwarmState(swarm.swarmId, { env: baseEnv }).members['cx-stall'];
  assert.equal(m2.status, 'error');
  assert.equal(m2.stopReason, 'timeout');
  assert.match(m2.errorSummary, /Idle timed out/i);
  assert.match(m2.errorSummary, /Reconnecting\.\.\./);

  // Case 3: Automatic 1-shot in-place resume recovers seamlessly with the same sessionId
  const log3 = path.join(temp, 'calls3.json');
  await board.addMember(swarm.swarmId, { name: 'cx-recover', engine: 'codex', brief: 'recover', workspace: repo, env: baseEnv });
  await runWorkerLoop({
    swarmId: swarm.swarmId, memberName: 'cx-recover',
    env: { ...baseEnv, MOCK_TIMEOUT_MODE: 'stall-then-resume', MOCK_CALL_LOG: log3, BSWARM_AUTO_RESUME_ON_TIMEOUT: '1' },
    turnTimeoutMs: 5000, idleTimeoutMs: 750,
  });
  const m3 = board.getSwarmState(swarm.swarmId, { env: baseEnv }).members['cx-recover'];
  assert.equal(m3.status, 'waiting');
  assert.equal(m3.taskState, 'review');
  assert.equal(m3.error, null);
  assert.equal(m3.sessionId, 'sid-timeout-1');
  const calls3 = JSON.parse(readFileSync(log3, 'utf8'));
  assert.equal(calls3.length, 2);
  assert.ok(calls3[1].includes('resume') && calls3[1].includes('sid-timeout-1'));
});

test('v0.5 audit regressions: cross-swarm batch isolation, closed guard, steps, compact budgets, empty admin, and native v0.5 wait', async t => {
  const { temp, repo, env } = makeEnv(t);
  const handle = createMcpHandler({ env });

  // 1. bswarm_admin(providers | divisions) works cleanly even with ZERO swarms
  const provRes = await callTool(handle, 'bswarm_admin', { action: 'providers' });
  assert.equal(provRes.isError, undefined);
  assert.ok(Array.isArray(provRes.structuredContent.providers));
  const divRes = await callTool(handle, 'bswarm_admin', { action: 'divisions' });
  assert.equal(divRes.isError, undefined);
  assert.ok(Array.isArray(divRes.structuredContent.divisions));

  // 2. Create two isolated swarms A and B; add worker w-a in swarm A
  const sA = (await callTool(handle, 'bswarm', { action: 'init', title: 'Swarm A', repo_root: repo, conversation_id: 'conv-a', fresh: true })).structuredContent.swarm_id;
  const sB = (await callTool(handle, 'bswarm', { action: 'init', title: 'Swarm B', repo_root: repo, conversation_id: 'conv-b', fresh: true })).structuredContent.swarm_id;
  await callTool(handle, 'bswarm', { action: 'add', swarm_id: sA, name: 'w-a', brief: 'Work A', workspace: 'inherit', capability: 'readonly' });
  await callTool(handle, 'bswarm_board', { action: 'join', swarm_id: sA, name: 'w-a', conversation_id: 'conv-w-a' });
  await board.updateMember(sA, { name: 'w-a', patch: { lastStepCount: 14 }, env });

  // Create batch job in B
  const jobB = (await callTool(handle, 'bswarm_batch', {
    action: 'create', swarm_id: sB, title: 'Secret B', prompt: 'p', items: ['x', 'y'], mode: 'native', batch_size: 1,
  })).structuredContent.job_id;
  // Create batch job in A for results_file traversal test
  const jobA = (await callTool(handle, 'bswarm_batch', {
    action: 'create', swarm_id: sA, title: 'Job A', prompt: 'p', items: ['a'], mode: 'native', batch_size: 1,
  })).structuredContent.job_id;

  // Worker in A must be blocked from accessing B's batch job (status, results, claim, submit)
  const workerHandle = createMcpHandler({ env: { ...env, BSWARM_WORKER: '1', BSWARM_SWARM_ID: sA, BSWARM_AGENT: 'w-a' } });
  for (const act of ['status', 'results', 'claim']) {
    const blocked = await callTool(workerHandle, 'bswarm_batch', { action: act, swarm_id: sB, job_id: jobB });
    assert.equal(blocked.isError, true);
    assert.match(blocked.content[0].text, /another swarm/i);
  }

  // Worker in A submitting results_file outside job directory must be rejected
  const claimA = await callTool(workerHandle, 'bswarm_batch', { action: 'claim', swarm_id: sA, job_id: jobA });
  assert.equal(claimA.isError, undefined);
  const outsideFile = path.join(temp, 'outside.json');
  writeFileSync(outsideFile, JSON.stringify([{ item_id: '0', result: 'leaked' }]));
  const badSubmit = await callTool(workerHandle, 'bswarm_batch', {
    action: 'submit', swarm_id: sA, job_id: jobA, shard_id: claimA.structuredContent.shard_id, results_file: outsideFile,
  });
  assert.equal(badSubmit.isError, true);
  assert.match(badSubmit.content[0].text, /job directory|escapes/i);

  // 3. bswarm(status) exposes steps AND stays <= 2560B even with 20 batch jobs
  for (let i = 0; i < 20; i++) {
    await callTool(handle, 'bswarm_batch', { action: 'create', swarm_id: sA, title: `Job ${i}`, prompt: 'p', items: ['a'], mode: 'native' });
  }
  const stA = await callTool(handle, 'bswarm', { action: 'status', swarm_id: sA });
  assert.equal(stA.isError, undefined);
  assert.equal(stA.structuredContent.members.find(m => m.name === 'w-a').steps, 14);
  assert.ok(Buffer.byteLength(stA.content[0].text, 'utf8') <= 2560, 'status with 20 jobs must stay <= 2560B');

  // 4. bswarm_board(read) enforces max_chars even on a single 20KB message
  await callTool(handle, 'bswarm_board', { action: 'post', swarm_id: sA, text: 'HUGE ' + 'Z'.repeat(20000) });
  const readBounded = await callTool(handle, 'bswarm_board', { action: 'read', swarm_id: sA, since_seq: 1, limit: 5, max_chars: 500 });
  assert.equal(readBounded.isError, undefined);
  assert.equal(readBounded.structuredContent.messages.length, 1);
  assert.equal(readBounded.structuredContent.messages[0].truncated, true);
  assert.ok(readBounded.structuredContent.messages[0].text.length <= 500);

  // 5. Closed swarm blocks mutating bswarm_batch actions
  await callTool(handle, 'bswarm', { action: 'close', swarm_id: sB });
  for (const act of ['create', 'run', 'claim', 'retry']) {
    const res = await callTool(handle, 'bswarm_batch', {
      action: act, swarm_id: sB, ...(act === 'create' ? { items: ['z'] } : { job_id: jobB }),
    });
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /closed/i);
  }

  // 6. summarizeNativeTranscript recognizes v0.5 bswarm_board(action="wait") with or without MCP prefix
  const convId = 'conv-v05-wait-test';
  const trFile = path.join(temp, '.gemini', 'antigravity', 'brain', convId, '.system_generated', 'logs', 'transcript.jsonl');
  mkdirSync(path.dirname(trFile), { recursive: true });
  writeFileSync(trFile, [
    JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'mcp_better-agy-swarm_bswarm_bswarm_board', args: { action: 'wait', since_seq: 1 } }] }),
    JSON.stringify({ type: 'GENERIC', status: 'DONE' }),
  ].join('\n') + '\n');
  const trSummary = summarizeNativeTranscript(convId, env);
  assert.equal(trSummary?.idle, true);
});
