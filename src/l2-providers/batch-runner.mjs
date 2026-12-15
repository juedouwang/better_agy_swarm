import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { assertSafeId, getSwarmDir, isPathInside } from '../l0-foundation/paths.mjs';
import { prepareSpawn, resolveNodeExecutable, terminateChild, terminatePid } from '../l0-foundation/process-exec.mjs';
import { clearStaleRecovery, readJsonSafe, writeJsonAtomic } from '../l0-foundation/fs-atomic.mjs';
import { stripHostInternalEnv } from '../l0-foundation/redact.mjs';
import { getSwarmState, postMessage } from '../l1-board/board.mjs';
import { claimShard, failShard, getJob, getJobStatus, listJobs, submitShardResults, cancelJob } from '../l1-board/batch-store.mjs';
import { resolveAdapter } from './registry.mjs';

const workerFile = fileURLToPath(new URL('./batch-worker.mjs', import.meta.url));
const clampConcurrency = value => Math.max(1, Math.min(256, Math.floor(Number(value) || 1)));
const sleep = ms => delay(Math.max(0, ms));
function jobDir(swarmId, jobId, env) { const root = getSwarmDir(swarmId, env); assertSafeId(jobId); const dir = path.join(root, 'jobs', jobId); if (!isPathInside(root, dir)) throw new Error('Job path escapes swarm directory'); return dir; }
function shardPrompt(job, claim) {
  return [
    job.prompt || 'Process the input items independently and return one result per item.',
    'Batch worker instructions:',
    `Read the JSON array at ${JSON.stringify(claim.items_path)}.`,
    `Return ONLY a valid JSON array with one object per item: [{"item_id":"<id>","result":{...}}].`,
    `If your workspace allows writing, you may also write the same JSON array to ${JSON.stringify(claim.results_path)}. No prose outside the JSON.`,
  ].join('\n');
}
function extractJson(text) {
  const trimmed = String(text || '').trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '');
  try { return JSON.parse(trimmed); } catch {}
  const startArray = trimmed.indexOf('['), endArray = trimmed.lastIndexOf(']');
  if (startArray >= 0 && endArray > startArray) try { return JSON.parse(trimmed.slice(startArray, endArray + 1)); } catch {}
  const startObject = trimmed.indexOf('{'), endObject = trimmed.lastIndexOf('}');
  if (startObject >= 0 && endObject > startObject) try { return JSON.parse(trimmed.slice(startObject, endObject + 1)); } catch {}
  return null;
}
function resultsFromValue(value) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    if (Array.isArray(value.results)) return value.results;
    if (Array.isArray(value.items)) return value.items;
    if (value.item_id != null || value.itemId != null || value.id != null) return [value];
  }
  return [];
}
function parseCliOutput(stdout, claim) {
  const value = extractJson(stdout);
  let results = resultsFromValue(value);
  if (!results.length && typeof value === 'string') {
    const inner = extractJson(value); results = resultsFromValue(inner);
  }
  if (!results.length && claim.item_count === 1 && String(stdout).trim()) results = [{ item_id: claim.item_ids[0], result: String(stdout).trim() }];
  return results;
}
function inlineShardPrompt(job, claim) {
  const rawItems = JSON.parse(readFileSync(claim.items_path, 'utf8'));
  const compactItems = rawItems.map(item => ({
    item_id: item.id,
    title: item.title,
    ...(item.payload && typeof item.payload === 'object' ? item.payload : { payload: item.payload }),
  }));
  return [
    job.prompt || 'Process every input item independently and return one structured result per item.',
    'STRICT OUTPUT RULES: Do NOT call any tools, do NOT read or write files, and do NOT output prose or markdown fences.',
    `Return ONLY a valid JSON array with exactly ${compactItems.length} objects matching every item_id below: [{"item_id":"<exact item_id>","result":{...}}].`,
    `Input items (${compactItems.length}):\n${JSON.stringify(compactItems)}`,
  ].join('\n\n');
}

function createAgyStreamWorker(adapter, job, workDir, env, spawnImpl = spawn, maxTurns = 4, signal) {
  let child = null;
  let rl = null;
  let turns = 0;
  let stderrBuf = '';
  let pending = null;

  function closeChild() {
    if (rl) { try { rl.close(); } catch {} rl = null; }
    if (pending) {
      const active = pending;
      pending = null;
      clearTimeout(active.timer);
      active.reject(new Error('Batch stream worker aborted'));
    }
    if (child) {
      const c = child;
      child = null;
      try { c.stdin?.end(); } catch {}
      try { terminateChild(c); } catch {}
    }
    turns = 0;
  }
  const onAbort = () => closeChild();
  signal?.addEventListener('abort', onAbort, { once: true });

  function ensureChild() {
    if (child && turns < maxTurns) return;
    closeChild();
    stderrBuf = '';
    const args = ['--input-format', 'stream-json', '--output-format', 'stream-json', '--disable-slash-commands'];
    const cap = job.capability || 'readonly';
    if (cap === 'readonly') args.push('--sandbox');
    else if (cap === 'full') args.push('--dangerously-skip-permissions');
    else args.push('--mode', 'accept-edits');
    if (job.model && !['inherit', 'pro', 'flash', 'flash_lite'].includes(job.model)) args.push('--model', job.model);
    const effort = job.reasoning_effort || 'low';
    if (['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(effort)) args.push('--effort', effort);
    const childEnv = { ...stripHostInternalEnv(env), BSWARM_BATCH_JOB_ID: job.job_id };
    const prepared = prepareSpawn(adapter.provider.bin || 'agy', args, childEnv);
    child = spawnImpl(prepared.command, prepared.args, {
      cwd: workDir, env: childEnv, detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...prepared.options,
    });
    const currentChild = child;
    let streamState = { steps: [], finalText: '', usage: null, error: null, turnFailed: false };
    currentChild.stdin?.on('error', () => {});
    rl = createInterface({ input: currentChild.stdout });
    rl.on('line', line => {
      if (!line.trim() || !pending) return;
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      if (typeof adapter.parseStreamLine === 'function') {
        try { adapter.parseStreamLine(line, streamState); } catch {}
      }
      if (ev.event === 'result') {
        const res = ev.result || {};
        const status = String(res.status || '').toUpperCase();
        const active = pending;
        pending = null;
        clearTimeout(active.timer);
        const text = (typeof res.response === 'string' && res.response.trim()) ? res.response : streamState.finalText;
        const usage = res.usage || streamState.usage || null;
        const errMsg = res.error || res.message || streamState.error;
        streamState = { steps: [], finalText: '', usage: null, error: null, turnFailed: false };
        if (status && status !== 'SUCCESS' && status !== 'OK') {
          const error = new Error(String(errMsg || `agy stream error (${status})`).slice(-4000));
          error.quota = /429|rate.?limit|quota|resource exhausted|too many requests/i.test(error.message);
          closeChild();
          active.reject(error);
        } else {
          turns++;
          active.resolve({ text, usage });
        }
      } else if (ev.event === 'error') {
        const active = pending;
        pending = null;
        clearTimeout(active.timer);
        const error = new Error(String(ev.error || ev.message || 'agy stream error').slice(-4000));
        error.quota = /429|rate.?limit|quota|resource exhausted|too many requests/i.test(error.message);
        closeChild();
        active.reject(error);
      }
    });
    currentChild.stderr.on('data', chunk => { stderrBuf = (stderrBuf + chunk.toString()).slice(-20000); });
    const onPrematureExit = err => {
      if (currentChild === child) child = null;
      if (pending) {
        const active = pending;
        pending = null;
        clearTimeout(active.timer);
        const msg = err?.message || stderrBuf.trim() || 'agy stream worker exited unexpectedly';
        const error = new Error(String(msg).slice(-4000));
        error.quota = /429|rate.?limit|quota|resource exhausted|too many requests/i.test(error.message);
        active.reject(error);
      }
    };
    currentChild.once('error', onPrematureExit);
    currentChild.once('close', code => {
      if (pending) onPrematureExit(new Error(stderrBuf.trim() || `agy stream exited ${code}`));
    });
  }

  return {
    async run(claim, timeoutMs) {
      ensureChild();
      const prompt = inlineShardPrompt(job, claim);
      const result = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pending) {
            const active = pending;
            pending = null;
            closeChild();
            active.reject(new Error(`Batch stream turn timed out after ${timeoutMs}ms`));
          }
        }, timeoutMs);
        pending = { resolve, reject, timer };
        try {
          child.stdin.write(`${JSON.stringify({ event: 'user', message: { content: prompt } })}\n`);
        } catch (err) {
          clearTimeout(timer);
          pending = null;
          closeChild();
          reject(err);
        }
      });
      return { results: parseCliOutput(result.text, claim), usage: result.usage };
    },
    close: () => {
      signal?.removeEventListener('abort', onAbort);
      closeChild();
    },
  };
}
function runCliTurn(adapter, job, claim, env, timeoutMs, spawnImpl = spawn, signal) {
  const prompt = shardPrompt(job, claim);
  const workDir = path.dirname(path.dirname(claim.items_path));
  const extraArgs = [];
  if (job.engine === 'antigravity' && !job.reasoning_effort) extraArgs.push('--effort', 'low');
  if (job.engine === 'antigravity') extraArgs.push('--disable-slash-commands', '--add-dir', workDir);
  const command = adapter.buildTurnCommand({ prompt, cwd: workDir, model: job.model, reasoningEffort: job.reasoning_effort || undefined, capability: job.capability || 'readonly', extraArgs, bin: adapter.provider.bin });
  const childEnv = { ...stripHostInternalEnv(env), BSWARM_BATCH_JOB_ID: job.job_id, BSWARM_BATCH_SHARD_ID: claim.shard_id, BSWARM_BATCH_ITEMS_PATH: claim.items_path, BSWARM_BATCH_RESULTS_PATH: claim.results_path };
  const prepared = prepareSpawn(command.bin, command.args, childEnv);
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new Error('Batch worker aborted')); return; }
    let child;
    try {
      child = spawnImpl(prepared.command, prepared.args, { cwd: command.cwd || workDir, env: childEnv, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, ...prepared.options });
    } catch (error) { reject(error); return; }
    let stdout = '', stderr = '', settled = false;
    const onAbort = () => { if (!settled) terminateChild(child); };
    signal?.addEventListener('abort', onAbort, { once: true });
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
    const timer = setTimeout(() => { if (!settled) terminateChild(child); }, timeoutMs);
    const append = (current, chunk) => (current + chunk.toString()).slice(-5_000_000);
    child.stdout.on('data', chunk => { stdout = append(stdout, chunk); });
    child.stderr.on('data', chunk => { stderr = append(stderr, chunk); });
    child.stdin?.on('error', () => {});
    child.once('error', error => { if (!settled) { settled = true; cleanup(); reject(error); } });
    child.once('close', (code, exitSignal) => {
      if (settled) return;
      settled = true; cleanup();
      const streamState = { steps: [], finalText: '', usage: null, error: null, turnFailed: false };
      if (typeof adapter.parseStreamLine === 'function' && stdout.trim()) {
        for (const line of stdout.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try { adapter.parseStreamLine(line, streamState); } catch {}
        }
      }
      if (code !== 0 || exitSignal || streamState.turnFailed) {
        const msg = streamState.error || stderr || stdout || `CLI exited ${code ?? exitSignal}`;
        const error = new Error(String(msg).slice(-4000));
        error.quota = /429|rate.?limit|quota|resource exhausted|too many requests/i.test(error.message);
        reject(error);
      } else {
        let results = [];
        try {
          if (existsSync(claim.results_path)) {
            const fileText = readFileSync(claim.results_path, 'utf8').trim();
            const parsed = extractJson(fileText);
            results = resultsFromValue(parsed);
            if (!results.length && fileText) results = fileText.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
          }
        } catch {}
        if (!results?.length) {
          const textCandidate = streamState.finalText?.trim() ? streamState.finalText : stdout;
          results = parseCliOutput(textCandidate, claim);
        }
        resolve({ results, usage: streamState.usage || null });
      }
    });
    if (command.promptMode === 'stdin') { child.stdin.end(prompt); }
    else child.stdin.end();
  });
}
function parseHttpResults(text, claim) {
  const value = extractJson(text);
  const values = resultsFromValue(value);
  if (values.length) return values;
  if (claim.item_count === 1) return [{ item_id: claim.item_ids[0], result: text }];
  return [];
}
function retryDelay(response, attempt) {
  const header = Number(response?.headers?.get?.('retry-after'));
  const base = Number.isFinite(header) && header > 0 ? header * 1000 : Math.min(30000, 500 * 2 ** Math.min(attempt, 6));
  return base * (0.8 + Math.random() * 0.4);
}
function makeRateLimiter(rpm) {
  const interval = 60000 / Math.max(1, Number(rpm) || 60); let next = 0;
  return async () => { const now = Date.now(), wait = Math.max(0, next - now); next = Math.max(now, next) + interval; if (wait) await sleep(wait); };
}
async function runHttpTurn(job, claim, env, acquire, turnTimeoutMs = 300000, signal) {
  const apiKey = job.api_key_env ? env[job.api_key_env] : null;
  if (!apiKey) throw new Error(`Missing API key environment variable: ${job.api_key_env || '(not configured)'}`);
  const input = JSON.parse(readFileSync(claim.items_path, 'utf8'));
  const prompt = `${job.prompt || 'Process every input item independently and return one structured result per item.'}\n\nReturn ONLY JSON array with exact item_id and result fields.\nInput items:\n${JSON.stringify(input.map(item => ({ item_id: item.id, title: item.title, payload: item.payload })))}`;
  const gemini = /generativelanguage\.googleapis\.com|\/models\/[^/]+:generateContent/i.test(job.api_endpoint || '') || (!job.api_endpoint && /^gemini\b/i.test(job.model || ''));
  const endpoint = job.api_endpoint || (gemini ? `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(job.model || 'gemini-2.0-flash')}:generateContent` : 'https://api.openai.com/v1');
  const resolvedEndpoint = gemini || endpoint.endsWith('/chat/completions') ? endpoint : `${endpoint.replace(/\/$/, '')}/chat/completions`;
  const url = new URL(resolvedEndpoint);

  const body = gemini
    ? { contents: [{ role: 'user', parts: [{ text: prompt }] }] }
    : { model: job.model || 'gpt-4o-mini', messages: [{ role: 'user', content: prompt }] };
  for (let attempt = 0; attempt <= (job.max_retries || 2); attempt++) {
    await acquire();
    const response = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(gemini ? { 'x-goog-api-key': apiKey } : { authorization: `Bearer ${apiKey}` }) }, body: JSON.stringify(body), signal: signal ? AbortSignal.any([AbortSignal.timeout(turnTimeoutMs), signal]) : AbortSignal.timeout(turnTimeoutMs) });
    if (response.status === 429 || response.status >= 500) {
      if (attempt >= (job.max_retries || 2)) throw Object.assign(new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 1500)}`), { quota: response.status === 429 });
      await sleep(retryDelay(response, attempt)); continue;
    }
    if (!response.ok) throw new Error(`HTTP ${response.status}: ${(await response.text()).slice(0, 1500)}`);
    const data = await response.json();
    const text = gemini ? data.candidates?.[0]?.content?.parts?.map(part => part.text || '').join('\n') || '' : data.choices?.[0]?.message?.content || '';
    const results = parseHttpResults(text, claim);
    if (results.length && results.length === claim.item_count) return results.map((result, index) => ({ ...result, item_id: result.item_id ?? result.itemId ?? result.id ?? claim.item_ids[index], result: result.result ?? result.output ?? result, usage: result.usage ?? data.usage ?? null }));
    if (claim.item_count === 1 && !results.length) return [{ item_id: claim.item_ids[0], result: text, usage: data.usage || null }];
    return results
      .filter(result => result && typeof result === 'object' && (result.item_id != null || result.itemId != null || result.id != null))
      .map(result => ({ ...result, item_id: result.item_id ?? result.itemId ?? result.id, result: result.result ?? result.output ?? result, usage: result.usage ?? data.usage ?? null }));
  }
  return [];
}
async function postMilestone(swarmId, env, stage, status) {
  try { await postMessage(swarmId, { sender: 'coordinator', env, text: `Batch ${stage}: ${status.done}/${status.total} done, ${status.failed} failed (${status.job_id}).` }); } catch {}
}

export async function runBatchJob(input, legacyJobId) {
  const options = typeof input === 'string' ? { swarmId: input, jobId: legacyJobId } : input || {};
  const { swarmId, jobId, env = process.env, turnTimeoutMs = 300000, onProgress, spawnImpl = spawn, signal } = options;
  if (!swarmId || !jobId) throw new Error('runBatchJob requires swarmId and jobId');
  let job = getJob(swarmId, jobId, { env });
  if (job.mode === 'native') return { mode: 'native', job_id: jobId, shard_count: job.shard_count, batch_size: job.batch_size, suggested_workers: clampConcurrency(job.concurrency), claim_instruction: 'Use claimShard, process items_path, then submitShardResults or failShard.' };
  const concurrency = clampConcurrency(job.concurrency || (job.mode === 'http' ? 8 : 4));
  const started = Date.now(); let effective = concurrency, quotaHits = 0, recoverConcurrencyAt = 0;
  const posted = new Set();
  const report = async () => {
    const status = getJobStatus(swarmId, jobId, { env });
    const percent = status.total ? Math.floor((status.done + status.failed) * 100 / status.total) : 100;
    for (const milestone of [25, 50, 75]) if (percent >= milestone && !posted.has(milestone)) {
      posted.add(milestone); await postMilestone(swarmId, env, `${milestone}%`, status); onProgress?.({ milestone, ...status });
    }
    return status;
  };
  await postMilestone(swarmId, env, 'started', getJobStatus(swarmId, jobId, { env })); onProgress?.({ milestone: 'start', ...getJobStatus(swarmId, jobId, { env }) });
  const adapter = job.mode === 'cli' ? resolveAdapter(job.engine, { env }) : null;
  const useAgyStreamPool = job.mode === 'cli' && job.engine === 'antigravity' && env.BSWARM_DISABLE_STREAM_POOL !== '1' && spawnImpl === spawn;
  const acquire = makeRateLimiter(job.rpm || 60);
  let stop = false;
  const workerLoop = async workerIndex => {
    if (useAgyStreamPool && concurrency > 8 && workerIndex > 0) {
      await sleep(Math.min(3000, workerIndex * 100));
    }
    const streamWorker = useAgyStreamPool
      ? createAgyStreamWorker(adapter, job, jobDir(swarmId, jobId, env), env, spawnImpl, 4, signal)
      : null;
    try {
      while (!stop && !signal?.aborted) {
        if (recoverConcurrencyAt && Date.now() >= recoverConcurrencyAt) { effective = concurrency; recoverConcurrencyAt = 0; }
        if (workerIndex >= effective) { await sleep(100); continue; }
        try { if (getSwarmState(swarmId, { env }).closed) { stop = true; break; } } catch {}
        job = getJob(swarmId, jobId, { env }); if (job.status === 'cancelled') { stop = true; break; }
        const workerId = `batch-${process.pid}-${workerIndex}`;
        const claim = await claimShard(swarmId, jobId, { worker: workerId, env });
        if (!claim.claimed) {
          if (claim.remaining_active > 0 && !['done', 'failed', 'cancelled'].includes(claim.status)) {
            await sleep(100);
            continue;
          }
          break;
        }
        const shardStarted = Date.now();
        try {
          const outcome = job.mode === 'http'
            ? { results: await runHttpTurn(job, claim, env, acquire, turnTimeoutMs, signal), usage: null }
            : streamWorker
              ? await streamWorker.run(claim, turnTimeoutMs)
              : await runCliTurn(adapter, job, claim, env, turnTimeoutMs, spawnImpl, signal);
          await submitShardResults(swarmId, jobId, { shardId: claim.shard_id, results: outcome.results, usage: outcome.usage, worker: workerId, durationMs: Date.now() - shardStarted, env });
        } catch (error) {
          if (signal?.aborted) { stop = true; break; }
          const quota = error.quota || /429|rate.?limit|quota|resource exhausted|too many requests/i.test(error.message || '');
          if (quota) {
            quotaHits++; effective = Math.max(1, Math.floor(effective / 2));
            const backoff = Math.min(10000, 300 * 2 ** Math.min(quotaHits, 5)) * (0.8 + Math.random() * 0.4);
            recoverConcurrencyAt = Date.now() + Math.max(1000, backoff * 2);
            await sleep(backoff);
          }
          await failShard(swarmId, jobId, { shardId: claim.shard_id, worker: workerId, error: error.message || error, retryable: true, splitOnRetry: true, env });
        }
        const status = await report();
        if (status.status === 'failed' || status.status === 'done' || status.status === 'cancelled') stop = true;
      }
    } finally {
      streamWorker?.close();
    }
  };
  await Promise.all(Array.from({ length: concurrency }, (_, index) => workerLoop(index)));
  const finalStatus = getJobStatus(swarmId, jobId, { env });
  await postMilestone(swarmId, env, 'finished', finalStatus); onProgress?.({ milestone: 'finish', ...finalStatus });
  return { job_id: jobId, status: finalStatus.status, total: finalStatus.total, done: finalStatus.done, failed: finalStatus.failed, elapsed_ms: Date.now() - started, concurrency: effective };
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}
function releaseSchedulerLock(lockDir, token) {
  try {
    const owner = readJsonSafe(path.join(lockDir, 'owner.json'));
    if (!token || owner?.token === token) rmSync(lockDir, { recursive: true, force: true });
  } catch {}
}
export function spawnBatchScheduler({ swarmId, jobId, env = process.env, detached = true } = {}) {
  const dir = jobDir(swarmId, jobId, env); const lockDir = path.join(dir, '.scheduler-lock');
  if (!existsSync(path.join(dir, 'job.json'))) throw new Error(`Unknown batch job: ${jobId}`);
  const token = randomUUID();
  let acquired = false;
  for (let attempt = 0; attempt < 2 && !acquired; attempt++) {
    try { mkdirSync(lockDir); acquired = true; break; }
    catch (error) {
      if (error.code !== 'EEXIST') throw error;
      const owner = readJsonSafe(path.join(lockDir, 'owner.json'));
      if (isPidAlive(owner?.pid)) return { started: false, pid: owner.state === 'starting' ? null : owner.pid, job_id: jobId };
      let mtimeMs = null;
      try { mtimeMs = statSync(lockDir).mtimeMs; } catch (statErr) { if (statErr.code === 'ENOENT') continue; throw statErr; }
      if (!owner && Date.now() - mtimeMs < 30000) return { started: false, pid: null, job_id: jobId };
      const claim = `${lockDir}.recovery`;
      try { mkdirSync(claim); }
      catch (claimErr) {
        if (claimErr.code === 'EEXIST') {
          if (clearStaleRecovery(claim)) continue;
          return { started: false, pid: null, job_id: jobId };
        }
        throw claimErr;
      }
      try {
        const recheck = readJsonSafe(path.join(lockDir, 'owner.json'));
        if (isPidAlive(recheck?.pid)) return { started: false, pid: recheck.state === 'starting' ? null : recheck.pid, job_id: jobId };
        rmSync(lockDir, { recursive: true, force: true });
      } finally { rmSync(claim, { recursive: true, force: true }); }
    }
  }
  if (!acquired) return { started: false, pid: null, job_id: jobId };
  try {
    writeJsonAtomic(path.join(lockDir, 'owner.json'), { pid: process.pid, token, state: 'starting', started_at: new Date().toISOString() });
    const spawnDetached = Boolean(detached && (process.platform !== 'win32' || env?.BSWARM_HOST_DAEMON !== '1'));
    const nodeBin = resolveNodeExecutable(env);
    const child = spawn(nodeBin, [workerFile, swarmId, jobId], { env: stripHostInternalEnv(env), detached: spawnDetached, stdio: 'ignore', windowsHide: true });
    writeJsonAtomic(path.join(lockDir, 'owner.json'), { pid: child.pid, token, started_at: new Date().toISOString() });
    child.once('error', () => { releaseSchedulerLock(lockDir, token); });
    child.unref();
    return { started: true, pid: child.pid, job_id: jobId };
  } catch (error) { releaseSchedulerLock(lockDir, token); throw error; }
}
export async function stopBatchScheduler({ swarmId, jobId, env = process.env } = {}) {
  const lockDir = path.join(jobDir(swarmId, jobId, env), '.scheduler-lock');
  const owner = readJsonSafe(path.join(lockDir, 'owner.json'));
  if (owner?.pid && isPidAlive(owner.pid)) {
    terminatePid(owner.pid, 'SIGTERM');
    for (let i = 0; i < 20 && isPidAlive(owner.pid); i++) await sleep(25);
    if (isPidAlive(owner.pid)) terminatePid(owner.pid, 'SIGKILL');
  }
  releaseSchedulerLock(lockDir, owner?.token);
  await cancelJob(swarmId, jobId, { env });
  return { stopped: Boolean(owner?.pid), pid: owner?.pid || null, job_id: jobId, status: 'cancelled' };
}
export async function stopAllBatchSchedulers(swarmId, { env = process.env } = {}) {
  const stopped = [];
  for (const job of listJobs(swarmId, { env })) {
    if (['done', 'failed', 'cancelled'].includes(job.status)) {
      const lockDir = path.join(jobDir(swarmId, job.job_id, env), '.scheduler-lock');
      if (!existsSync(lockDir)) continue;
    }
    try {
      stopped.push(await stopBatchScheduler({ swarmId, jobId: job.job_id, env }));
    } catch {}
  }
  return stopped;
}

