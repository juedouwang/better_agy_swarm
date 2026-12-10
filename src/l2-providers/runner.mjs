import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, rmSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { getSwarmDir, getDataRoot, getConcurrencyRoot, isSafeMemberName } from '../l0-foundation/paths.mjs';
import { writeJsonAtomic, appendJsonl, readJsonSafe, readJsonl, clearStaleRecovery } from '../l0-foundation/fs-atomic.mjs';
import { prepareSpawn, terminateChild, terminatePid, withPrependedPath } from '../l0-foundation/process-exec.mjs';
import { redactSecrets, stripHostInternalEnv } from '../l0-foundation/redact.mjs';
import { summarizeError } from '../l0-foundation/error-summary.mjs';
import { TERMINAL_TURN_STATES } from '../l0-foundation/board-routing.mjs';
import * as board from '../l1-board/board.mjs';
import { cleanupWorkspace, getWorkspaceChangeCount } from '../l1-board/worktree.mjs';
import { divisionSummary } from './divisions.mjs';
import { resolveAdapter } from './registry.mjs';
import { isNativeAntigravityMember } from './adapters/antigravity.mjs';

const workerFile = fileURLToPath(new URL('./runner-worker.mjs', import.meta.url));
const workerMcpFile = fileURLToPath(new URL('../l3-surfaces/worker-mcp.mjs', import.meta.url));
const repoBin = fileURLToPath(new URL('../../bin/', import.meta.url));
const bswarmBin = path.join(repoBin, 'bswarm');

function locations(swarmId, memberName, env) {
  if (!isSafeMemberName(memberName)) throw new Error('Unsafe worker name');
  const dir = getSwarmDir(swarmId, env);
  return {
    dir,
    lock: path.join(dir, 'locks', `${memberName}.lock`),
    mcpConfig: path.join(dir, 'locks', `${memberName}.mcp.json`),
    queue: path.join(dir, 'wakeups', memberName),
    log: path.join(dir, 'logs', `${memberName}.jsonl`),
    summary: path.join(dir, 'logs', `${memberName}.summary.json`),
    direct: path.join(dir, 'logs', `${memberName}.direct.jsonl`),
    listenerChat: path.join(dir, 'logs', 'listener.chat.jsonl'),
  };
}

function alive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (error) { return error.code !== 'ESRCH'; }
}

// Publish an initialized directory atomically so contenders never see a missing owner.
function tryAcquireDir(lockDir) {
  mkdirSync(path.dirname(lockDir), { recursive: true });
  const candidate = `${lockDir}.${randomUUID()}.tmp`;
  const token = randomUUID();
  mkdirSync(candidate);
  writeJsonAtomic(path.join(candidate, 'owner.json'), { pid: process.pid, token, acquiredAt: Date.now() });
  let acquired = false;
  try {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { renameSync(candidate, lockDir); acquired = true; break; }
      catch (error) { if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES'].includes(error.code)) throw error; }
      const claim = `${lockDir}.recovery`;
      try { mkdirSync(claim); }
      catch (error) {
        if (error.code === 'EEXIST') {
          clearStaleRecovery(claim);
          return null;
        }
        throw error;
      }
      try {
        const owner = readJsonSafe(path.join(lockDir, 'owner.json'));
        if (alive(owner?.pid)) return null;
        // Tolerate legacy locks whose owner file was never published.
        let recent = false;
        try { recent = !owner && Date.now() - statSync(lockDir).mtimeMs < 1000; } catch {}
        if (recent) return null;
        rmSync(lockDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
      } finally { rmSync(claim, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); }
    }
    return acquired ? token : null;
  } finally {
    if (!acquired) rmSync(candidate, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

function releaseDirIfOwned(lockDir, token) {
  if (!token) return;
  const current = readJsonSafe(path.join(lockDir, 'owner.json'));
  if (current?.token === token) {
    rmSync(lockDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
}

async function withWorkerLock(lock, fn) {
  const token = tryAcquireDir(lock);
  if (!token) return false;
  try {
    await fn();
    return true;
  } finally {
    releaseDirIfOwned(lock, token);
  }
}

export async function withConcurrencySlot(env, signal, fn) {
  const rawLimit = Number(env?.BSWARM_MAX_CONCURRENT_WORKERS ?? 6);
  const maxSlots = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 256) : 6;
  const root = getConcurrencyRoot(env);
  mkdirSync(root, { recursive: true });
  let slotDir = null;
  let slotToken = null;
  while (!slotDir) {
    if (signal?.aborted) {
      const error = new Error('Worker stopped');
      error.name = 'AbortError';
      throw error;
    }
    for (let i = 0; i < maxSlots; i++) {
      const candidate = path.join(root, `slot-${i}.lock`);
      const token = tryAcquireDir(candidate);
      if (token) {
        slotDir = candidate;
        slotToken = token;
        break;
      }
    }
    if (!slotDir) await delay(30 + Math.floor(Math.random() * 30));
  }
  try {
    return await fn();
  } finally {
    releaseDirIfOwned(slotDir, slotToken);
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
  if (member?.role === 'listener') {
    return board.readMessages(swarmId, { sinceSeq: member.lastReadSeq || 0, all: true, env })
      .filter(message => !message.control && message.sender !== member.name && String(message.text || '').trim());
  }
  return board.readMessages(swarmId, { sinceSeq: member.lastReadSeq || 0, memberName: member.name, env })
    .filter(message => message.sender !== member.name && (message.recipients?.includes(member.name) || message.channels?.length));
}

const TERMINAL_STATE_SET = new Set(TERMINAL_TURN_STATES);
const LISTENER_MOODS = new Set(['dispatch', 'progress', 'review', 'done', 'question', 'alert']);
const DEPT_LABEL = {
  coordinator: '👑 蜂王',
  idea: '💡 点子蜂',
  builder: '🔨 力工蜂',
  inspector: '⚖️ 督察蜂',
  listener: '🎧 监听蜂',
};

function listenerCleanFallback(rawText, max = 140) {
  const s = String(rawText || '')
    .replace(/^(@\S+\s+)+/g, '')
    .replace(/^\[(done|review|checkpoint|blocked|failed)\]\s*/i, '')
    .replace(/```[\s\S]*?```/g, '[代码片段]')
    .replace(/\s+/g, ' ')
    .trim();
  if (!s) return '（无文字补充）';
  return s.length <= max ? s : `${s.slice(0, Math.max(0, max - 1))}…`;
}

function inferListenerMood(msg) {
  const sig = msg?.taskState || (msg?.done ? 'review' : '');
  if (sig === 'done') return 'done';
  if (sig === 'review') return 'review';
  if (sig === 'blocked' || sig === 'failed') return 'alert';
  if ((msg?.sender || 'coordinator') === 'coordinator') return 'dispatch';
  if (String(msg?.text || '').includes('?') || String(msg?.text || '').includes('？')) return 'question';
  return 'progress';
}

export function buildListenerPrompt({ swarm, unreadMessages = [], existingChat = [] }) {
  const members = swarm?.members || {};
  const rosterDesc = Object.values(members)
    .filter(m => m && m.role !== 'listener' && m.status !== 'killed')
    .map(m => {
      const dept = m.name === 'coordinator' ? DEPT_LABEL.coordinator : (DEPT_LABEL[m.department] || '🐝 工蜂');
      return `- @${m.name}（${dept}，${m.engine || 'antigravity'}）`;
    })
    .join('\n');
  const recentLines = existingChat.slice(-3).map(it => `#${it.seq} @${it.speaker}: ${it.text}`).join('\n');
  const batch = unreadMessages.map(m => {
    const rec = Array.isArray(m.recipients) && m.recipients.length ? m.recipients.join(',') : 'all';
    const snippet = String(m.text || '').replace(/\r\n/g, '\n').slice(0, 1400);
    return `--- 消息 #${m.seq} ---\nsender: @${m.sender}\ntarget: ${rec}\ntime: ${m.timestamp || ''}\ntext:\n${snippet}`;
  }).join('\n\n');

  return [
    '你是 Better Swarm 的「监听蜂（同声传译监工员）」。你的唯一职责是：把下列内部消息板原始技术消息，翻译成人类监工一眼看懂、自然鲜活的中文「团队群聊对话」。',
    '严格约束：',
    '1. 严禁调用任何工具、严禁读取或修改文件、严禁执行命令。',
    '2. 忠于原文事实，绝不编造未提及的文件名、测试数字或报错原因；只把技术黑话/协议标签（[done]/[review]/[blocked]/[checkpoint]）和冗长参数翻译成口语化大白话（如谁给谁派活、改通了哪里、测试跑过多少、谁打回/卡住了）。',
    '3. 只输出一个合法的 JSON 数组（不要包裹 Markdown 之外的多余说明），数组中每条对应上面一条消息：',
    '[{"seq": 整数序号, "speaker": "发送者名", "to": "主要接收对象名或all", "mood": "dispatch|progress|review|done|question|alert", "text": "25~110字简洁人话群聊台词"}]',
    rosterDesc ? `当前成员花名册：\n${rosterDesc}` : '',
    recentLines ? `前情群聊摘要（保持口吻连贯）：\n${recentLines}` : '',
    `待翻译新消息（共 ${unreadMessages.length} 条）：\n${batch}`,
  ].filter(Boolean).join('\n\n');
}

export function parseListenerChatEntries(finalText, unreadMessages = [], swarmMembers = {}) {
  const raw = String(finalText || '').trim();
  let parsed = null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  const arrStart = candidate.indexOf('[');
  const arrEnd = candidate.lastIndexOf(']');
  if (arrStart >= 0 && arrEnd > arrStart) {
    try {
      const json = JSON.parse(candidate.slice(arrStart, arrEnd + 1));
      if (Array.isArray(json)) parsed = json;
    } catch {}
  }
  if (!parsed) {
    const lineItems = [];
    for (const line of candidate.split(/\r?\n/)) {
      const m = line.trim().match(/^(?:[-*]\s*)?#?(\d+)\s+(?:@?([a-zA-Z0-9_-]+)\s*[:：\-]\s*)?(.+)$/);
      if (m) lineItems.push({ seq: Number(m[1]), speaker: m[2] || undefined, text: m[3].trim() });
    }
    if (lineItems.length) parsed = lineItems;
  }

  const bySeq = new Map();
  if (Array.isArray(parsed)) {
    for (const item of parsed) {
      if (!item || typeof item !== 'object') continue;
      const s = Number(item.seq);
      if (Number.isInteger(s) && s > 0 && !bySeq.has(s)) bySeq.set(s, item);
    }
  }

  const nowIso = new Date().toISOString();
  return unreadMessages.map((msg, idx) => {
    const s = Number(msg.seq) || 0;
    const sender = String(msg.sender || msg.agent || 'coordinator');
    const member = swarmMembers?.[sender] || null;
    const matched = bySeq.get(s)
      || (Array.isArray(parsed) && parsed.length === unreadMessages.length ? parsed[idx] : null);
    const cleanText = typeof matched?.text === 'string' && matched.text.trim()
      ? matched.text.trim().slice(0, 320)
      : listenerCleanFallback(msg.text);
    const rawTo = typeof matched?.to === 'string' ? matched.to.trim().replace(/^@+/, '') : '';
    const defaultTo = Array.isArray(msg.recipients) && msg.recipients.length === 1 ? msg.recipients[0] : (msg.recipients?.length ? msg.recipients.join(',') : 'all');
    const mood = typeof matched?.mood === 'string' && LISTENER_MOODS.has(matched.mood.trim())
      ? matched.mood.trim()
      : inferListenerMood(msg);
    return {
      seq: s,
      speaker: sender,
      department: member?.department || (sender === 'coordinator' ? 'coordinator' : null),
      engine: member?.engine || (sender === 'coordinator' ? 'antigravity' : ''),
      to: rawTo || defaultTo || 'all',
      mood,
      text: cleanText,
      timestamp: msg.timestamp || nowIso,
      translatedAt: nowIso,
    };
  });
}

function external(member) {
  return Boolean(member && member.name !== 'coordinator' && member.status !== 'killed' && !isNativeAntigravityMember(member));
}

function isAutoWakeEligible(member) {
  return external(member) && member.taskState !== 'cancelled';
}

export function buildTurnPrompt({ swarmId, member, unreadMessages = [], directMessage, isFirstTurn, hasWorkerMcp = false }) {
  const capability = member.capability || 'workspace';
  const lines = [
    `You are ${member.name} in swarm ${swarmId}. Workspace: ${member.workspace} (capability: ${capability}).`,
  ];
  if (directMessage != null) {
    lines.push(
      'PRIVATE direct follow-up. Reply privately through your final output. Do NOT post publicly to the board unless explicitly asked.',
      'Do NOT run `bswarm` CLI commands in Bash/PowerShell.',
    );
    return `${lines.join('\n')}\n${directMessage}`;
  }
  lines.push(
    'Your final assistant reply is automatically published to the swarm board. Start your first line with `@coordinator [done]` (or `@peer [done]`), or use `[review]`/`[blocked]`/`[failed]` if blocked or failed. Do NOT run `bswarm` CLI commands in Bash/PowerShell.',
  );
  if (hasWorkerMcp) {
    lines.push(
      'For mid-turn `[checkpoint]` posts or reading earlier `#seq` posts, use your `bswarm` MCP tools (`read_board`, `post_message`, `swarm_status`). `post_message` also accepts optional `task_state` (`active|review|blocked|failed`) and `blocked_on`.',
    );
  }
  return `${lines.join('\n')}\n${isFirstTurn ? `Your brief: ${member.brief}\n` : ''}Unread board messages:\n${unreadMessages.map(message => `#${message.seq} @${message.sender}: ${message.text}`).join('\n')}`;
}

export function triggerWorkerWakeup({ swarmId, memberName, env = process.env, detached = true, directMessage = null }) {
  const state = board.getSwarmState(swarmId, { env });
  const target = state.members[memberName];
  if (state.closed || !external(target)) return { queued: false, spawned: false };
  if (directMessage === null && target?.taskState === 'cancelled') return { queued: false, spawned: false };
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
  const names = new Set(messages
    .filter(message => !(message.sender === 'coordinator' && message.done))
    .flatMap(message => {
      const updates = message.taskUpdates && typeof message.taskUpdates === 'object' ? message.taskUpdates : null;
      return (message.recipients || []).filter(name => {
        if (!updates || !Object.hasOwn(updates, name)) return true;
        const spec = updates[name];
        const nextState = typeof spec === 'string' ? spec : spec?.state;
        return !TERMINAL_STATE_SET.has(nextState);
      });
    }));
  for (const name of names) if (isAutoWakeEligible(state.members[name])) triggerWorkerWakeup({ swarmId, memberName: name, env });
}

async function executeTurn({ command, adapter, childEnv, loc, state, patch, timeoutMs, permissionAbortStreak = 3, signal }) {
  return new Promise(resolve => {
    let prepared;
    try {
      prepared = prepareSpawn(command.bin, command.args, childEnv);
    } catch (error) {
      state.error = error.message;
      return resolve({ code: 1, exitSignal: null, timedOut: false });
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
    let timedOut = false;
    let summaryTimer;
    let lastSummaryFlush = 0;
    let reportedSessionId = state.sessionId || null;

    function flushSummary() {
      clearTimeout(summaryTimer);
      summaryTimer = null;
      lastSummaryFlush = Date.now();
      try { writeJsonAtomic(loc.summary, redactSecrets(state)); } catch {}
      const update = {
        sessionId: state.sessionId,
        lastActivity: state.lastActivity,
        lastStepCount: state.steps.length,
        lastUsage: state.usage || null,
      };
      pending = pending.then(() => patch(update)).catch(() => {});
    }

    function scheduleSummary() {
      const firstSession = !reportedSessionId && state.sessionId;
      if (firstSession) reportedSessionId = state.sessionId;
      const remaining = 250 - (Date.now() - lastSummaryFlush);
      if (firstSession || remaining <= 0) flushSummary();
      else summaryTimer ||= setTimeout(flushSummary, remaining);
    }

    function abort(reason) {
      if (aborted) return;
      aborted = true;
      state.error ||= reason;
      terminateChild(child, 'SIGTERM');
      escalation ||= setTimeout(() => terminateChild(child, 'SIGKILL'), 200);
    }

    const onAbort = () => abort('Worker stopped');
    signal.addEventListener('abort', onAbort, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      abort(`Turn timed out after ${timeoutMs}ms`);
    }, timeoutMs);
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
      scheduleSummary();
      if (index === 0 && (state.permissionDenialStreak || 0) >= permissionAbortStreak) {
        state.abortedLoop = true;
        state.permissionDenied = true;
        abort(`Aborted after ${state.permissionDenialStreak} consecutive permission denials`);
      }
    }));

    function finish(code, exitSignal) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      clearTimeout(escalation);
      clearTimeout(closeGrace);
      clearTimeout(summaryTimer);
      summaryTimer = null;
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
        resolve({ code, exitSignal, timedOut });
      }).catch(error => {
        state.error ||= error.message;
        resolve({ code: 1, exitSignal, timedOut });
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

function hasStructuredDenials(denials) {
  return Array.isArray(denials) && denials.some(item => item && typeof item === 'object'
    && (typeof item.tool_name === 'string' || typeof item.tool === 'string' || typeof item.tool_use_id === 'string'));
}

function shouldAutoPost({ turnPosts, failed, finalText, reply }) {
  const hasFinalText = Boolean(String(finalText || '').trim());
  if (failed) return !turnPosts.some(post => post.taskState === 'failed' && post.text.trim() === reply.trim());
  if (!turnPosts.length) return hasFinalText;
  const hasTerminalPost = turnPosts.some(post => post.done || TERMINAL_STATE_SET.has(post.taskState));
  if (hasTerminalPost) return false;
  if (!hasFinalText) return false;
  return !turnPosts.some(post => post.text.trim() === reply.trim());
}

export async function runWorkerLoop({ swarmId, memberName, env = process.env, turnTimeoutMs }) {
  const loc = locations(swarmId, memberName, env);
  const timeoutMs = Number(turnTimeoutMs ?? env.BSWARM_TURN_TIMEOUT_MS ?? 1800000);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid turn timeout');
  const rawStreak = Number(env.BSWARM_PERMISSION_ABORT_STREAK ?? 3);
  const permissionAbortStreak = Number.isInteger(rawStreak) && rawStreak > 0 ? rawStreak : 3;
  const controller = new AbortController();
  const stop = () => controller.abort();
  let acquired = false;
  let completed = 0;
  let superseded = false;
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
        if (!direct && member.taskState === 'cancelled') {
          for (const request of consumed) try { unlinkSync(request.file); } catch {}
          if (member.status === 'working' || member.pid != null || member.activeTurnId) {
            await board.updateMember(swarmId, {
              name: memberName,
              patch: { status: 'waiting', pid: null, activeTurnId: null },
              env,
            }).catch(() => {});
          }
          break;
        }
        if (!direct && !messages.length) {
          for (const request of consumed) try { unlinkSync(request.file); } catch {}
          break;
        }
        const isListener = member.role === 'listener';
        const turnId = randomUUID();
        const patch = async (values, extra = {}) => {
          const current = board.getSwarmState(swarmId, { env });
          if (!current.closed && current.members[memberName]?.status !== 'killed') {
            await board.updateMember(swarmId, { name: memberName, patch: values, ...extra, env });
          }
        };
        const state = {
          sessionId: member.sessionId || null,
          steps: [],
          lastActivity: null,
          finalText: '',
          usage: null,
          error: null,
          rawError: null,
          stopReason: null,
          errorSummary: null,
          permissionDenied: false,
          permissionDenialStreak: 0,
          permissionDenialCount: 0,
          permissionDenials: [],
          abortedLoop: false,
          turnFailed: false,
        };
        await patch({
          status: 'working',
          turnCount: (member.turnCount || 0) + 1,
          pid: process.pid,
          error: null,
          stopReason: null,
          errorSummary: null,
          activeTurnId: turnId,
          ...(!direct && !isListener ? { taskState: 'active', blockedOn: null } : {}),
        }, { eventReason: 'turn_start', eventActor: 'runner' });
        const checkedStart = board.getSwarmState(swarmId, { env }).members[memberName];
        if (!direct && checkedStart?.taskState === 'cancelled') {
          for (const request of consumed) try { unlinkSync(request.file); } catch {}
          break;
        }
        const beforeSeq = swarm.lastSeq;
        const readSeq = messages.reduce((seq, message) => Math.max(seq, message.seq), member.lastReadSeq || 0);
        let turnResult = { code: 0, exitSignal: null, timedOut: false };
        let mcpConfigPath = null;
        try {
          await withConcurrencySlot(env, controller.signal, async () => {
            const adapter = resolveAdapter(member.engine, { repoRoot: swarm.repoRoot, env });
            const adapterKind = adapter.provider.adapter || member.engine;
            const dataRoot = getDataRoot(env);
            const workerMcpArgs = [workerMcpFile, '--data-dir', dataRoot, '--swarm', swarmId, '--as', memberName];
            const hasWorkerMcp = !isListener && (adapterKind === 'claude' || adapterKind === 'codex');
            let workerMcp = null;
            if (!isListener && adapterKind === 'claude') {
              mcpConfigPath = loc.mcpConfig;
              writeJsonAtomic(mcpConfigPath, {
                mcpServers: {
                  bswarm: {
                    command: process.execPath,
                    args: workerMcpArgs,
                    env: { BSWARM_TURN_ID: turnId },
                  },
                },
              });
            } else if (!isListener && adapterKind === 'codex') {
              workerMcp = { command: process.execPath, args: [...workerMcpArgs, '--turn-id', turnId] };
            }
            const existingListenerChat = isListener && !direct ? readJsonl(loc.listenerChat).slice(-3) : [];
            const prompt = direct?.directMessage != null
              ? buildTurnPrompt({
                  swarmId,
                  member,
                  unreadMessages: messages,
                  directMessage: direct.directMessage,
                  isFirstTurn: !(member.turnCount > 0),
                  hasWorkerMcp,
                })
              : isListener
                ? buildListenerPrompt({
                    swarm,
                    unreadMessages: messages,
                    existingChat: existingListenerChat,
                  })
                : buildTurnPrompt({
                    swarmId,
                    member,
                    unreadMessages: messages,
                    isFirstTurn: !(member.turnCount > 0),
                    hasWorkerMcp,
                  });
            const listenerEffort = isListener && member.engine === 'antigravity' && !member.reasoningEffort && (member.model === 'flash_lite' || member.model === 'flash')
              ? 'low'
              : member.reasoningEffort;
            const baseExtraArgs = member.extraArgs || [];
            const extraArgs = isListener && member.engine === 'antigravity' && !baseExtraArgs.includes('--disable-slash-commands')
              ? [...baseExtraArgs, '--disable-slash-commands']
              : baseExtraArgs;
            const command = adapter.buildTurnCommand({
              prompt,
              cwd: member.workspace,
              sessionId: state.sessionId,
              model: member.model,
              profile: member.profile,
              reasoningEffort: listenerEffort,
              capability: isListener ? 'readonly' : (member.capability || 'workspace'),
              mcpConfigPath,
              workerMcp,
              extraArgs,
              bin: adapter.provider.bin,
              workerName: memberName,
              swarmId,
              bswarmBin,
            });
            const childEnv = {
              ...withPrependedPath(stripHostInternalEnv(env), repoBin),
              BSWARM_SWARM_ID: swarmId,
              BSWARM_AGENT: memberName,
              BSWARM_BIN: bswarmBin,
              BSWARM_DATA_DIR: dataRoot,
              BSWARM_WORKER: '1',
              BSWARM_TURN_ID: turnId,
            };
            turnResult = await executeTurn({
              command,
              adapter,
              childEnv,
              loc,
              state,
              patch: values => patch(values, { expectedTurnId: turnId }),
              timeoutMs,
              permissionAbortStreak,
              signal: controller.signal,
            });
          });
        } catch (error) {
          state.error = error.message;
          turnResult = { code: 1, exitSignal: null, timedOut: false };
        } finally {
          if (mcpConfigPath) try { unlinkSync(mcpConfigPath); } catch {}
        }

        const turnPosts = board.readMessages(swarmId, { sinceSeq: beforeSeq, all: true, env })
          .filter(message => message.sender === memberName && (!message.turnId || message.turnId === turnId));
        const hasFinalText = Boolean(String(state.finalText || '').trim());

        let failed = !!state.error
          || state.permissionDenied
          || state.abortedLoop
          || state.turnFailed
          || (typeof turnResult.code === 'number' && turnResult.code !== 0)
          || Boolean(turnResult.exitSignal)
          || Boolean(turnResult.timedOut);

        const emptyReply = !failed && ((!direct && !hasFinalText && !turnPosts.length) || (direct && !hasFinalText));
        if (emptyReply) failed = true;

        let stopReason = 'completed';
        let errorSummary = null;
        let rawDetail = null;
        if (failed) {
          rawDetail = hasStructuredDenials(state.permissionDenials)
            ? state.permissionDenials
            : (state.error || (state.abortedLoop ? `Aborted after ${state.permissionDenialStreak || permissionAbortStreak} consecutive permission denials` : null));
          const summarized = summarizeError(rawDetail, {
            permissionDenied: state.permissionDenied,
            code: turnResult.code,
            exitSignal: turnResult.exitSignal,
            timedOut: turnResult.timedOut,
            abortedLoop: state.abortedLoop,
            emptyReply,
          });
          stopReason = summarized.stopReason;
          errorSummary = summarized.errorSummary;
        }

        const failurePrefix = stopReason === 'permission_blocked' || stopReason === 'aborted_loop'
          ? 'Permission blocked'
          : stopReason === 'quota_exhausted'
            ? 'Quota exhausted'
            : 'Worker error';
        const rawReply = failed
          ? `${failurePrefix}: ${errorSummary || 'Provider turn failed'}`
          : String(state.finalText || '').trim();
        const reply = redactSecrets(rawReply);

        const current = board.getSwarmState(swarmId, { env });
        const currentMember = current.members[memberName];
        const stillThisTurn = !current.closed
          && currentMember?.status !== 'killed'
          && currentMember?.activeTurnId === turnId;
        if (direct) {
          appendJsonl(loc.direct, {
            timestamp: new Date().toISOString(),
            request: redactSecrets(direct.directMessage),
            reply,
            sessionId: state.sessionId,
            stopReason,
            error: errorSummary,
          });
        } else if (isListener) {
          if (stillThisTurn && !failed && hasFinalText) {
            const existing = readJsonl(loc.listenerChat);
            const seenKeys = new Set(existing.map(item => `${item.seq}:${item.speaker}`));
            const entries = parseListenerChatEntries(state.finalText, messages, current.members);
            for (const entry of entries) {
              const key = `${entry.seq}:${entry.speaker}`;
              if (seenKeys.has(key)) continue;
              seenKeys.add(key);
              appendJsonl(loc.listenerChat, redactSecrets(entry));
            }
          }
        } else if (stillThisTurn
          && currentMember?.taskState !== 'cancelled'
          && shouldAutoPost({ turnPosts, failed, finalText: state.finalText, reply })) {
          try {
            await board.postMessage(swarmId, {
              sender: memberName,
              text: reply,
              turnId,
              ...(failed ? { taskState: 'failed' } : {}),
              env,
            });
          } catch (error) {
            if (!/Stale turnId/.test(error?.message || '')) throw error;
          }
        }

        state.exitStatus = failed ? 'error' : 'waiting';
        state.stopReason = stopReason;
        state.errorSummary = errorSummary;
        state.rawError = rawDetail != null
          ? redactSecrets(typeof rawDetail === 'string' ? rawDetail : JSON.stringify(rawDetail))
          : null;
        state.error = errorSummary;
        writeJsonAtomic(loc.summary, redactSecrets(state));
        await patch({
          lastReadSeq: direct ? (member.lastReadSeq || 0) : (isListener && failed ? (member.lastReadSeq || 0) : readSeq),
          pid: null,
          status: state.exitStatus,
          sessionId: state.sessionId,
          lastActivity: state.lastActivity,
          lastStepCount: state.steps.length,
          lastUsage: state.usage || member.lastUsage || null,
          stopReason: state.stopReason,
          errorSummary: state.errorSummary,
          error: state.errorSummary,
          activeTurnId: null,
          lastCompletedTurnId: turnId,
          ...(!direct && !isListener && failed ? { taskState: 'failed', taskNote: errorSummary, blockedOn: null } : {}),
        }, {
          expectedTurnId: turnId,
          ...(!direct && !isListener && failed ? { eventReason: 'turn_failed', eventActor: 'runner' } : {}),
        });
        for (const request of consumed) try { unlinkSync(request.file); } catch {}
        if (!direct && !isListener) wakeMentionedWorkers(swarmId, board.readMessages(swarmId, { sinceSeq: beforeSeq, all: true, env }).filter(message => message.sender === memberName && (!message.turnId || message.turnId === turnId)), env);
        completed++;
        if (!stillThisTurn || (isListener && failed)) {
          if (!stillThisTurn) {
            const latest = board.getSwarmState(swarmId, { env }).members[memberName];
            if (latest && latest.status !== 'killed' && latest.pid === process.pid) {
              await board.updateMember(swarmId, {
                name: memberName,
                patch: {
                  pid: null,
                  ...(latest.taskState === 'cancelled' && latest.status === 'working' ? { status: 'waiting' } : {}),
                },
                env,
              }).catch(() => {});
            }
            superseded = Boolean(currentMember?.activeTurnId && currentMember.activeTurnId !== turnId);
          } else {
            superseded = true;
          }
          break;
        }
      }
    });
  } finally {
    if (acquired) {
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
    }
  }
  // A request can arrive after the last queue read and before lock release.
  if (acquired && !controller.signal.aborted && !superseded) {
    const swarm = board.getSwarmState(swarmId, { env });
    const member = swarm.members[memberName];
    if (!swarm.closed && external(member) && !member.activeTurnId) {
      const pendingDirect = queued(loc.queue).some(request => request.directMessage != null);
      if (pendingDirect || (isAutoWakeEligible(member) && (queued(loc.queue).length || unread(swarmId, member, env).length))) {
        triggerWorkerWakeup({ swarmId, memberName, env });
      }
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
  if (pid && pid !== process.pid && alive(pid)) {
    terminatePid(pid, 'SIGTERM');
    for (let count = 0; count < 20 && alive(pid); count++) await delay(25);
    if (alive(pid)) terminatePid(pid, 'SIGKILL');
  }
  if (!alive(pid)) {
    const currentOwner = readJsonSafe(path.join(loc.lock, 'owner.json'));
    const sameToken = owner?.token && currentOwner?.token === owner.token;
    const staleSamePid = !owner?.token && currentOwner?.pid === owner?.pid && !alive(currentOwner?.pid);
    if (sameToken || staleSamePid || (!currentOwner && owner)) {
      rmSync(loc.lock, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  }
  if (!board.getSwarmState(swarmId, { env }).closed && member.status !== 'killed') {
    await board.updateMember(swarmId, { name: memberName, patch: { pid: null, activeTurnId: null }, env });
  }
  return { stopped: true };
}

export function readWorkerLog(swarmId, memberName, { limit = 100, env = process.env } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid log limit');
  return limit ? readJsonl(locations(swarmId, memberName, env).log).slice(-limit) : [];
}

export function readWorkerSummary(swarmId, memberName, { env = process.env } = {}) {
  return readJsonSafe(locations(swarmId, memberName, env).summary);
}

export function isWorkerProcessAlive(swarmId, memberName, member = null, { env = process.env, graceMs = 15000 } = {}) {
  const loc = locations(swarmId, memberName, env);
  const owner = readJsonSafe(path.join(loc.lock, 'owner.json'));
  if (alive(owner?.pid)) {
    return { alive: true, hasLock: true, hasPendingWakeup: false, pid: owner.pid };
  }
  const memberPid = Number.isInteger(member?.pid) ? member.pid : null;
  if (alive(memberPid)) {
    return { alive: true, hasLock: Boolean(owner), hasPendingWakeup: false, pid: memberPid };
  }
  let hasPendingWakeup = false;
  try {
    const now = Date.now();
    for (const file of readdirSync(loc.queue)) {
      if (!file.endsWith('.json')) continue;
      try {
        const st = statSync(path.join(loc.queue, file));
        if (now - st.mtimeMs < graceMs) { hasPendingWakeup = true; break; }
      } catch {}
    }
  } catch {}
  return { alive: false, hasLock: Boolean(owner), hasPendingWakeup, pid: owner?.pid ?? memberPid };
}

export function readListenerChat(swarmId, { limit = 200, env = process.env } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid chat limit');
  return limit ? readJsonl(locations(swarmId, 'listener', env).listenerChat).slice(-limit) : [];
}

export async function ensureListenerForSwarm(swarmId, { env = process.env, triggerIfUnread = false, providers } = {}) {
  const swarm = board.getSwarmState(swarmId, { env });
  const listenerDiv = divisionSummary({ repoRoot: swarm.repoRoot, env, providers }).find(d => d.id === 'listener');
  const existing = swarm.members?.listener || null;
  if (!listenerDiv || listenerDiv.effectiveMode !== 'assigned' || !listenerDiv.resolved) {
    return null;
  }
  if (swarm.closed) return existing;
  const res = listenerDiv.resolved;
  if (!existing) {
    await board.addMember(swarmId, {
      name: 'listener',
      role: 'listener',
      department: 'listener',
      engine: res.engine,
      variant: res.variant,
      variantAccent: res.accent,
      model: res.model,
      profile: res.profile,
      reasoningEffort: res.reasoningEffort,
      capability: 'readonly',
      workspace: swarm.repoRoot,
      mode: 'inherit',
      brief: '驻场旁听全局消息板，实时同声传译为人类可读的监工群聊。',
      silentBrief: true,
      env,
    });
  } else if (existing.status === 'killed' || existing.engine !== res.engine || existing.variant !== res.variant || (existing.model || null) !== (res.model || null)) {
    if (existing.status !== 'killed') await stopWorkerProcess({ swarmId, memberName: 'listener', env }).catch(() => {});
    await board.updateMember(swarmId, {
      name: 'listener',
      patch: {
        role: 'listener',
        department: 'listener',
        engine: res.engine,
        variant: res.variant || null,
        variantAccent: res.accent || null,
        model: res.model || null,
        profile: res.profile || null,
        reasoningEffort: res.reasoningEffort || null,
        capability: 'readonly',
        sessionId: existing.engine === res.engine ? (existing.sessionId || null) : null,
        status: 'waiting',
        error: null,
        stopReason: null,
        errorSummary: null,
        activeTurnId: null,
      },
      eventReason: existing.status === 'killed' ? 'revive_listener' : 'switch',
      eventActor: 'coordinator',
      env,
    });
  }
  if (triggerIfUnread) await maybeWakeListener(swarmId, env);
  return board.getSwarmState(swarmId, { env }).members?.listener || null;
}

export async function maybeWakeListener(swarmId, env = process.env) {
  let state;
  try { state = board.getSwarmState(swarmId, { env }); } catch { return { queued: false }; }
  if (state.closed) return { queued: false };
  const listener = state.members?.listener;
  if (!listener) {
    const listenerDiv = divisionSummary({ repoRoot: state.repoRoot, env }).find(d => d.id === 'listener');
    if (listenerDiv?.effectiveMode === 'assigned') {
      await ensureListenerForSwarm(swarmId, { env, triggerIfUnread: true }).catch(() => {});
      return { queued: true, attaching: true };
    }
    return { queued: false };
  }
  if (listener.status === 'killed') return { queued: false };
  const msgs = unread(swarmId, listener, env);
  if (!msgs.length) return { queued: false };
  return triggerWorkerWakeup({ swarmId, memberName: 'listener', env });
}

export async function translateSwarmNow(swarmId, { env = process.env, forceRebuild = false } = {}) {
  const swarm = board.getSwarmState(swarmId, { env });
  const listenerDiv = divisionSummary({ repoRoot: swarm.repoRoot, env }).find(d => d.id === 'listener');
  const member = swarm.members?.listener || null;
  const spec = (listenerDiv?.effectiveMode === 'assigned' && listenerDiv.resolved)
    ? listenerDiv.resolved
    : (member && member.status !== 'killed'
        ? {
            engine: member.engine,
            variant: member.variant,
            model: member.model,
            profile: member.profile,
            reasoningEffort: member.reasoningEffort,
            enabled: true,
          }
        : null);
  if (!spec || !spec.engine || spec.enabled === false) {
    throw new Error('请先在「分工」页为监听蜂指派一个可用模型品系。');
  }

  const loc = locations(swarmId, 'listener', env);
  const allMsgs = board.readMessages(swarmId, { all: true, env })
    .filter(m => !m.control && m.sender !== 'listener' && String(m.text || '').trim());
  if (!allMsgs.length) return { translated: 0, total: 0, mode: swarm.closed ? 'sync' : 'async' };

  if (!swarm.closed) {
    await ensureListenerForSwarm(swarmId, { env });
    if (forceRebuild) {
      writeFileSync(loc.listenerChat, '', 'utf8');
      await board.updateMember(swarmId, { name: 'listener', patch: { lastReadSeq: 0 }, env });
    }
    const wake = triggerWorkerWakeup({ swarmId, memberName: 'listener', env });
    return { ...wake, mode: 'async' };
  }

  const existing = forceRebuild ? [] : readJsonl(loc.listenerChat);
  const seenKeys = new Set(existing.map(item => `${item.seq}:${item.speaker}`));
  const pending = forceRebuild
    ? allMsgs
    : allMsgs.filter(m => !seenKeys.has(`${Number(m.seq)}:${String(m.sender || 'coordinator')}`));
  if (!pending.length) {
    return { translated: 0, total: existing.length, mode: 'sync', alreadyUpToDate: true };
  }

  const adapter = resolveAdapter(spec.engine, { repoRoot: swarm.repoRoot, env });
  const controller = new AbortController();
  const timeoutMs = Number(env.BSWARM_LISTENER_TIMEOUT_MS ?? 60000);
  const chunkSize = 25;
  let added = 0;
  let recent = [...existing];
  await withWorkerLock(loc.lock, async () => {
    await withConcurrencySlot(env, controller.signal, async () => {
      for (let i = 0; i < pending.length; i += chunkSize) {
        const chunk = pending.slice(i, i + chunkSize);
        const turnState = {
          sessionId: null,
          steps: [],
          lastActivity: null,
          finalText: '',
          usage: null,
          error: null,
          rawError: null,
          stopReason: null,
          errorSummary: null,
          permissionDenied: false,
          permissionDenialStreak: 0,
          permissionDenialCount: 0,
          permissionDenials: [],
          abortedLoop: false,
          turnFailed: false,
        };
        const prompt = buildListenerPrompt({ swarm, unreadMessages: chunk, existingChat: recent.slice(-3) });
        const effort = spec.engine === 'antigravity' && !spec.reasoningEffort && (spec.model === 'flash_lite' || spec.model === 'flash')
          ? 'low'
          : spec.reasoningEffort;
        const command = adapter.buildTurnCommand({
          prompt,
          cwd: swarm.repoRoot,
          sessionId: null,
          model: spec.model,
          profile: spec.profile,
          reasoningEffort: effort,
          capability: 'readonly',
          extraArgs: spec.engine === 'antigravity' ? ['--disable-slash-commands'] : [],
          bin: adapter.provider.bin,
          workerName: 'listener',
          swarmId,
          bswarmBin,
        });
        const childEnv = {
          ...withPrependedPath(stripHostInternalEnv(env), repoBin),
          BSWARM_SWARM_ID: swarmId,
          BSWARM_AGENT: 'listener',
          BSWARM_DATA_DIR: getDataRoot(env),
          BSWARM_WORKER: '1',
        };
        const res = await executeTurn({
          command,
          adapter,
          childEnv,
          loc,
          state: turnState,
          patch: async () => {},
          timeoutMs,
          signal: controller.signal,
        });
        if (res.timedOut || turnState.turnFailed || (typeof res.code === 'number' && res.code !== 0) || !String(turnState.finalText || '').trim()) {
          throw new Error(turnState.error || `监听蜂翻译失败 (${res.code ?? 'timeout'})`);
        }
        const entries = parseListenerChatEntries(turnState.finalText, chunk, swarm.members);
        if (forceRebuild && i === 0) writeFileSync(loc.listenerChat, '', 'utf8');
        for (const entry of entries) {
          const clean = redactSecrets(entry);
          const key = `${clean.seq}:${clean.speaker}`;
          if (!forceRebuild && seenKeys.has(key)) continue;
          seenKeys.add(key);
          appendJsonl(loc.listenerChat, clean);
          recent.push(clean);
          added++;
        }
      }
    });
  });
  return { translated: added, total: recent.length, mode: 'sync' };
}

export function pruneClosedSwarmLogs(swarmId, { env = process.env, maxLogBytes = 256 * 1024, keepTailLines = 200 } = {}) {
  const dir = getSwarmDir(swarmId, env);
  const logsDir = path.join(dir, 'logs');
  const pruned = [];
  try {
    for (const entry of readdirSync(logsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl') || entry.name.endsWith('.direct.jsonl') || entry.name.endsWith('.chat.jsonl')) continue;
      const full = path.join(logsDir, entry.name);
      try {
        const st = statSync(full);
        if (st.size <= maxLogBytes) continue;
        const raw = readFileSync(full, 'utf8');
        const lines = raw.split('\n').filter(Boolean);
        const tail = lines.slice(-keepTailLines).join('\n');
        writeFileSync(full, tail ? `${tail}\n` : '', 'utf8');
        pruned.push(entry.name);
      } catch {}
    }
  } catch {}
  for (const sub of ['locks', 'wakeups']) {
    const subDir = path.join(dir, sub);
    if (existsSync(subDir)) {
      try { rmSync(subDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); } catch {}
    }
  }
  return pruned;
}

export async function closeSwarmAndCleanup(swarmId, { env = process.env } = {}) {
  const closed = await board.closeSwarm(swarmId, { env });
  const cleanedWorktrees = [];
  const preservedWorktrees = [];
  for (const member of Object.values(closed.members || {})) {
    if (member.name === 'coordinator') continue;
    await stopWorkerProcess({ swarmId, memberName: member.name, env }).catch(() => {});
    if (!member.managed || !member.workspace || !existsSync(member.workspace)) continue;
    let changes = null;
    try { changes = getWorkspaceChangeCount(member.workspace, { baseRef: member.baseCommit || 'HEAD' }); } catch {}
    if (changes === 0) {
      try {
        if (cleanupWorkspace({ ...member, repoRoot: closed.repoRoot, env })) cleanedWorktrees.push(member.name);
      } catch {
        preservedWorktrees.push(member.name);
      }
    } else {
      preservedWorktrees.push(member.name);
    }
  }
  const prunedLogs = pruneClosedSwarmLogs(swarmId, { env });
  return { ...closed, cleanup: { cleanedWorktrees, preservedWorktrees, prunedLogs } };
}
