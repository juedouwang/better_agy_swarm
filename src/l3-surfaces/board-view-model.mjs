import { createHash } from 'node:crypto';
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import * as board from '../l1-board/board.mjs';
import { listJobs } from '../l1-board/batch-store.mjs';
import { getWorkspaceDiff, getWorkspaceChangeCount } from '../l1-board/worktree.mjs';
import { getSwarmDir } from '../l0-foundation/paths.mjs';
import { readJsonl } from '../l0-foundation/fs-atomic.mjs';
import { isCheckpoint, extractMentions, inferPostTaskState, normalizeMemberCallsign, pickCallsign, resolveEffectiveTaskState } from '../l0-foundation/board-routing.mjs';
import { summarizeError } from '../l0-foundation/error-summary.mjs';
import { providerSummary, resolveAdapter } from '../l2-providers/registry.mjs';
import { divisionSummary, readTranslatorConfig } from '../l2-providers/divisions.mjs';
import { isNativeAntigravityMember } from '../l2-providers/adapters/antigravity.mjs';
import { isWorkerProcessAlive, readWorkerLog, readWorkerSummary, readListenerChat, readTranslatorStatus } from '../l2-providers/runner.mjs';

const changeCounts = new Map();
function changedFileCount(member, lookupCache = new Map()) {
  if (!member?.workspace) return null;
  const key = JSON.stringify([member.workspace, member.baseCommit]);
  if (lookupCache.has(key)) return lookupCache.get(key);
  const cached = changeCounts.get(key);
  if (cached && Date.now() - cached.time < 5000) { lookupCache.set(key, cached.count); return cached.count; }
  let count = null;
  try { count = getWorkspaceChangeCount(member.workspace, { baseRef: member.baseCommit || 'HEAD' }); } catch {}
  lookupCache.set(key, count);
  changeCounts.set(key, { count, time: Date.now() });
  if (changeCounts.size > 256) changeCounts.delete(changeCounts.keys().next().value);
  return count;
}

export function boardTimeMs(t) {
  if (!t) return null;
  const raw = String(t);
  const ms = Date.parse(raw.includes('T') ? raw : raw.replace(' ', 'T'));
  return Number.isFinite(ms) ? ms : null;
}

export function activeSwarmId(swarmId, env = process.env, { strictConversation = true, allowFallback = false } = {}) {
  if (swarmId) return board.resolveSwarmId({ swarmId, env });
  if (env.BSWARM_SWARM_ID) return board.resolveSwarmId({ env });
  const conv = env.ANTIGRAVITY_CONVERSATION_ID || '';
  if (conv) {
    try {
      const boundId = board.resolveSwarmId({ conversationId: conv, env: { ...env, BSWARM_SWARM_ID: '' } });
      try {
        const boundState = board.getSwarmState(boundId, { env });
        if (boundState.closed && boundState.repoRoot) {
          const liveRepoSwarm = board.findPersistentSwarmByRepo(boundState.repoRoot, { env });
          if (liveRepoSwarm && liveRepoSwarm.swarmId !== boundId) return liveRepoSwarm.swarmId;
        }
      } catch {}
      return boundId;
    } catch (error) {
      if (!error.message.startsWith('No active swarm')) throw error;
      const attached = board.listSwarms({ env })
        .filter(swarm => !swarm.closed && swarm.attachedSessions?.[conv])
        .sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''))[0];
      if (attached) return attached.swarmId;
      if (strictConversation) return null;
    }
  }
  if (!allowFallback) return null;
  const all = board.listSwarms({ env }).sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return (all.find(swarm => !swarm.closed) || all[0])?.swarmId || null;
}

export function resolveMemberForConversation(swarm, conversationId) {
  if (!swarm) return null;
  if (conversationId) {
    for (const member of Object.values(swarm.members || {})) {
      if (member?.conversationId === conversationId) return member.name;
    }
    if (swarm.conversationId === conversationId) return 'coordinator';
    return null;
  }
  return 'coordinator';
}

export function summarizeWorkerStep(step) {
  if (!step || typeof step !== 'object') return '';
  if (step.type === 'command_execution') {
    const cmd = step.command || step.cmd || '';
    return cmd ? `Run ${String(cmd).slice(0, 64)}` : 'Running command';
  }
  if (step.type === 'file_change') {
    const file = step.file || step.path || '';
    return file ? `Edit ${path.basename(String(file))}` : 'Editing file';
  }
  if (step.type === 'mcp_tool_call') {
    return step.tool ? `MCP ${step.tool}` : 'MCP tool call';
  }
  if (step.type === 'tool_use') {
    const p = step.input?.file_path || step.input?.path || '';
    return p ? `${step.name || 'Tool'} ${path.basename(String(p))}` : (step.name || 'Running tool');
  }
  if (step.type === 'reasoning') return 'Reasoning';
  if (step.type === 'agent_message' || step.type === 'text') return 'Drafting reply';
  return step.name || step.type || '';
}

export function stepActivityKind(step) {
  if (!step || typeof step !== 'object') return '';
  if (step.type === 'reasoning') return 'thinking';
  return 'tool';
}

export function formatSwarmSummary(s) {
  return {
    swarmId: s.swarmId,
    title: s.title || '',
    closed: Boolean(s.closed),
    updatedAt: s.updatedAt || '',
    lastSeq: s.lastSeq || 0,
    memberCount: Object.keys(s.members || {}).length,
    conversationId: s.conversationId || null,
  };
}

export function buildChannelsList(swarm, derivedChannels = []) {
  const byName = new Map();
  for (const ch of derivedChannels || []) {
    if (!ch?.name) continue;
    byName.set(ch.name, {
      name: ch.name,
      topic: typeof ch.topic === 'string' ? ch.topic : '',
      created_by: typeof ch.created_by === 'string' ? ch.created_by : '',
      archived: Boolean(ch.archived),
      members: Array.isArray(ch.members) ? [...ch.members] : [],
    });
  }
  for (const ch of Object.values(swarm?.channels || {})) {
    if (!ch?.name) continue;
    const existing = byName.get(ch.name);
    byName.set(ch.name, {
      name: ch.name,
      topic: typeof ch.topic === 'string' ? ch.topic : (existing?.topic || ''),
      created_by: typeof ch.created_by === 'string' ? ch.created_by : (existing?.created_by || 'coordinator'),
      archived: Boolean(ch.archived || existing?.archived),
      members: Array.isArray(ch.members) ? [...ch.members] : (existing?.members || []),
    });
  }
  return [...byName.values()];
}

export function memberChannelsOf(swarm, name, channelsList) {
  const chans = channelsList || buildChannelsList(swarm);
  if (!chans.length) return [];
  const member = swarm?.members?.[name];
  const role = member?.role || (name === 'coordinator' ? 'coordinator' : 'worker');
  if (role === 'coordinator' || role === 'narrator' || role === 'monitor' || role === 'listener') return ['*'];
  return chans.filter(ch => Array.isArray(ch.members) && ch.members.includes(name)).map(ch => ch.name);
}

export function computeTaskSummary(members) {
  const counts = { queued: 0, active: 0, review: 0, done: 0, blocked: 0, failed: 0, cancelled: 0, total: 0 };
  for (const m of members || []) {
    if (!m || m.name === 'coordinator' || m.role === 'coordinator' || m.narrator || m.roleWorker || (m.role && m.role !== 'worker')) continue;
    counts.total++;
    const ts = m.taskState || resolveEffectiveTaskState(m, { hasPost: (m.posts || m.lastPostSeq || 0) > 0 }) || 'queued';
    if (Object.hasOwn(counts, ts)) counts[ts]++;
  }
  return counts;
}

export function buildWorkstreams(swarm, enrichedMembers = [], plan = null, head = 0) {
  const tasks = plan?.tasks && typeof plan.tasks === 'object' ? plan.tasks : {};
  const list = [];
  for (const m of enrichedMembers || []) {
    if (!m || m.name === 'coordinator' || m.role === 'coordinator' || m.narrator || m.roleWorker || (m.role && m.role !== 'worker')) continue;
    const rawState = m.taskState || resolveEffectiveTaskState(m, { hasPost: (m.posts || m.lastPostSeq || 0) > 0 }) || 'queued';
    const rawMember = swarm?.members?.[m.name];
    const briefLine = String(rawMember?.brief || '').split('\n')[0].trim().slice(0, 120);
    const title = typeof tasks[m.name] === 'string' && tasks[m.name].trim()
      ? tasks[m.name].trim().slice(0, 120)
      : (briefLine || m.name);
    list.push({
      id: m.name,
      title,
      owners: [m.name],
      state: rawState,
      rawState,
      blocked_on: rawState === 'blocked' ? (m.blockedOn || m.waitingOn || 'coordinator') : null,
      note: m.taskNote || m.errorSummary || m.failure?.text || '',
      seq: m.lastPostSeq || m.taskSeq || 0,
    });
  }
  return list;
}

export function resolvePlan(swarm, env = process.env, enrichedMembers = null) {
  if (!swarm) return null;
  let stored = null;
  if (typeof board.readPlan === 'function') {
    try { stored = board.readPlan(swarm.swarmId, { env }); } catch {}
  } else {
    try {
      const parsed = JSON.parse(readFileSync(path.join(getSwarmDir(swarm.swarmId, env), 'plan.json'), 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) stored = parsed;
    } catch {}
  }
  if (stored) return stored;
  const rawWorkers = Object.values(swarm.members || {}).filter(m => m.name !== 'coordinator' && (m.role || 'worker') === 'worker');
  if (!rawWorkers.length && !swarm.title) return null;
  const tasks = {};
  for (const w of rawWorkers) {
    const firstLine = String(w.brief || '').split('\n')[0].trim().slice(0, 120);
    tasks[w.name] = firstLine || w.name;
  }
  const normalizedForSummary = Array.isArray(enrichedMembers)
    ? enrichedMembers
    : rawWorkers.map(w => ({
        ...w,
        taskState: resolveEffectiveTaskState(w, { hasPost: (w.lastPostSeq || 0) > 0 }),
      }));
  const summary = computeTaskSummary(normalizedForSummary);
  const line = swarm.closed
    ? [
        '已归档',
        summary.done ? `${summary.done}/${summary.total} 已完成` : '',
        summary.review ? `${summary.review} 待审查` : '',
        summary.failed ? `${summary.failed} 失败` : '',
        summary.cancelled ? `${summary.cancelled} 已取消` : '',
        `共 ${rawWorkers.length} 名成员`,
      ].filter(Boolean).join(' · ')
    : rawWorkers.length
      ? [
          `${summary.active} 工作中`,
          summary.review ? `${summary.review} 待审查` : '',
          `${summary.done} 已完成`,
          summary.blocked ? `${summary.blocked} 阻塞` : '',
          summary.failed ? `${summary.failed} 异常` : '',
          `共 ${rawWorkers.length} 名成员`,
        ].filter(Boolean).join(' · ')
      : '等待添加成员';
  return {
    goal: { title: swarm.title || swarm.swarmId, line },
    tasks,
    threads: rawWorkers.length
      ? [{ id: 't-workstreams', title: swarm.title || '任务线', goal: '', tasks: rawWorkers.map(w => w.name) }]
      : [],
  };
}

function summaryMtimeOf(swarmId, name, env) {
  try {
    return statSync(path.join(getSwarmDir(swarmId, env), 'logs', `${name}.summary.json`)).mtimeMs || 0;
  } catch {
    return 0;
  }
}

const TRANSCRIPT_TAIL_BYTES = 32 * 1024;
const TASKS_STOPPED_RE = /^\[Notice\] All your (?:subagents and )?background tasks have been stopped/;
const SAFE_CONV_ID_RE = /^[a-zA-Z0-9_-]{4,128}$/;
const nativeTrCache = new Map();

function findNativeTranscriptPath(conversationId, env) {
  if (!conversationId || typeof conversationId !== 'string' || !SAFE_CONV_ID_RE.test(conversationId)) return null;
  const root = path.join(env.HOME || env.USERPROFILE || homedir(), '.gemini');
  const preferred = path.join(root, 'antigravity', 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  try { statSync(preferred); return preferred; } catch {}
  try {
    for (const entry of readdirSync(root, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === 'antigravity') continue;
      const cand = path.join(root, entry.name, 'brain', conversationId, '.system_generated', 'logs', 'transcript.jsonl');
      try { statSync(cand); return cand; } catch {}
    }
  } catch {}
  return null;
}

function readTailLines(filePath, size) {
  const start = Math.max(0, size - TRANSCRIPT_TAIL_BYTES);
  const len = size - start;
  if (len <= 0) return [];
  const fd = openSync(filePath, 'r');
  try {
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, start);
    let text = buf.subarray(0, bytesRead).toString('utf8');
    if (start > 0) {
      const nl = text.indexOf('\n');
      text = nl >= 0 ? text.slice(nl + 1) : '';
    }
    return text.split('\n').filter(Boolean);
  } finally {
    closeSync(fd);
  }
}

function nativeTurnEnded(lines) {
  const results = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try { step = JSON.parse(lines[i]); } catch { return null; }
    if (!step || typeof step !== 'object') return null;
    if (step.type === 'SYSTEM_MESSAGE' && TASKS_STOPPED_RE.test(String(step.content || ''))) {
      return true;
    }
    if (step.type === 'ERROR_MESSAGE') return true;
    if (step.type === 'GENERIC') {
      results.unshift(step);
      continue;
    }
    if (step.type !== 'PLANNER_RESPONSE') return null;
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    if (calls.length === 0) return results.length === 0;
    const waitIdx = calls.findIndex(c => ['swarm_wait', 'bswarm_wait'].includes(c?.name) || (String(c?.name || '').endsWith('bswarm_board') && (c?.args?.action === 'wait' || c?.arguments?.action === 'wait')));
    return waitIdx >= 0 && results.length >= calls.length && results[waitIdx]?.status === 'DONE';
  }
  return null;
}

export function summarizeNativeTranscript(conversationId, env = process.env) {
  const filePath = findNativeTranscriptPath(conversationId, env);
  if (!filePath) return null;
  let st;
  try { st = statSync(filePath); } catch { return null; }
  const cacheKey = `${filePath}\0${st.mtimeMs}\0${st.size}`;
  const hit = nativeTrCache.get(filePath);
  if (hit && hit.key === cacheKey) return hit.value;
  let lines = [];
  try { lines = readTailLines(filePath, st.size); } catch { return null; }
  const idle = nativeTurnEnded(lines);
  let failure = null;
  let activity = '';
  let activityKind = '';
  for (let i = lines.length - 1; i >= 0; i--) {
    let step;
    try { step = JSON.parse(lines[i]); } catch { continue; }
    if (!step || typeof step !== 'object') continue;
    if (step.type === 'ERROR_MESSAGE') {
      const errText = String(step.error || step.content || 'Model error');
      const summarized = summarizeError(errText);
      failure = {
        kind: summarized.stopReason === 'quota_exhausted' ? 'quota' : 'error',
        stopReason: summarized.stopReason,
        text: summarized.errorSummary || errText.slice(0, 180),
        detail: errText,
      };
      break;
    }
    if (step.type === 'PLANNER_RESPONSE') {
      const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
      if (calls.length) {
        const lastCall = calls[calls.length - 1];
        activity = String(lastCall?.args?.toolSummary || lastCall?.name || '').slice(0, 80);
        activityKind = 'tool';
      } else if (step.thinking) {
        activity = String(step.thinking).split('\n')[0].slice(0, 80);
        activityKind = 'thinking';
      }
      break;
    }
  }
  const value = { idle, failure, activity, activityKind, mtime: st.mtimeMs || 0 };
  if (nativeTrCache.size > 256) nativeTrCache.clear();
  nativeTrCache.set(filePath, { key: cacheKey, value });
  return value;
}

function looksRawJsonError(text) {
  if (typeof text !== 'string') return false;
  const t = text.trim();
  return /^\s*[\[{]/.test(t) || /^Permission denied:\s*\[/i.test(t) || /"(?:name|tool_name|statusCode)"\s*:/.test(t);
}

export function resolveMemberError(m, summary = null, { rawStatus } = {}) {
  const errorText = typeof m?.error === 'string' ? m.error : (m?.error ? JSON.stringify(m.error) : '');
  const storedSummary = typeof m?.errorSummary === 'string' ? m.errorSummary.trim() : '';
  const hasStoredError = (rawStatus ?? m?.status) === 'error'
    || Boolean(errorText.trim() || storedSummary || (m?.stopReason && m.stopReason !== 'completed'));
  const summaryRaw = hasStoredError
    ? (typeof summary?.rawError === 'string' ? summary.rawError : (summary?.rawError ? JSON.stringify(summary.rawError) : ''))
    : '';
  const summaryErr = hasStoredError
    ? (typeof summary?.error === 'string' ? summary.error : (summary?.error ? JSON.stringify(summary.error) : ''))
    : '';
  const rawDetail = (summaryRaw || errorText || summaryErr || '').trim();

  if (storedSummary && !looksRawJsonError(storedSummary)) {
    return {
      stopReason: m.stopReason || null,
      errorSummary: storedSummary,
      rawDetail: rawDetail || storedSummary,
    };
  }
  const source = rawDetail || storedSummary;
  if (!source) {
    return { stopReason: m?.stopReason || null, errorSummary: null, rawDetail: '' };
  }
  const summarized = summarizeError(source);
  return {
    stopReason: m?.stopReason || summarized.stopReason || null,
    errorSummary: summarized.errorSummary || source.slice(0, 180),
    rawDetail: source,
  };
}

function buildMessageActivityMaps(messages) {
  const lastPost = new Map();
  const lastMentionTo = new Map();
  for (const msg of messages || []) {
    if (!msg || (msg.control && typeof msg.control === 'object')) continue;
    const seq = Number(msg.seq) || 0;
    const sender = String(msg.agent ?? msg.sender ?? '');
    if (sender) lastPost.set(sender, msg);
    const recipients = Array.isArray(msg.recipients) ? msg.recipients : (Array.isArray(msg.mentions) ? msg.mentions : []);
    for (const to of recipients) {
      if (to && to !== sender) lastMentionTo.set(to, Math.max(lastMentionTo.get(to) || 0, seq));
    }
  }
  return { lastPost, lastMentionTo };
}

function swarmSessions(swarm) {
  const sessions = [{ id: 'main', label: '\u4e3b\u7fa4', short: '\u4e3b\u7fa4', rgb: 'var(--sw-session-amber-rgb)', ownerConversationId: swarm.conversationId || null }];
  const colors = ['teal', 'violet', 'coral'];
  for (const ch of Object.values(swarm.channels || {})) {
    if (ch.kind !== 'huddle' || ch.archived) continue;
    sessions.push({ id: ch.name, label: ch.label || ch.name, short: ch.label || ch.name, topic: ch.topic || '',
      roundCount: ch.roundCount || 0, maxRounds: ch.maxRounds ?? null, pausedByRoundCap: Boolean(ch.pausedByRoundCap),
      ownerConversationId: ch.ownerConversationId || null, rgb: `var(--sw-session-${colors[(sessions.length - 1) % colors.length]}-rgb)` });
  }
  return sessions;
}

export function enrichMembers(swarm, { head = 0, postStats = new Map(), messages = [], providers = [], divisions: suppliedDivisions, channels = [], unreadOf, env = process.env } = {}) {
  const sessions = swarmSessions(swarm || {});
  const divisions = suppliedDivisions || divisionSummary({ repoRoot: swarm?.repoRoot, env, providers });
  const workspaceCounts = new Map();
  const usedCallsigns = new Set();
  for (const [memberName, item] of Object.entries(swarm?.members || {})) {
    if (memberName === 'coordinator') { usedCallsigns.add('Queen'); continue; }
    const valid = normalizeMemberCallsign(item?.callsign, memberName, [...usedCallsigns]);
    if (valid) usedCallsigns.add(valid);
  }
  const claimedCallsigns = new Set(['Queen']);
  const list = [];
  const { lastPost, lastMentionTo } = buildMessageActivityMaps(messages);
  const now = Date.now();
  for (const [name, m] of Object.entries(swarm?.members || {})) {
    const role = m.role || (name === 'coordinator' ? 'coordinator' : 'worker');
    if (role === 'listener') continue;
    const stats = postStats.get(name) || { posts: 0, lastPostSeq: 0, lastPostTime: '', lastPostTs: null };
    const engine = m.engine || 'antigravity';
    const external = name !== 'coordinator' && !isNativeAntigravityMember(m);
    const summary = external ? readWorkerSummary(swarm.swarmId, name, { env }) : null;
    const steps = Array.isArray(summary?.steps) ? summary.steps : [];
    const latestStep = steps.length ? steps[steps.length - 1] : null;
    const nativeTr = !external && m.conversationId ? summarizeNativeTranscript(m.conversationId, env) : null;
    const memberLastPost = lastPost.get(name) || null;
    const lastMentionSeq = lastMentionTo.get(name) || 0;
    const lastPostSignal = inferPostTaskState(memberLastPost);
    const postedDoneAfterWake = Boolean(
      memberLastPost
      && (lastPostSignal === 'review' || lastPostSignal === 'done' || memberLastPost.done)
      && (Number(memberLastPost.seq) || 0) >= lastMentionSeq,
    );

    let rawStatus = m.status || 'waiting';
    if (rawStatus !== 'killed') {
      if (swarm?.closed) {
        rawStatus = rawStatus === 'error' ? 'error' : 'waiting';
      } else if (rawStatus === 'working') {
        if (external) {
          const proc = isWorkerProcessAlive(swarm.swarmId, name, m, { env });
          if (!proc.alive) {
            if (m.pid != null) {
              rawStatus = summary?.exitStatus === 'error' ? 'error' : 'waiting';
            } else if (postedDoneAfterWake || summary?.exitStatus === 'waiting') {
              rawStatus = 'waiting';
            } else if (summary?.exitStatus === 'error') {
              rawStatus = 'error';
            } else if (!proc.hasPendingWakeup) {
              const joinedMs = boardTimeMs(m.joinedAt) ?? boardTimeMs(swarm.updatedAt) ?? now;
              if (now - joinedMs > 15000) rawStatus = 'waiting';
            }
          }
        } else if (name === 'coordinator') {
          if (nativeTr?.idle === true) rawStatus = 'waiting';
        } else {
          if (nativeTr && typeof nativeTr.idle === 'boolean') {
            rawStatus = nativeTr.idle ? (nativeTr.failure ? 'error' : 'waiting') : 'working';
          } else if (postedDoneAfterWake) {
            rawStatus = 'waiting';
          }
        }
      } else if (!external && name !== 'coordinator' && nativeTr) {
        if (nativeTr.failure) rawStatus = 'error';
        else if (nativeTr.idle === false) rawStatus = 'working';
      }
    }

    const status = rawStatus === 'killed' ? 'killed' : rawStatus === 'working' ? 'working' : 'waiting';
    const stepText = summarizeWorkerStep(latestStep);
    const activity = rawStatus === 'working'
      ? (external
        ? (stepText || (m.lastActivity ? String(m.lastActivity) : 'Running turn…'))
        : (nativeTr?.activity || (m.lastActivity ? String(m.lastActivity) : '')))
      : '';
    const activityKind = activity ? (external ? (latestStep ? stepActivityKind(latestStep) : 'tool') : (nativeTr?.activityKind || 'tool')) : '';
    const lastRead = Number(m.lastReadSeq) || 0;
    const memberChans = memberChannelsOf(swarm, name, channels);
    const unread = typeof unreadOf === 'function'
      ? unreadOf(name, role, memberChans, lastRead)
      : Math.max(0, head - lastRead);
    const provider = providers.find(p => p.id === engine);
    const variant = provider?.variants?.find(v => v.id === m.variant);
    const resolvedErr = resolveMemberError(m, summary, { rawStatus });
    const stopReason = resolvedErr.stopReason || nativeTr?.failure?.stopReason || null;
    const errorSummary = resolvedErr.errorSummary || (rawStatus === 'error' ? nativeTr?.failure?.text || null : null);
    const failure = rawStatus === 'error'
      ? {
          kind: stopReason === 'quota_exhausted' || nativeTr?.failure?.kind === 'quota' || /quota|429|402|rate.?limit|resource_exhausted|subscription.{0,40}ended/i.test(errorSummary || resolvedErr.rawDetail) ? 'quota' : 'error',
          text: errorSummary || 'Worker error',
          detail: resolvedErr.rawDetail || nativeTr?.failure?.detail || errorSummary || '',
        }
      : (!external && !swarm?.closed && rawStatus !== 'killed' && nativeTr?.failure
        ? { kind: nativeTr.failure.kind, text: nativeTr.failure.text, detail: nativeTr.failure.detail }
        : null);
    const transcriptMtime = external ? summaryMtimeOf(swarm.swarmId, name, env) : (nativeTr?.mtime || 0);
    const taskState = resolveEffectiveTaskState(m, { rawStatus, postedDoneAfterWake, hasPost: stats.posts > 0 });
    const blockedOn = taskState === 'blocked'
      ? (m.blockedOn || memberLastPost?.blockedOn || memberLastPost?.recipients?.[0] || 'coordinator')
      : null;
    const waitingOn = blockedOn;
    const waitingSeq = waitingOn ? (Number(m.taskSeq) || memberLastPost?.seq || 0) : null;
    const taskNote = m.taskNote || (rawStatus === 'error' ? (errorSummary || failure?.text || null) : null);

    const huddle = sessions.slice(1).find(session => {
      const ch = swarm.channels[session.id];
      return m.activeChannel === session.id || (ch.memberNames || ch.members || []).includes(name);
    });
    const isBusyNow = status === 'working' || ['queued', 'active'].includes(taskState);
    const isIdleStandby = !isBusyNow && (['done', 'cancelled'].includes(taskState) || m.activeChannel === null);
    const sessionGroup = name === 'coordinator' ? 'main' : huddle ? huddle.id : (isIdleStandby ? 'idle' : 'main');
    const session = sessions.find(item => item.id === sessionGroup);
    let callsign = name === 'coordinator'
      ? 'Queen'
      : normalizeMemberCallsign(m.callsign, name, [...claimedCallsigns]);
    if (!callsign) {
      callsign = pickCallsign([...usedCallsigns], { seed: swarm?.swarmId || swarm?.repoRoot });
      usedCallsigns.add(callsign);
    }
    claimedCallsigns.add(callsign);
    const changedFiles = swarm?.closed || name === 'coordinator' || role === 'listener' || rawStatus === 'killed' ? null : changedFileCount(m, workspaceCounts);
    const task = m.currentTaskId && swarm?.tasks && Object.hasOwn(swarm.tasks, m.currentTaskId) ? swarm.tasks[m.currentTaskId] : null;
    const activeGrant = swarm?.leadGrants && Object.hasOwn(swarm.leadGrants, name) && swarm.leadGrants[name]?.active ? swarm.leadGrants[name] : null;
    const effectiveDispatchStatus = task?.dispatchStatus || m.dispatchStatus || null;
    const effectiveUpstreamStale = Boolean(task?.upstreamStale || m.upstreamStale);
    const effectiveStaleUpstream = task?.staleUpstream || m.staleUpstream || [];
    const effectiveFailedStage = m.failedStage || null;
    const evidence = {
      files: typeof changedFiles === 'number' && changedFiles > 0 ? `${changedFiles} 文件改动` : (m.capability === 'readonly' ? '只读' : '无文件改动'),
      test: effectiveFailedStage || (effectiveUpstreamStale ? '上游已返工' : (effectiveDispatchStatus === 'ready_manual' ? '待确认派发' : (taskState || rawStatus || 'waiting'))),
      path: m.branch || (m.workspace ? path.basename(m.workspace) : (m.activeChannel || 'main')),
    };
    list.push({
      name,
      callsign,
      sessionGroup, sessionLabel: session?.label || '\u7a7a\u95f2\u5f85\u547d', sessionRgb: session?.rgb || 'var(--sw-session-idle-rgb)',
      boundaryNote: m.boundaryNote || null,
      conversation_id: m.conversationId || '',
      conversationId: m.conversationId || null,
      model: m.model || '',
      role,
      department: m.department || (role === 'listener' ? 'listener' : null),
      slotId: m.slotId || null, slotLabel: m.slotLabel || null,
      wake_mode: status === 'waiting' ? 'mentions' : '',
      status,
      rawStatus,
      taskState,
      taskUpdatedAt: m.taskUpdatedAt || null,
      taskNote,
      taskSeq: Number(m.taskSeq) || 0,
      blockedOn,
      waitingOn,
      waitingSeq,
      wait_since: Number(m.wait_since) || 0,
      last_read_seq: lastRead,
      unread,
      killed: rawStatus === 'killed',
      steps: steps.length || m.lastStepCount || 0,
      stepCount: steps.length || m.lastStepCount || 0,
      activity,
      activityKind,
      replied: false,
      replyAsk: '',
      narrator: role === 'narrator',
      roleWorker: role !== 'coordinator' && role !== 'worker',
      listenerChatCount: role === 'listener' ? readListenerChat(swarm.swarmId, { limit: 500, env }).length : 0,
      failure,
      transcriptMtime,
      workspace_mode: m.mode || 'inherit',
      mode: m.mode || 'inherit',
      workspace: m.workspace || '',
      posts: stats.posts || 0,
      lastPostSeq: stats.lastPostSeq || 0,
      lastPostTime: stats.lastPostTime || '',
      lastPostTs: stats.lastPostTs ?? null,
      channels: memberChans,
      engine,
      variant: m.variant || provider?.variants?.[0]?.id || null,
      variantAccent: m.variantAccent || variant?.accent || null,
      profile: m.profile || null,
      reasoningEffort: m.reasoningEffort || null,
      capability: m.capability || 'workspace',
      branch: m.branch || null,
      managed: Boolean(m.managed),
      sessionId: m.sessionId || null,
      turnCount: m.turnCount || 0,
      usage: summary?.usage || m.lastUsage || null,
      stopReason,
      errorSummary,
      error: m.error || null,
      changedFileCount: changedFiles,
      changedFilesCount: changedFiles,
      sessionOwner: m.sessionOwner || null,
      lastSessionOwner: m.lastSessionOwner || null,
      currentTaskId: m.currentTaskId || null,
      taskVersion: m.taskVersion || 1,
      leaseVersion: m.leaseVersion || 1,
      dispatchStatus: effectiveDispatchStatus,
      upstreamStale: effectiveUpstreamStale,
      staleUpstream: effectiveStaleUpstream,
      dependsOn: task?.dependsOn || [],
      parentLead: m.parentLead || null,
      leadChannel: activeGrant?.channel || null,
      failedStage: effectiveFailedStage,
      forkMode: m.forkMode || null,
      quarantined: Boolean(m.quarantined),
      evidence,
      external,
      visual: { ...provider?.visual, accent: m.variantAccent || variant?.accent },
    });
  }
  const rank = item => (item.role === 'coordinator' ? 0 : 2);
  list.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name));
  return list;
}

export function computeEngineHealth(members) {
  const byEngine = new Map();
  for (const m of members || []) {
    if (!m || m.killed || m.role === 'coordinator' || m.name === 'coordinator' || m.narrator || m.roleWorker) continue;
    const eng = String(m.engine || '').trim();
    if (!eng) continue;
    const isErr = m.rawStatus === 'error' || Boolean(m.failure);
    if (!isErr) continue;
    let bucket = byEngine.get(eng);
    if (!bucket) {
      bucket = { engine: eng, quota: [], permission: [], other: [], summary: '' };
      byEngine.set(eng, bucket);
    }
    const reason = m.stopReason || (m.failure?.kind === 'quota' ? 'quota_exhausted' : 'error');
    const summary = m.errorSummary || m.failure?.text || '';
    if (reason === 'quota_exhausted' || m.failure?.kind === 'quota') {
      bucket.quota.push(m.name);
      if (!bucket.summary && summary) bucket.summary = summary;
    } else if (reason === 'permission_blocked' || reason === 'aborted_loop') {
      bucket.permission.push(m.name);
      if (!bucket.summary && summary) bucket.summary = summary;
    } else {
      bucket.other.push(m.name);
      if (!bucket.summary && summary) bucket.summary = summary;
    }
  }
  const health = {};
  for (const [eng, b] of byEngine.entries()) {
    if (b.quota.length > 0) {
      health[eng] = {
        engine: eng,
        status: 'unhealthy',
        reason: 'quota_exhausted',
        label: '当前会话额度异常',
        count: b.quota.length,
        members: b.quota,
        summary: b.summary || 'Quota or subscription exhausted',
      };
    } else if (b.other.length >= 2) {
      health[eng] = {
        engine: eng,
        status: 'degraded',
        reason: 'repeated_error',
        label: '当前会话连续异常',
        count: b.other.length,
        members: b.other,
        summary: b.summary || 'Multiple worker failures',
      };
    } else if (b.permission.length > 0) {
      health[eng] = {
        engine: eng,
        status: 'advisory',
        reason: 'permission_blocked',
        label: '存在权限受阻',
        count: b.permission.length,
        members: b.permission,
        summary: b.summary || 'Permission request denied',
      };
    }
  }
  return health;
}

export function buildSystemAttention(members, swarm) {
  const out = [];
  const fallbackSince = boardTimeMs(swarm?.updatedAt) || Date.now();
  for (const m of members || []) {
    if (m.killed || m.narrator || m.roleWorker) continue;
    if (m.failure) {
      const kind = m.stopReason === 'quota_exhausted' || m.failure.kind === 'quota'
        ? 'quota'
        : m.stopReason === 'permission_blocked'
          ? 'permission'
          : 'error';
      out.push({
        id: `sys-${m.name}-${kind}`,
        kind,
        stopReason: m.stopReason || null,
        member: m.name,
        conversation_id: m.conversation_id || '',
        text: m.errorSummary || m.failure.text || 'Worker error',
        detail: m.failure.detail || '',
        since: m.transcriptMtime || fallbackSince,
      });
    }
  }
  return out;
}

function normalizeMessages(rawMessages, membersMap, translationMap = new Map(), swarm = {}) {
  const names = Object.keys(membersMap || {});
  const postStats = new Map();
  const edges = new Map();
  let nonControlCount = 0;
  let firstPostTs = null;
  const messages = [];

  for (const m of rawMessages || []) {
    const seq = Number(m.seq) || 0;
    const agent = String(m.agent ?? m.sender ?? '');
    const text = String(m.text ?? '');
    const time = m.time || m.timestamp || '';
    const ts = boardTimeMs(time);
    const channel = typeof m.channel === 'string' && m.channel ? m.channel : 'main';
    const sessionId = typeof m.sessionId === 'string' && m.sessionId.trim() ? m.sessionId : (swarm.channels?.[m.channel]?.ownerConversationId || 'legacy-main');
    const control = m.control && typeof m.control === 'object' && !Array.isArray(m.control) ? m.control : null;
    if (control) {
      messages.push({ seq, agent, sender: agent, text, time, timestamp: time, ts, channel, sessionId, isCheckpoint: false, failedStage: m.failedStage || null, control, mentions: [], recipients: [], all: false, done: false, refs: [] });
      continue;
    }
    nonControlCount++;
    if (firstPostTs === null && Number.isFinite(ts)) firstPostTs = ts;
    const all = extractMentions(text).names.includes('all');
    const recipients = Array.isArray(m.recipients) ? m.recipients : [];
    const mentions = Array.isArray(m.mentions) ? m.mentions : recipients.filter(n => names.includes(n));
    const stat = postStats.get(agent) || { posts: 0, lastPostSeq: 0, lastPostTime: '', lastPostTs: null };
    stat.posts++;
    stat.lastPostSeq = seq;
    stat.lastPostTime = time;
    stat.lastPostTs = ts;
    postStats.set(agent, stat);
    for (const to of recipients) {
      if (to === agent) continue;
      const key = `${agent}\0${to}`;
      const edge = edges.get(key) || { from: agent, to, count: 0, direct: 0, viaAll: 0, seqs: [] };
      edge.count++;
      if (all && !mentions.includes(to)) edge.viaAll++;
      else edge.direct++;
      edge.seqs.push(seq);
      edges.set(key, edge);
    }
    const tr = translationMap.get(seq);
    messages.push({
      seq, agent, sender: agent, text, time, timestamp: time, ts, channel, sessionId, isCheckpoint: Boolean(isCheckpoint(text)), failedStage: m.failedStage || null, control: null,
      mentions, recipients, all, done: Boolean(m.done), refs: Array.isArray(m.refs) ? m.refs : [],
      ...(tr ? { translation: { text: tr.text, mood: tr.mood || 'progress', to: tr.to || 'all', translatedAt: tr.translatedAt || '' } } : {}),
      ...(m.taskState ? { taskState: m.taskState } : {}),
      ...(m.taskUpdates && typeof m.taskUpdates === 'object' ? { taskUpdates: m.taskUpdates } : {}),
      ...(m.blockedOn ? { blockedOn: m.blockedOn } : {}),
      ...(m.turnId ? { turnId: m.turnId } : {}),
    });
  }
  return { messages, postStats, edges: [...edges.values()], nonControlCount, firstPostTs };
}

function conversationData(swarm, messages, members, conv) {
  const tasks = swarm.tasks || {};
  const leadGrants = swarm.leadGrants || {};
  const lanes = {};
  for (const [id, lane] of Object.entries(swarm.sessionLanes || {})) {
    lanes[id] = { ...lane, explicitLane: true };
  }
  if (swarm.conversationId && !lanes[swarm.conversationId]) {
    lanes[swarm.conversationId] = { active: !swarm.closed, primary: true };
  }
  for (const ch of Object.values(swarm.channels || {})) {
    if (ch.ownerConversationId && !lanes[ch.ownerConversationId]) {
      lanes[ch.ownerConversationId] = { active: !ch.archived, guest: true };
    }
  }
  for (const [id, attached] of Object.entries(swarm.attachedSessions || {})) {
    const owner = attached?.ownerConversationId || id;
    if (!lanes[owner]) lanes[owner] = { label: attached?.label || null, active: false, guest: true };
    else if (attached?.label && !lanes[owner].label) lanes[owner].label = attached.label;
  }
  if (messages.some(m => m.sessionId === 'legacy-main') || !Object.values(lanes).some(l => l.active !== false)) {
    lanes['legacy-main'] = { active: false };
  }
  const hasLiveGuestActivity = id => {
    const hasOpenChannel = Object.values(swarm.channels || {}).some(ch => !ch.archived && (ch.ownerConversationId || ch.sessionId) === id);
    const hasLiveMember = members.some(m => !m.killed && !['done', 'cancelled'].includes(m.taskState) && m.sessionOwner === id);
    return hasOpenChannel || hasLiveMember;
  };
  for (const [id, lane] of Object.entries(lanes)) {
    if (id === 'legacy-main') continue;
    if (lane.guest && !lane.explicitLane) lane.active = !swarm.closed && hasLiveGuestActivity(id);
  }
  const firstActive = Object.keys(lanes).find(id => id !== 'legacy-main' && lanes[id].active !== false);
  const dagEdges = Object.entries(tasks).flatMap(([id, t]) => (t.dependsOn || []).map(d => {
    const upstreamTaskId = typeof d === 'string' ? d : d.taskId;
    return { from: tasks[upstreamTaskId]?.assignee || upstreamTaskId, to: t.assignee, upstreamTaskId, downstreamTaskId: id, after: d.after || 'done', state: t.state, dispatchStatus: t.dispatchStatus || null, upstreamStale: Boolean(t.upstreamStale) };
  }));
  const conversations = Object.entries(lanes).map(([id, lane]) => {
    const active = id !== 'legacy-main' && !swarm.closed && lane.active !== false;
    const isCurrent = id !== 'legacy-main' && id === (conv || swarm.conversationId || firstActive);
    const isPrimary = id !== 'legacy-main' && id === swarm.conversationId;
    const kind = id === 'legacy-main' ? 'legacy' : isCurrent && active ? 'current' : active ? 'peer' : 'history';
    const owned = members.filter(m => (m.sessionOwner || m.lastSessionOwner) === id);
    const ownMessages = messages.filter(m => m.sessionId === id);
    const ids = new Set(ownMessages.map(m => m.channel));
    if (active && !lane.guest) ids.add('main');
    for (const [chId, ch] of Object.entries(swarm.channels || {})) {
      if ((ch.sessionId || ch.ownerConversationId || (ch.kind === 'huddle' ? null : 'legacy-main')) === id) ids.add(chId);
    }
    const chColors = ['teal', 'violet', 'coral'];
    let colorIdx = 0;
    const channels = [...ids].map(chId => {
      const ch = swarm.channels?.[chId] || {};
      const grant = Object.entries(leadGrants).find(([, g]) => g.active && g.channel === chId && g.sessionId === id);
      const lead = grant ? { ...grant[1], memberName: grant[1].memberName || grant[0] } : null;
      const chMsgs = ownMessages.filter(m => m.channel === chId);
      const memberSet = new Set(owned.filter(m => (m.channels || []).includes(chId) || m.activeChannel === chId).map(m => m.name));
      for (const m of chMsgs) if (m.sender) memberSet.add(m.sender);
      if (chId === 'main') memberSet.add('coordinator');
      const rgb = ch.rgb || (chId === 'main' ? 'var(--sw-session-amber-rgb)' : `var(--sw-session-${chColors[colorIdx++ % chColors.length]}-rgb)`);
      const chKind = chId === 'main' ? 'main' : ch.kind === 'huddle' ? 'huddle' : lead ? 'lead' : 'channel';
      const decision = (swarm.decisions || []).find(d => (d.huddle || d.channel) === chId && (!d.sessionId || d.sessionId === id)) || null;
      const workingCnt = owned.filter(m => ((m.channels || []).includes(chId) || m.activeChannel === chId) && m.status === 'working').length;
      const statusText = ch.statusText || (ch.archived ? '已归档' : chKind === 'huddle' ? `${ch.roundCount || 0}/${ch.maxRounds || 6} 轮` : lead ? `工头 ${lead.memberName}` : (workingCnt ? `${workingCnt} 工作中` : '待命'));
      return {
        id: chId, name: chId === 'main' ? '主群' : chId, kind: chKind, archived: Boolean(ch.archived), rgb,
        lead: lead?.memberName || null, topic: ch.topic || '', roundCount: ch.roundCount || 0, maxRounds: ch.maxRounds ?? null,
        pausedByRoundCap: Boolean(ch.pausedByRoundCap), decision, messageCount: chMsgs.length, members: [...memberSet], statusText,
        dag: Object.entries(tasks).filter(([, t]) => (t.sessionId || swarm.conversationId) === id && (t.channel || 'main') === chId).map(([taskId, t]) => ({
          taskId, name: t.assignee, state: t.state, dispatchStatus: t.dispatchStatus || null, upstreamStale: Boolean(t.upstreamStale), dependsOn: t.dependsOn || [],
        })),
      };
    });
    const firstNamedChannel = channels.find(ch => ch.id !== 'main');
    const resolvedLabel = id === 'legacy-main'
      ? '历史归档 · 旧版记录'
      : (lane.label || (isPrimary ? (swarm.title || '主会话') : (firstNamedChannel?.name || (isCurrent ? (swarm.title || '当前会话') : ('会话 ' + id.slice(0, 8))))));
    return {
      id, isCurrent, isPrimary, active,
      readOnly: id === 'legacy-main' || Boolean(swarm.closed) || !active || (Boolean(conv) && id !== conv),
      kind, label: resolvedLabel, channels, messageCount: ownMessages.length, lastTime: ownMessages.at(-1)?.time || null,
      alert: owned.some(m => !m.killed && (m.rawStatus === 'error' || m.status === 'error' || m.taskState === 'failed'))
        ? 'error'
        : owned.some(m => !m.killed && (['review', 'blocked'].includes(m.taskState) || m.upstreamStale || m.dispatchStatus === 'ready_manual'))
          ? 'warn'
          : null,
    };
  });
  const rank = { current: 0, peer: 1, history: 2, legacy: 3 };
  conversations.sort((a, b) => rank[a.kind] - rank[b.kind] || Number(b.isPrimary) - Number(a.isPrimary));
  return { conversations, tasks, leadGrants, dagEdges };
}

export function snapshot({ swarm_id, conversationId, since_seq = 0, etag, computeEtag = true } = {}, env = process.env) {
  const conv = conversationId ?? env.ANTIGRAVITY_CONVERSATION_ID ?? '';
  const reqEnv = conv ? { ...env, ANTIGRAVITY_CONVERSATION_ID: conv } : env;
  const activeId = activeSwarmId(swarm_id, reqEnv, { strictConversation: true, allowFallback: !conv });
  let swarm = null;
  if (activeId) {
    try { swarm = board.getSwarmState(activeId, { env: reqEnv }); } catch { swarm = null; }
  }
  const providers = providerSummary({ repoRoot: swarm?.repoRoot, env: reqEnv, includeUnavailable: true });
  const divisions = divisionSummary({ repoRoot: swarm?.repoRoot, env: reqEnv, providers });
  const translatorCfg = readTranslatorConfig({ env: reqEnv });
  const rawTab = reqEnv.BSWARM_RAW_TAB === '1' || reqEnv.BSWARM_RAW_TAB === 'true';

  if (!swarm) {
    const empty = {
      conversationId: conv || null,
      swarm: null,
      id: null,
      activeSwarmId: null,
      member: null,
      title: '',
      closed: false,
      persistent: false, queenBusy: false, decisions: [], sessions: [], conversations: [], tasks: {}, leadGrants: {}, dagEdges: [],
      head: 0,
      members: [],
      messages: [],
      channels: [],
      edges: [],
      graph: { nodes: [], edges: [] },
      plan: null,
      workstreams: [],
      jobs: [],
      taskSummary: computeTaskSummary([]),
      taskEvents: [],
      builtinOverview: true,
      graphTab: true,
      rawTab,
      narrator: null,
      narratorState: 'absent',
      translator: { enabled: translatorCfg.enabled, engine: translatorCfg.engine, model: translatorCfg.model, running: false, translatedCount: 0, pendingCount: 0, error: null },
      listenerMeta: { active: translatorCfg.enabled, count: 0 },
      view: { exists: false, json: null, html: null },
      allowedFiles: {},
      urlHosts: [],
      systemAttention: [],
      engineHealth: {},
      providers,
      divisions,
      delta: false,
      totalMessages: 0,
      messagesOffset: 0,
      nonControlCount: 0,
      firstPostTs: null,
    };
    if (computeEtag) {
      empty.etag = createHash('sha256').update(JSON.stringify(empty)).digest('hex').slice(0, 32);
      if (etag && etag === empty.etag) {
        return { conversationId: conv || null, swarm: null, id: null, activeSwarmId: null, member: null, unchanged: true, etag: empty.etag };
      }
    }
    return empty;
  }

  const rawMessages = board.readMessages(swarm.swarmId, { all: true, env: reqEnv });
  const translationRows = readListenerChat(swarm.swarmId, { limit: Math.max(2000, rawMessages.length), env: reqEnv });
  const translationMap = new Map();
  for (const row of translationRows) {
    const seqNum = Number(row?.seq);
    if (Number.isInteger(seqNum) && seqNum > 0 && typeof row?.text === 'string' && row.text.trim()) {
      translationMap.set(seqNum, row);
    }
  }
  const taskEvents = typeof board.readTaskEvents === 'function' ? board.readTaskEvents(swarm.swarmId, { env: reqEnv }) : [];
  const { messages, postStats, edges, nonControlCount, firstPostTs } = normalizeMessages(rawMessages, swarm.members, translationMap, swarm);
  const channels = buildChannelsList(swarm);
  const head = messages.length ? Math.max(swarm.lastSeq || 0, messages[messages.length - 1].seq) : (swarm.lastSeq || 0);
  const members = enrichMembers(swarm, { head, postStats, messages, providers, divisions, channels, env: reqEnv });
  const plan = resolvePlan(swarm, reqEnv, members);
  const workstreams = buildWorkstreams(swarm, members, plan, head);
  const taskSummary = computeTaskSummary(members);
  const systemAttention = buildSystemAttention(members, swarm);
  const engineHealth = computeEngineHealth(members);
  const member = resolveMemberForConversation(swarm, conv);
  const translatableMessages = messages.filter(m => !m.control && m.sender !== 'listener' && String(m.text || '').trim());
  const translatedCount = translatableMessages.filter(m => Boolean(m.translation)).length;
  const pendingCount = Math.max(0, translatableMessages.length - translatedCount);
  const tStatus = readTranslatorStatus(swarm.swarmId, { env: reqEnv });
  const translator = {
    enabled: translatorCfg.enabled,
    engine: translatorCfg.engine,
    model: translatorCfg.model,
    running: Boolean(tStatus.running),
    translatedCount,
    pendingCount: swarm.closed && !tStatus.running ? 0 : pendingCount,
    error: tStatus.error || null,
  };
  const listenerMeta = {
    active: translatorCfg.enabled,
    count: translatedCount,
  };
  const rosterKey = createHash('sha256').update(JSON.stringify(members.map(m => [m.name, m.role, m.department, m.channels]))).digest('hex').slice(0, 32);

  const result = {
    conversationId: conv || null,
    swarm: swarm.swarmId,
    id: swarm.swarmId,
    activeSwarmId: swarm.swarmId,
    title: swarm.title || '',
    closed: Boolean(swarm.closed),
    persistent: Boolean(swarm.persistent), queenBusy: board.isMainQueenBusy(swarm),
    decisions: Array.isArray(swarm.decisions) ? swarm.decisions : [], sessions: swarmSessions(swarm),
    ...conversationData(swarm, messages, members, conv),
    repoRoot: swarm.repoRoot || '',
    dir: getSwarmDir(swarm.swarmId, reqEnv),
    member,
    head,
    rosterKey,
    members,
    messages,
    channels,
    edges,
    graph: { nodes: members, edges },
    plan,
    workstreams,
    jobs: listJobs(swarm.swarmId, { env: reqEnv }),
    taskSummary,
    taskEvents,
    builtinOverview: true,
    graphTab: true,
    rawTab,
    narrator: null,
    narratorState: 'absent',
    translator,
    listenerMeta,
    view: { exists: false, json: null, html: null },
    allowedFiles: {},
    urlHosts: [],
    systemAttention,
    engineHealth,
    providers,
    divisions,
    delta: false,
    totalMessages: messages.length,
    messagesOffset: 0,
    nonControlCount,
    firstPostTs,
  };
  if (computeEtag) result.etag = createHash('sha256').update(JSON.stringify(result)).digest('hex').slice(0, 32);
  if (since_seq > 0) {
    result.messages = messages.filter(message => message.seq > since_seq);
    result.delta = true;
    result.since = since_seq;
  }
  if (computeEtag && etag && etag === result.etag) {
    return {
      conversationId: conv || null,
      swarm: swarm.swarmId,
      id: swarm.swarmId,
      activeSwarmId: swarm.swarmId,
      member,
      unchanged: true,
      etag: result.etag,
    };
  }
  return result;
}

function optionalRead(fn) {
  try { return fn(); } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return [];
    throw error;
  }
}

function nativeTranscript(conversationId, limit, env) {
  if (!conversationId || typeof conversationId !== 'string' || !SAFE_CONV_ID_RE.test(conversationId)) return [];
  const root = path.join(env.HOME || env.USERPROFILE || homedir(), '.gemini');
  return optionalRead(() => readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry =>
    optionalRead(() => readFileSync(path.join(root, entry.name, 'brain', conversationId, '.system_generated/logs/transcript.jsonl'), 'utf8')
      .split('\n').filter(Boolean).slice(-limit).map(line => { try { return JSON.parse(line); } catch { return { text: line }; } })))).slice(-limit);
}

export function workerDetail({ swarm_id, name, log_limit = 100, include_diff = true }, env = process.env) {
  const swarm = board.getSwarmState(swarm_id, { env });
  const rawMember = Object.hasOwn(swarm.members, name) ? swarm.members[name] : null;
  if (!rawMember || name === 'coordinator') throw new Error('Unknown worker');
  const providers = providerSummary({ repoRoot: swarm.repoRoot, env, includeUnavailable: true });
  const provider = providers.find(p => p.id === rawMember.engine);
  const variant = provider?.variants?.find(v => v.id === rawMember.variant);
  const summary = readWorkerSummary(swarm_id, name, { env });
  const resolvedErr = resolveMemberError(rawMember, summary);
  const task = rawMember.currentTaskId && swarm.tasks && Object.hasOwn(swarm.tasks, rawMember.currentTaskId) ? swarm.tasks[rawMember.currentTaskId] : null;
  const activeGrant = swarm.leadGrants && Object.hasOwn(swarm.leadGrants, name) && swarm.leadGrants[name]?.active ? swarm.leadGrants[name] : null;
  let diff = null;
  if (include_diff) {
    try { diff = getWorkspaceDiff(rawMember.workspace || swarm.repoRoot, { baseRef: rawMember.baseCommit || 'HEAD' }); }
    catch (error) { diff = { error: error.message }; }
  }
  const changedCount = Array.isArray(diff?.changedFiles) ? diff.changedFiles.length : 0;
  const evidence = {
    files: changedCount > 0 ? `${changedCount} 文件改动` : (rawMember.capability === 'readonly' ? '只读' : '无文件改动'),
    test: rawMember.failedStage || ((task?.upstreamStale || rawMember.upstreamStale) ? '上游已返工' : ((task?.dispatchStatus || rawMember.dispatchStatus) === 'ready_manual' ? '待确认派发' : (rawMember.taskState || rawMember.status || 'waiting'))),
    path: rawMember.branch || (rawMember.workspace ? path.basename(rawMember.workspace) : (rawMember.activeChannel || 'main')),
  };
  const member = {
    ...rawMember,
    department: rawMember.department || null,
    slotId: rawMember.slotId || null, slotLabel: rawMember.slotLabel || null,
    capability: rawMember.capability || 'workspace',
    stopReason: resolvedErr.stopReason || null,
    errorSummary: resolvedErr.errorSummary || null,
    dispatchStatus: task?.dispatchStatus || rawMember.dispatchStatus || null,
    upstreamStale: Boolean(task?.upstreamStale || rawMember.upstreamStale),
    staleUpstream: task?.staleUpstream || rawMember.staleUpstream || [],
    dependsOn: task?.dependsOn || [],
    leadChannel: activeGrant?.channel || null,
    quarantined: Boolean(rawMember.quarantined),
    changedFilesCount: changedCount,
    evidence,
    external: !isNativeAntigravityMember(rawMember),
    visual: { ...provider?.visual, accent: rawMember.variantAccent || variant?.accent },
  };
  let adapter = null;
  if (member.external) {
    try { adapter = resolveAdapter(rawMember.engine, { repoRoot: swarm.repoRoot, env }); } catch { adapter = null; }
  }
  const enrichedSummary = summary && !summary.rawError && resolvedErr.rawDetail && resolvedErr.rawDetail !== resolvedErr.errorSummary
    ? { ...summary, rawError: resolvedErr.rawDetail }
    : summary;
  return {
    member,
    task,
    evidence,
    summary: enrichedSummary,
    logs: readWorkerLog(swarm_id, name, { limit: log_limit, env }),
    listenerChat: [],
    directMessages: log_limit ? readJsonl(path.join(getSwarmDir(swarm_id, env), 'logs', `${name}.direct.jsonl`)).slice(-log_limit) : [],
    diff,
    takeoverCommand: member.external ? (adapter?.buildTakeoverCommand?.({ cwd: rawMember.workspace || swarm.repoRoot, sessionId: rawMember.sessionId, bin: adapter.provider?.bin }) || null) : null,
    nativeTranscript: log_limit ? nativeTranscript(rawMember.conversationId, log_limit, env) : [],
  };
}

export function exportArchive(swarmId, env) {
  const swarm = board.getSwarmState(swarmId, { env });
  const roster = Object.values(swarm.members).map(member => `- ${member.name} (${member.engine}, ${member.status})`).join('\n');
  const diffs = Object.values(swarm.members).filter(member => member.name !== 'coordinator').map(member => {
    try {
      const diff = getWorkspaceDiff(member.workspace || swarm.repoRoot, { baseRef: member.baseCommit || 'HEAD' });
      return `### ${member.name}\n\n${diff.diffStat || diff.statusShort || 'No changes'}\n`;
    } catch (error) { return `### ${member.name}\n\nDiff unavailable. ${error.message}\n`; }
  }).join('\n');
  const transcript = board.readMessages(swarmId, { all: true, env }).map(message =>
    `### #${message.seq} ${message.sender} · ${message.timestamp}\n\n${message.text}\n`).join('\n');
  return { markdown: `# ${swarm.title || swarm.swarmId}\n\n## Roster\n\n${roster}\n\n## Diffs\n\n${diffs}\n## Board transcript\n\n${transcript}` };
}

export function readRawFiles(swarmId, env) {
  const dir = getSwarmDir(swarmId, env);
  let members = '';
  let boardText = '';
  let planText = '';
  try { members = readFileSync(path.join(dir, 'members.json'), 'utf8'); } catch {}
  try { boardText = readFileSync(path.join(dir, 'board.jsonl'), 'utf8'); } catch {}
  try { planText = readFileSync(path.join(dir, 'plan.json'), 'utf8'); } catch {}
  return { members, board: boardText, view: '', plan: planText };
}
