import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, unlinkSync, rmSync, renameSync, statSync, watch, writeFileSync } from 'node:fs';
import { randomUUID, createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { getSwarmDir, getDataRoot, getConcurrencyRoot, isSafeMemberName } from '../l0-foundation/paths.mjs';
import { writeJsonAtomic, appendJsonl, readJsonSafe, readJsonl, clearStaleRecovery } from '../l0-foundation/fs-atomic.mjs';
import { prepareSpawn, resolveNodeExecutable, terminateChild, terminatePid, withPrependedPath } from '../l0-foundation/process-exec.mjs';
import { redactSecrets, stripHostInternalEnv } from '../l0-foundation/redact.mjs';
import { summarizeError } from '../l0-foundation/error-summary.mjs';
import { TERMINAL_TURN_STATES, isCheckpoint, isDone } from '../l0-foundation/board-routing.mjs';
import { stopAllBatchSchedulers } from './batch-runner.mjs';
import * as board from '../l1-board/board.mjs';
import { cleanupWorkspace, isWorkspaceCleanForClose, quarantineWorkspaceMarker } from '../l1-board/worktree.mjs';
import { BUILTIN_TRANSLATOR, readTranslatorConfig } from './divisions.mjs';
import { resolveAdapter, supportsNativeFork, buildForkIdentityHeader } from './registry.mjs';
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

function translatorLocations(swarmId, env) {
  const dir = getSwarmDir(swarmId, env);
  return {
    dir,
    lock: path.join(dir, 'locks', 'translator.lock'),
    state: path.join(dir, 'logs', 'translator.state.json'),
    log: path.join(dir, 'logs', 'translator.jsonl'),
    summary: path.join(dir, 'logs', 'translator.summary.json'),
    chat: path.join(dir, 'logs', 'listener.chat.jsonl'),
  };
}

export function probePid(pid, { killFn = process.kill } = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return 'exited';
  try { killFn(pid, 0); return 'live'; }
  catch (error) { return error?.code === 'ESRCH' ? 'exited' : 'unverifiable'; }
}

function alive(pid) { return probePid(pid) !== 'exited'; }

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
      catch (error) { if (!['EEXIST', 'ENOTEMPTY', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error; }
      const claim = `${lockDir}.recovery`;
      try { mkdirSync(claim); }
      catch (error) {
        if (error.code === 'EEXIST') {
          if (clearStaleRecovery(claim)) continue;
          return null;
        }
        if (['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) return null;
        throw error;
      }
      try {
        const owner = readJsonSafe(path.join(lockDir, 'owner.json'));
        if (alive(owner?.pid)) return null;
        // Tolerate legacy locks whose owner file was never published.
        let recent = false;
        try { recent = !owner && Date.now() - statSync(lockDir).mtimeMs < 1000; } catch {}
        if (recent) return null;
        try { rmSync(lockDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 20 }); }
        catch (error) { if (['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY'].includes(error.code)) return null; throw error; }
      } finally {
        try { rmSync(claim, { recursive: true, force: true, maxRetries: 6, retryDelay: 20 }); } catch {}
      }
    }
    return acquired ? token : null;
  } finally {
    if (!acquired) {
      try { rmSync(candidate, { recursive: true, force: true, maxRetries: 6, retryDelay: 20 }); } catch {}
    }
  }
}

function releaseDirIfOwned(lockDir, token) {
  if (!token) return;
  const current = readJsonSafe(path.join(lockDir, 'owner.json'));
  if (current?.token === token) {
    rmSync(lockDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 25 });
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

export async function withConcurrencySlot(env, signal, fn, { sessionId = null } = {}) {
  const rawLimit = Number(env?.BSWARM_MAX_CONCURRENT_WORKERS ?? 6);
  const maxSlots = Number.isInteger(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 256) : 6;
  const root = getConcurrencyRoot(env);
  mkdirSync(root, { recursive: true });
  let sessionSlotDir = null;
  let sessionSlotToken = null;
  const sessionQuotaRaw = env?.BSWARM_MAX_CONCURRENT_PER_SESSION;
  const sessionQuota = Number(sessionQuotaRaw);
  if (sessionId && sessionQuotaRaw !== undefined && Number.isInteger(sessionQuota) && sessionQuota > 0) {
    const sessionSlots = Math.min(sessionQuota, maxSlots);
    const sessionKey = createHash('sha256').update(String(sessionId)).digest('hex').slice(0, 12);
    let backoff = 30;
    while (!sessionSlotDir) {
      if (signal?.aborted) { const error = new Error('Worker stopped'); error.name = 'AbortError'; throw error; }
      for (let i = 0; i < sessionSlots; i++) {
        const candidate = path.join(root, `session-${sessionKey}-slot-${i}.lock`);
        const token = tryAcquireDir(candidate);
        if (token) { sessionSlotDir = candidate; sessionSlotToken = token; break; }
      }
      if (!sessionSlotDir) { await delay(backoff); backoff = Math.min(250, Math.round(backoff * 1.5)); }
    }
  }
  let slotDir = null;
  let slotToken = null;
  let backoffMs = 30;
  const startIndex = Math.floor(Math.random() * maxSlots);
  while (!slotDir) {
    if (signal?.aborted) {
      const error = new Error('Worker stopped');
      error.name = 'AbortError';
      throw error;
    }
    for (let offset = 0; offset < maxSlots; offset++) {
      const i = (startIndex + offset) % maxSlots;
      const candidate = path.join(root, `slot-${i}.lock`);
      const token = tryAcquireDir(candidate);
      if (token) {
        slotDir = candidate;
        slotToken = token;
        break;
      }
    }
    if (!slotDir) {
      const waitMs = backoffMs + Math.floor(Math.random() * Math.min(40, backoffMs));
      await new Promise(resolve => {
        let settled = false;
        let watcher = null;
        const done = () => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener('abort', done);
          try { watcher?.close(); } catch {}
          resolve();
        };
        const timer = setTimeout(done, waitMs);
        signal?.addEventListener('abort', done, { once: true });
        try {
          watcher = watch(root, done);
          watcher.on('error', done);
        } catch {}
      });
      backoffMs = Math.min(250, Math.round(backoffMs * 1.5));
    }
  }
  try {
    return await fn();
  } finally {
    releaseDirIfOwned(slotDir, slotToken);
    releaseDirIfOwned(sessionSlotDir, sessionSlotToken);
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

function isHuddleCapped(channelObj) {
  if (!channelObj || channelObj.kind !== 'huddle') return false;
  if (channelObj.archived || channelObj.pausedByRoundCap) return true;
  const maxRounds = channelObj.maxRounds;
  const roundCount = Number(channelObj.roundCount) || 0;
  return typeof maxRounds === 'number' && Number.isFinite(maxRounds) && roundCount >= maxRounds;
}

function isTargetBusyInOtherChannel(target, channelName) {
  if (!target) return false;
  const busy = target.status === 'working' || ['queued', 'active'].includes(target.taskState);
  if (!busy) return false;
  const activeChannel = typeof target.activeChannel === 'string' && target.activeChannel.trim()
    ? target.activeChannel.trim()
    : null;
  return Boolean(activeChannel && activeChannel !== channelName);
}

function resolveAutoPostChannel(state, member) {
  const activeChannel = typeof member?.activeChannel === 'string' && member.activeChannel.trim()
    ? member.activeChannel.trim()
    : null;
  if (!activeChannel || activeChannel === 'main') return 'main';
  const channels = state?.channels || {};
  if (!Object.hasOwn(channels, activeChannel)) return 'main';
  return channels[activeChannel]?.archived ? 'main' : activeChannel;
}

function unread(swarmId, member, env, swarm = null) {
  if (member?.role === 'listener') {
    return board.readMessages(swarmId, { sinceSeq: member.lastReadSeq || 0, all: true, env })
      .filter(message => !message.control && message.sender !== member.name && String(message.text || '').trim());
  }
  const state = swarm || board.getSwarmState(swarmId, { env });
  const channels = state?.channels || {};
  const activeChannel = typeof member?.activeChannel === 'string' && member.activeChannel.trim()
    ? member.activeChannel.trim()
    : null;
  const activeChannelObj = activeChannel && activeChannel !== 'main' && Object.hasOwn(channels, activeChannel)
    ? channels[activeChannel]
    : null;
  const inActiveHuddle = Boolean(activeChannelObj && activeChannelObj.kind === 'huddle' && !activeChannelObj.archived);
  if (inActiveHuddle && isHuddleCapped(activeChannelObj)) return [];
  return board.readMessages(swarmId, {
    sinceSeq: member.lastReadSeq || 0,
    memberName: member.name,
    ...(inActiveHuddle ? { channel: activeChannel } : {}),
    env,
  }).filter(message => {
    if (message.sender === member.name) return false;
    if (!(message.recipients?.includes(member.name) || message.channels?.length)) return false;
    const msgChannel = typeof message.channel === 'string' && message.channel.trim() ? message.channel.trim() : 'main';
    const msgChannelObj = Object.hasOwn(channels, msgChannel) ? channels[msgChannel] : null;
    if (isHuddleCapped(msgChannelObj)) return false;
    if (msgChannelObj?.kind === 'huddle' && isTargetBusyInOtherChannel(member, msgChannel)) return false;
    return true;
  });
}

const TERMINAL_STATE_SET = new Set(TERMINAL_TURN_STATES);
const LISTENER_MOODS = new Set(['dispatch', 'progress', 'review', 'done', 'question', 'alert']);
const DEPT_LABEL = {
  coordinator: '👑 蜂王',
  idea: '💡 点子蜂',
  builder: '🔨 力工蜂',
  inspector: '⚖️ 督察蜂',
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
  const maxBatchChars = process.platform === 'win32' ? 20000 : 38000;
  const perMessageMax = Math.max(240, Math.min(1400, Math.floor(maxBatchChars / Math.max(1, unreadMessages.length))));
  const batch = unreadMessages.map(m => {
    const rec = Array.isArray(m.recipients) && m.recipients.length ? m.recipients.join(',') : 'all';
    const snippet = String(m.text || '').replace(/\r\n/g, '\n').slice(0, perMessageMax);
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

function extractJsonArrayFromText(candidate) {
  const text = String(candidate || '');
  let idx = text.indexOf('[');
  while (idx >= 0) {
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = idx; i < text.length; i++) {
      const ch = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === '"') inString = false;
        continue;
      }
      if (ch === '"') { inString = true; continue; }
      if (ch === '[') depth++;
      else if (ch === ']') {
        depth--;
        if (depth === 0) {
          try {
            const parsed = JSON.parse(text.slice(idx, i + 1));
            if (Array.isArray(parsed)) return parsed;
          } catch {}
          break;
        }
      }
    }
    idx = text.indexOf('[', idx + 1);
  }
  return null;
}

export function parseListenerChatEntries(finalText, unreadMessages = [], swarmMembers = {}) {
  const raw = String(finalText || '').trim();
  let parsed = null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  parsed = extractJsonArrayFromText(candidate);
  if (!parsed && fenced) parsed = extractJsonArrayFromText(raw);
  if (!parsed) {
    const lineItems = [];
    for (const line of candidate.split(/\r?\n/)) {
      const m = line.trim().match(/^(?:[-*]\s*)?#?(\d+)\s+(?:@?([a-zA-Z0-9_-]+)\s*[:：\-]\s*)?(.+)$/);
      if (m) lineItems.push({ seq: Number(m[1]), speaker: m[2] || undefined, text: m[3].trim() });
    }
    if (lineItems.length) parsed = lineItems;
  }

  const batchSeqs = new Set(unreadMessages.map(msg => Number(msg.seq)).filter(n => n > 0));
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
    const positional = Array.isArray(parsed) && parsed.length === unreadMessages.length ? parsed[idx] : null;
    const positionalSeq = Number(positional?.seq);
    const safePositional = positional && (!Number.isInteger(positionalSeq) || positionalSeq <= 0 || !batchSeqs.has(positionalSeq))
      ? positional
      : null;
    const matched = bySeq.get(s) || safePositional;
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

export function buildTurnPrompt({ swarmId, member, unreadMessages = [], directMessage, isFirstTurn, hasWorkerMcp = false, leadGrant = null }) {
  const capability = member.capability || 'workspace';
  const activeChannel = typeof member?.activeChannel === 'string' && member.activeChannel.trim()
    ? member.activeChannel.trim()
    : null;
  const boundaryNote = typeof member?.boundaryNote === 'string' && member.boundaryNote.trim()
    ? member.boundaryNote.trim()
    : null;
  const isNonMainChannel = Boolean(activeChannel && activeChannel !== 'main');
  const lines = [];
  if (boundaryNote || isNonMainChannel) {
    lines.push(
      '## Context Boundary',
      `Channel: #${activeChannel || 'main'}`,
    );
    if (boundaryNote) lines.push(`Boundary: ${boundaryNote}`);
    lines.push(
      'You are serving this specific task/session boundary. Prior session memory is background context only — do NOT mix previous task deliverables into this reply.',
    );
    if (capability === 'readonly' && isNonMainChannel) {
      lines.push(
        'You are in READONLY huddle mode — discuss and analyze only, do NOT edit files.',
      );
      if (directMessage == null) {
        lines.push(
          'In this huddle channel, you can discuss directly with peers via `@peer` without waiting for the coordinator each round.',
        );
      }
    }
    lines.push('');
  }
  if (leadGrant && directMessage == null) {
    lines.push(
      '## Scoped Lead Boundary',
      `You hold Scoped Lead authority ONLY inside #${leadGrant.channel} (grantVersion=${leadGrant.grantVersion}, maxSubworkers=${leadGrant.maxSubworkers}, Depth=1 — cannot grant Lead to others, cannot spawn native Antigravity sub-workers).`,
      'CRITICAL: After dispatching sub-workers, END YOUR TURN IMMEDIATELY to release your concurrency pool slot — do NOT wait or poll inside this turn; you will be woken automatically when sub-workers report back.',
      '',
    );
  }
  lines.push(
    `You are ${member.name} in swarm ${swarmId}. Workspace: ${member.workspace} (capability: ${capability}).`,
  );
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
      'For mid-turn progress, post `[checkpoint]` with task_state `active`. Use task_state `review` only for the final completed delivery; `blocked`/`failed` are terminal states. You may also read earlier `#seq` posts with `read_board`.',
    );
    if (isNonMainChannel) {
      lines.push(
        `When calling MCP \`post_message\` or \`read_board\`, pass \`channel: "${activeChannel}"\` so your posts stay in this channel.`,
      );
    }
  }
  const header = `${lines.join('\n')}\n${isFirstTurn ? `Your brief: ${member.brief}\n` : ''}Unread board messages:\n`;
  let body = unreadMessages.map(message => `#${message.seq} @${message.sender}: ${message.text}`).join('\n');
  if (process.platform === 'win32' && header.length + body.length > 24000) {
    const budget = Math.max(2000, 24000 - header.length - 80);
    body = `... (truncated for Windows CLI limit)\n${body.slice(-budget)}`;
  }
  return `${header}${body}`;
}

export function clearMemberRunnerSessionState(swarmId, memberName, { env = process.env } = {}) {
  const loc = locations(swarmId, memberName, env);
  for (const file of [loc.summary, loc.direct]) { try { unlinkSync(file); } catch (error) { if (error?.code !== 'ENOENT') throw error; } }
  try { for (const file of readdirSync(loc.queue)) { try { unlinkSync(path.join(loc.queue, file)); } catch (error) { if (error?.code !== 'ENOENT') throw error; } } } catch (error) { if (error?.code !== 'ENOENT') throw error; }
  return { cleared: true };
}

export function dispatchDagEvents(swarmId, dagEvents = [], { env = process.env } = {}) {
  const triggered = [];
  for (const event of dagEvents || []) {
    if (event?.type !== 'auto_dispatched' || !event.assignee) continue;
    const member = board.getSwarmState(swarmId, { env }).members?.[event.assignee];
    if (external(member)) {
      const result = triggerWorkerWakeup({ swarmId, memberName: event.assignee, env });
      if (result.queued || result.spawned) triggered.push(event.assignee);
    }
  }
  return { triggered };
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
  const spawnDetached = Boolean(detached && (process.platform !== 'win32' || env?.BSWARM_HOST_DAEMON !== '1'));
  const nodeBin = resolveNodeExecutable(env);
  const child = spawn(nodeBin, [workerFile, swarmId, memberName], {
    env,
    detached: spawnDetached,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  if (detached) child.unref();
  return { queued: true, spawned: true, pid: child.pid };
}

export function wakeMentionedWorkers(swarmId, messages, env = process.env) {
  const state = board.getSwarmState(swarmId, { env });
  const channels = state.channels || {};
  const members = state.members || {};
  const names = new Set();
  for (const message of messages || []) {
    if (!message) continue;
    const coordinator = message.sender === 'coordinator';
    if (!coordinator && isCheckpoint(message.text)) continue;
    const channelName = typeof message.channel === 'string' && message.channel.trim() ? message.channel.trim() : 'main';
    const channelObj = Object.hasOwn(channels, channelName) ? channels[channelName] : null;
    const activeHuddle = channelObj?.kind === 'huddle' && !channelObj.archived && !isHuddleCapped(channelObj);
    if (isHuddleCapped(channelObj)) continue;
    const updates = message.taskUpdates && typeof message.taskUpdates === 'object' ? message.taskUpdates : null;
    for (const name of message.recipients || []) {
      if (updates && Object.hasOwn(updates, name)) {
        const spec = updates[name];
        const nextState = typeof spec === 'string' ? spec : spec?.state;
        if (TERMINAL_STATE_SET.has(nextState)) continue;
      }
      const target = Object.hasOwn(members, name) ? members[name] : null;
      if (!isAutoWakeEligible(target)) continue;
      if (!coordinator && !activeHuddle && (message.done || message.taskState === 'review') && target.taskState !== 'queued') continue;
      if (!coordinator && !activeHuddle && ['review', 'done'].includes(target.taskState)) continue;
      if (isTargetBusyInOtherChannel(target, channelName)) continue;
      names.add(name);
    }
  }
  for (const name of names) triggerWorkerWakeup({ swarmId, memberName: name, env });
}

function cleanStateForSummary(state) {
  const out = {};
  for (const [key, value] of Object.entries(state || {})) {
    if (!key.startsWith('_')) out[key] = value;
  }
  return redactSecrets(out);
}

function recordLockChildPid(lockDir, pid) {
  if (!lockDir || !Number.isInteger(pid) || pid <= 0) return;
  try { writeJsonAtomic(path.join(lockDir, 'child.json'), { pid }); } catch {}
}

function clearLockChildPid(lockDir) {
  if (!lockDir) return;
  try { unlinkSync(path.join(lockDir, 'child.json')); } catch {}
}

const RECONNECT_STALL_RE = /\breconnecting\b|stream disconnected|transport error|error decoding response body/i;
const TRANSIENT_STREAM_ERR_RE = /stream disconnected|reconnecting\.\.\.|transport error|error decoding response body|\bECONNRESET\b|\bETIMEDOUT\b|socket hang up/i;

function formatTimeoutReason(kind, ms, priorError) {
  const secs = Math.max(1, Math.round(ms / 1000));
  const label = ms < 1000 ? `${ms}ms` : `${secs}s`;
  const base = kind === 'idle' ? `Idle timed out after ${label} with no progress` : `Turn timed out after ${label}`;
  const prev = typeof priorError === 'string' ? priorError.replace(/\s+/g, ' ').trim() : '';
  if (!prev || prev.toLowerCase().includes('timed out')) return base;
  return `${base} (last: ${prev.slice(0, 140)})`;
}

async function executeTurn({ command, adapter, childEnv, loc, state, patch, timeoutMs, idleTimeoutMs = 0, permissionAbortStreak = 3, signal }) {
  try {
    return await new Promise(resolve => {
    let prepared;
    try {
      prepared = prepareSpawn(command.bin, command.args, childEnv);
    } catch (error) {
      state.error = error.message;
      state.spawnFailed = true;
      return resolve({ code: 1, exitSignal: null, timedOut: false, timeoutKind: null });
    }
    const child = spawn(prepared.command, prepared.args, {
      cwd: command.cwd,
      env: childEnv,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      ...prepared.options,
    });
    if (child.pid) recordLockChildPid(loc.lock, child.pid);
    let pending = Promise.resolve();
    let stderr = '';
    let escalation;
    let closeGrace;
    let settled = false;
    let aborted = false;
    let timedOut = false;
    let timeoutKind = null;
    let summaryTimer;
    let idleTimer;
    let lastSummaryFlush = 0;
    let reportedSessionId = state.sessionId || null;

    function flushSummary() {
      clearTimeout(summaryTimer);
      summaryTimer = null;
      lastSummaryFlush = Date.now();
      try { writeJsonAtomic(loc.summary, cleanStateForSummary(state)); } catch {}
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

    function abort(reason, { overwriteError = false } = {}) {
      if (aborted) return;
      aborted = true;
      if (overwriteError) state.error = reason;
      else state.error ||= reason;
      terminateChild(child, 'SIGTERM');
      escalation ||= setTimeout(() => terminateChild(child, 'SIGKILL'), 200);
    }

    const effectiveIdleMs = Number.isFinite(idleTimeoutMs) && idleTimeoutMs > 0 && idleTimeoutMs < timeoutMs
      ? idleTimeoutMs
      : 0;
    function resetIdleTimer() {
      if (!effectiveIdleMs || aborted || settled) return;
      clearTimeout(idleTimer);
      idleTimer = setTimeout(() => {
        timedOut = true;
        timeoutKind = 'idle';
        abort(formatTimeoutReason('idle', effectiveIdleMs, state.error), { overwriteError: true });
      }, effectiveIdleMs);
    }

    const onAbort = () => abort('Worker stopped');
    signal.addEventListener('abort', onAbort, { once: true });
    const timeout = setTimeout(() => {
      timedOut = true;
      timeoutKind = 'wall';
      abort(formatTimeoutReason('wall', timeoutMs, state.error), { overwriteError: true });
    }, timeoutMs);
    resetIdleTimer();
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
      const reconnectLike = index === 1 || !event || event.type === 'error' || event.event === 'error' || event.type === 'reconnect';
      if (raw.trim() && !(reconnectLike && RECONNECT_STALL_RE.test(raw))) resetIdleTimer();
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
      clearTimeout(idleTimer);
      clearTimeout(escalation);
      clearTimeout(closeGrace);
      clearTimeout(summaryTimer);
      summaryTimer = null;
      clearLockChildPid(loc.lock);
      signal.removeEventListener('abort', onAbort);
      for (const stream of streams) stream.close();
      child.stdout?.destroy();
      child.stderr?.destroy();
      pending.then(() => {
        const exitedBad = code !== 0 || Boolean(exitSignal);
        if (exitedBad && !state.error) state.error = stderr.trim() || `Provider exited ${code ?? exitSignal}`;
        const permSource = exitedBad || Boolean(state.error) ? `${state.error || ''}\n${stderr}` : '';
        if (permSource && /permission[ _-]?denied|approval required|not allowed|permission_denials/i.test(permSource)) {
          state.permissionDenied = true;
          state.error ||= stderr.trim();
        }
        resolve({ code, exitSignal, timedOut, timeoutKind });
      }).catch(error => {
        state.error ||= error.message;
        resolve({ code: 1, exitSignal, timedOut, timeoutKind });
      });
    }

    child.stdin.on('error', error => { if (error.code !== 'EPIPE') state.error = error.message; });
    child.on('error', error => {
      state.spawnFailed = true;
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
  } finally {
    if (command.promptFile) { try { unlinkSync(command.promptFile); } catch {} }
  }
}

export function classifyFailureForCircuit({ stopReason = 'completed', rawDetail, errorSummary, turnResult = {}, state = {}, turnPosts = state.turnPosts || [], failed } = {}) {
  const text = [rawDetail, errorSummary, state.error].map(value => typeof value === 'string' ? value : JSON.stringify(value ?? '')).join(' ');
  if (/\b40[12]\b|unauthorized|insufficient[_ ]quota|insufficient[_ ]balance|subscription.*ended/i.test(text)) {
    return { kind: 'auth_quota', immediate: true, stopReason: 'quota_exhausted', failedStage: 'auth_quota', countsInfra: false };
  }
  if (state.abortedLoop || state.permissionDenied || ['aborted_loop', 'permission_blocked'].includes(stopReason)) {
    return { kind: 'permission', stopReason: state.abortedLoop || stopReason === 'aborted_loop' ? 'aborted_loop' : 'permission_blocked', failedStage: 'permission', countsInfra: false };
  }
  if (turnResult.code === 0 && !state.error && turnPosts.some(post => post.taskState === 'failed')) {
    return { kind: 'business', countsInfra: false, resetInfra: true, failedStage: null };
  }
  let failedStage = null;
  if (state.spawnFailed || /\bENOENT\b|\bEACCES\b|prepareSpawn/i.test(text)) failedStage = 'spawn';
  else if (turnResult.timedOut || stopReason === 'timeout') failedStage = 'timeout';
  else if (stopReason === 'api_error' || /\b429\b|\b5\d\d\b|stream.*error|stream disconnected|transport error|reconnecting|ECONNRESET|ETIMEDOUT|socket hang up|error decoding response body/i.test(text)) failedStage = 'api_error';
  else if ((typeof turnResult.code === 'number' && turnResult.code !== 0) || turnResult.exitSignal || state.error || state.turnFailed || failed || state.emptyReply) failedStage = 'crash';
  return failedStage ? { kind: failedStage, failedStage, countsInfra: true }
    : { kind: 'completed', failedStage: null, countsInfra: false, resetInfra: true };
}

export function advanceCircuitBreaker(member, classification, { env = process.env, now = Date.now() } = {}) {
  const currentTaskId = member.currentTaskId ?? null;
  const rawWindow = Number(env.BSWARM_CIRCUIT_WINDOW_MS ?? 1800000);
  const windowMs = Number.isFinite(rawWindow) && rawWindow >= 0 ? rawWindow : 1800000;
  let timestamps = member.infraFailTaskId === currentTaskId
    ? (member.infraFailTimestamps || []).filter(time => Number.isFinite(time) && time >= now - windowMs) : [];
  if (classification.resetInfra) timestamps = [];
  if (classification.countsInfra) timestamps.push(now);
  const patch = { infraFailTaskId: currentTaskId, infraFailTimestamps: timestamps, infraFailStreak: timestamps.length, failedStage: classification.failedStage };
  if (classification.immediate) Object.assign(patch, { stopReason: classification.stopReason, status: 'error' });
  else if (timestamps.length >= 3 && classification.countsInfra) Object.assign(patch, { stopReason: 'circuit_open', status: 'error' });
  return patch;
}

function hasStructuredDenials(denials) {
  return Array.isArray(denials) && denials.some(item => item && typeof item === 'object'
    && (typeof item.tool_name === 'string' || typeof item.tool === 'string' || typeof item.tool_use_id === 'string'));
}

function shouldAutoPost({ turnPosts, failed, finalText, reply }) {
  const hasFinalText = Boolean(String(finalText || '').trim());
  if (failed) return !turnPosts.some(post => post.taskState === 'failed' && post.text.trim() === reply.trim());
  if (!turnPosts.length) return hasFinalText;
  const replyIsDone = isDone(reply);
  const hasTerminalPost = turnPosts.some(post => !isCheckpoint(post.text) && (post.taskState === 'blocked' || post.taskState === 'failed' || isDone(post.text) || (post.taskState === 'review' && !replyIsDone)));
  if (hasTerminalPost) return false;
  if (!hasFinalText) return false;
  return !turnPosts.some(post => post.text.trim() === reply.trim());
}

export async function runWorkerLoop({ swarmId, memberName, env = process.env, turnTimeoutMs, idleTimeoutMs }) {
  const loc = locations(swarmId, memberName, env);
  const timeoutMs = Number(turnTimeoutMs ?? env.BSWARM_TURN_TIMEOUT_MS ?? 3600000);
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new Error('Invalid turn timeout');
  const rawIdle = idleTimeoutMs ?? (env.BSWARM_IDLE_TIMEOUT_MS !== undefined ? Number(env.BSWARM_IDLE_TIMEOUT_MS) : 420000);
  const resolvedIdleMs = Number.isFinite(rawIdle) && rawIdle > 0 ? Math.min(rawIdle, timeoutMs) : 0;
  const rawAutoResume = env.BSWARM_AUTO_RESUME_ON_TIMEOUT !== undefined ? Number(env.BSWARM_AUTO_RESUME_ON_TIMEOUT) : 1;
  const maxAutoResumes = Number.isInteger(rawAutoResume) && rawAutoResume >= 0 ? Math.min(rawAutoResume, 2) : 1;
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
        const activeGrant = swarm.leadGrants?.[memberName]?.active ? swarm.leadGrants[memberName] : null;
        if (swarm.closed || !external(member)) break;
        const requests = queued(loc.queue);
        const direct = requests.find(request => request.directMessage !== null && request.directMessage !== undefined);
        const messages = unread(swarmId, member, env, swarm);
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
        }, { eventReason: direct ? 'direct_turn_start' : 'turn_start', eventActor: 'runner' });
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
            const nodeBin = resolveNodeExecutable(env);
            if (!isListener && adapterKind === 'claude') {
              mcpConfigPath = loc.mcpConfig;
              writeJsonAtomic(mcpConfigPath, {
                mcpServers: {
                  bswarm: {
                    command: nodeBin,
                    args: workerMcpArgs,
                    env: { BSWARM_TURN_ID: turnId, ...(activeGrant ? { BSWARM_LEAD_GRANT_VERSION: String(activeGrant.grantVersion) } : {}) },
                  },
                },
              });
            } else if (!isListener && adapterKind === 'codex') {
              workerMcp = { command: nodeBin, args: [...workerMcpArgs, '--turn-id', turnId, ...(activeGrant ? ['--grant-version', String(activeGrant.grantVersion)] : [])] };
            }
            const existingListenerChat = isListener && !direct ? readJsonl(loc.listenerChat).slice(-3) : [];
            let prompt = direct?.directMessage != null
              ? buildTurnPrompt({
                  swarmId,
                  member,
                  unreadMessages: messages,
                  directMessage: direct.directMessage,
                  isFirstTurn: !(member.turnCount > 0),
                  hasWorkerMcp,
                  leadGrant: activeGrant,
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
                    leadGrant: activeGrant,
                  });
            const listenerEffort = isListener && member.engine === 'antigravity' && !member.reasoningEffort && (member.model === 'flash_lite' || member.model === 'flash')
              ? 'low'
              : member.reasoningEffort;
            const baseExtraArgs = member.extraArgs || [];
            const extraArgs = isListener && member.engine === 'antigravity' && !baseExtraArgs.includes('--disable-slash-commands')
              ? [...baseExtraArgs, '--disable-slash-commands']
              : baseExtraArgs;
            const childEnv = {
              ...withPrependedPath(stripHostInternalEnv(env), repoBin),
              BSWARM_SWARM_ID: swarmId,
              BSWARM_AGENT: memberName,
              BSWARM_BIN: bswarmBin,
              BSWARM_DATA_DIR: dataRoot,
              BSWARM_WORKER: '1',
              BSWARM_TURN_ID: turnId,
              ...(activeGrant ? { BSWARM_LEAD_GRANT_VERSION: String(activeGrant.grantVersion) } : {}),
            };
            const forkSource = !state.sessionId && member.forkSource && typeof member.forkSource === 'object' ? member.forkSource : null;
            let forkFromSessionId = forkSource && supportsNativeFork(member.engine) && forkSource.engine === member.engine ? forkSource.sessionId : null;
            let forkSummary = forkSource?.summaryText || '';
            if (forkSource?.summaryFile) {
              try { forkSummary = readFileSync(forkSource.summaryFile, 'utf8') || forkSummary; } catch {}
            }
            const basePrompt = prompt;
            if (forkFromSessionId) prompt = buildForkIdentityHeader({ memberName, sourceMember: forkSource.memberName, workspace: member.workspace }) + '\n\n' + basePrompt;
            else if (forkSource) {
              prompt = forkSummary ? forkSummary + '\n\n' + basePrompt : basePrompt;
              state.forkMode = 'summary';
              await patch({ forkMode: 'summary', forkSource: null }, { expectedTurnId: turnId });
            }
            const runAttempt = async attemptPrompt => {
              const cmd = adapter.buildTurnCommand({
                prompt: attemptPrompt,
                cwd: member.workspace,
                sessionId: state.sessionId,
                forkFromSessionId,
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
              return executeTurn({
                command: cmd,
                adapter,
                childEnv,
                loc,
                state,
                patch: values => patch(values, { expectedTurnId: turnId }),
                timeoutMs,
                idleTimeoutMs: resolvedIdleMs,
                permissionAbortStreak,
                signal: controller.signal,
              });
            };
            try { turnResult = await runAttempt(prompt); }
            catch (error) {
              if (!forkFromSessionId || !forkSummary) throw error;
              state.error = error.message;
              turnResult = { code: 1, exitSignal: null, timedOut: false };
            }
            if (forkFromSessionId) {
              if (!state.error && !state.turnFailed && turnResult.code === 0 && !turnResult.exitSignal && !turnResult.timedOut && state.sessionId) {
                state.forkMode = 'native';
                await patch({ forkMode: 'native', forkSource: null }, { expectedTurnId: turnId });
              } else if (forkSummary && !controller.signal.aborted) {
                appendJsonl(loc.log, { timestamp: new Date().toISOString(), stream: 'system', event: 'fork_summary_fallback', raw: 'Native fork failed. Retrying with source summary.' });
                Object.assign(state, { error: null, turnFailed: false, finalText: '', sessionId: null, spawnFailed: false, permissionDenied: false, abortedLoop: false, permissionDenialStreak: 0, permissionDenials: [] });
                forkFromSessionId = null;
                turnResult = await runAttempt(forkSummary + '\n\n' + basePrompt);
                state.forkMode = 'summary_fallback';
                await patch({ forkMode: 'summary_fallback', forkSource: null }, { expectedTurnId: turnId });
              }
            }
            let autoResumes = 0;
            while (
              autoResumes < maxAutoResumes
              && !direct
              && !isListener
              && !controller.signal.aborted
              && Boolean(state.sessionId)
              && !state.permissionDenied
              && !state.abortedLoop
              && (turnResult.timedOut || (state.error && TRANSIENT_STREAM_ERR_RE.test(String(state.error))))
            ) {
              const latest = board.getSwarmState(swarmId, { env }).members[memberName];
              if (!latest || latest.status === 'killed' || latest.taskState === 'cancelled') break;
              const prevErr = redactSecrets(String(state.error || 'turn timed out')).slice(0, 180);
              autoResumes++;
              try {
                appendJsonl(loc.log, {
                  timestamp: new Date().toISOString(),
                  stream: 'system',
                  raw: `Auto-resuming session ${state.sessionId} (attempt ${autoResumes}/${maxAutoResumes}) after: ${prevErr}`,
                  event: { type: 'auto_resume', attempt: autoResumes, sessionId: state.sessionId, reason: prevErr },
                });
              } catch {}
              state.error = null;
              state.turnFailed = false;
              state.finalText = '';
              state._textBuf = '';
              const resumePrompt = `Your previous turn was interrupted (${prevErr}). Check your current workspace and test status, finish any remaining work, and reply with your final @coordinator [done] summary.`;
              turnResult = await runAttempt(resumePrompt);
            }
          }, { sessionId: member.sessionOwner || swarm.conversationId || null });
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
          const fallbackDenial = Array.isArray(state.permissionDenials) && state.permissionDenials.length
            ? state.permissionDenials[state.permissionDenials.length - 1]
            : null;
          rawDetail = hasStructuredDenials(state.permissionDenials)
            ? state.permissionDenials
            : (state.error || fallbackDenial || (state.abortedLoop ? `Aborted after ${state.permissionDenialStreak || permissionAbortStreak} consecutive permission denials` : null));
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

        state.emptyReply = emptyReply;
        const classification = classifyFailureForCircuit({ stopReason, rawDetail, errorSummary, turnResult, state, turnPosts, failed });
        const circuitPatch = advanceCircuitBreaker(member, classification, { env });
        state.failedStage = classification.failedStage;
        if (classification.stopReason) stopReason = classification.stopReason;
        if (circuitPatch.stopReason) {
          stopReason = circuitPatch.stopReason;
          failed = true;
          errorSummary = stopReason === 'circuit_open'
            ? 'Circuit open after ' + circuitPatch.infraFailStreak + ' infrastructure failures (' + state.failedStage + ')'
            : (errorSummary || 'Authentication or quota exhausted (' + state.failedStage + ')');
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
        if (controller.signal.aborted) {
          if (stillThisTurn) {
            await patch({
              pid: null,
              activeTurnId: null,
              ...(currentMember?.status === 'working' ? { status: 'waiting' } : {}),
            }, { expectedTurnId: turnId }).catch(() => {});
          }
          if (current.closed || currentMember?.status === 'killed' || currentMember?.taskState === 'cancelled') {
            for (const request of consumed) try { unlinkSync(request.file); } catch {}
          }
          break;
        }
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
              channel: resolveAutoPostChannel(current, currentMember),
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
        writeJsonAtomic(loc.summary, cleanStateForSummary(state));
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
          ...circuitPatch,
          failedStage: state.failedStage,
          ...(state.forkMode ? { forkMode: state.forkMode, forkSource: null } : {}),
          ...(!direct && !isListener && failed ? { taskState: 'failed', taskNote: errorSummary, blockedOn: null } : {}),
        }, {
          expectedTurnId: turnId,
          ...(!direct && !isListener && failed ? { eventReason: 'turn_failed', eventActor: 'runner' } : {}),
        });
        for (const request of consumed) try { unlinkSync(request.file); } catch {}
        if (!direct && !isListener) {
          const peerWakeEnv = { ...env, BSWARM_HOST_DAEMON: '0' };
          dispatchDagEvents(swarmId, state.lastDagEvents || [], { env: peerWakeEnv });
          wakeMentionedWorkers(swarmId, board.readMessages(swarmId, { sinceSeq: beforeSeq, all: true, env }).filter(message => message.sender === memberName && (!message.turnId || message.turnId === turnId)), peerWakeEnv);
          await maybeTriggerTranslator(swarmId, peerWakeEnv).catch(() => {});
        }
        completed++;
        if (circuitPatch.stopReason) { superseded = true; break; }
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
      if (pendingDirect || (isAutoWakeEligible(member) && (queued(loc.queue).length || unread(swarmId, member, env, swarm).length))) {
        triggerWorkerWakeup({ swarmId, memberName, env: { ...env, BSWARM_HOST_DAEMON: '0' } });
      }
    }
  }
  return { acquired, completed };
}

export async function stopWorkerProcess({ swarmId, memberName, env = process.env, fallbackPid = null, probeFn = probePid, terminateFn = terminatePid }) {
  const loc = locations(swarmId, memberName, env);
  const owner = readJsonSafe(path.join(loc.lock, 'owner.json'));
  const childInfo = readJsonSafe(path.join(loc.lock, 'child.json'));
  const member = board.getSwarmState(swarmId, { env }).members[memberName];
  if (!member) throw new Error('Unknown member');
  const pid = owner?.pid || member.pid || fallbackPid;
  const childPid = childInfo?.pid;
  for (const target of new Set([pid, childPid])) {
    if (target === process.pid || probeFn(target) !== 'live') continue;
    try { await terminateFn(target, 'SIGTERM'); } catch {}
    for (let count = 0; count < 20 && probeFn(target) === 'live'; count++) await delay(25);
    if (probeFn(target) === 'live') {
      try { await terminateFn(target, 'SIGKILL'); } catch {}
      for (let count = 0; count < 20 && probeFn(target) === 'live'; count++) await delay(25);
    }
  }
  const probes = [probeFn(pid), probeFn(childPid)];
  const liveness = probes.includes('unverifiable') ? 'unverifiable' : probes.includes('live') ? 'live' : 'exited';
  if (liveness !== 'exited') {
    const patch = { fenced: true, stopReason: 'unverifiable_process', pid: pid || childPid || member.pid };
    if (member.managed && member.workspace) {
      quarantineWorkspaceMarker({ workspace: member.workspace, reason: 'unverifiable_process' });
      patch.quarantined = true;
      patch.quarantinedWorkspaces = [...new Set([...(member.quarantinedWorkspaces || []), member.workspace])];
    }
    const latest = board.getSwarmState(swarmId, { env });
    const writable = !latest.closed && latest.members[memberName]?.status !== 'killed';
    if (writable) await board.updateMember(swarmId, { name: memberName, patch, env });
    if (writable && member.mode === 'inherit') {
      await board.setInheritWriteLock(swarmId, { lockedByMember: memberName, pid: pid || childPid || null, leaseVersion: member.leaseVersion || 1, since: new Date().toISOString(), env });
    }
    return { stopped: false, liveness, fenced: true };
  }
  const currentOwner = readJsonSafe(path.join(loc.lock, 'owner.json'));
  const sameToken = owner?.token && currentOwner?.token === owner.token;
  const staleSamePid = !owner?.token && currentOwner?.pid === owner?.pid && probeFn(currentOwner?.pid) === 'exited';
  if (sameToken || staleSamePid || (!currentOwner && existsSync(loc.lock))) {
    rmSync(loc.lock, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
  }
  const latest = board.getSwarmState(swarmId, { env });
  if (!latest.closed && latest.members[memberName]?.status !== 'killed') await board.updateMember(swarmId, { name: memberName, patch: {
    pid: null, activeTurnId: null,
    ...(member.taskState === 'cancelled' && member.status === 'working' ? { status: 'waiting' } : {}),
  }, env });
  return { stopped: true, liveness: 'exited', fenced: false };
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
  const ownerLiveness = probePid(owner?.pid);
  if (ownerLiveness !== 'exited') {
    return { alive: true, liveness: ownerLiveness, hasLock: true, hasPendingWakeup: false, pid: owner.pid };
  }
  const memberPid = Number.isInteger(member?.pid) ? member.pid : null;
  const memberLiveness = probePid(memberPid);
  const childPid = readJsonSafe(path.join(loc.lock, 'child.json'))?.pid;
  const childLiveness = probePid(childPid);
  if (memberLiveness !== 'exited' || childLiveness !== 'exited') {
    const liveness = [memberLiveness, childLiveness].includes('unverifiable') ? 'unverifiable' : 'live';
    return { alive: true, liveness, hasLock: Boolean(owner), hasPendingWakeup: false, pid: memberLiveness !== 'exited' ? memberPid : childPid };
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
  return { alive: false, liveness: 'exited', hasLock: Boolean(owner), hasPendingWakeup, pid: owner?.pid ?? memberPid };
}

export function readListenerChat(swarmId, { limit = 200, env = process.env } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('Invalid chat limit');
  return limit ? readJsonl(translatorLocations(swarmId, env).chat).slice(-limit) : [];
}

export function readTranslatorStatus(swarmId, { env = process.env } = {}) {
  const loc = translatorLocations(swarmId, env);
  const state = readJsonSafe(loc.state, null);
  const owner = readJsonSafe(path.join(loc.lock, 'owner.json'));
  const running = Boolean(alive(owner?.pid) || (state?.running && alive(state?.pid)));
  return {
    running,
    pid: running ? (owner?.pid ?? state?.pid ?? null) : null,
    sessionId: state?.sessionId || null,
    lastTranslatedSeq: Number(state?.lastTranslatedSeq) || 0,
    error: state?.error || null,
    updatedAt: state?.updatedAt || null,
  };
}

export async function stopTranslatorProcess(swarmId, { env = process.env } = {}) {
  const loc = translatorLocations(swarmId, env);
  const owner = readJsonSafe(path.join(loc.lock, 'owner.json'));
  const childInfo = readJsonSafe(path.join(loc.lock, 'child.json'));
  const state = readJsonSafe(loc.state, null);
  const pid = owner?.pid || state?.pid;
  const childPid = childInfo?.pid;
  if (pid && pid !== process.pid && alive(pid)) {
    terminatePid(pid, 'SIGTERM');
    for (let count = 0; count < 20 && alive(pid); count++) await delay(25);
    if (alive(pid)) terminatePid(pid, 'SIGKILL');
  }
  if (childPid && childPid !== process.pid && childPid !== pid && alive(childPid)) {
    terminatePid(childPid, 'SIGTERM');
    for (let count = 0; count < 10 && alive(childPid); count++) await delay(25);
    if (alive(childPid)) terminatePid(childPid, 'SIGKILL');
  }
  if (!alive(pid)) {
    const currentOwner = readJsonSafe(path.join(loc.lock, 'owner.json'));
    const sameToken = owner?.token && currentOwner?.token === owner.token;
    const staleSamePid = !owner?.token && currentOwner?.pid === owner?.pid && !alive(currentOwner?.pid);
    if (sameToken || staleSamePid || (!currentOwner && existsSync(loc.lock))) {
      rmSync(loc.lock, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    }
  }
  if (state) {
    writeJsonAtomic(loc.state, {
      ...state,
      running: false,
      pid: null,
      updatedAt: new Date().toISOString(),
    });
  }
  return { stopped: true };
}

function untranslatedMessages(swarmId, env, seenSeqs) {
  return board.readMessages(swarmId, { all: true, env })
    .filter(m => !m.control && m.sender !== 'listener' && String(m.text || '').trim() && !seenSeqs.has(Number(m.seq)));
}

export async function runTranslatorLoop({ swarmId, env = process.env, force = false } = {}) {
  const loc = translatorLocations(swarmId, env);
  const rawTimeout = env.BSWARM_LISTENER_TIMEOUT_MS !== undefined && String(env.BSWARM_LISTENER_TIMEOUT_MS).trim() !== ''
    ? Number(env.BSWARM_LISTENER_TIMEOUT_MS)
    : 60000;
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : 60000;
  const controller = new AbortController();
  const stop = () => controller.abort();
  let acquired = false;
  let added = 0;
  let total = 0;
  let lastError = null;
  let sessionId = readJsonSafe(loc.state, null)?.sessionId || null;
  let lastTranslatedSeq = Number(readJsonSafe(loc.state, null)?.lastTranslatedSeq) || 0;

  const writeState = patch => {
    try {
      mkdirSync(path.dirname(loc.state), { recursive: true });
      writeJsonAtomic(loc.state, {
        running: false,
        pid: null,
        sessionId,
        lastTranslatedSeq,
        error: lastError,
        updatedAt: new Date().toISOString(),
        ...patch,
      });
    } catch {}
  };

  try {
    await withWorkerLock(loc.lock, async () => {
      acquired = true;
      process.on('SIGTERM', stop);
      process.on('SIGINT', stop);
      try {
        while (!controller.signal.aborted) {
          if (!force && !readTranslatorConfig({ env }).enabled) break;
          const swarm = board.getSwarmState(swarmId, { env });
          const existing = readJsonl(loc.chat);
          total = existing.length;
          const seenSeqs = new Set(existing.map(item => Number(item.seq)).filter(n => n > 0));
          const pending = untranslatedMessages(swarmId, env, seenSeqs);
          if (!pending.length) break;

          const chunk = pending.slice(0, 25);
          lastError = null;
          writeState({ running: true, pid: process.pid, error: null });

          const turnState = {
            sessionId,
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
          let failedMsg = null;
          try {
            await withConcurrencySlot(env, controller.signal, async () => {
              const adapter = resolveAdapter(BUILTIN_TRANSLATOR.engine, { repoRoot: swarm.repoRoot, env });
              const prompt = buildListenerPrompt({ swarm, unreadMessages: chunk, existingChat: existing.slice(-3) });
              const command = adapter.buildTurnCommand({
                prompt,
                cwd: swarm.repoRoot,
                sessionId,
                model: BUILTIN_TRANSLATOR.model,
                reasoningEffort: BUILTIN_TRANSLATOR.reasoningEffort,
                capability: 'readonly',
                extraArgs: ['--disable-slash-commands'],
                bin: adapter.provider.bin,
                workerName: 'listener',
                swarmId,
                bswarmBin,
              });
              const childEnv = {
                ...withPrependedPath(stripHostInternalEnv(env), repoBin),
                BSWARM_SWARM_ID: swarmId,
                BSWARM_AGENT: 'translator',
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
              if (turnState.sessionId) sessionId = turnState.sessionId;
              if (res.timedOut || Boolean(res.exitSignal) || Boolean(turnState.error) || controller.signal.aborted
                || turnState.turnFailed || (typeof res.code === 'number' && res.code !== 0) || !String(turnState.finalText || '').trim()) {
                failedMsg = turnState.errorSummary || turnState.error || `监听蜂翻译失败 (${res.code ?? res.exitSignal ?? (res.timedOut ? 'timeout' : 'empty')})`;
              }
            });
          } catch (error) {
            failedMsg = error.message;
          }
          if (failedMsg) {
            lastError = redactSecrets(String(failedMsg));
            writeState({ running: false, pid: null, error: lastError });
            break;
          }
          const entries = parseListenerChatEntries(turnState.finalText, chunk, swarm.members);
          for (const entry of entries) {
            const clean = redactSecrets(entry);
            const s = Number(clean.seq);
            if (seenSeqs.has(s)) continue;
            seenSeqs.add(s);
            appendJsonl(loc.chat, clean);
            added++;
            total++;
            if (s > lastTranslatedSeq) lastTranslatedSeq = s;
          }
          writeState({ running: true, pid: process.pid, error: null });
        }
      } finally {
        writeState({ running: false, pid: null });
      }
    });
  } finally {
    if (acquired) {
      process.removeListener('SIGTERM', stop);
      process.removeListener('SIGINT', stop);
    }
  }
  if (acquired && !controller.signal.aborted && !lastError) {
    try {
      const swarm = board.getSwarmState(swarmId, { env });
      if (!swarm.closed && (force || readTranslatorConfig({ env }).enabled)) {
        const seenSeqs = new Set(readJsonl(loc.chat).map(item => Number(item.seq)).filter(n => n > 0));
        if (untranslatedMessages(swarmId, env, seenSeqs).length) {
          await maybeTriggerTranslator(swarmId, env, { force });
        }
      }
    } catch {}
  }
  return { acquired, added, total, error: lastError };
}

export async function maybeTriggerTranslator(swarmId, env = process.env, { allowClosed = false, force = false } = {}) {
  if (!force && !readTranslatorConfig({ env }).enabled) return { queued: false, spawned: false };
  let state;
  try { state = board.getSwarmState(swarmId, { env }); } catch { return { queued: false, spawned: false }; }
  if (!state || (!allowClosed && state.closed)) return { queued: false, spawned: false };
  const loc = translatorLocations(swarmId, env);
  const existing = readJsonl(loc.chat);
  const seenSeqs = new Set(existing.map(item => Number(item.seq)).filter(n => n > 0));
  if (!untranslatedMessages(swarmId, env, seenSeqs).length) return { queued: false, spawned: false };
  const owner = readJsonSafe(path.join(loc.lock, 'owner.json'));
  if (alive(owner?.pid)) return { queued: true, spawned: false };
  const spawnDetached = Boolean(process.platform !== 'win32' || env?.BSWARM_HOST_DAEMON !== '1');
  const nodeBin = resolveNodeExecutable(env);
  const child = spawn(nodeBin, [workerFile, swarmId, '__translator__', ...(force ? ['--force'] : [])], {
    env,
    detached: spawnDetached,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.on('error', () => {});
  child.unref();
  return { queued: true, spawned: true, pid: child.pid };
}

export async function translateSwarmNow(swarmId, { env = process.env, forceRebuild = false } = {}) {
  const swarm = board.getSwarmState(swarmId, { env });
  const loc = translatorLocations(swarmId, env);
  if (forceRebuild) {
    await stopTranslatorProcess(swarmId, { env }).catch(() => {});
    mkdirSync(path.dirname(loc.chat), { recursive: true });
    writeFileSync(loc.chat, '', 'utf8');
    const prevState = readJsonSafe(loc.state, null);
    if (prevState) writeJsonAtomic(loc.state, { ...prevState, running: false, pid: null, sessionId: null, lastTranslatedSeq: 0, error: null });
  }
  const existing = forceRebuild ? [] : readJsonl(loc.chat);
  const seenSeqs = new Set(existing.map(item => Number(item.seq)).filter(n => n > 0));
  const pending = untranslatedMessages(swarmId, env, seenSeqs);
  if (!pending.length) {
    return { translated: 0, total: existing.length, mode: swarm.closed ? 'sync' : 'async', alreadyUpToDate: true };
  }
  if (!swarm.closed) {
    const wake = await maybeTriggerTranslator(swarmId, env, { force: true });
    return { ...wake, mode: 'async' };
  }
  const res = await runTranslatorLoop({ swarmId, env, force: true });
  if (!res.acquired) return { translated: 0, total: existing.length, mode: 'sync', alreadyRunning: true };
  if (res.error && res.added === 0) throw new Error(res.error);
  return { translated: res.added, total: res.total, mode: 'sync' };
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
  let preClosePids = {};
  try {
    const pre = board.getSwarmState(swarmId, { env });
    preClosePids = Object.fromEntries(Object.values(pre.members || {}).map(m => [m.name, m.pid || null]));
  } catch {}
  const closed = await board.closeSwarm(swarmId, { env });
  await stopAllBatchSchedulers(swarmId, { env }).catch(() => {});
  await stopTranslatorProcess(swarmId, { env }).catch(() => {});
  const cleanedWorktrees = [];
  const preservedWorktrees = [];
  for (const member of Object.values(closed.members || {})) {
    if (member.name === 'coordinator') continue;
    await stopWorkerProcess({ swarmId, memberName: member.name, env, fallbackPid: preClosePids[member.name] || null }).catch(() => {});
    if (!member.managed || !member.workspace || !existsSync(member.workspace)) continue;
    let clean = false;
    try { clean = isWorkspaceCleanForClose(member.workspace, { repoRoot: closed.repoRoot, baseCommit: member.baseCommit }); } catch {}
    if (clean) {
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

export async function closeSessionLaneAndCleanup(swarmId, { sessionId = null, closeProject = false, env = process.env } = {}) {
  const laneRes = await board.closeSessionLane(swarmId, { sessionId, closeProject, env });
  const cleanedWorktrees = [];
  const preservedWorktrees = [];
  let latestSwarm = board.getSwarmState(swarmId, { env });
  for (const item of laneRes.laneMembers || []) {
    latestSwarm = board.getSwarmState(swarmId, { env });
    const latestMember = latestSwarm.members?.[item.name];
    if (!latestMember || (latestMember.leaseVersion || 1) === item.leaseVersion) {
      await stopWorkerProcess({ swarmId, memberName: item.name, env, fallbackPid: item.pid || null }).catch(() => {});
    }
    if (item.managed && item.workspace && existsSync(item.workspace) && !item.quarantined) {
      let clean = false;
      try { clean = isWorkspaceCleanForClose(item.workspace, { repoRoot: latestSwarm.repoRoot, baseCommit: item.baseCommit }); } catch {}
      if (clean) {
        try { if (cleanupWorkspace({ ...item, repoRoot: latestSwarm.repoRoot, env })) cleanedWorktrees.push(item.name); else preservedWorktrees.push(item.name); }
        catch { preservedWorktrees.push(item.name); }
      } else preservedWorktrees.push(item.name);
    }
  }
  let prunedLogs = [];
  if (laneRes.closedProject === true) {
    await stopAllBatchSchedulers(swarmId, { env }).catch(() => {});
    await stopTranslatorProcess(swarmId, { env }).catch(() => {});
    prunedLogs = pruneClosedSwarmLogs(swarmId, { env });
  }
  return { ...laneRes, cleanup: { cleanedWorktrees, preservedWorktrees, prunedLogs } };
}
