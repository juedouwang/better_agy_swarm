import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createJob, getJob, getJobStatus, claimShard, submitShardResults, failShard, reduceJob, retryFailedItems, readJobResults } from '../src/l1-board/batch-store.mjs';
import { runBatchJob, spawnBatchScheduler, stopBatchScheduler, stopAllBatchSchedulers } from '../src/l2-providers/batch-runner.mjs';
import * as board from '../src/l1-board/board.mjs';
import { closeSwarmAndCleanup } from '../src/l2-providers/runner.mjs';

const tempDirs = [];
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'bswarm-batch-')); tempDirs.push(root);
  const env = { ...process.env, HOME: path.join(root, 'home'), USERPROFILE: path.join(root, 'home'), PLUGIN_DATA: path.join(root, 'data'), BSWARM_DATA_DIR: path.join(root, 'data') };
  mkdirSync(env.HOME, { recursive: true }); mkdirSync(env.PLUGIN_DATA, { recursive: true });
  return { root, env, swarmId: 'batch-test' };
}
test.after(() => { for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true }); });
const sample = n => Array.from({ length: n }, (_, i) => ({ id: `item-${i}`, title: `Item ${i}`, payload: { n: i } }));


test('500-item jobs persist compact metadata, JSONL input, and per-item shard inputs', async () => {
  const f = fixture();
  const summary = await createJob(f.swarmId, { jobId: 'durable-500', title: 'Durable', items: sample(500), batchSize: 5, concurrency: 16, env: f.env });
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 1024);
  assert.equal(summary.total_items, 500); assert.equal(summary.shard_count, 100);
  const job = getJob(f.swarmId, summary.job_id, { env: f.env });
  const dir = path.join(f.env.PLUGIN_DATA, 'swarms', f.swarmId, 'jobs', summary.job_id);
  assert.equal(readFileSync(path.join(dir, 'items.jsonl'), 'utf8').trim().split(/\r?\n/).length, 500);
  assert.equal(readdirSync(path.join(dir, 'shards')).filter(file => file.endsWith('.json')).length, 200);
  assert.equal(job.total_items, 500); assert.equal(Object.hasOwn(job, 'items'), false);
  assert.equal(getJobStatus(f.swarmId, summary.job_id, { env: f.env }).pending, 100);
  await assert.rejects(createJob(f.swarmId, { jobId: '../escape', items: sample(1), env: f.env }), /Unsafe ID/);
});

test('expired leases recover after worker crash and claims increment attempt', async () => {
  const f = fixture(); await createJob(f.swarmId, { jobId: 'lease-test', items: sample(2), batchSize: 1, env: f.env });
  const first = await claimShard(f.swarmId, 'lease-test', { worker: 'crashed-worker', env: f.env });
  assert.equal(first.claimed, true); assert.equal(first.attempt, 1);
  const file = path.join(f.env.PLUGIN_DATA, 'swarms', f.swarmId, 'jobs', 'lease-test', 'shards', `${first.shard_id}.json`);
  const shard = JSON.parse(readFileSync(file, 'utf8')); shard.lease_until = Date.now() - 1; writeFileSync(file, JSON.stringify(shard));
  const reclaimed = await claimShard(f.swarmId, 'lease-test', { shardId: first.shard_id, worker: 'replacement', env: f.env });
  assert.equal(reclaimed.claimed, true); assert.equal(reclaimed.attempt, 2); assert.equal(reclaimed.item_ids[0], first.item_ids[0]);
});

test('duplicate submit is idempotent and partial shard output splits missing work', async () => {
  const f = fixture(); await createJob(f.swarmId, { jobId: 'partial-test', items: sample(4), batchSize: 4, maxRetries: 1, env: f.env });
  const claim = await claimShard(f.swarmId, 'partial-test', { env: f.env });
  const partial = claim.item_ids.slice(0, 2).map((item_id, i) => ({ item_id, result: `ok-${i}` }));
  const first = await submitShardResults(f.swarmId, 'partial-test', { shardId: claim.shard_id, results: partial, durationMs: 100, env: f.env });
  assert.equal(first.accepted, 2); assert.equal(first.missing, 2);
  const repeat = await submitShardResults(f.swarmId, 'partial-test', { shardId: claim.shard_id, results: partial, env: f.env });
  assert.equal(repeat.accepted, 0); assert.equal(repeat.done, 2);
  const shards = readdirSync(path.join(f.env.PLUGIN_DATA, 'swarms', f.swarmId, 'jobs', 'partial-test', 'shards')).filter(name => name.endsWith('.json') && !name.endsWith('.input.json'));
  assert.equal(shards.length, 3, 'initial shard plus two one-item retries');
  for (let i = 0; i < 2; i++) {
    const retry = await claimShard(f.swarmId, 'partial-test', { env: f.env });
    await submitShardResults(f.swarmId, 'partial-test', { shardId: retry.shard_id, results: [{ item_id: retry.item_ids[0], result: 'recovered' }], durationMs: 12, env: f.env });
  }
  const status = getJobStatus(f.swarmId, 'partial-test', { env: f.env });
  assert.equal(status.status, 'done'); assert.equal(status.done, 4); assert.equal(status.failed, 0);
});

test('failures split multi-item shards and failed items can be explicitly requeued', async () => {
  const f = fixture(); await createJob(f.swarmId, { jobId: 'split-fail', items: sample(4), batchSize: 4, maxRetries: 1, env: f.env });
  const claim = await claimShard(f.swarmId, 'split-fail', { env: f.env });
  const result = await failShard(f.swarmId, 'split-fail', { shardId: claim.shard_id, error: 'transient worker crash', env: f.env });
  assert.equal(result.retries, 2);
  for (let i = 0; i < 2; i++) {
    const retry = await claimShard(f.swarmId, 'split-fail', { env: f.env });
    await submitShardResults(f.swarmId, 'split-fail', { shardId: retry.shard_id, results: retry.item_ids.map(item_id => ({ item_id, result: 'ok' })), env: f.env });
  }
  assert.equal(getJobStatus(f.swarmId, 'split-fail', { env: f.env }).status, 'done');
  await createJob(f.swarmId, { jobId: 'permanent-fail', items: sample(1), batchSize: 1, env: f.env });
  const failedClaim = await claimShard(f.swarmId, 'permanent-fail', { env: f.env });
  await failShard(f.swarmId, 'permanent-fail', { shardId: failedClaim.shard_id, error: 'permanent', retryable: false, env: f.env });
  const queued = await retryFailedItems(f.swarmId, 'permanent-fail', { batchSize: 1, env: f.env });
  assert.equal(queued.requeued_items, 1); assert.equal(queued.new_shards, 1);
});

function writeMockCli(f) {
  const providerPath = path.join(f.env.HOME, '.gemini', 'config', 'better-agy-swarm'); mkdirSync(providerPath, { recursive: true });
  writeFileSync(path.join(providerPath, 'providers.json'), JSON.stringify({ providers: { mockcli: { id: 'mockcli', bin: process.execPath, args: [], promptMode: 'stdin', outputFormat: 'text' } } }));
}
function mockCliSpawner() {
  let active = 0, maximum = 0, calls = 0;
  const spawnImpl = (_command, _args, options) => {
    const child = new EventEmitter(); child.pid = ++calls; child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.stdin = new PassThrough();
    const call = calls; active++; maximum = Math.max(maximum, active);
    queueMicrotask(async () => {
      try {
        if (call === 1) { child.stderr.write('429 quota exceeded'); await new Promise(resolve => setTimeout(resolve, 2)); child.emit('close', 2, null); return; }
        await new Promise(resolve => setTimeout(resolve, 40));
        const items = JSON.parse(readFileSync(options.env.BSWARM_BATCH_ITEMS_PATH, 'utf8'));
        const rows = items.map(item => ({ item_id: item.id, result: `cli:${item.id}` }));
        writeFileSync(options.env.BSWARM_BATCH_RESULTS_PATH, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
        child.stdout.end(JSON.stringify(rows)); child.emit('close', 0, null);
      } finally { active--; }
    });
    return child;
  };
  return { spawnImpl, get maximum() { return maximum; }, get calls() { return calls; } };
}

test('mock CLI scheduler bounds child pool, retries 429, and emits milestone-only progress', async () => {
  const f = fixture(); writeMockCli(f); const mock = mockCliSpawner();
  await createJob(f.swarmId, { jobId: 'cli-pool', items: sample(16), mode: 'cli', engine: 'mockcli', batchSize: 1, concurrency: 3, maxRetries: 2, env: f.env });
  const progress = [];
  const result = await runBatchJob({ swarmId: f.swarmId, jobId: 'cli-pool', env: f.env, turnTimeoutMs: 5000, spawnImpl: mock.spawnImpl, onProgress: value => progress.push(value) });
  assert.equal(result.status, 'done'); assert.equal(result.done, 16);
  assert.ok(mock.maximum <= 3, `observed ${mock.maximum} concurrent CLI processes`);
  assert.ok(mock.calls >= 17, '429 attempt was retried');
  assert.ok(progress.length <= 5); assert.deepEqual(progress.map(p => p.milestone).filter(x => typeof x === 'number'), [25, 50, 75]);
});

test('mock OpenAI-compatible HTTP pool is asynchronous and maps JSON results', async () => {
  const f = fixture(); f.env.BATCH_TEST_KEY = 'test-key';
  await createJob(f.swarmId, { jobId: 'http-pool', items: sample(8), mode: 'http', apiEndpoint: 'https://mock.invalid/v1', apiKeyEnv: 'BATCH_TEST_KEY', batchSize: 1, concurrency: 4, rpm: 6000, env: f.env });
  const originalFetch = globalThis.fetch; let active = 0, maximum = 0, calls = 0, paths = [];
  globalThis.fetch = async (url, init) => {
    active++; maximum = Math.max(maximum, active); calls++; paths.push(new URL(url).pathname);
    try {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer test-key');
      const body = JSON.parse(init.body), prompt = body.messages[0].content, items = JSON.parse(prompt.slice(prompt.lastIndexOf('Input items:\n') + 12));
      await new Promise(resolve => setTimeout(resolve, 35));
      return new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify(items.map(item => ({ item_id: item.id, result: `http:${item.id}` }))) } }], usage: { total_tokens: 3 } }), { status: 200, headers: { 'content-type': 'application/json' } });
    } finally { active--; }
  };
  try {
    const result = await runBatchJob({ swarmId: f.swarmId, jobId: 'http-pool', env: f.env });
    assert.equal(result.status, 'done'); assert.equal(result.done, 8); assert.ok(maximum > 1); assert.equal(calls, 8); assert.ok(paths.every(item => item === '/v1/chat/completions'));
  } finally { globalThis.fetch = originalFetch; }
});

test('Gemini REST response parsing and deterministic reduce metrics', async () => {
  const f = fixture(); f.env.GEMINI_TEST_KEY = 'gemini-key';
  await createJob(f.swarmId, { jobId: 'gemini-pool', items: sample(3), mode: 'http', model: 'gemini-test', apiEndpoint: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-test:generateContent', apiKeyEnv: 'GEMINI_TEST_KEY', batchSize: 3, concurrency: 2, rpm: 6000, env: f.env });
  const originalFetch = globalThis.fetch; let observed = null;
  globalThis.fetch = async (url, init) => {
    observed = new URL(url); assert.equal(init.headers['x-goog-api-key'], 'gemini-key'); assert.equal(observed.searchParams.has('key'), false);
    const body = JSON.parse(init.body); assert.ok(body.contents[0].parts[0].text.includes('Input items:'));
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: JSON.stringify([{ item_id: 'item-2', result: 'two', duration_ms: 30 }, { item_id: 'item-0', result: 'zero', duration_ms: 10 }, { item_id: 'item-1', result: 'one', duration_ms: 20 }]) }] } }], usageMetadata: { totalTokenCount: 9 } }), { status: 200 });
  };
  try { const result = await runBatchJob({ swarmId: f.swarmId, jobId: 'gemini-pool', env: f.env }); assert.equal(result.status, 'done'); }
  finally { globalThis.fetch = originalFetch; }
  const reduced = reduceJob(f.swarmId, 'gemini-pool', { env: f.env });
  const merged = readFileSync(reduced.merged_path, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.deepEqual(merged.map(row => row.item_id), ['item-0', 'item-1', 'item-2']);
  assert.equal(reduced.done, 3); assert.equal(reduced.failed, 0); assert.equal(reduced.total, 3);
  assert.ok(reduced.merged_path.endsWith('merged.jsonl')); assert.equal(reduced.p50_ms, 20); assert.equal(reduced.p95_ms, 30);
  const page = readJobResults(f.swarmId, 'gemini-pool', { offset: 1, limit: 1, env: f.env });
  assert.equal(page.items.length, 1); assert.equal(page.items[0].item_id, 'item-1');
});

test('batch audit regressions: default out_file, BOM, half-created cleanup, fencing, lease cap, active retry, atomic submit validation', async () => {
  const f = fixture();
  const bomFile = path.join(f.root, 'bom.json');
  writeFileSync(bomFile, '\uFEFF' + JSON.stringify([{ id: 0, title: 'Zero' }, { id: 1, title: 'One' }]), 'utf8');
  const outPath = path.join(f.root, 'auto-out.jsonl');

  // Half-created directory with stale shard but no job.json must be cleaned on retry with same jobId
  const halfDir = path.join(f.env.PLUGIN_DATA, 'swarms', f.swarmId, 'jobs', 'bom-job', 'shards');
  mkdirSync(halfDir, { recursive: true });
  writeFileSync(path.join(halfDir, 'shard-stale.json'), JSON.stringify({ shard_id: 'shard-stale', status: 'pending', item_ids: ['stale'] }));

  const created = await createJob(f.swarmId, { jobId: 'bom-job', itemsFile: bomFile, outFile: outPath, batchSize: 1, maxRetries: 1, env: f.env });
  assert.equal(created.total_items, 2);
  assert.equal(created.shard_count, 2);
  const shardFilesAfterCreate = readdirSync(halfDir).filter(name => name.endsWith('.json') && !name.endsWith('.input.json'));
  assert.equal(shardFilesAfterCreate.length, 2);
  assert.ok(!shardFilesAfterCreate.includes('shard-stale.json'));

  // Claim shard 0 with worker-a, then attempt retryFailedItems while active -> must NOT duplicate pending/claimed items
  const c0 = await claimShard(f.swarmId, 'bom-job', { worker: 'worker-a', env: f.env });
  assert.equal(c0.claimed, true);
  const activeRetry = await retryFailedItems(f.swarmId, 'bom-job', { env: f.env });
  assert.equal(activeRetry.requeued_items, 0);
  assert.equal(activeRetry.new_shards, 0);

  // Atomic submit validation: invalid 2nd item must reject WITHOUT writing 1st item
  const c0Multi = await createJob(f.swarmId, { jobId: 'atomic-val', items: sample(2), batchSize: 2, env: f.env });
  assert.equal(c0Multi.total_items, 2);
  const cm = await claimShard(f.swarmId, 'atomic-val', { worker: 'w1', env: f.env });
  await assert.rejects(
    submitShardResults(f.swarmId, 'atomic-val', { shardId: cm.shard_id, worker: 'w1', results: [{ item_id: cm.item_ids[0], result: 'ok' }, { item_id: 'not-in-shard', result: 'bad' }], env: f.env }),
    /not in shard/,
  );
  const atomicResultsDir = path.join(f.env.PLUGIN_DATA, 'swarms', f.swarmId, 'jobs', 'atomic-val', 'results');
  assert.equal(readdirSync(atomicResultsDir).filter(n => n.endsWith('.json')).length, 0);

  // Worker fencing: stale worker-a cannot overwrite or fail shard after lease expiry & worker-b completion
  const shardFile0 = path.join(halfDir, `${c0.shard_id}.json`);
  const s0 = JSON.parse(readFileSync(shardFile0, 'utf8')); s0.lease_until = Date.now() - 10; writeFileSync(shardFile0, JSON.stringify(s0));
  const c0Re = await claimShard(f.swarmId, 'bom-job', { shardId: c0.shard_id, worker: 'worker-b', env: f.env });
  assert.equal(c0Re.attempt, 2);
  await assert.rejects(
    submitShardResults(f.swarmId, 'bom-job', { shardId: c0.shard_id, worker: 'worker-a', results: [{ item_id: c0.item_ids[0], result: 'stale' }], env: f.env }),
    /owned by another worker/,
  );
  await submitShardResults(f.swarmId, 'bom-job', { shardId: c0.shard_id, worker: 'worker-b', results: [{ item_id: c0.item_ids[0], result: 'fresh' }], env: f.env });
  const staleFail = await failShard(f.swarmId, 'bom-job', { shardId: c0.shard_id, worker: 'worker-a', error: 'late error', env: f.env });
  assert.equal(staleFail.accepted, false);
  assert.equal(staleFail.shard_status, 'done');

  // Lease expiration beyond max_retries (maxRetries=1 -> attempt=2 > 1) must permanently fail instead of looping forever
  const c1 = await claimShard(f.swarmId, 'bom-job', { worker: 'crash-1', env: f.env });
  const shardFile1 = path.join(halfDir, `${c1.shard_id}.json`);
  let s1 = JSON.parse(readFileSync(shardFile1, 'utf8')); s1.lease_until = Date.now() - 10; writeFileSync(shardFile1, JSON.stringify(s1));
  const c1b = await claimShard(f.swarmId, 'bom-job', { shardId: c1.shard_id, worker: 'crash-2', env: f.env });
  assert.equal(c1b.attempt, 2);
  s1 = JSON.parse(readFileSync(shardFile1, 'utf8')); s1.lease_until = Date.now() - 10; writeFileSync(shardFile1, JSON.stringify(s1));
  const c1c = await claimShard(f.swarmId, 'bom-job', { shardId: c1.shard_id, worker: 'crash-3', env: f.env });
  assert.equal(c1c.claimed, false);
  assert.equal(getJobStatus(f.swarmId, 'bom-job', { env: f.env }).failed, 1);

  // reduceJob without explicit outFile must write to persisted job.out_file atomically
  const reduced = reduceJob(f.swarmId, 'bom-job', { env: f.env });
  assert.equal(reduced.out_file, outPath);
  const outLines = readFileSync(outPath, 'utf8').trim().split(/\r?\n/).map(JSON.parse);
  assert.equal(outLines.length, 2);
  assert.deepEqual(outLines.map(r => r.item_id), ['0', '1']);
  assert.equal(outLines.find(r => r.item_id === c0.item_ids[0]).result, 'fresh');
  assert.equal(outLines.find(r => r.item_id === c1.item_ids[0]).result.status, 'failed');
});

test('batch HTTP timeout, item_id 0 handling, cancel, and closeSwarmAndCleanup scheduler stop', async () => {
  const f = fixture();
  f.env.TIMEOUT_KEY = 'tk';
  // HTTP timeout via AbortSignal + inline prompt without local paths
  await createJob(f.swarmId, { jobId: 'http-timeout', items: [{ id: 0, title: 'Zero' }], mode: 'http', apiEndpoint: 'https://mock.invalid/v1', apiKeyEnv: 'TIMEOUT_KEY', batchSize: 1, concurrency: 1, maxRetries: 0, rpm: 6000, env: f.env });
  const originalFetch = globalThis.fetch;
  let capturedPrompt = '';
  globalThis.fetch = async (_url, init) => {
    capturedPrompt = JSON.parse(init.body).messages[0].content;
    return new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason || new Error('Aborted')), { once: true });
    });
  };
  try {
    const res = await runBatchJob({ swarmId: f.swarmId, jobId: 'http-timeout', env: f.env, turnTimeoutMs: 80 });
    assert.equal(res.status, 'failed');
    assert.equal(res.failed, 1);
    assert.ok(!capturedPrompt.includes('.input.json'), 'HTTP prompt must not leak local filesystem paths');
  } finally { globalThis.fetch = originalFetch; }

  // Single-object item_id: 0 result parsing in HTTP mode
  await createJob(f.swarmId, { jobId: 'zero-id', items: [{ id: 0, title: 'Zero' }], mode: 'http', apiEndpoint: 'https://mock.invalid/v1', apiKeyEnv: 'TIMEOUT_KEY', batchSize: 1, concurrency: 1, rpm: 6000, env: f.env });
  globalThis.fetch = async () => new Response(JSON.stringify({ choices: [{ message: { content: JSON.stringify({ item_id: 0, result: 'ok-zero' }) } }] }), { status: 200 });
  try {
    const res = await runBatchJob({ swarmId: f.swarmId, jobId: 'zero-id', env: f.env });
    assert.equal(res.status, 'done');
    assert.equal(res.done, 1);
  } finally { globalThis.fetch = originalFetch; }

  // Cancel scheduler + closeSwarmAndCleanup stops running batch schedulers
  const repo = path.join(f.root, 'repo');
  mkdirSync(repo, { recursive: true });
  const swarm = await board.createSwarm({ swarmId: 'close-batch', title: 'Close Batch', repoRoot: repo, env: f.env });
  await createJob(swarm.swarmId, { jobId: 'cancel-me', items: sample(2), mode: 'native', batchSize: 1, env: f.env });
  const stopped = await stopBatchScheduler({ swarmId: swarm.swarmId, jobId: 'cancel-me', env: f.env });
  assert.equal(stopped.status, 'cancelled');
  assert.equal(getJobStatus(swarm.swarmId, 'cancel-me', { env: f.env }).status, 'cancelled');

  await createJob(swarm.swarmId, { jobId: 'close-stops-me', items: sample(2), mode: 'native', batchSize: 1, env: f.env });
  await closeSwarmAndCleanup(swarm.swarmId, { env: f.env });
  assert.equal(getJobStatus(swarm.swarmId, 'close-stops-me', { env: f.env }).status, 'cancelled');
  const noop = await stopAllBatchSchedulers(swarm.swarmId, { env: f.env });
  assert.equal(Array.isArray(noop), true);
});



test('batch fencing rejects stale workers and reduction writes configured output atomically', async () => {
 const f=fixture(); await createJob(f.swarmId,{jobId:'fence-regression',items:sample(1),outFile:path.join(f.root,'reduced.jsonl'),env:f.env}); const claim=await claimShard(f.swarmId,'fence-regression',{worker:'current-worker',env:f.env});
 const stale=await failShard(f.swarmId,'fence-regression',{shardId:claim.shard_id,worker:'stale-worker',error:'late failure',env:f.env}); assert.equal(stale.accepted,false); assert.equal(getJob(f.swarmId,'fence-regression',{env:f.env}).status,'running');
 await submitShardResults(f.swarmId,'fence-regression',{shardId:claim.shard_id,worker:'current-worker',results:[{item_id:claim.item_ids[0],result:'ok'}],env:f.env}); const reduced=reduceJob(f.swarmId,'fence-regression',{env:f.env}); assert.equal(reduced.out_file,path.join(f.root,'reduced.jsonl')); assert.equal(readFileSync(reduced.out_file,'utf8').trim().length>0,true);
});

test('submit validates all IDs before writing any result', async () => {
 const f=fixture(); await createJob(f.swarmId,{jobId:'validate-regression',items:sample(2),batchSize:2,env:f.env}); const claim=await claimShard(f.swarmId,'validate-regression',{env:f.env}); await assert.rejects(submitShardResults(f.swarmId,'validate-regression',{shardId:claim.shard_id,results:[{item_id:claim.item_ids[0],result:'ok'},{item_id:'foreign',result:'bad'}],env:f.env}),/not in shard/); assert.equal(readJobResults(f.swarmId,'validate-regression',{env:f.env}).total,0);
});
