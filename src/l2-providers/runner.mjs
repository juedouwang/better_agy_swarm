import { spawn } from 'node:child_process';
import { mkdirSync, readdirSync, unlinkSync, rmSync, renameSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { getSwarmDir, getDataRoot, isSafeMemberName } from '../l0-foundation/paths.mjs';
import { writeJsonAtomic, appendJsonl, readJsonSafe, readJsonl, clearStaleRecovery } from '../l0-foundation/fs-atomic.mjs';
import { prepareSpawn, terminateChild, terminatePid, withPrependedPath } from '../l0-foundation/process-exec.mjs';
import { redactSecrets, stripHostInternalEnv } from '../l0-foundation/redact.mjs';
import * as board from '../l1-board/board.mjs';
import { resolveAdapter } from './registry.mjs';

const workerFile = fileURLToPath(new URL('./runner-worker.mjs', import.meta.url));
const repoBin = fileURLToPath(new URL('../../bin/', import.meta.url));
const bswarmBin = path.join(repoBin, 'bswarm');

function locations(swarmId, memberName, env) {
  if (!isSafeMemberName(memberName)) throw new Error('Unsafe worker name');
  const dir = getSwarmDir(swarmId, env);
  return {
    dir,
    lock: path.join(dir, 'locks', `${memberName}.lock`),
    queue: path.join(dir, 'wakeups', memberName),
    log: path.join(dir, 'logs', `${memberName}.jsonl`),
    summary: path.join(dir, 'logs', `${memberName}.summary.json`),
    direct: path.join(dir, 'logs', `${memberName}.direct.jsonl`),
  };
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

// Publish an initialized directory atomically so contenders never see a missing owner.
async function withWorkerLock(lock, fn) {
  mkdirSync(path.dirname(lock), { recursive: true });
  const candidate = `${lock}.${randomUUID()}.tmp`;
  mkdirSync(candidate);
  writeJsonAtomic(path.join(candidate, 'owner.json'), { pid: process.pid });
  let acquired = false;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { renameSync(candidate, lock); acquired = true; break; }
      catch (error) { if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error; }
      const claim = `${lock}.recovery`;
      try { mkdirSync(claim); }
      catch (error) {
        if (error.code === 'EEXIST') {
          clearStaleRecovery(claim);
          return false;
        }
        throw error;
      }
      try {
        const owner = readJsonSafe(path.join(lock, 'owner.json'));
        if (alive(owner?.pid)) return false;
        // Tolerate legacy locks whose owner file was never published.
        if (!owner && Date.now() - statSync(lock).mtimeMs < 1000) return false;
        rmSync(lock, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      } finally { rmSync(claim, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); }
    }
    if (!acquired) return false;
    await fn();
    return true;
  } finally {
    rmSync(candidate, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    if (acquired) rmSync(lock, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

function queued(queue) {
  try {
    return readdirSync(queue).filter(file => file.endsWith('.json')).sort()
      .map(file => ({ file: path.join(queue, file), ...readJsonSafe(path.join(queue, file), {}) }));
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

function unread(swarmId, member, env) {
  return board.readMessages(swarmId, { sinceSeq: member.lastReadSeq || 0, memberName: member.name, env })
    .filter(message => message.sender !== member.name && (message.recipients?.includes(member.name) || message.channels?.length));
}

function external(member) {
  return member && member.name !== 'coordinator' && member.engine !== 'antigravity' && member.status !== 'killed';
}

export function buildTurnPrompt({ swarmId, member, unreadMessages = [], directMessage, isFirstTurn, bswarmBin: bin = 'bswarm' }) {
  const cli = process.platform === 'win32' ? `node "${bin}"` : bin;
  const intro = `You are ${member.name} in swarm ${swarmId}. Workspace: ${member.workspace}.\nUse ${cli} --swarm ${swarmId} --as ${member.name} post to report progress and a final [done] reply.\nFinish your work and exit cleanly when done — do NOT call bswarm wait (the runner automatically resumes your session on the next @mention).`;
  if (directMessage != null) return `${intro}\nPRIVATE direct follow-up. Reply privately through your final output. Do NOT post publicly to the board unless explicitly asked.\n${directMessage}`;
  return `${intro}\n${isFirstTurn ? `Your brief: ${member.brief}\n` : ''}Unread board messages:\n${unreadMessages.map(message => `#${message.seq} @${message.sender}: ${message.text}`).join('\n')}`;
}

export function triggerWorkerWakeup({ swarmId, memberName, env = process.env, detached = true, directMessage = null }) {
  const state = board.getSwarmState(swarmId, { env });
  if (state.closed || !external(state.members[memberName])) return { queued: false, spawned: false };
  if (directMessage !== null && typeof directMessage !== 'string') throw new Error('Direct message must be a string');
  const loc = locations(swarmId, memberName, env);
  writeJsonAtomic(path.join(loc.queue, `${process.hrtime.bigint().toString().padStart(24, '0')}-${randomUUID()}.json`), { directMessage, timestamp: new Date().toISOString() });
  const owner = readJsonSafe(path.join(loc.lock, 'owner.json'));
  if (alive(owner?.pid)) return { queued: true, spawned: false };
  const child = spawn(process.execPath, [workerFile, swarmId, memberName], {
    env,
    detached,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  if (detached) child.unref();
  return { queued: true, spawned: true, pid: child.pid };
}

export function wakeMentionedWorkers(swarmId, messages, env = process.env) {
  const state = board.getSwarmState(swarmId, { env });
  const names = new Set(messages.flatMap(message => message.recipients || []));
  for (const name of names) if (external(state.members[name])) triggerWorkerWakeup({ swarmId, memberName: name, env });
}

async function executeTurn({ command, adapter, childEnv, loc, state, patch, timeoutMs, signal }) {
  return new Promise(resolve => {
    let prepared;
    try {
      prepared = prepareSpawn(command.bin, command.args, childEnv);
    } catch (error) {
      state.error = error.message;
      return resolve({ code: 1, exitSignal: null });
    }
    const child = spawn(prepared.command, prepared.args, {
      cwd: command.cwd,
      env: childEnv,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...prepared.options,
    });
    let pending = Promise.resolve();
    let stderr = '';
    let escalation;
    let closeGrace;
    let settled = false;
    let aborted = false;

    function abort(reason) {
      aborted = true;
      state.error ||= reason;
      terminateChild(child, 'SIGTERM');
      escalation ||= setTimeout(() => terminateChild(child, 'SIGKILL'), 200);
    }

    const onAbort = () => abort('Worker stopped');
    signal.addEventListener('abort', onAbort, { once: true });
    const timeout = setTimeout(() => abort(`Turn timed out after ${timeoutMs}ms`), timeoutMs);
    const streams = [createInterface({ input: child.stdout }), createInterface({ input: child.stderr })];

    streams.forEach((stream, index) => stream.on('line', raw => {
      if (aborted) return;
      let event = null;
      if (index === 0) {
        try { event = adapter.parseStreamLine(raw, state); }
        catch { event = null; }
      } else {
        stderr = `${stderr}\n${raw}`.slice(-20000);
      }
      const cleanRaw = redactSecrets(raw);
      const cleanEvent = redactSecrets(event);
      try {
        appendJsonl(loc.log, { timestamp: new Date().toISOString(), stream: index ? 'stderr' : 'stdout', raw: cleanRaw, event: cleanEvent });
      } catch {}
      try {
        writeJsonAtomic(loc.summary, redactSecrets(state));
      } catch {}
      pending = pending.then(() => patch({
        sessionId: state.sessionId,
        lastActivity: state.lastActivity,
        lastStepCount: state.steps.length,
        lastUsage: state.usage || null,
      })).catch(() => {});
    }));

    function finish(code, exitSignal) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(escalation);
      clearTimeout(closeGrace);
      signal.removeEventListener('abort', onAbort);
      for (const stream of streams) stream.close();
      child.stdout?.destroy();
      child.stderr?.destroy();
      pending.then(() => {
        if ((code !== 0 || exitSignal) && !state.error) state.error = stderr.trim() || `Provider exited ${code ?? exitSignal}`;
        if (/permission|denied|approval required|not allowed/i.test(`${state.error || ''}\n${stderr}`)) {
          state.permissionDenied = true;
          state.error ||= stderr.trim();
        }
        resolve({ code, exitSignal });
      }).catch(error => {
        state.error ||= error.message;
        resolve({ code: 1, exitSignal });
      });
    }

    child.stdin.on('error', error => { if (error.code !== 'EPIPE') state.error = error.message; });
    child.on('error', error => {
      state.error = error.message;
      if (!child.pid) finish(1, null);
    });
    child.on('exit', (code, exitSignal) => {
      // Do not wedge indefinitely if a detached grandchild inherits stdio pipes.
      closeGrace ||= setTimeout(() => finish(code, exitSignal), 1500);
    });
    child.on('close', (code, exitSignal) => finish(code, exitSignal));
    // EOF is essential for Codex exec and for CLIs waiting for a complete stdin prompt.
    child.stdin.end(command.promptMode === 'stdin' ? command.prompt : undefined);
    if (signal.aborted) onAbort();
  });
}

export async function runWorkerLoop({ swarmId, memberName, env = process.env, turnTimeoutMs }) {
  const loc = locations(swarmId, memberName, env);
  const timeoutMs = Number(turnTimeoutMs ?? env.BSWARM_TURN_TIMEOUT_MS ?? 1800000);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid turn timeout');
  const controller = new AbortController();
  const stop = () => controller.abort();
  let acquired = false;
  let completed = 0;
  try {
    await withWorkerLock(loc.lock, async () => {
      acquired = true;
      process.on('SIGTERM', stop);
      process.on('SIGINT', stop);
      while (!controller.signal.aborted) {
        const swarm = board.getSwarmState(swarmId, { env });
        const member = swarm.members[memberName];
        if (swarm.closed || !external(member)) break;
        const requests = queued(loc.queue);
        const direct = requests.find(request => request.directMessage !== null && request.directMessage !== undefined);
        const messages = unread(swarmId, member, env);
        const consumed = direct ? [direct] : requests.filter(request => request.directMessage == null);
        if (!direct && !messages.length) {
          for (const request of consumed) try { unlinkSync(request.file); } catch {}
          break;
        }
        const patch = async values => {
          const current = board.getSwarmState(swarmId, { env });
          if (!current.closed && current.members[memberName]?.status !== 'killed') await board.updateMember(swarmId, { name: memberName, patch: values, env });
        };
        const state = { sessionId: member.sessionId || null, steps: [], lastActivity: null, finalText: '', usage: null, error: null, permissionDenied: false, turnFailed: false };
        await patch({ status: 'working', turnCount: (member.turnCount || 0) + 1, pid: process.pid, error: null });
        const beforeSeq = swarm.lastSeq;
        const beforePost = member.lastPostSeq || 0;
        const readSeq = messages.reduce((seq, message) => Math.max(seq, message.seq), member.lastReadSeq || 0);
        try {
          const adapter = resolveAdapter(member.engine, { repoRoot: swarm.repoRoot, env });
          const prompt = buildTurnPrompt({
            swarmId, member, unreadMessages: messages, directMessage: direct?.directMessage,
            isFirstTurn: !(member.turnCount > 0), bswarmBin,
          });
          const command = adapter.buildTurnCommand({
            prompt, cwd: member.workspace, sessionId: state.sessionId, model: member.model, profile: member.profile, reasoningEffort: member.reasoningEffort,
            extraArgs: member.extraArgs || [], bin: adapter.provider.bin, workerName: memberName, swarmId, bswarmBin,
          });
          const childEnv = {
            ...withPrependedPath(stripHostInternalEnv(env), repoBin),
            BSWARM_SWARM_ID: swarmId,
            BSWARM_AGENT: memberName,
            BSWARM_BIN: bswarmBin,
            BSWARM_DATA_DIR: getDataRoot(env),
            BSWARM_WORKER: '1',
          };
          await executeTurn({ command, adapter, childEnv, loc, state, patch, timeoutMs, signal: controller.signal });
        } catch (error) { state.error = error.message; }
        const failed = !!state.error || state.permissionDenied;
        const cleanError = state.error ? redactSecrets(String(state.error)) : null;
        const rawReply = failed ? `${state.permissionDenied ? 'Permission denied' : 'Worker error'}: ${cleanError || 'Provider permission request denied'}`
          : state.finalText || '[done] Turn completed without a text reply.';
        const reply = redactSecrets(rawReply);
        const current = board.getSwarmState(swarmId, { env });
        if (direct) {
          appendJsonl(loc.direct, {
            timestamp: new Date().toISOString(),
            request: redactSecrets(direct.directMessage),
            reply,
            sessionId: state.sessionId,
            error: cleanError,
          });
        } else if (!current.closed && current.members[memberName]?.status !== 'killed' && (current.members[memberName].lastPostSeq || 0) <= beforePost) {
          await board.postMessage(swarmId, { sender: memberName, text: reply, env });
        }
        state.exitStatus = failed ? 'error' : 'waiting';
        state.error = cleanError;
        writeJsonAtomic(loc.summary, redactSecrets(state));
        await patch({
          lastReadSeq: direct ? (member.lastReadSeq || 0) : readSeq,
          pid: null,
          status: state.exitStatus,
          sessionId: state.sessionId,
          lastActivity: state.lastActivity,
          lastStepCount: state.steps.length,
          lastUsage: state.usage || member.lastUsage || null,
          error: cleanError,
        });
        for (const request of consumed) try { unlinkSync(request.file); } catch {}
        if (!direct) wakeMentionedWorkers(swarmId, board.readMessages(swarmId, { sinceSeq: beforeSeq, all: true, env }).filter(message => message.sender === memberName), env);
        completed++;
      }
    });
  } finally {
    if (acquired) {
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
    }
  }
  // A request can arrive after the last queue read and before lock release.
  if (acquired && !controller.signal.aborted) {
    const swarm = board.getSwarmState(swarmId, { env });
    const member = swarm.members[memberName];
    if (!swarm.closed && external(member) && (queued(loc.queue).length || unread(swarmId, member, env).length)) {
      triggerWorkerWakeup({ swarmId, memberName, env });
    }
  }
  return { acquired, completed };
}

export async function stopWorkerProcess({ swarmId, memberName, env = process.env }) {
  const loc = locations(swarmId, memberName, env);
  const owner = readJsonSafe(path.join(loc.lock, 'owner.json'));
  const member = board.getSwarmState(swarmId, { env }).members[memberName];
  if (!member) throw new Error('Unknown member');
  const pid = owner?.pid || member.pid;
  if (alive(pid)) {
    terminatePid(pid, 'SIGTERM');
    for (let count = 0; count < 20 && alive(pid); count++) await delay(25);
    if (alive(pid)) terminatePid(pid, 'SIGKILL');
  }
  if (!alive(pid)) rmSync(loc.lock, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  if (!board.getSwarmState(swarmId, { env }).closed && member.status !== 'killed') await board.updateMember(swarmId, { name: memberName, patch: { pid: null }, env });
  return { stopped: true };
}

export function readWorkerLog(swarmId, memberName, { limit = 100, env = process.env } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid log limit');
  return limit ? readJsonl(locations(swarmId, memberName, env).log).slice(-limit) : [];
}

export function readWorkerSummary(swarmId, memberName, { env = process.env } = {}) {
  return readJsonSafe(locations(swarmId, memberName, env).summary);
}
