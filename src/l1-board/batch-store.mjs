import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { appendJsonl, readJsonSafe, readJsonl, readTextSafe, withDirLock, writeJsonAtomic } from '../l0-foundation/fs-atomic.mjs';
import { assertSafeId, getSwarmDir, isPathInside } from '../l0-foundation/paths.mjs';

const now = () => Date.now();
function location(swarmId, jobId, env) {
  assertSafeId(swarmId); assertSafeId(jobId);
  const swarmDir = getSwarmDir(swarmId, env);
  const jobsDir = path.join(swarmDir, 'jobs');
  const dir = path.join(jobsDir, jobId);
  if (!isPathInside(swarmDir, dir)) throw new Error('Job path escapes swarm directory');
  return { swarmDir, jobsDir, dir, jobFile: path.join(dir, 'job.json'), itemsFile: path.join(dir, 'items.jsonl'), shardsDir: path.join(dir, 'shards'), resultsDir: path.join(dir, 'results'), eventsFile: path.join(dir, 'events.jsonl'), lockDir: path.join(dir, '.lock') };
}
function readJobAt(loc) {
  const job = readJsonSafe(loc.jobFile);
  if (!job || job.job_id === undefined) throw new Error(`Unknown batch job: ${path.basename(loc.dir)}`);
  return job;
}
function shardFiles(loc) { return readdirSync(loc.shardsDir).filter(name => name.endsWith('.json') && !name.endsWith('.input.json')); }
function summaryShards(loc) {
  const counts = { total: 0, done: 0, claimed: 0, pending: 0, failed: 0 };
  for (const name of shardFiles(loc)) { const shard = readJsonSafe(path.join(loc.shardsDir, name)); if (!shard) continue; counts.total++; if (Object.hasOwn(counts, shard.status)) counts[shard.status]++; }
  return counts;
}
function summaryErrors(loc) { return readdirSync(loc.resultsDir).filter(n => n.endsWith('.json')).map(n => readJsonSafe(path.join(loc.resultsDir,n))).filter(r => r?.error).slice(-3).map(r => String(r.error).slice(0,180)); }
function saveJob(loc, job, type, data = {}) {
  job.updated_at = new Date().toISOString(); job.shards_summary = summaryShards(loc); job.recent_errors ||= [];
  writeJsonAtomic(loc.jobFile, job); appendJsonl(loc.eventsFile, { at: job.updated_at, type, ...data });
}
function loadItems(input, itemsFile) {
  if (Array.isArray(input)) return input;
  if (typeof itemsFile !== 'string' || !itemsFile.trim()) throw new Error('Provide items or itemsFile');
  const text = readFileSync(itemsFile, 'utf8').replace(/^\uFEFF/, '');
  if (path.extname(itemsFile).toLowerCase() === '.json') {
    const parsed = JSON.parse(text);
    if (!Array.isArray(parsed)) throw new Error('JSON items file must contain an array');
    return parsed;
  }
  const lines = text.split(/\r?\n/).filter(line => line.trim());
  if (path.extname(itemsFile).toLowerCase() === '.jsonl') return lines.map(line => JSON.parse(line));
  return lines;
}
function normalizeItems(rawItems) {
  if (!rawItems.length) throw new Error('Batch job requires at least one item');
  const ids = new Set();
  return rawItems.map((raw, index) => {
    const value = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : { payload: raw };
    const id = String(value.id ?? value.item_id ?? index);
    if (!id || /[\r\n\0]/.test(id)) throw new Error(`Invalid item id at index ${index}`);
    if (ids.has(id)) throw new Error(`Duplicate item id: ${id}`); ids.add(id);
    return { index, id, item_key: `item-${String(index).padStart(8, '0')}`, title: String(value.title ?? id), payload: Object.hasOwn(value, 'payload') ? value.payload : value };
  });
}
function writeItems(loc, items) {
  writeFileSync(loc.itemsFile, items.map(item => JSON.stringify(item)).join('\n') + '\n', { mode: 0o600 });
}
function readItems(loc) { return readJsonl(loc.itemsFile); }
function shardPath(loc, shardId) { return path.join(loc.shardsDir, `${assertSafeId(shardId)}.json`); }
function readShard(loc, shardId) {
  const shard = readJsonSafe(shardPath(loc, shardId));
  if (!shard) throw new Error(`Unknown shard: ${shardId}`);
  return shard;
}
function createShard(loc, job, items, { attempt = 0, parent = null } = {}) {
  const shardId = `shard-${randomUUID()}`;
  const inputPath = path.join(loc.shardsDir, `${shardId}.input.json`);
  const shard = { shard_id: shardId, item_ids: items.map(item => item.id), item_keys: items.map(item => item.item_key), status: 'pending', attempt, lease_until: null, worker: null, created_at: new Date().toISOString(), started_at: null, finished_at: null, duration_ms: 0, error: null, parent_shard: parent };
  writeJsonAtomic(inputPath, items);
  shard.input_path = inputPath;
  writeJsonAtomic(shardPath(loc, shardId), shard);
  return shard;
}
function updateJobStatus(loc, job) {
  const shards = readdirSync(loc.shardsDir).filter(name => name.endsWith('.json') && !name.endsWith('.input.json'))
    .map(name => readJsonSafe(path.join(loc.shardsDir, name))).filter(Boolean);
  if (job.status === 'cancelled') return;
  if (shards.some(shard => shard.status === 'pending' || shard.status === 'claimed')) job.status = job.started_at ? 'running' : 'queued';
  else if (shards.some(shard => shard.status === 'failed')) job.status = 'failed';
  else job.status = 'done';
  const results = readdirSync(loc.resultsDir).filter(name => name.endsWith('.json')).map(name => readJsonSafe(path.join(loc.resultsDir, name))).filter(Boolean);
  job.done = results.filter(item => item.status === 'done').length;
  job.failed = results.filter(item => item.status === 'failed').length;
  job.recent_errors = results.filter(item => item.error).slice(-3).map(item => String(item.error).slice(0, 180));
  if (job.status === 'done' && job.failed > 0) job.status = 'failed';
  if (['done', 'failed'].includes(job.status)) job.finished_at ||= new Date().toISOString();
}
function itemById(items) { return new Map(items.map(item => [String(item.id), item])); }
function resultPath(loc, item) { return path.join(loc.resultsDir, `${assertSafeId(item.item_key)}.json`); }
function writeResult(loc, item, result) {
  const file = resultPath(loc, item);
  if (existsSync(file)) return false;
  writeJsonAtomic(file, { item_id: item.id, item_key: item.item_key, index: item.index, title: item.title, status: result.status || 'done', result: result.result ?? result.output ?? result.response ?? result, duration_ms: Math.max(0, Number(result.duration_ms ?? result.durationMs ?? result._defaultDurationMs) || 0), usage: result.usage ?? null, error: result.error ?? null, completed_at: new Date().toISOString() });
  return true;
}
function compactJob(job) {
  return { job_id: job.job_id, title: job.title, status: job.status, mode: job.mode, engine: job.engine, model: job.model, total_items: job.total_items, shard_count: job.shard_count, batch_size: job.batch_size, concurrency: job.concurrency, out_file: job.out_file };
}
function allShards(loc) {
  return readdirSync(loc.shardsDir).filter(name => name.endsWith('.json') && !name.endsWith('.input.json'))
    .map(name => readJsonSafe(path.join(loc.shardsDir, name))).filter(Boolean);
}
function makeRetryShards(loc, job, items, { batchSize = job.batch_size || 1, attempt = 1, parent = null, split = false } = {}) {
  const groups = [];
  if (split && items.length > 1) {
    const midpoint = Math.ceil(items.length / 2);
    groups.push(items.slice(0, midpoint), items.slice(midpoint));
  } else {
    for (let i = 0; i < items.length; i += Math.max(1, batchSize)) groups.push(items.slice(i, i + Math.max(1, batchSize)));
  }
  return groups.filter(group => group.length).map(group => createShard(loc, job, group, { attempt, parent }));
}

export async function createJob(swarmId, { jobId = `job-${randomUUID().slice(0, 8)}`, title = '', prompt = '', itemsFile = null, items = null, outFile = null, mode = 'cli', engine = 'antigravity', model = null, variant = null, reasoningEffort = null, capability = 'readonly', concurrency = 8, batchSize = 5, maxRetries = 2, leaseMs = 300000, rpm = 60, apiEndpoint = null, apiKeyEnv = null, env = process.env } = {}) {
  assertSafeId(jobId);
  const loc = location(swarmId, jobId, env);
  const normalized = normalizeItems(loadItems(items, itemsFile));
  if (!['cli', 'http', 'native'].includes(mode)) throw new Error('Invalid batch mode');
  concurrency = Math.max(1, Math.min(256, Math.floor(Number(concurrency) || 1)));
  batchSize = Math.max(1, Math.floor(Number(batchSize) || 1));
  maxRetries = Math.max(0, Math.floor(Number(maxRetries) || 0));
  await withDirLock(path.join(loc.jobsDir, '.create-lock'), async () => {
    if (existsSync(loc.jobFile)) throw new Error(`Batch job already exists: ${jobId}`);
    if (existsSync(loc.dir)) rmSync(loc.dir, { recursive: true, force: true });
    mkdirSync(loc.shardsDir, { recursive: true }); mkdirSync(loc.resultsDir, { recursive: true });
    const job = { job_id: jobId, swarm_id: swarmId, title: String(title || jobId), prompt: String(prompt || ''), items_file: itemsFile || null, out_file: outFile || null, mode, engine, model, variant, reasoning_effort: reasoningEffort, capability, concurrency, batch_size: batchSize, max_retries: maxRetries, lease_ms: Math.max(1000, Number(leaseMs) || 300000), api_endpoint: apiEndpoint, api_key_env: apiKeyEnv, total_items: normalized.length, shard_count: 0, status: 'queued', created_at: new Date().toISOString(), started_at: null, finished_at: null, done: 0, failed: 0, rpm: Math.max(1, Math.floor(Number(rpm) || 60)), shards_summary: null, recent_errors: [] };
    writeItems(loc, normalized);
    const shards = [];
    for (let i = 0; i < normalized.length; i += batchSize) shards.push(createShard(loc, job, normalized.slice(i, i + batchSize)));
    job.shard_count = shards.length;
    job.shards_summary = { total: shards.length, done: 0, claimed: 0, pending: shards.length, failed: 0 };
    writeJsonAtomic(loc.jobFile, job);
    appendJsonl(loc.eventsFile, { at: job.created_at, type: 'created', total: normalized.length, shard_count: shards.length });
  });
  return compactJob(readJobAt(loc));
}
export function getJob(swarmId, jobId, { env = process.env } = {}) {
  return readJobAt(location(swarmId, jobId, env));
}
export function getJobStatus(swarmId, jobId, { env = process.env } = {}) {
  const loc = location(swarmId, jobId, env); const job = readJobAt(loc); const cached = job.shards_summary; const shards = cached ? null : allShards(loc);
  const results = cached ? null : readdirSync(loc.resultsDir).filter(name => name.endsWith('.json')).map(name => readJsonSafe(path.join(loc.resultsDir, name))).filter(Boolean);
  const done = cached ? job.done : results.filter(r => r.status === 'done').length, failed = cached ? job.failed : results.filter(r => r.status === 'failed').length;
  const claimed = cached ? cached.claimed : shards.filter(s => s.status === 'claimed').length, pending = cached ? cached.pending : shards.filter(s => s.status === 'pending').length;
  const elapsed = Math.max(0, (job.finished_at ? Date.parse(job.finished_at) : now()) - Date.parse(job.started_at || job.created_at));
  const speed = elapsed > 0 ? done * 1000 / elapsed : 0;
  const errors = job.recent_errors || (results || []).filter(r => r.error).slice(-3).map(r => String(r.error).slice(0, 180));
  const summary = { job_id: job.job_id, title: job.title, status: job.status, mode: job.mode, engine: job.engine, model: job.model, total: job.total_items, done, failed, active: claimed, pending: pending, shards: cached ? cached : { total: shards.length, done: shards.filter(s => s.status === 'done').length, claimed, pending, failed: shards.filter(s => s.status === 'failed').length }, elapsed_ms: elapsed, items_per_sec: speed, eta_sec: speed > 0 ? Math.ceil(Math.max(0, job.total_items - done - failed) / speed) : null, out_file: job.out_file, recent_errors: errors };
  return summary;
}
export function listJobs(swarmId, { env = process.env } = {}) {
  const jobsDir = path.join(getSwarmDir(swarmId, env), 'jobs');
  if (!existsSync(jobsDir)) return [];
  return readdirSync(jobsDir, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry => {
    try { return [getJobStatus(swarmId, entry.name, { env })]; } catch { return []; }
  });
}
export async function claimShard(swarmId, jobId, { worker = 'worker', shardId = null, leaseMs, env = process.env } = {}) {
  const loc = location(swarmId, jobId, env);
  return withDirLock(loc.lockDir, async () => {
    const job = readJobAt(loc); const time = now(); let leaseChanged = false;
    for (const shard of allShards(loc)) if (shard.status === 'claimed' && Number(shard.lease_until) <= time) {
      leaseChanged = true;
      shard.error = 'Lease expired'; shard.lease_until = null;
      if (shard.attempt > job.max_retries) {
        shard.status = 'failed'; shard.finished_at = new Date().toISOString();
        const items = readItems(loc), lookup = itemById(items);
        for (const id of shard.item_ids) { const item = lookup.get(String(id)); if (item) writeResult(loc, item, { status: 'failed', error: shard.error }); }
      } else { shard.status = 'pending'; shard.worker = null; }
      writeJsonAtomic(shardPath(loc, shard.shard_id), shard);
      appendJsonl(loc.eventsFile, { at: new Date().toISOString(), type: 'lease_expired', shard_id: shard.shard_id });
    }
    if (job.status === 'cancelled') return { claimed: false, remaining_active: 0, status: job.status };
    if (leaseChanged) updateJobStatus(loc, job);
    const candidates = allShards(loc).filter(s => s.status === 'pending' && (!shardId || s.shard_id === shardId));
    const shard = candidates[0];
    if (!shard) {
      if (leaseChanged) saveJob(loc, job, 'lease_reconciled');
      return { claimed: false, remaining_active: allShards(loc).filter(s => s.status === 'claimed').length, status: job.status };
    }
    shard.status = 'claimed'; shard.worker = worker; shard.attempt = (shard.attempt || 0) + 1; shard.started_at ||= new Date().toISOString(); shard.lease_until = time + Math.max(1000, Number(leaseMs || job.lease_ms));
    writeJsonAtomic(shardPath(loc, shard.shard_id), shard); job.started_at ||= new Date().toISOString(); job.status = 'running'; saveJob(loc, job, 'shard_claimed', { shard_id: shard.shard_id, worker });
    const items = readItems(loc).filter(item => shard.item_ids.includes(item.id));
    return { claimed: true, job_id: jobId, shard_id: shard.shard_id, attempt: shard.attempt, item_count: items.length, item_ids: shard.item_ids, items_path: shard.input_path, results_path: path.join(loc.resultsDir, `${shard.shard_id}.results.jsonl`), prompt: job.prompt, lease_until: shard.lease_until };
  });
}
function parseResults({ results, resultsFile, resultsJson }) {
  if (resultsFile) {
    const text = readFileSync(resultsFile, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!text) return [];
    try { const parsed = JSON.parse(text); return Array.isArray(parsed) ? parsed : [parsed]; }
    catch { return text.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }
  }
  const value = resultsJson ?? results ?? [];
  if (typeof value === 'string') {
    const clean = value.replace(/^\uFEFF/, '').trim();
    if (!clean) return [];
    try { const parsed = JSON.parse(clean); return Array.isArray(parsed) ? parsed : [parsed]; }
    catch { return clean.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line)); }
  }
  return Array.isArray(value) ? value : [value];
}
export async function submitShardResults(swarmId, jobId, { shardId, results = null, resultsFile = null, resultsJson = null, restrictResultsFile = false, worker = 'worker', durationMs = 0, usage = null, env = process.env } = {}) {
 const loc=location(swarmId,jobId,env); if(restrictResultsFile&&resultsFile&&!isPathInside(loc.dir,path.resolve(resultsFile))) throw new Error('Results file escapes job directory'); const incoming=parseResults({results,resultsFile,resultsJson});
 return withDirLock(loc.lockDir,async()=>{ const job=readJobAt(loc),shard=readShard(loc,shardId); if(job.status==='cancelled') throw new Error('Batch job is cancelled'); const items=readItems(loc),index=itemById(items),allowed=new Set(shard.item_ids.map(String));
 if(shard.status!=='claimed'&&shard.status!=='done') throw new Error('Shard is not claimed: '+shard.status);
 if(shard.status==='done'&&shard.item_ids.every(id=>{const it=index.get(String(id));return it&&existsSync(resultPath(loc,it));})) return {job_id:jobId,shard_id:shardId,accepted:0,missing:0,shard_status:'done',job_status:job.status,done:job.done,total:job.total_items};
 if(shard.status==='claimed'&&worker!=='worker'&&shard.worker&&shard.worker!=='worker'&&worker!==shard.worker) throw new Error('Shard claim is owned by another worker');
 const validated=[]; for(const raw of incoming){if(!raw||typeof raw!=='object')throw new Error('Invalid result item'); const id=String(raw.item_id??raw.itemId??raw.id??(Number.isInteger(raw.index)?items[raw.index]?.id:'')); if(!allowed.has(id))throw new Error('Result item is not in shard '+shardId+': '+id); const item=index.get(id); if(!item)throw new Error('Unknown item: '+id); validated.push({raw,item});}
 let accepted=0; for(const {raw,item} of validated) if(writeResult(loc,item,{...raw,_defaultDurationMs:shard.item_ids.length?Number(durationMs)/shard.item_ids.length:0,usage:raw.usage??usage}))accepted++;
 const wasDone=shard.status==='done',missing=shard.item_ids.map(id=>index.get(String(id))).filter(it=>it&&!existsSync(resultPath(loc,it))); shard.status='done'; shard.finished_at=new Date().toISOString(); shard.lease_until=null; shard.worker=worker; shard.duration_ms=Math.max(0,Number(durationMs)||0); writeJsonAtomic(shardPath(loc,shardId),shard); let retries=[];
 if(missing.length&&!wasDone&&shard.attempt<=job.max_retries){retries=makeRetryShards(loc,job,missing,{attempt:shard.attempt,parent:shardId,split:missing.length>1});shard.retry_shards=retries.map(x=>x.shard_id);writeJsonAtomic(shardPath(loc,shardId),shard);} else if(missing.length&&!wasDone)for(const item of missing)writeResult(loc,item,{status:'failed',error:'Missing from shard response'});
 updateJobStatus(loc,job);job.shard_count=allShards(loc).length;saveJob(loc,job,'shard_submitted',{shard_id:shardId,accepted,missing:missing.length,retry_shards:retries.length});return {job_id:jobId,shard_id:shardId,accepted,missing:missing.length,shard_status:shard.status,job_status:job.status,done:job.done,total:job.total_items};
 });
}
export async function failShard(swarmId, jobId, { shardId, error, worker, retryable=true, splitOnRetry=true, env=process.env }={}) { const loc=location(swarmId,jobId,env); return withDirLock(loc.lockDir,async()=>{const job=readJobAt(loc),shard=readShard(loc,shardId); if(job.status==='cancelled'||shard.status!=='claimed'||(worker&&worker!==shard.worker)) return {job_id:jobId,shard_id:shardId,shard_status:shard.status,job_status:job.status,retries:0,failed:job.failed,accepted:false}; const items=readItems(loc),lookup=itemById(items); shard.error=String(error?.message||error||'Shard failed').slice(0,1000);shard.lease_until=null;shard.finished_at=new Date().toISOString();let retries=[];const pending=shard.item_ids.map(id=>lookup.get(String(id))).filter(it=>it&&!existsSync(resultPath(loc,it))); if(retryable&&shard.attempt<=job.max_retries){retries=makeRetryShards(loc,job,pending,{attempt:shard.attempt,parent:shardId,split:splitOnRetry&&pending.length>1});shard.status=retries.length?'retried':'failed';shard.retry_shards=retries.map(x=>x.shard_id);}else{shard.status='failed';for(const item of pending)writeResult(loc,item,{status:'failed',error:shard.error});} writeJsonAtomic(shardPath(loc,shardId),shard);updateJobStatus(loc,job);job.shard_count=allShards(loc).length;saveJob(loc,job,'shard_failed',{shard_id:shardId,retry_shards:retries.length,error:shard.error});return {job_id:jobId,shard_id:shardId,shard_status:shard.status,job_status:job.status,retries:retries.length,failed:job.failed,accepted:true};});}
export function readJobResults(swarmId, jobId, { offset = 0, limit = 20, status = 'all', maxChars = 10000, env = process.env } = {}) {
  const loc = location(swarmId, jobId, env), job = readJobAt(loc); offset = Math.max(0, Math.floor(offset)); limit = Math.max(0, Math.min(200, Math.floor(limit))); maxChars = Math.max(100, Math.floor(maxChars));
  const values = readdirSync(loc.resultsDir).filter(name => name.endsWith('.json')).map(name => readJsonSafe(path.join(loc.resultsDir, name))).filter(Boolean).sort((a, b) => a.index - b.index).filter(result => status === 'all' || result.status === status);
  const page = []; let chars = 0;
  for (const item of values.slice(offset, offset + limit)) { const size = Buffer.byteLength(JSON.stringify(item)); if (page.length && chars + size > maxChars) break; page.push(item); chars += size; }
  const next = offset + page.length;
  return { job_id: jobId, total: values.length, offset, limit, items: page, next_offset: next < values.length ? next : null };
}
export async function retryFailedItems(swarmId, jobId, { batchSize = 1, env = process.env } = {}) {
 const loc=location(swarmId,jobId,env); return withDirLock(loc.lockDir,async()=>{
  const job=readJobAt(loc), items=readItems(loc), shards=allShards(loc);
  const failed=new Set(readdirSync(loc.resultsDir).filter(n=>n.endsWith('.json')).map(n=>readJsonSafe(path.join(loc.resultsDir,n))).filter(r=>r?.status==='failed').map(r=>r.item_key));
  const covered=new Set(shards.filter(s=>['pending','claimed'].includes(s.status)).flatMap(s=>s.item_ids.map(String)));
  const requeue=items.filter(item=>failed.has(item.item_key)||(!existsSync(resultPath(loc,item))&&!covered.has(String(item.id))));
  if (!requeue.length) return {job_id:jobId,requeued_items:0,new_shards:0};
  for(const item of requeue){try{unlinkSync(resultPath(loc,item));}catch{}}
  for(const shard of shards)if(shard.status==='failed'){shard.status='retried';writeJsonAtomic(shardPath(loc,shard.shard_id),shard);}
  const created=makeRetryShards(loc,job,requeue,{batchSize:Math.max(1,batchSize),attempt:0});
  job.finished_at=null;job.shard_count=allShards(loc).length;updateJobStatus(loc,job);saveJob(loc,job,'items_requeued',{count:requeue.length,shard_count:created.length});
  return {job_id:jobId,requeued_items:requeue.length,new_shards:created.length};
 });
}export async function cancelJob(swarmId, jobId, { env = process.env } = {}) {
  const loc = location(swarmId, jobId, env);
  return withDirLock(loc.lockDir, async () => {
    const job = readJobAt(loc); for (const shard of allShards(loc)) if (shard.status === 'pending') { shard.status = 'cancelled'; shard.finished_at = new Date().toISOString(); writeJsonAtomic(shardPath(loc, shard.shard_id), shard); }
    job.status = 'cancelled'; job.finished_at = new Date().toISOString(); saveJob(loc, job, 'cancelled'); return { job_id: jobId, status: job.status };
  });
}
export function reduceJob(swarmId, jobId, { outFile = null, env = process.env } = {}) {
  const loc = location(swarmId, jobId, env), job = readJobAt(loc); const effectiveOut = outFile || job.out_file; const started = Date.parse(job.started_at || job.created_at);
  const allItems = readItems(loc), results = allItems.map(item => readJsonSafe(resultPath(loc, item)) || { item_id: item.id, item_key: item.item_key, index: item.index, status: 'failed', error: 'Missing result', duration_ms: 0, usage: null });
  const mergedPath = path.join(loc.dir, 'merged.jsonl'); const text = results.map(result => JSON.stringify(result)).join('\n') + (results.length ? '\n' : '');
  const atomicText = (target, data) => { mkdirSync(path.dirname(target), { recursive: true }); const tmp = target + "." + randomUUID() + ".tmp"; writeFileSync(tmp, data, { mode: 0o600 }); renameSync(tmp, target); }; atomicText(mergedPath, text); if (effectiveOut) atomicText(path.resolve(effectiveOut), text);
  const completed = results.filter(r => r.status === 'done'), durations = completed.map(r => Number(r.duration_ms) || 0).sort((a, b) => a - b);
  const percentile = p => durations.length ? durations[Math.min(durations.length - 1, Math.ceil(p * durations.length) - 1)] : 0;
  const sum = durations.reduce((a, b) => a + b, 0), wall = Math.max(0, (Date.parse(job.finished_at || new Date().toISOString()) || now()) - started);
  const usage = {}; for (const result of completed) for (const [key, value] of Object.entries(result.usage || {})) if (typeof value === 'number') usage[key] = (usage[key] || 0) + value;
  return { job_id: jobId, status: job.status, total: results.length, done: completed.length, failed: results.length - completed.length, wall_ms: wall, sum_item_ms: sum, p50_ms: percentile(.5), p95_ms: percentile(.95), items_per_sec: wall ? completed.length * 1000 / wall : 0, effective_parallelism: wall ? sum / wall : 0, total_usage: usage, merged_path: mergedPath, out_file: effectiveOut || null };
}

