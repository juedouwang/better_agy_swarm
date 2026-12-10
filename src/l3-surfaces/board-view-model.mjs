import { createHash } from 'node:crypto';
import { closeSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import * as board from '../l1-board/board.mjs';
import { getWorkspaceDiff, getWorkspaceChangeCount } from '../l1-board/worktree.mjs';
import { getSwarmDir } from '../l0-foundation/paths.mjs';
import { readJsonl } from '../l0-foundation/fs-atomic.mjs';
import { inferPostTaskState, resolveEffectiveTaskState } from '../l0-foundation/board-routing.mjs';
import { summarizeError } from '../l0-foundation/error-summary.mjs';
import { providerSummary, resolveAdapter } from '../l2-providers/registry.mjs';
import { divisionSummary } from '../l2-providers/divisions.mjs';
import { isNativeAntigravityMember } from '../l2-providers/adapters/antigravity.mjs';
import { isWorkerProcessAlive, readWorkerLog, readWorkerSummary, readListenerChat } from '../l2-providers/runner.mjs';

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
      return board.resolveSwarmId({ conversationId: conv, env: { ...env, BSWARM_SWARM_ID: '' } });
    } catch (error) {
      if (!error.message.startsWith('No active swarm')) throw error;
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
      seq: m.lastPostSeq || m.taskSeq || head || 0,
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
    const waitIdx = calls.findIndex(c => c?.name === 'swarm_wait' || c?.name === 'bswarm_wait');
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

export function resolveMemberError(m, summary = null) {
  const errorText = typeof m?.error === 'string' ? m.error : (m?.error ? JSON.stringify(m.error) : '');
  const summaryRaw = typeof summary?.rawError === 'string'
    ? summary.rawError
    : (summary?.rawError ? JSON.stringify(summary.rawError) : '');
  const summaryErr = typeof summary?.error === 'string'
    ? summary.error
    : (summary?.error ? JSON.stringify(summary.error) : '');
  const rawDetail = (summaryRaw || errorText || summaryErr || '').trim();
  const storedSummary = typeof m?.errorSummary === 'string' ? m.errorSummary.trim() : '';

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

export function enrichMembers(swarm, { head = 0, postStats = new Map(), messages = [], providers = [], divisions: suppliedDivisions, channels = [], unreadOf, env = process.env } = {}) {
  const divisions = suppliedDivisions || divisionSummary({ repoRoot: swarm?.repoRoot, env, providers });
  const workspaceCounts = new Map();
  const list = [];
  const { lastPost, lastMentionTo } = buildMessageActivityMaps(messages);
  const now = Date.now();
  for (const [name, m] of Object.entries(swarm?.members || {})) {
    const stats = postStats.get(name) || { posts: 0, lastPostSeq: 0, lastPostTime: '', lastPostTs: null };
    const engine = m.engine || 'antigravity';
    const external = name !== 'coordinator' && !isNativeAntigravityMember(m);
    const summary = external ? readWorkerSummary(swarm.swarmId, name, { env }) : null;
    const steps = Array.isArray(summary?.steps) ? summary.steps : [];
    const latestStep = steps.length ? steps[steps.length - 1] : null;
    const role = m.role || (name === 'coordinator' ? 'coordinator' : 'worker');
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
    const resolvedErr = resolveMemberError(m, summary);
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

    list.push({
      name,
      conversation_id: m.conversationId || '',
      conversationId: m.conversationId || null,
      model: m.model || '',
      role,
      department: m.department || (role === 'listener' ? 'listener' : null),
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
      changedFileCount: swarm?.closed || name === 'coordinator' || role === 'listener' || rawStatus === 'killed' ? null : changedFileCount(m, workspaceCounts),
      external,
      visual: { ...provider?.visual, accent: m.variantAccent || variant?.accent },
    });
  }
  if (!Object.hasOwn(swarm?.members || {}, 'listener')) {
    const chatRows = readListenerChat(swarm.swarmId, { limit: 500, env });
    if (chatRows.length > 0) {
      const listenerDiv = divisions.find(d => d.id === 'listener');
      const res = listenerDiv?.resolved || null;
      const eng = res?.engine || chatRows[0]?.engine || 'antigravity';
      const prov = providers.find(p => p.id === eng);
      list.push({
        name: 'listener',
        conversation_id: '',
        conversationId: null,
        model: res?.model || '',
        role: 'listener',
        department: 'listener',
        wake_mode: '',
        status: 'waiting',
        rawStatus: 'waiting',
        taskState: null,
        taskUpdatedAt: null,
        taskNote: null,
        taskSeq: 0,
        blockedOn: null,
        waitingOn: null,
        waitingSeq: null,
        wait_since: 0,
        last_read_seq: 0,
        unread: 0,
        killed: false,
        steps: 0,
        stepCount: 0,
        activity: '',
        activityKind: '',
        replied: false,
        replyAsk: '',
        narrator: false,
        roleWorker: true,
        listenerChatCount: chatRows.length,
        failure: null,
        transcriptMtime: 0,
        workspace_mode: 'inherit',
        mode: 'inherit',
        workspace: swarm.repoRoot || '',
        posts: 0,
        lastPostSeq: 0,
        lastPostTime: '',
        lastPostTs: null,
        channels: ['*'],
        engine: eng,
        variant: res?.variant || null,
        variantAccent: res?.accent || '#5fb88a',
        profile: res?.profile || null,
        reasoningEffort: res?.reasoningEffort || null,
        capability: 'readonly',
        branch: null,
        managed: false,
        sessionId: null,
        turnCount: 0,
        usage: null,
        stopReason: null,
        errorSummary: null,
        error: null,
        changedFileCount: null,
        external: true,
        syntheticListener: true,
        visual: { ...prov?.visual, accent: res?.accent || '#5fb88a' },
      });
    }
  }
  const rank = item => (item.role === 'coordinator' ? 0 : item.role === 'listener' ? 1 : 2);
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

function normalizeMessages(rawMessages, membersMap) {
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
    const control = m.control && typeof m.control === 'object' && !Array.isArray(m.control) ? m.control : null;
    if (control) {
      messages.push({ seq, agent, sender: agent, text, time, timestamp: time, ts, channel, control, mentions: [], recipients: [], all: false, done: false, refs: [] });
      continue;
    }
    nonControlCount++;
    if (firstPostTs === null && Number.isFinite(ts)) firstPostTs = ts;
    const all = /(?:^|[^\p{L}\p{N}_-])@all(?![\p{L}\p{N}_-])/iu.test(text);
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
    messages.push({
      seq, agent, sender: agent, text, time, timestamp: time, ts, channel, control: null,
      mentions, recipients, all, done: Boolean(m.done), refs: Array.isArray(m.refs) ? m.refs : [],
      ...(m.taskState ? { taskState: m.taskState } : {}),
      ...(m.taskUpdates && typeof m.taskUpdates === 'object' ? { taskUpdates: m.taskUpdates } : {}),
      ...(m.blockedOn ? { blockedOn: m.blockedOn } : {}),
      ...(m.turnId ? { turnId: m.turnId } : {}),
    });
  }
  return { messages, postStats, edges: [...edges.values()], nonControlCount, firstPostTs };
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
      head: 0,
      members: [],
      messages: [],
      channels: [],
      edges: [],
      graph: { nodes: [], edges: [] },
      plan: null,
      workstreams: [],
      taskSummary: computeTaskSummary([]),
      taskEvents: [],
      builtinOverview: true,
      graphTab: true,
      rawTab,
      narrator: null,
      narratorState: 'absent',
      listenerMeta: { active: false, count: 0 },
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
    if (computeEtag) empty.etag = createHash('sha256').update(JSON.stringify(empty)).digest('hex').slice(0, 32);
    return empty;
  }

  const rawMessages = board.readMessages(swarm.swarmId, { all: true, env: reqEnv });
  const taskEvents = typeof board.readTaskEvents === 'function' ? board.readTaskEvents(swarm.swarmId, { env: reqEnv }) : [];
  const { messages, postStats, edges, nonControlCount, firstPostTs } = normalizeMessages(rawMessages, swarm.members);
  const channels = buildChannelsList(swarm);
  const head = messages.length ? Math.max(swarm.lastSeq || 0, messages[messages.length - 1].seq) : (swarm.lastSeq || 0);
  const members = enrichMembers(swarm, { head, postStats, messages, providers, divisions, channels, env: reqEnv });
  const plan = resolvePlan(swarm, reqEnv, members);
  const workstreams = buildWorkstreams(swarm, members, plan, head);
  const taskSummary = computeTaskSummary(members);
  const systemAttention = buildSystemAttention(members, swarm);
  const engineHealth = computeEngineHealth(members);
  const member = resolveMemberForConversation(swarm, conv);
  const listenerMember = members.find(item => item.role === 'listener');
  const listenerMeta = {
    active: Boolean(listenerMember && !listenerMember.killed),
    count: listenerMember?.listenerChatCount || 0,
  };
  const rosterKey = createHash('sha256').update(JSON.stringify(members.map(m => [m.name, m.role, m.department, m.channels]))).digest('hex').slice(0, 32);

  const result = {
    conversationId: conv || null,
    swarm: swarm.swarmId,
    id: swarm.swarmId,
    activeSwarmId: swarm.swarmId,
    title: swarm.title || '',
    closed: Boolean(swarm.closed),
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
    taskSummary,
    taskEvents,
    builtinOverview: true,
    graphTab: true,
    rawTab,
    narrator: null,
    narratorState: 'absent',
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
  let rawMember = Object.hasOwn(swarm.members, name) ? swarm.members[name] : null;
  let syntheticListener = false;
  if ((!rawMember || name === 'coordinator') && name === 'listener') {
    const listenerDiv = divisionSummary({ repoRoot: swarm.repoRoot, env }).find(d => d.id === 'listener');
    const chatCount = readListenerChat(swarm_id, { limit: 1, env }).length;
    if (chatCount > 0 || listenerDiv?.effectiveMode === 'assigned') {
      syntheticListener = true;
      const res = listenerDiv?.resolved || null;
      rawMember = {
        name: 'listener',
        role: 'listener',
        department: 'listener',
        status: 'waiting',
        engine: res?.engine || 'antigravity',
        variant: res?.variant || null,
        variantAccent: res?.accent || '#5fb88a',
        model: res?.model || null,
        capability: 'readonly',
        workspace: swarm.repoRoot || '',
        mode: 'inherit',
        turnCount: 0,
      };
    }
  }
  if (!rawMember || name === 'coordinator') throw new Error('Unknown worker');
  const providers = providerSummary({ repoRoot: swarm.repoRoot, env, includeUnavailable: true });
  const provider = providers.find(p => p.id === rawMember.engine);
  const variant = provider?.variants?.find(v => v.id === rawMember.variant);
  const summary = syntheticListener ? readWorkerSummary(swarm_id, name, { env }) : readWorkerSummary(swarm_id, name, { env });
  const resolvedErr = resolveMemberError(rawMember, summary);
  const isListener = rawMember.role === 'listener' || rawMember.department === 'listener';
  const member = {
    ...rawMember,
    department: rawMember.department || (isListener ? 'listener' : null),
    capability: rawMember.capability || 'workspace',
    stopReason: resolvedErr.stopReason || null,
    errorSummary: resolvedErr.errorSummary || null,
    external: !isNativeAntigravityMember(rawMember),
    visual: { ...provider?.visual, accent: rawMember.variantAccent || variant?.accent },
  };
  const adapter = resolveAdapter(rawMember.engine, { repoRoot: swarm.repoRoot, env });
  let diff = null;
  if (include_diff && !isListener) {
    try { diff = getWorkspaceDiff(rawMember.workspace, { baseRef: rawMember.baseCommit || 'HEAD' }); }
    catch (error) { diff = { error: error.message }; }
  }
  const enrichedSummary = summary && !summary.rawError && resolvedErr.rawDetail && resolvedErr.rawDetail !== resolvedErr.errorSummary
    ? { ...summary, rawError: resolvedErr.rawDetail }
    : summary;
  return {
    member,
    summary: enrichedSummary,
    logs: readWorkerLog(swarm_id, name, { limit: log_limit, env }),
    listenerChat: isListener ? readListenerChat(swarm_id, { limit: Math.max(log_limit || 150, 300), env }) : [],
    directMessages: log_limit ? readJsonl(path.join(getSwarmDir(swarm_id, env), 'logs', `${name}.direct.jsonl`)).slice(-log_limit) : [],
    diff,
    takeoverCommand: member.external && !isListener ? (adapter.buildTakeoverCommand?.({ cwd: rawMember.workspace, sessionId: rawMember.sessionId, bin: adapter.provider.bin }) || null) : null,
    nativeTranscript: log_limit ? nativeTranscript(rawMember.conversationId, log_limit, env) : [],
  };
}

export function exportArchive(swarmId, env) {
  const swarm = board.getSwarmState(swarmId, { env });
  const roster = Object.values(swarm.members).map(member => `- ${member.name} (${member.engine}, ${member.status})`).join('\n');
  const diffs = Object.values(swarm.members).filter(member => member.name !== 'coordinator').map(member => {
    try {
      const diff = getWorkspaceDiff(member.workspace, { baseRef: member.baseCommit || 'HEAD' });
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
