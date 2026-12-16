import { randomUUID, createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, realpathSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { getSwarmDir, getSwarmsRoot, getConvIndexPath, getRepoIndexPath, normalizeRepoKey, deriveProjectSwarmId, assertSafeId, isSafeId, isSafeMemberName } from '../l0-foundation/paths.mjs';
import { writeJsonAtomic, appendJsonl, readJsonSafe, readJsonl, repairJsonlTailAndReadLast, withDirLock } from '../l0-foundation/fs-atomic.mjs';
import {
  pickCallsign, normalizeMemberCallsign, resolveRecipients, isDone, isCheckpoint, extractRefs, isMessageVisibleTo,
  TASK_STATES, WORKER_POST_TASK_STATES, TERMINAL_TURN_STATES, DEPARTMENTS, parsePostTaskSignal,
} from '../l0-foundation/board-routing.mjs';
import { STOP_REASONS } from '../l0-foundation/error-summary.mjs';
import {
  statusError, normalizeDependsOn, computeInitialDagStatus,
  clearStaleIfUpstreamsSettled, evaluateDagAfterTransition, assertLeadAuthority, withRepoIntegrationLock,
} from './orchestration.mjs';
export { assertLeadAuthority, withRepoIntegrationLock };

const VALID_CAPABILITIES = new Set(['readonly', 'workspace', 'full']);
const VALID_STOP_REASONS = new Set([...STOP_REASONS, 'circuit_open', 'quota_exhausted', 'permission_denied', 'unverifiable_process']);
const VALID_DEPARTMENTS = new Set(DEPARTMENTS);
const TASK_STATE_SET = new Set(TASK_STATES);
const WORKER_POST_TASK_STATE_SET = new Set([...WORKER_POST_TASK_STATES, 'done']);
const TERMINAL_STATE_SET = new Set(TERMINAL_TURN_STATES);
const REOPENABLE_STATES = new Set(['queued', 'review', 'done', 'blocked', 'failed']);
const MAX_PLAN_BYTES = 64 * 1024;

function statePath(id, env) { return path.join(getSwarmDir(id, env), 'members.json'); }
function boardPath(id, env) { return path.join(getSwarmDir(id, env), 'board.jsonl'); }
function taskEventsPath(id, env) { return path.join(getSwarmDir(id, env), 'task-events.jsonl'); }
function planPath(id, env) { return path.join(getSwarmDir(id, env), 'plan.json'); }
function isPlainObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function isWorkerMember(member) { return Boolean(member && member.name !== 'coordinator' && (member.role || 'worker') === 'worker'); }
function clipNote(note) { return typeof note === 'string' && note.trim() ? note.trim().slice(0, 240) : null; }
function readConvIndex(env) {
  const raw = readJsonSafe(getConvIndexPath(env), {});
  return isPlainObject(raw) ? raw : {};
}
function recordTaskEvent(state, { member, from, to, seq, actor = 'system', reason = 'update', note = null, blockedOn = null, turnId = null, force = false }, env) {
  if (!to || (!force && from === to)) return null;
  const event = {
    ts: new Date().toISOString(),
    seq: seq ?? (state.lastSeq || 0),
    member,
    from: from ?? null,
    to,
    actor,
    reason,
    ...(note ? { note } : {}),
    ...(blockedOn ? { blockedOn } : {}),
    ...(turnId ? { turnId } : {}),
  };
  appendJsonl(taskEventsPath(state.swarmId, env), event);
  return event;
}
function validatePlan(plan) {
  if (!isPlainObject(plan)) throw new Error('Plan must be a JSON object');
  if (plan.goal !== undefined && plan.goal !== null) {
    if (!isPlainObject(plan.goal)) throw new Error('Plan goal must be an object');
    if (plan.goal.title !== undefined && typeof plan.goal.title !== 'string') throw new Error('Plan goal.title must be a string');
    if (plan.goal.line !== undefined && typeof plan.goal.line !== 'string') throw new Error('Plan goal.line must be a string');
  }
  if (plan.tasks !== undefined && plan.tasks !== null) {
    if (!isPlainObject(plan.tasks)) throw new Error('Plan tasks must be a string map');
    for (const value of Object.values(plan.tasks)) {
      if (typeof value !== 'string') throw new Error('Plan tasks values must be strings');
    }
  }
  if (plan.threads !== undefined && plan.threads !== null) {
    if (!Array.isArray(plan.threads)) throw new Error('Plan threads must be an array');
    for (const thread of plan.threads) {
      if (!isPlainObject(thread)) throw new Error('Plan thread entries must be objects');
      if (thread.id !== undefined && typeof thread.id !== 'string') throw new Error('Plan thread.id must be a string');
      if (thread.title !== undefined && typeof thread.title !== 'string') throw new Error('Plan thread.title must be a string');
      if (thread.goal !== undefined && typeof thread.goal !== 'string') throw new Error('Plan thread.goal must be a string');
      if (thread.tasks !== undefined && (!Array.isArray(thread.tasks) || thread.tasks.some(item => typeof item !== 'string'))) {
        throw new Error('Plan thread.tasks must be a string array');
      }
    }
  }
  if (Buffer.byteLength(`${JSON.stringify(plan, null, 2)}\n`, 'utf8') > MAX_PLAN_BYTES) {
    throw new Error('Plan exceeds 64KB limit');
  }
}
export function getSwarmState(swarmId, { env = process.env } = {}) {
  const state = readJsonSafe(statePath(swarmId, env));
  if (!isPlainObject(state) || typeof state.swarmId !== 'string') throw new Error(`Unknown or corrupt swarm: ${swarmId}`);
  return state;
}
function pruneIdempotency(state) {
  if (state.idempotency) {
    const cutoff = Date.now() - 86400000;
    const entries = Object.entries(state.idempotency).filter(([, entry]) => Date.parse(entry.createdAt) >= cutoff)
      .sort((a, b) => Date.parse(a[1].createdAt) - Date.parse(b[1].createdAt)).slice(-500);
    state.idempotency = Object.fromEntries(entries);
  }
}
function save(state, env) {
  state.updatedAt = new Date().toISOString();
  pruneIdempotency(state);
  writeJsonAtomic(statePath(state.swarmId, env), state);
}
async function mutate(id, options, fn, { allowClosed = false } = {}) {
  const env = options.env || process.env;
  if (!existsSync(statePath(id, env))) throw new Error(`Unknown or corrupt swarm: ${id}`);
  return withDirLock(path.join(getSwarmDir(id, env), '.lock'), () => {
    const state = getSwarmState(id, { env });
    state.tasks ||= {};
    state.leadGrants ||= {};
    state.sessionLanes ||= {};
    pruneIdempotency(state);
    reconcileBoardTail(state, env);
    if (state.closed && !allowClosed) throw new Error('Swarm is closed');
    const result = fn(state, env);
    if (!result?.idempotentReplay) save(state, env);
    return result ?? state;
  });
}
function postReceipt(rec, recovered = false) {
  return { seq: rec.seq, timestamp: rec.timestamp, sender: rec.sender, channel: rec.channel,
    recipients: rec.recipients || [], taskState: rec.taskState ?? null, taskUpdates: rec.taskUpdates ?? null,
    done: Boolean(rec.done), ...(recovered ? { recovered: true } : {}) };
}
function reconcileBoardTail(state, env) {
  const file = boardPath(state.swarmId, env);
  const { lastRecord } = repairJsonlTailAndReadLast(file);
  const lastSeq = state.lastSeq || 0;
  if (!(lastRecord?.seq > lastSeq)) return;
  state.idempotency ||= {};
  for (const rec of readJsonl(file).filter(item => Number.isSafeInteger(item.seq) && item.seq > lastSeq).sort((a, b) => a.seq - b.seq)) {
    const sender = state.members[rec.sender];
    if (rec.taskSnapshots) {
      for (const [name, snapshot] of Object.entries(rec.taskSnapshots)) {
        const member = state.members[name];
        if (!member) continue;
        if (member.currentTaskId !== snapshot.currentTaskId) {
          if (!snapshot.task || !FINAL_TASK_STATES.has(member.taskState) || snapshot.task.leaseVersion <= (member.leaseVersion || 1)) continue;
          member.currentTaskId = snapshot.currentTaskId;
          member.leaseVersion = snapshot.task.leaseVersion;
        }
        Object.assign(member, snapshot.member);
        if (snapshot.task) state.tasks[snapshot.task.taskId] = snapshot.task;
      }
    } else {
      for (const [name, raw] of Object.entries(rec.taskUpdates || {})) {
        const target = state.members[name];
        if (!target) continue;
        const spec = typeof raw === 'string' ? { state: raw } : raw;
        if (spec?.state && TASK_STATE_SET.has(spec.state)) applyTaskTransition(state, target, spec.state, { seq: rec.seq, now: rec.timestamp, note: spec.note, blockedOn: spec.blockedOn });
      }
      if (sender && isWorkerMember(sender) && !rec.control && sender.taskState !== 'cancelled') {
        let next = rec.taskState || (REOPENABLE_STATES.has(sender.taskState) ? 'active' : null);
        if (next === 'done') next = 'review';
        if (next && TASK_STATE_SET.has(next)) applyTaskTransition(state, sender, next, { seq: rec.seq, now: rec.timestamp, note: ['blocked', 'failed'].includes(next) ? rec.text : null, blockedOn: rec.blockedOn });
      }
    }
    if (sender) {
      sender.lastPostSeq = rec.seq;
      if (!sender.pid) sender.status = (rec.done || rec.taskState && TERMINAL_STATE_SET.has(rec.taskState) || sender.taskState === 'cancelled') ? 'waiting' : 'working';
    }
    const discussion = state.channels?.[rec.channel];
    if (rec.sender !== 'coordinator' && !rec.control && discussion?.kind === 'huddle') {
      discussion.roundCount = (discussion.roundCount || 0) + 1;
      if (discussion.roundCount >= discussion.maxRounds) discussion.pausedByRoundCap = true;
    }
    state.lastSeq = rec.seq;
    if (rec.requestId) {
      const callerKey = rec.callerKey || rec.sender;
      const action = rec.action || 'post';
      state.idempotency[`${callerKey}:${action}:${rec.requestId}`] = { requestId: rec.requestId, callerKey, action,
        payloadHash: rec.payloadHash, createdAt: rec.timestamp, seq: rec.seq, response: postReceipt(rec, true) };
    }
  }
  save(state, env);
}
const FINAL_TASK_STATES = new Set(['done', 'cancelled']);
function conflict(message) { return Object.assign(new Error(`409 ${message}`), { statusCode: 409 }); }
function checkVersion(member, guards = {}) {
  if (guards.taskId !== undefined && guards.taskId !== member.currentTaskId ||
      guards.taskVersion !== undefined && guards.taskVersion !== member.taskVersion) throw conflict('Stale Task Version');
  if (guards.leaseVersion !== undefined && guards.leaseVersion !== member.leaseVersion) throw conflict('Stale Lease Version');
}
function createMemberTask(state, member, leaseVersion, { dependsOn = [], autoDispatch = true, parentLead = null, grantVersion = null, sessionId = null, channel = null, dagInit = null } = {}) {
  const now = new Date().toISOString();
  const taskId = randomUUID();
  const resolvedSession = sessionId || member.sessionOwner || state.conversationId || null;
  const resolvedChannel = channel || member.activeChannel || 'main';
  const init = dagInit || { taskState: member.taskState, dispatchStatus: 'dispatched', dispatchClaimed: true, readyAt: null, readyCycle: 0, blockedOn: member.blockedOn || null };
  Object.assign(member, {
    currentTaskId: taskId, taskVersion: 1, leaseVersion, leaseReleased: false,
    taskState: init.taskState, dispatchStatus: init.dispatchStatus, blockedOn: init.blockedOn ?? null,
    ...(parentLead ? { parentLead, grantVersion: grantVersion ?? null } : {}),
  });
  state.tasks[taskId] = {
    taskId, taskVersion: 1, sessionId: resolvedSession,
    channel: resolvedChannel, assignee: member.name, leaseVersion, brief: member.brief,
    state: member.taskState, dispatchStatus: init.dispatchStatus, dispatchClaimed: Boolean(init.dispatchClaimed),
    autoDispatch: autoDispatch !== false, dependsOn: [...dependsOn], upstreamStale: false,
    staleUpstream: [], blockedOn: member.blockedOn || null, note: member.taskNote || null,
    parentLead: parentLead || null, grantVersion: grantVersion ?? null,
    createdAt: now, updatedAt: member.taskUpdatedAt || now, readyAt: init.readyAt || null, readyCycle: init.readyCycle || 0, seq: member.taskSeq || 0,
  };
  return state.tasks[taskId];
}
function syncMemberTask(state, member) {
  const task = state.tasks?.[member.currentTaskId];
  if (!task || task.assignee !== member.name) return;
  Object.assign(task, { state: member.taskState, taskVersion: member.taskVersion, dispatchStatus: member.dispatchStatus,
    updatedAt: member.taskUpdatedAt, seq: member.taskSeq, blockedOn: member.blockedOn ?? null, note: member.taskNote ?? null });
  if (FINAL_TASK_STATES.has(member.taskState)) member.leaseReleased = true;
}
function applyTaskTransition(state, member, nextState, options = {}) {
  const now = options.now || new Date().toISOString();
  const prevState = member.taskState ?? null;
  const prevTaskId = member.currentTaskId || null;
  const prevVersion = member.taskVersion || 1;
  if (nextState === 'done' && prevTaskId && state.tasks?.[prevTaskId]?.upstreamStale === true && options.ackStale !== true) {
    throw conflict('Upstream Rework Stale');
  }
  if (prevTaskId && FINAL_TASK_STATES.has(prevState) && !FINAL_TASK_STATES.has(nextState)) {
    member.taskState = nextState;
    createMemberTask(state, member, (member.leaseVersion || 1) + 1);
  }
  if (nextState === 'active' && ['review', 'blocked', 'failed'].includes(prevState) && member.currentTaskId) {
    member.taskVersion = (member.taskVersion || 1) + 1;
    clearStaleIfUpstreamsSettled(state, state.tasks?.[member.currentTaskId]);
  }
  if (nextState === 'cancelled') member.dispatchStatus = 'cancelled';
  applyMemberTaskTransition(member, nextState, { ...options, now });
  syncMemberTask(state, member);
  return evaluateDagAfterTransition(state, {
    taskId: member.currentTaskId,
    fromState: prevState,
    toState: member.taskState,
    fromVersion: prevVersion,
    toVersion: member.taskVersion || 1,
    cleanReview: options.cleanReview !== false,
    now,
  });
}
function memberOf(state, name) {
  const member = state.members[name];
  if (!Object.hasOwn(state.members, name)) throw new Error(`Unknown member: ${name}`);
  return member;
}
function channelOf(state, name) {
  const channel = state.channels[name];
  if (!Object.hasOwn(state.channels, name) || channel.archived) throw new Error(`Unknown or archived channel: ${name}`);
  return channel;
}
function normalizeTaskUpdateEntry(spec, fallbackState) {
  if (typeof spec === 'string') {
    if (!TASK_STATE_SET.has(spec)) throw new Error(`Invalid taskState: ${spec}`);
    return { state: spec };
  }
  if (isPlainObject(spec)) {
    const state = spec.state ?? fallbackState;
    if (typeof state !== 'string' || !TASK_STATE_SET.has(state)) throw new Error(`Invalid taskState: ${state}`);
    const out = { state };
    for (const key of ['taskId', 'taskVersion', 'leaseVersion']) if (spec[key] !== undefined) out[key] = spec[key];
    if (spec.ackStale !== undefined || spec.ack_stale !== undefined) out.ackStale = Boolean(spec.ackStale ?? spec.ack_stale);
    if (spec.note !== undefined) out.note = clipNote(spec.note);
    if (spec.blockedOn !== undefined) {
      if (spec.blockedOn !== null && typeof spec.blockedOn !== 'string') throw new Error('Invalid blockedOn');
      out.blockedOn = spec.blockedOn ? spec.blockedOn.trim() || null : null;
    }
    return out;
  }
  throw new Error('Invalid task update entry');
}

function applyMemberTaskTransition(member, nextState, { seq = 0, now = new Date().toISOString(), note, blockedOn } = {}) {
  member.taskState = nextState;
  member.taskUpdatedAt = now;
  member.taskSeq = seq;
  if (nextState === 'cancelled') member.activeTurnId = null;
  if (nextState === 'blocked') {
    const target = typeof blockedOn === 'string' && blockedOn.trim() ? blockedOn.trim() : null;
    member.blockedOn = target || member.blockedOn || 'coordinator';
  } else {
    member.blockedOn = null;
  }
  if (note !== undefined) member.taskNote = clipNote(note);
  else if (!['blocked', 'failed'].includes(nextState)) member.taskNote = null;
}

function appendPost(state, { sender = 'coordinator', text, channel, control, taskState, taskUpdates, blockedOn, turnId, skipAutoReopen = false, taskId, taskVersion, leaseVersion, requestId, callerKey, payloadHash, sessionId, grantVersion, ackStale = false }, env) {
  const member = memberOf(state, sender);
  checkVersion(member, { taskId, taskVersion, leaseVersion });
  if (member.status === 'killed') throw new Error('Member is killed');
  if (typeof text !== 'string' || !text.trim()) throw new Error('Message text is required');
  if (channel !== undefined && channel !== null && typeof channel !== 'string') throw new Error('Invalid channel');
  const resolvedChannel = typeof channel === 'string' && channel.trim() ? channel.trim() : 'main';
  if (resolvedChannel !== 'main') channelOf(state, resolvedChannel);
  if (control !== undefined && control !== null && !isPlainObject(control)) throw new Error('Invalid control payload');
  if (control && (taskState !== undefined && taskState !== null || taskUpdates !== undefined && taskUpdates !== null)) {
    throw new Error('Control messages cannot mutate taskState');
  }
  if (taskState !== undefined && taskState !== null && (typeof taskState !== 'string' || !TASK_STATE_SET.has(taskState))) {
    throw new Error(`Invalid taskState: ${taskState}`);
  }
  if (blockedOn !== undefined && blockedOn !== null && typeof blockedOn !== 'string') throw new Error('Invalid blockedOn');
  if (turnId !== undefined && turnId !== null && (typeof turnId !== 'string' || !turnId.trim())) throw new Error('Invalid turnId');
  const cleanTurnId = typeof turnId === 'string' && turnId.trim() ? turnId.trim() : null;
  if (!control && sender !== 'coordinator' && cleanTurnId && member.activeTurnId !== cleanTurnId) {
    throw new Error('Stale turnId: member turn is inactive or superseded');
  }
  const hasLeadUpdates = sender !== 'coordinator' && taskUpdates !== undefined && taskUpdates !== null && Boolean(state.leadGrants?.[sender]?.active);
  if (sender !== 'coordinator') {
    if (taskUpdates !== undefined && taskUpdates !== null && !hasLeadUpdates) throw new Error('Only coordinator may pass taskUpdates');
    if (taskState === 'cancelled') throw new Error('Only coordinator may cancel tasks');
    if (taskState !== undefined && taskState !== null && !WORKER_POST_TASK_STATE_SET.has(taskState)) {
      throw new Error(`Invalid worker taskState: ${taskState}`);
    }
  }

  const parsedUpdates = new Map();
  if (taskUpdates !== undefined && taskUpdates !== null) {
    if (!isPlainObject(taskUpdates)) throw new Error('Invalid taskUpdates');
    for (const [targetName, rawSpec] of Object.entries(taskUpdates)) {
      const target = state.members[targetName];
      if (!Object.hasOwn(state.members, targetName) || !isWorkerMember(target)) {
        throw new Error(`Invalid taskUpdates target: ${targetName}`);
      }
      if (target.status === 'killed') throw new Error(`Cannot update task state for killed member: ${targetName}`);
      if (hasLeadUpdates) assertLeadAuthority(state, { memberName: sender, channel: target.activeChannel || 'main', grantVersion });
      const spec = normalizeTaskUpdateEntry(rawSpec);
      checkVersion(target, spec);
      parsedUpdates.set(targetName, spec);
    }
  }

  const workerCancelled = !control && sender !== 'coordinator' && isWorkerMember(member) && member.taskState === 'cancelled';
  const checkpointMsg = !control && sender !== 'coordinator' && isCheckpoint(text);
  let explicitState = taskState ?? null;
  if (!control && sender !== 'coordinator' && explicitState === 'done') explicitState = 'review';
  if (checkpointMsg && explicitState === 'review') explicitState = 'active';
  const signal = control || workerCancelled ? null : (explicitState ?? parsePostTaskSignal(text));
  const done = control || workerCancelled || checkpointMsg
    ? false
    : (explicitState !== null ? (explicitState === 'review' || explicitState === 'done') : (signal === 'review' || signal === 'done' || isDone(text)));

  const file = boardPath(state.swarmId, env);
  const { lastRecord } = repairJsonlTailAndReadLast(file);
  const now = new Date().toISOString();
  const tailSeq = Number(lastRecord?.seq) || 0;
  const seq = Math.max(state.lastSeq || 0, tailSeq) + 1;
  const routing = resolveRecipients(text, state.members, state.channels, sender);
  const appliedUpdates = {};
  const dagEvents = [];

  if (!control && !skipAutoReopen && !workerCancelled && !done && !['review', 'blocked', 'failed'].includes(signal)) {
    for (const targetName of routing.recipients) {
      if (parsedUpdates.has(targetName)) continue;
      const target = state.members[targetName];
      if (isWorkerMember(target) && target.status !== 'killed' && REOPENABLE_STATES.has(target.taskState)) {
        const from = target.taskState ?? null;
        dagEvents.push(...applyTaskTransition(state, target, 'active', { seq, now }));
        recordTaskEvent(state, { member: targetName, from, to: 'active', seq, actor: sender, reason: 'mention_reopen', turnId: cleanTurnId }, env);
        appliedUpdates[targetName] = 'active';
      }
    }
  }

  for (const [targetName, spec] of parsedUpdates.entries()) {
    const target = state.members[targetName];
    const from = target.taskState ?? null;
    dagEvents.push(...applyTaskTransition(state, target, spec.state, { seq, now, note: spec.note, blockedOn: spec.blockedOn, ackStale: spec.ackStale ?? ackStale }));
    recordTaskEvent(state, { member: targetName, from, to: spec.state, seq, actor: sender, reason: 'task_update', note: target.taskNote, blockedOn: target.blockedOn, turnId: cleanTurnId }, env);
    if (!target.pid && TERMINAL_STATE_SET.has(spec.state)) target.status = 'waiting';
    releaseFinishedMember(state, target);
    const hasMeta = spec.blockedOn !== undefined || spec.note !== undefined || (spec.state === 'blocked' && Boolean(target.blockedOn));
    appliedUpdates[targetName] = hasMeta
      ? {
          state: spec.state,
          ...(target.blockedOn ? { blockedOn: target.blockedOn } : {}),
          ...(spec.note !== undefined && target.taskNote ? { note: target.taskNote } : {}),
        }
      : spec.state;
  }

  let resolvedBlockedOn = null;
  if (!control && isWorkerMember(member)) {
    if (!workerCancelled) {
      const cleanBlocked = typeof blockedOn === 'string' && blockedOn.trim() ? blockedOn.trim() : null;
      const from = member.taskState ?? null;
      if (signal === 'review') {
        dagEvents.push(...applyTaskTransition(state, member, 'review', { seq, now, note: null }));
        recordTaskEvent(state, { member: sender, from, to: 'review', seq, actor: sender, reason: 'post_signal', turnId: cleanTurnId }, env);
      } else if (signal === 'blocked') {
        resolvedBlockedOn = cleanBlocked || routing.recipients[0] || 'coordinator';
        dagEvents.push(...applyTaskTransition(state, member, 'blocked', { seq, now, note: text, blockedOn: resolvedBlockedOn }));
        recordTaskEvent(state, { member: sender, from, to: 'blocked', seq, actor: sender, reason: 'post_signal', note: member.taskNote, blockedOn: resolvedBlockedOn, turnId: cleanTurnId }, env);
      } else if (signal === 'failed') {
        dagEvents.push(...applyTaskTransition(state, member, 'failed', { seq, now, note: text }));
        recordTaskEvent(state, { member: sender, from, to: 'failed', seq, actor: sender, reason: 'post_signal', note: member.taskNote, turnId: cleanTurnId }, env);
      } else if (REOPENABLE_STATES.has(member.taskState)) {
        dagEvents.push(...applyTaskTransition(state, member, 'active', { seq, now }));
        recordTaskEvent(state, { member: sender, from, to: 'active', seq, actor: sender, reason: 'post_signal', turnId: cleanTurnId }, env);
      }
    }
  }

  const resolvedSessionId = sessionId || member.sessionOwner || state.channels[resolvedChannel]?.sessionId || state.channels[resolvedChannel]?.ownerConversationId || state.conversationId || null;
  const taskSnapshots = {};
  for (const name of new Set([sender, ...Object.keys(appliedUpdates)])) {
    const target = state.members[name];
    if (!isWorkerMember(target)) continue;
    const { currentTaskId, taskState, taskVersion, dispatchStatus, taskUpdatedAt, taskSeq, blockedOn, taskNote, leaseReleased, activeTurnId } = target;
    taskSnapshots[name] = { currentTaskId, member: { taskState, taskVersion, dispatchStatus, taskUpdatedAt, taskSeq, blockedOn, taskNote, leaseReleased, activeTurnId }, task: state.tasks?.[currentTaskId] || null };
  }
  const message = {
    seq,
    timestamp: now,
    sender,
    text,
    channel: resolvedChannel,
    ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
    ...(control ? { control } : {}),
    ...(requestId ? { requestId, callerKey, payloadHash } : {}),
    ...(Object.keys(taskSnapshots).length ? { taskSnapshots } : {}),
    ...(signal ? { taskState: signal } : {}),
    ...(Object.keys(appliedUpdates).length ? { taskUpdates: appliedUpdates } : {}),
    ...(resolvedBlockedOn ? { blockedOn: resolvedBlockedOn } : {}),
    ...(cleanTurnId ? { turnId: cleanTurnId } : {}),
    ...routing,
    done,
    refs: extractRefs(text),
  };
  appendJsonl(file, message);
  state.lastSeq = seq;
  if (dagEvents.length) state.lastDagEvents = dagEvents;
  const discussion = state.channels[resolvedChannel];
  if (sender !== 'coordinator' && !control && discussion?.kind === 'huddle') {
    discussion.roundCount = (discussion.roundCount || 0) + 1;
    if (discussion.roundCount >= discussion.maxRounds) discussion.pausedByRoundCap = true;
  }
  member.lastPostSeq = seq;
  if (!member.pid) {
    member.status = (workerCancelled || done || (signal && TERMINAL_STATE_SET.has(signal))) ? 'waiting' : 'working';
  }
  return dagEvents.length ? { ...message, dagEvents } : message;
}
export async function createSwarm({ swarmId = randomUUID(), title = '', repoRoot = process.cwd(), conversationId, persistent = false, env = process.env } = {}) {
  assertSafeId(swarmId);
  const root = realpathSync(repoRoot);
  const indexPath = getConvIndexPath(env);
  return withDirLock(`${indexPath}.lock`, () => {
    const index = readConvIndex(env);
    if (conversationId && Object.hasOwn(index, conversationId) && isSafeId(index[conversationId])) {
      const previous = readJsonSafe(statePath(index[conversationId], env));
      if (isPlainObject(previous) && !previous.closed) throw new Error('Conversation already bound');
    }
    if (readJsonSafe(statePath(swarmId, env))) throw new Error(`Swarm already exists: ${swarmId}`);
    return withDirLock(path.join(getSwarmDir(swarmId, env), '.lock'), async () => {
      if (readJsonSafe(statePath(swarmId, env))) throw new Error(`Swarm already exists: ${swarmId}`);
      const timestamp = new Date().toISOString();
      const state = { swarmId, title, repoRoot: root, conversationId: conversationId || null,
        createdAt: timestamp, updatedAt: timestamp, lastSeq: 0, closed: false, persistent: Boolean(persistent), decisions: [], attachedSessions: {}, channels: {}, tasks: {}, leadGrants: {},
        sessionLanes: conversationId ? { [conversationId]: { sessionId: conversationId, label: title || null, attachedAt: timestamp, active: true, closedAt: null } } : {},
        members: { coordinator: { name: 'coordinator', callsign: 'Queen', role: 'coordinator', engine: 'antigravity', status: 'working', taskState: null, conversationId: conversationId || null, joinedAt: timestamp } } };
      mkdirSync(getSwarmDir(swarmId, env), { recursive: true });
      appendFileSync(boardPath(swarmId, env), '', { mode: 0o600 });
      writeJsonAtomic(path.join(getSwarmDir(swarmId, env), 'wake-cursors.json'), { initialized: true, cursors: {} });
      save(state, env);
      if (conversationId) { Object.defineProperty(index, conversationId, { value: swarmId, enumerable: true, configurable: true, writable: true }); writeJsonAtomic(indexPath, index); }
      if (state.persistent && root) await registerRepo(state, env);
      return state;
    });
  });
}
export function resolveSwarmId({ swarmId, conversationId, env = process.env } = {}) {
  const explicit = swarmId || env.BSWARM_SWARM_ID;
  if (explicit) return assertSafeId(explicit);
  const conversation = conversationId || env.ANTIGRAVITY_CONVERSATION_ID;
  const index = readConvIndex(env);
  if (conversation && Object.hasOwn(index, conversation) && isSafeId(index[conversation])) return assertSafeId(index[conversation]);
  throw new Error('No active swarm. Supply --swarm or initialize a conversation.');
}
export function setTitle(id, { title, ...options } = {}) {
  if (typeof title !== 'string') throw new Error('Title is required');
  return mutate(id, options, state => { state.title = title; });
}
export function addMember(id, options = {}) {
  const {
    name, engine = 'antigravity', role = 'worker', department = null, slotId = null, slotLabel = null, silentBrief = false,
    capability = 'workspace', brief, model, variant = null, variantAccent = null, profile = null, reasoningEffort = null,
    workspace, mode = 'inherit', branch = null, managed = false, channel, extraArgs = [], baseCommit = null,
    dependsOn, autoDispatch, parentLead = null, grantVersion = null, sessionId = null,
  } = options;
  if (!Array.isArray(extraArgs) || extraArgs.some(arg => typeof arg !== 'string')) throw new Error('extraArgs must be a string array');
  if (!isSafeMemberName(name)) throw new Error(`Unsafe or reserved member name: ${name}`);
  if (!VALID_CAPABILITIES.has(capability)) throw new Error(`Invalid capability: ${capability}`);
  if (typeof role !== 'string' || !role.trim()) throw new Error('Invalid role');
  if (department !== null && department !== undefined && (typeof department !== 'string' || !VALID_DEPARTMENTS.has(department))) {
    throw new Error(`Invalid department: ${department}`);
  }
  if (typeof brief !== 'string' || !brief.trim()) throw new Error('Public brief is required');
  const resolvedDept = department || (role === 'listener' ? 'listener' : null);
  const skipPost = Boolean(silentBrief || role === 'listener');
  return mutate(id, options, (state, env) => {
    if (Object.hasOwn(state.members, name)) throw new Error(`Member already exists: ${name}`);
    if (channel && channel !== 'main') channelOf(state, channel);
    const resolvedChannel = channel || 'main';
    const resolvedSession = sessionId || options.sessionOwner || state.conversationId || null;
    let leadGrant = null;
    if (parentLead) {
      leadGrant = assertLeadAuthority(state, { memberName: parentLead, channel: resolvedChannel, grantVersion });
      const activeSubCount = (leadGrant.subworkers || []).filter(subName => {
        const sub = state.members[subName];
        return sub && sub.status !== 'killed' && !FINAL_TASK_STATES.has(sub.taskState);
      }).length;
      if (activeSubCount >= (leadGrant.maxSubworkers || 4)) throw statusError(409, `Scoped Lead ${parentLead} subworker quota exceeded (${leadGrant.maxSubworkers || 4})`);
    }
    const normalizedDeps = normalizeDependsOn(state, dependsOn, { sessionId: resolvedSession });
    const hasDagConfig = normalizedDeps.length > 0 || autoDispatch === false;
    const now = new Date().toISOString();
    const dagInit = hasDagConfig ? computeInitialDagStatus(state, normalizedDeps, { autoDispatch: autoDispatch !== false, now }) : null;
    const initialStatus = skipPost ? 'waiting' : (dagInit && dagInit.dispatchStatus !== 'dispatched' ? 'waiting' : 'working');
    const member = { name, callsign: memberCallsign(state, options.callsign, name), activeChannel: resolvedChannel, sessionOwner: resolvedSession, lastSessionOwner: resolvedSession, boundaryNote: options.boundaryNote || null, savedCapability: null, role, department: resolvedDept, slotId: slotId || null, slotLabel: slotLabel || null, engine, capability, variant, variantAccent, profile, reasoningEffort, brief, model: model || null, workspace: workspace || state.repoRoot,
      mode, branch, managed, baseCommit, extraArgs: [...extraArgs], sessionId: null, lastReadSeq: 0,
      lastStepCount: 0, lastActivity: null, lastUsage: null, pid: null, turnCount: 0, error: null, stopReason: null, errorSummary: null, status: initialStatus,
      taskState: role === 'worker' ? (dagInit ? dagInit.taskState : 'queued') : null, taskUpdatedAt: now, taskNote: null, taskSeq: 0, blockedOn: dagInit?.blockedOn || null, activeTurnId: null, lastCompletedTurnId: null,
      parentLead: parentLead || null, grantVersion: grantVersion ?? null, conversationId: null, joinedAt: now };
    state.members[name] = member;
    if (isWorkerMember(member)) {
      createMemberTask(state, member, 1, {
        dependsOn: normalizedDeps,
        autoDispatch: autoDispatch !== false,
        parentLead,
        grantVersion: leadGrant?.grantVersion ?? grantVersion ?? null,
        sessionId: resolvedSession,
        channel: resolvedChannel,
        dagInit,
      });
    }
    if (leadGrant) leadGrant.subworkers = [...new Set([...(leadGrant.subworkers || []), name])];
    if (channel && channel !== 'main') state.channels[channel].members.push(name);
    const briefPost = skipPost ? null : appendPost(state, { sender: parentLead || 'coordinator', channel: parentLead ? resolvedChannel : 'main', sessionId: resolvedSession, text: `@${name} ${brief}`, skipAutoReopen: true }, env);
    if (isWorkerMember(member)) {
      if (briefPost) member.taskSeq = briefPost.seq;
      syncMemberTask(state, member);
      recordTaskEvent(state, { member: name, from: null, to: member.taskState, actor: parentLead || 'coordinator', reason: 'add_member' }, env);
    }
    return { swarmId: id, member, task: isWorkerMember(member) ? state.tasks[member.currentTaskId] : null, briefPost };
  });
}
export function addMembers(id, specs = [], { env = process.env } = {}) {
  if (!Array.isArray(specs) || !specs.length) throw new Error('Expected non-empty member specs');
  const validated = [];
  const seen = new Set();
  for (const options of specs) {
    const { name, engine = 'antigravity', role = 'worker', department = null, slotId = null, slotLabel = null, silentBrief = false, capability = 'workspace', brief, model, variant = null, variantAccent = null, profile = null, reasoningEffort = null, workspace, mode = 'inherit', branch = null, managed = false, channel, extraArgs = [], baseCommit = null } = options || {};
    if (!Array.isArray(extraArgs) || extraArgs.some(arg => typeof arg !== 'string')) throw new Error('extraArgs must be a string array');
    if (!isSafeMemberName(name) || seen.has(name)) throw new Error(`Unsafe, duplicate, or reserved member name: ${name}`);
    if (!VALID_CAPABILITIES.has(capability)) throw new Error(`Invalid capability: ${capability}`);
    if (typeof role !== 'string' || !role.trim()) throw new Error('Invalid role');
    if (department !== null && department !== undefined && (typeof department !== 'string' || !VALID_DEPARTMENTS.has(department))) {
      throw new Error(`Invalid department: ${department}`);
    }
    if (typeof brief !== 'string' || !brief.trim()) throw new Error('Public brief is required');
    seen.add(name);
    validated.push({ callsign: options.callsign, sessionOwner: options.sessionOwner, boundaryNote: options.boundaryNote, name, engine, role, department, slotId, slotLabel, silentBrief, capability, brief, model, variant, variantAccent, profile, reasoningEffort, workspace, mode, branch, managed, channel, extraArgs, baseCommit });
  }
  return mutate(id, { env }, (state, reqEnv) => {
    for (const item of validated) {
      if (Object.hasOwn(state.members, item.name)) throw new Error(`Member already exists: ${item.name}`);
      if (item.channel && item.channel !== 'main') channelOf(state, item.channel);
    }
    const results = [];
    for (const item of validated) {
      const resolvedDept = item.department || (item.role === 'listener' ? 'listener' : null);
      const skipPost = Boolean(item.silentBrief || item.role === 'listener');
      const now = new Date().toISOString();
      const member = {
        name: item.name, callsign: memberCallsign(state, item.callsign, item.name), activeChannel: item.channel || 'main', sessionOwner: item.sessionOwner || state.conversationId || null, lastSessionOwner: item.sessionOwner || state.conversationId || null, boundaryNote: item.boundaryNote || null, savedCapability: null, role: item.role, department: resolvedDept, slotId: item.slotId || null, slotLabel: item.slotLabel || null,
        engine: item.engine, capability: item.capability, variant: item.variant, variantAccent: item.variantAccent,
        profile: item.profile, reasoningEffort: item.reasoningEffort, brief: item.brief, model: item.model || null,
        workspace: item.workspace || state.repoRoot, mode: item.mode, branch: item.branch, managed: item.managed,
        baseCommit: item.baseCommit, extraArgs: [...item.extraArgs], sessionId: null, lastReadSeq: 0,
        lastStepCount: 0, lastActivity: null, lastUsage: null, pid: null, turnCount: 0, error: null,
        stopReason: null, errorSummary: null, status: skipPost ? 'waiting' : 'working',
        taskState: item.role === 'worker' ? 'queued' : null, taskUpdatedAt: now, taskNote: null, taskSeq: 0,
        blockedOn: null, activeTurnId: null, lastCompletedTurnId: null, conversationId: null, joinedAt: now,
      };
      state.members[item.name] = member;
      if (isWorkerMember(member)) createMemberTask(state, member, 1);
      if (item.channel && item.channel !== 'main') state.channels[item.channel].members.push(item.name);
      const briefPost = skipPost ? null : appendPost(state, { sender: 'coordinator', text: `@${item.name} ${item.brief}`, skipAutoReopen: true }, reqEnv);
      if (isWorkerMember(member)) {
        if (briefPost) member.taskSeq = briefPost.seq;
      syncMemberTask(state, member);
        recordTaskEvent(state, { member: item.name, from: null, to: 'queued', actor: 'coordinator', reason: 'add_member' }, reqEnv);
      }
      results.push({ swarmId: id, member, briefPost });
    }
    return results;
  });
}
export async function joinMember(id, options = {}) {
  const { name, conversationId, env = process.env } = options;
  if (!conversationId || typeof conversationId !== 'string') throw new Error('Conversation ID is required');
  const indexPath = getConvIndexPath(env);
  return withDirLock(`${indexPath}.lock`, () => mutate(id, options, state => {
    const member = memberOf(state, name);
    if (member.status === 'killed') throw new Error('Member is killed');
    const index = readConvIndex(env);
    if (Object.hasOwn(index, conversationId) && index[conversationId] !== id && isSafeId(index[conversationId])) {
      const previous = readJsonSafe(statePath(index[conversationId], env));
      if (isPlainObject(previous) && !previous.closed) throw new Error('Conversation already bound');
    }
    if (Object.values(state.members).some(other => other.name !== name && other.conversationId === conversationId)) throw new Error('Conversation already bound to a member');
    if (member.conversationId && member.conversationId !== conversationId) delete index[member.conversationId];
    member.conversationId = conversationId;
    if (name === 'coordinator') state.conversationId = conversationId;
    Object.defineProperty(index, conversationId, { value: id, enumerable: true, configurable: true, writable: true });
    writeJsonAtomic(indexPath, index);
    return member;
  }));
}
export function updateMember(id, options = {}) {
  const { name, patch = {}, expectedTurnId, eventReason = 'update_member', eventActor = 'system' } = options;
  const allowed = new Set([
    'status', 'engine', 'role', 'department', 'slotId', 'slotLabel', 'capability', 'variant', 'variantAccent', 'profile', 'reasoningEffort', 'model',
    'extraArgs', 'sessionId', 'lastReadSeq', 'lastStepCount', 'lastActivity', 'lastUsage', 'pid', 'turnCount',
    'error', 'stopReason', 'errorSummary',
    'taskState', 'taskNote', 'taskUpdatedAt', 'taskSeq', 'blockedOn', 'activeTurnId', 'lastCompletedTurnId',
    'callsign', 'activeChannel', 'sessionOwner', 'boundaryNote', 'savedCapability',
    'currentTaskId', 'taskVersion', 'leaseVersion', 'leaseReleased', 'dispatchStatus', 'fenced', 'quarantined',
    'quarantinedWorkspaces', 'infraFailStreak', 'infraFailTimestamps', 'infraFailTaskId', 'failedStage', 'forkSource', 'forkMode',
    'parentLead', 'grantVersion', 'upstreamStale', 'conversationId', 'workspace', 'branch', 'managed', 'mode', 'baseCommit',
  ]);
  for (const key of Object.keys(patch)) if (!allowed.has(key)) throw new Error(`Unsupported member field: ${key}`);
  if (patch.extraArgs !== undefined && (!Array.isArray(patch.extraArgs) || patch.extraArgs.some(arg => typeof arg !== 'string'))) throw new Error('extraArgs must be a string array');
  if (patch.status && !['working', 'waiting', 'killed', 'error'].includes(patch.status)) throw new Error('Invalid member status');
  if (patch.taskState !== undefined && patch.taskState !== null && (typeof patch.taskState !== 'string' || !TASK_STATE_SET.has(patch.taskState))) {
    throw new Error(`Invalid taskState: ${patch.taskState}`);
  }
  if (patch.capability !== undefined && !VALID_CAPABILITIES.has(patch.capability)) throw new Error(`Invalid capability: ${patch.capability}`);
  if (patch.role !== undefined && (typeof patch.role !== 'string' || !patch.role.trim())) throw new Error('Invalid role');
  if (patch.department !== undefined && patch.department !== null && (typeof patch.department !== 'string' || !VALID_DEPARTMENTS.has(patch.department))) {
    throw new Error(`Invalid department: ${patch.department}`);
  }
  if (patch.stopReason !== undefined && patch.stopReason !== null && !VALID_STOP_REASONS.has(patch.stopReason)) throw new Error(`Invalid stopReason: ${patch.stopReason}`);
  if (patch.errorSummary !== undefined && patch.errorSummary !== null && typeof patch.errorSummary !== 'string') throw new Error('Invalid errorSummary');
  return mutate(id, options, (state, env) => {
    const member = memberOf(state, name);
    checkVersion(member, options);
    if (member.status === 'killed' && !(member.role === 'listener' && eventReason === 'revive_listener')) {
      throw new Error('Member is killed');
    }
    if (patch.taskState !== undefined && patch.taskState !== null && !isWorkerMember(member)) {
      throw new Error(`Cannot assign taskState to non-worker: ${name}`);
    }
    if (eventReason === 'turn_start' && member.taskState === 'cancelled') {
      member.status = 'waiting';
      member.pid = null;
      member.activeTurnId = null;
      return member;
    }
    if (expectedTurnId !== undefined && member.activeTurnId !== expectedTurnId) return member;
    const prevTaskState = member.taskState ?? null;
    const prevTaskVersion = member.taskVersion || 1;
    if (patch.taskState === 'done' && member.currentTaskId && state.tasks?.[member.currentTaskId]?.upstreamStale === true && options.ackStale !== true) {
      throw conflict('Upstream Rework Stale');
    }
    if (member.currentTaskId && FINAL_TASK_STATES.has(prevTaskState) && patch.taskState && !FINAL_TASK_STATES.has(patch.taskState)) {
      member.taskState = patch.taskState;
      createMemberTask(state, member, (member.leaseVersion || 1) + 1);
    }
    if ((options.isSwitch || patch.taskState === 'active' && ['review', 'blocked', 'failed'].includes(prevTaskState)) && member.currentTaskId && !FINAL_TASK_STATES.has(prevTaskState)) {
      member.taskVersion = (member.taskVersion || 1) + 1;
      if (patch.taskState === 'active') clearStaleIfUpstreamsSettled(state, state.tasks?.[member.currentTaskId]);
    }
    Object.assign(member, patch);
    if (patch.slotId !== undefined) member.slotId = patch.slotId || null;
    if (patch.slotLabel !== undefined) member.slotLabel = patch.slotLabel || null;
    if (patch.taskState === 'cancelled') { member.activeTurnId = null; member.dispatchStatus = 'cancelled'; }
    if (patch.taskState !== undefined && patch.taskState !== prevTaskState && isWorkerMember(member)) {
      member.taskUpdatedAt = new Date().toISOString();
      member.taskSeq = state.lastSeq || 0;
      recordTaskEvent(state, {
        member: name,
        from: prevTaskState,
        to: member.taskState,
        actor: eventActor,
        reason: eventReason,
        note: member.taskNote,
        blockedOn: member.blockedOn,
        turnId: patch.activeTurnId ?? patch.lastCompletedTurnId ?? null,
      }, env);
    }
    syncMemberTask(state, member);
    if (patch.taskState !== undefined && patch.taskState !== prevTaskState && isWorkerMember(member) && member.currentTaskId) {
      const dagEvents = evaluateDagAfterTransition(state, {
        taskId: member.currentTaskId,
        fromState: prevTaskState,
        toState: member.taskState,
        fromVersion: prevTaskVersion,
        toVersion: member.taskVersion || 1,
        cleanReview: true,
        now: member.taskUpdatedAt || new Date().toISOString(),
      });
      if (dagEvents.length) state.lastDagEvents = dagEvents;
    }
    return member;
  });
}
export function updateTaskState(id, { name, names, tasks, taskState, note, blockedOn, taskId, taskVersion, leaseVersion, ackStale = false, grantVersion, callerSessionId, actor = 'coordinator', env = process.env } = {}) {
  const targetNames = [...new Set([
    ...(typeof name === 'string' && name ? [name] : []),
    ...(Array.isArray(names) ? names.filter(item => typeof item === 'string' && item) : []),
  ])];
  if (!targetNames.length && (!tasks || !isPlainObject(tasks) || !Object.keys(tasks).length)) {
    throw new Error('Expected target worker name(s) or tasks map');
  }
  return mutate(id, { env }, (state, reqEnv) => {
    const plan = new Map();
    for (const targetName of targetNames) {
      plan.set(targetName, normalizeTaskUpdateEntry({ state: taskState, ...(note !== undefined ? { note } : {}), ...(blockedOn !== undefined ? { blockedOn } : {}), ...(ackStale ? { ackStale: true } : {}) }));
    }
    if (tasks) {
      for (const [targetName, spec] of Object.entries(tasks)) {
        plan.set(targetName, normalizeTaskUpdateEntry(spec, taskState));
      }
    }
    for (const targetName of plan.keys()) {
      const target = state.members[targetName];
      if (!Object.hasOwn(state.members, targetName) || !isWorkerMember(target)) throw new Error(`Unknown or non-worker member: ${targetName}`);
      if (target.status === 'killed') throw new Error(`Member is killed: ${targetName}`);
      if (actor !== 'coordinator') {
        assertLeadAuthority(state, { memberName: actor, channel: target.activeChannel || 'main', grantVersion });
      } else if (callerSessionId) {
        const owner = target.sessionOwner || target.lastSessionOwner || null;
        if (owner && owner !== callerSessionId) {
          throw statusError(403, `Cross-session task mutation forbidden for ${targetName}`);
        }
      }
      checkVersion(target, { taskId, taskVersion, leaseVersion, ...plan.get(targetName) });
    }
    const now = new Date().toISOString();
    const updated = {};
    const cancelledNames = [];
    const dagEvents = [];
    for (const [targetName, spec] of plan.entries()) {
      const target = state.members[targetName];
      const from = target.taskState ?? null;
      const prevBlockedOn = target.blockedOn ?? null;
      const prevNote = target.taskNote ?? null;
      dagEvents.push(...applyTaskTransition(state, target, spec.state, { seq: state.lastSeq || 0, now, note: spec.note, blockedOn: spec.blockedOn, ackStale: spec.ackStale ?? ackStale }));
      if (!target.pid && TERMINAL_STATE_SET.has(spec.state)) target.status = 'waiting';
      releaseFinishedMember(state, target);
      if (spec.state === 'cancelled') cancelledNames.push(targetName);
      const metaChanged = prevBlockedOn !== (target.blockedOn ?? null) || prevNote !== (target.taskNote ?? null);
      if (from !== spec.state || metaChanged) {
        recordTaskEvent(state, {
          member: targetName,
          from,
          to: spec.state,
          actor,
          reason: 'task_update',
          note: target.taskNote,
          blockedOn: target.blockedOn,
          force: metaChanged,
        }, reqEnv);
      }
      updated[targetName] = target;
    }
    if (dagEvents.length) state.lastDagEvents = dagEvents;
    return { updated, cancelledNames, dagEvents };
  });
}
export function readTaskEvents(id, { env = process.env } = {}) {
  assertSafeId(id);
  return readJsonl(taskEventsPath(id, env));
}
export function writePlan(swarmId, { plan, env = process.env } = {}) {
  validatePlan(plan);
  return mutate(swarmId, { env }, () => {
    writeJsonAtomic(planPath(swarmId, env), plan);
    return plan;
  });
}
export function readPlan(swarmId, { env = process.env } = {}) {
  const parsed = readJsonSafe(planPath(swarmId, env), null);
  return isPlainObject(parsed) ? parsed : null;
}
export function postMessage(id, options = {}) {
  return mutate(id, options, (state, env) => {
    const { requestId, sender = 'coordinator', payloadHash: suppliedHash, callerKey = sender, env: ignoredEnv, ...payload } = options;
    if (!requestId) return appendPost(state, options, env);
    const payloadHash = suppliedHash || canonicalPayloadHash(payload);
    state.idempotency ||= {};
    const key = `${callerKey}:post:${requestId}`;
    const entry = state.idempotency[key];
    if (entry) {
      if (entry.payloadHash !== payloadHash) throw conflict('Idempotency Conflict');
      return { ...entry.response, idempotentReplay: true };
    }
    const message = appendPost(state, { ...options, requestId, callerKey, payloadHash }, env);
    const response = postReceipt(message);
    if (Buffer.byteLength(JSON.stringify(response)) > 4096) throw new Error('Idempotency response exceeds 4 KiB');
    state.idempotency[key] = { requestId, callerKey, action: 'post', payloadHash, createdAt: message.timestamp, seq: message.seq, response };
    return message;
  });
}
export function readMessages(id, { sinceSeq = 0, memberName, all = false, channel, limit, maxChars, env = process.env } = {}) {
  const state = getSwarmState(id, { env });
  const filtered = readJsonl(boardPath(id, env)).filter(msg => msg.seq > sinceSeq
    && (!channel || (msg.channel || 'main') === channel)
    && (all || !memberName || isMessageVisibleTo(msg, memberName, state.members, state.channels)));
  if (limit === undefined && maxChars === undefined) return filtered;
  const maxItems = Number.isInteger(limit) && limit > 0 ? limit : filtered.length;
  const budget = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : Infinity;
  const out = [];
  let chars = 0;
  for (const msg of filtered) {
    if (out.length >= maxItems) break;
    const len = String(msg.text || '').length + 96;
    if (out.length > 0 && chars + len > budget) break;
    out.push(msg);
    chars += len;
  }
  return out;
}
export function createChannel(id, options = {}) {
  assertSafeId(options.name);
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(options.name)) throw new Error('Invalid channel name');
  return mutate(id, options, state => {
    if (Object.hasOwn(state.channels, options.name)) throw new Error('Channel already exists');
    const channel = { name: options.name, members: [], archived: false, sessionId: options.sessionId || state.conversationId || null };
    state.channels[options.name] = channel;
    return channel;
  });
}
export function subscribeChannel(id, options = {}) {
  return mutate(id, options, state => {
    const member = memberOf(state, options.memberName);
    if (member.status === 'killed') throw new Error('Member is killed');
    const channel = channelOf(state, options.name);
    channel.members = [...new Set([...channel.members, options.memberName])];
    return channel;
  });
}
export function unsubscribeChannel(id, options = {}) {
  return mutate(id, options, state => {
    memberOf(state, options.memberName);
    const channel = channelOf(state, options.name);
    channel.members = channel.members.filter(name => name !== options.memberName);
    return channel;
  });
}
export function archiveChannel(id, options = {}) {
  return mutate(id, options, state => { channelOf(state, options.name).archived = true; });
}
export function killMember(id, options = {}) {
  if (options.name === 'coordinator') throw new Error('Cannot kill coordinator');
  return mutate(id, options, (state, env) => {
    const member = memberOf(state, options.name);
    if (options.callerSessionId && member.sessionOwner && member.sessionOwner !== options.callerSessionId) {
      throw statusError(403, `Cross-session kill forbidden for ${options.name}`);
    }
    member.status = 'killed';
    member.pid = null;
    member.activeTurnId = null;
    if (isWorkerMember(member) && !['done', 'failed', 'cancelled'].includes(member.taskState)) {
      const from = member.taskState ?? null;
      const dagEvents = applyTaskTransition(state, member, 'cancelled', { seq: state.lastSeq || 0, note: null });
      if (dagEvents.length) state.lastDagEvents = dagEvents;
      recordTaskEvent(state, { member: options.name, from, to: 'cancelled', actor: options.actor || 'coordinator', reason: 'kill' }, env);
    }
    return member;
  }, { allowClosed: true });
}
export function closeSwarm(id, options = {}) {
  return mutate(id, options, state => {
    state.closed = true;
    for (const member of Object.values(state.members || {})) {
      if (member.status === 'working') member.status = 'waiting';
      if (member.pid) member.pid = null;
      if (member.activeTurnId) member.activeTurnId = null;
    }
  }, { allowClosed: true });
}
export function listSwarms({ env = process.env } = {}) {
  let entries;
  try { entries = readdirSync(getSwarmsRoot(env), { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return entries.filter(entry => entry.isDirectory() && isSafeId(entry.name)).flatMap(entry => {
    const state = readJsonSafe(statePath(entry.name, env));
    return isPlainObject(state) && typeof state.swarmId === 'string' ? [state] : [];
  });
}
function memberCallsign(state, requested, memberName = '') {
  const existing = Object.values(state.members).map(member => member.callsign);
  return normalizeMemberCallsign(requested, memberName, existing)
    || pickCallsign(existing, { seed: state.swarmId || state.repoRoot });
}
function releaseFinishedMember(state, member) {
  if (state.persistent && member.taskState === 'done' && member.activeChannel === 'main') {
    if (member.sessionOwner) member.lastSessionOwner = member.sessionOwner;
    member.activeChannel = null;
    member.sessionOwner = null;
  }
}
function registerRepo(state, env) {
  const file = getRepoIndexPath(env);
  return withDirLock(`${file}.lock`, () => {
    const raw = readJsonSafe(file, {});
    const index = isPlainObject(raw) ? raw : {};
    index[normalizeRepoKey(state.repoRoot)] = state.swarmId;
    writeJsonAtomic(file, index);
  });
}
export function allocateProjectSwarmId(repoRoot, { env = process.env } = {}) {
  const primary = deriveProjectSwarmId(repoRoot);
  const existing = readJsonSafe(statePath(primary, env));
  if (!isPlainObject(existing)) return primary;
  if (existing.repoRoot && normalizeRepoKey(existing.repoRoot) === normalizeRepoKey(repoRoot)) return primary;
  return deriveProjectSwarmId(repoRoot, { disambiguate: true });
}
export function findPersistentSwarmByRepo(repoRoot, { env = process.env, includeClosed = false } = {}) {
  if (!repoRoot) return null;
  const repoKey = normalizeRepoKey(repoRoot);
  const index = readJsonSafe(getRepoIndexPath(env), {});
  const indexedId = isPlainObject(index) ? index[repoKey] : null;
  const candidates = [
    ...(isSafeId(indexedId) ? [indexedId] : []),
    deriveProjectSwarmId(repoRoot),
    deriveProjectSwarmId(repoRoot, { disambiguate: true }),
  ];
  const seen = new Set();
  for (const id of candidates) {
    if (!isSafeId(id) || seen.has(id)) continue;
    seen.add(id);
    const state = readJsonSafe(statePath(id, env));
    if (!isPlainObject(state) || state.persistent !== true) continue;
    if (state.repoRoot && normalizeRepoKey(state.repoRoot) !== repoKey) continue;
    if (!includeClosed && state.closed) continue;
    return state;
  }
  return null;
}
export function isMemberBusy(member) {
  return Boolean(member && member.role !== 'coordinator' && member.status !== 'killed'
    && (member.status === 'working' || ['queued', 'active'].includes(member.taskState)));
}
export function isMainQueenBusy(state, { excludeConversationId } = {}) {
  return Boolean(state?.conversationId && state.conversationId !== excludeConversationId
    && Object.values(state.members || {}).some(member => isMemberBusy(member) && (member.activeChannel || 'main') === 'main'));
}
function assertConversationAvailable(index, conversationId, id, env) {
  const previousId = Object.hasOwn(index, conversationId) ? index[conversationId] : null;
  if (previousId && previousId !== id && isSafeId(previousId)) {
    const previous = readJsonSafe(statePath(previousId, env));
    if (isPlainObject(previous) && !previous.closed) throw new Error('Conversation already bound');
  }
}
function handoverState(state, conversationId, index, env) {
  assertConversationAvailable(index, conversationId, state.swarmId, env);
  const oldConversationId = state.conversationId;
  state.conversationId = conversationId;
  state.members.coordinator.conversationId = conversationId;
  state.attachedSessions ||= {};
  delete state.attachedSessions[conversationId];
  if (oldConversationId && oldConversationId !== conversationId) {
    Object.defineProperty(state.attachedSessions, oldConversationId, {
      value: { label: null, attachedAt: new Date().toISOString(), previousQueen: true },
      enumerable: true, configurable: true, writable: true,
    });
  }
  for (const member of Object.values(state.members)) {
    if (member.role !== 'coordinator' && member.engine === 'antigravity'
        && (member.sessionOwner || member.conversationId) === oldConversationId && !isMemberBusy(member)) {
      member.activeChannel = null;
      member.sessionOwner = null;
    }
  }
  if (oldConversationId && oldConversationId !== conversationId && index[oldConversationId] === state.swarmId) delete index[oldConversationId];
  Object.defineProperty(index, conversationId, { value: state.swarmId, enumerable: true, configurable: true, writable: true });
}
export function handoverCoordinator(id, { conversationId, env = process.env } = {}) {
  if (typeof conversationId !== 'string' || !conversationId.trim()) throw new Error('Conversation ID is required');
  const file = getConvIndexPath(env);
  return withDirLock(`${file}.lock`, () => mutate(id, { env }, state => {
    const index = readConvIndex(env);
    handoverState(state, conversationId, index, env);
    writeJsonAtomic(file, index);
    return state;
  }));
}
export function attachSession(id, { conversationId, label, env = process.env } = {}) {
  if (typeof conversationId !== 'string' || !conversationId.trim()) throw new Error('Conversation ID is required');
  const file = getConvIndexPath(env);
  return withDirLock(`${file}.lock`, () => mutate(id, { env }, state => {
    const index = readConvIndex(env);
    const previousId = Object.hasOwn(index, conversationId) ? index[conversationId] : null;
    const previous = previousId && isSafeId(previousId) ? readJsonSafe(statePath(previousId, env)) : null;
    const canBind = previousId === id || !isPlainObject(previous) || previous.closed;
    state.attachedSessions ||= {};
    Object.defineProperty(state.attachedSessions, conversationId, { value: { label: label || null, attachedAt: new Date().toISOString() }, enumerable: true, configurable: true, writable: true });
    if (canBind) {
      Object.defineProperty(index, conversationId, { value: id, enumerable: true, configurable: true, writable: true });
      writeJsonAtomic(file, index);
    }
    return state;
  }));
}
export async function reopenSwarm(id, { conversationId, env = process.env } = {}) {
  if (conversationId !== undefined && (typeof conversationId !== 'string' || !conversationId.trim())) throw new Error('Conversation ID is required');
  const file = getConvIndexPath(env);
  const state = await withDirLock(`${file}.lock`, () => mutate(id, { env }, state => {
    if (conversationId) {
      const index = readConvIndex(env);
      handoverState(state, conversationId, index, env);
      writeJsonAtomic(file, index);
    }
    state.closed = false;
    return state;
  }, { allowClosed: true }));
  if (state.persistent && state.repoRoot) await registerRepo(state, env);
  return state;
}
function isInActiveHuddle(state, member) {
  return Object.values(state.channels || {}).some(channel => channel.kind === 'huddle' && !channel.archived
    && (channel.members || []).includes(member.name));
}
export function isPoolIdle(state, member) {
  if (!member || member.role !== 'worker' || member.status === 'killed' || member.fenced || member.pid !== null || isInActiveHuddle(state, member)) return false;
  if (['review', 'blocked', 'failed'].includes(member.taskState)) return false;
  if (member.leaseReleased === undefined) return !isMemberBusy(member);
  return member.leaseReleased === true && (member.currentTaskId == null || FINAL_TASK_STATES.has(state.tasks?.[member.currentTaskId]?.state ?? member.taskState));
}
export function findIdleMembers(state, { department, slotId } = {}) {
  return Object.values(state.members || {}).filter(member => isPoolIdle(state, member)
    && (department === undefined || member.department === department) && (slotId === undefined || member.slotId === slotId));
}
export function assignMemberToTask(id, { name, brief, channel = 'main', sessionOwner, boundaryNote, capability, baseCommit, env = process.env } = {}) {
  if (typeof brief !== 'string' || !brief.trim()) throw new Error('Public brief is required');
  if (capability !== undefined && !VALID_CAPABILITIES.has(capability)) throw new Error(`Invalid capability: ${capability}`);
  return mutate(id, { env }, state => {
    const member = memberOf(state, name);
    if (member.fenced || isInActiveHuddle(state, member) || member.currentTaskId && !FINAL_TASK_STATES.has(member.taskState) || isMemberBusy(member)) throw conflict('Member Busy');
    if (member.role === 'coordinator' || member.status === 'killed') throw new Error('Member cannot be reassigned');
    if (isInActiveHuddle(state, member)) throw new Error('Member is currently busy and cannot be reassigned');
    if (channel !== 'main') channelOf(state, channel);
    const from = member.taskState;
    const owner = sessionOwner || state.conversationId || null;
    Object.assign(member, { brief, activeChannel: channel, sessionOwner: owner, lastSessionOwner: owner,
      boundaryNote: boundaryNote || null, status: 'working', error: null, stopReason: null, errorSummary: null });
    if (capability !== undefined) member.capability = capability;
    if (baseCommit !== undefined) member.baseCommit = baseCommit;
    applyMemberTaskTransition(member, 'active');
    createMemberTask(state, member, (member.leaseVersion || 1) + 1);
    const post = appendPost(state, { sender: 'coordinator', text: `@${name} ${brief}`, channel, skipAutoReopen: true }, env);
    member.taskSeq = post.seq;
    syncMemberTask(state, member);
    recordTaskEvent(state, { member: name, from, to: 'active', actor: 'coordinator', reason: 'reuse_assign', force: true }, env);
    return { swarmId: id, member, post };
  });
}
export function openHuddle(id, { name, topic, ownerConversationId, ownerLabel, memberNames = [], maxRounds = 6, env = process.env } = {}) {
  if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) || name === 'main') throw new Error('Invalid channel name');
  if (typeof topic !== 'string' || !topic.trim()) throw new Error('Topic is required');
  if (!Number.isInteger(maxRounds) || maxRounds < 1 || maxRounds > 20) throw new Error('Invalid maxRounds');
  if (!Array.isArray(memberNames)) throw new Error('Invalid memberNames');
  return mutate(id, { env }, state => {
    if (Object.hasOwn(state.channels, name)) throw new Error('Channel already exists');
    const members = [...new Set(memberNames)].map(memberName => {
      const member = memberOf(state, memberName);
      if (!isPoolIdle(state, member)) throw new Error('Member is currently busy');
      return member;
    });
    const now = new Date().toISOString();
    const channel = { name, members: [...new Set(memberNames)], archived: false, kind: 'huddle', topic: topic.trim(),
      sessionId: ownerConversationId || state.conversationId || null,
      ownerConversationId: ownerConversationId || state.conversationId || null, ownerLabel: ownerLabel || null,
      roundCount: 0, maxRounds, pausedByRoundCap: false, createdAt: now, archivedAt: null, summary: null };
    state.channels[name] = channel;
    for (const member of members) {
      member.leaseVersion = (member.leaseVersion || 1) + 1;
      member.currentTaskId = null;
      member.leaseReleased = false;
      member.savedCapability = member.savedCapability ?? member.capability;
      Object.assign(member, { capability: 'readonly', activeChannel: name, sessionOwner: channel.ownerConversationId, lastSessionOwner: channel.ownerConversationId,
        status: 'working', taskState: 'active', boundaryNote: `[Huddle #${name}] ${topic.trim()} (readonly \u00b7 max ${maxRounds} rounds)` });
    }
    if (ownerConversationId && ownerConversationId !== state.conversationId) {
      state.attachedSessions ||= {};
      Object.defineProperty(state.attachedSessions, ownerConversationId, { value: { label: ownerLabel || null, attachedAt: now }, enumerable: true, configurable: true, writable: true });
    }
    const post = appendPost(state, { sender: 'coordinator', channel: name,
      text: `${members.map(member => `@${member.name}`).join(' ')} ${topic.trim()}\n\u8bf7\u56f4\u7ed5\u8bae\u9898\u5f00\u5c55\u6709\u4e0a\u9650\u5706\u684c\u8ba8\u8bba\uff0c\u5f7c\u6b64\u53ef\u76f4\u63a5 @ \u4ea4\u6d41`, skipAutoReopen: true }, env);
    return { swarmId: id, channel, members, post };
  });
}
export function concludeHuddle(id, { name, summary, actor = 'coordinator', env = process.env } = {}) {
  if (typeof summary !== 'string' || !summary.trim()) throw new Error('Summary is required');
  return mutate(id, { env }, state => {
    const channel = channelOf(state, name);
    if (channel.kind !== 'huddle') throw new Error('Channel is not a huddle');
    memberOf(state, actor);
    const now = new Date().toISOString();
    Object.assign(channel, { archived: true, archivedAt: now, summary: summary.trim() });
    const releasedMembers = Object.values(state.members).filter(member => member.activeChannel === name);
    for (const member of releasedMembers) {
      member.capability = member.savedCapability || member.capability;
      if (member.sessionOwner) member.lastSessionOwner = member.sessionOwner;
      Object.assign(member, { savedCapability: null, activeChannel: null, sessionOwner: null,
        status: 'waiting', taskState: 'done', leaseReleased: true, boundaryNote: `Standby \u00b7 concluded #${name}` });
    }
    const decision = { id: randomUUID().slice(0, 8), huddle: name, topic: channel.topic, summary: summary.trim(), participants: [...channel.members], concludedAt: now };
    state.decisions = [...(state.decisions || []), decision].slice(-30);
    const mainPost = appendPost(state, { sender: actor, channel: 'main', text: `[decision] #${name} (${channel.topic}): ${summary.trim()}`, skipAutoReopen: true }, env);
    for (const member of releasedMembers) { member.status = 'waiting'; member.taskState = 'done'; }
    return { swarmId: id, channel, releasedMembers, decision, mainPost };
  });
}

export function canonicalPayloadHash(payload) {
  function canonical(value, key) {
    if (typeof value === 'string' && (key === 'channel' || key === 'blockedOn')) return value.trim();
    if (Array.isArray(value)) return value.map(item => canonical(item));
    if (value && typeof value === 'object') {
      const result = {};
      for (const name of Object.keys(value).sort()) {
        if (['request_id', 'toolSummary', 'timeout_ms'].includes(name) || value[name] === undefined) continue;
        result[name] = canonical(value[name], name);
      }
      return result;
    }
    return value;
  }
  return createHash('sha256').update(JSON.stringify(canonical(payload))).digest('hex');
}

export function setInheritWriteLock(id, { env = process.env, ...lock } = {}) {
  return mutate(id, { env }, state => { state.inheritWriteLock = lock; return state.inheritWriteLock; });
}
export function clearInheritWriteLock(id, { env = process.env } = {}) {
  return mutate(id, { env }, state => { state.inheritWriteLock = null; });
}
export function isInheritWriteLocked(state) { return Boolean(state.inheritWriteLock); }

export function executeIdempotentMutation(id, { requestId, callerKey, action, payload, env = process.env, allowClosed = false }, fn) {
  if (!requestId) return mutate(id, { env }, fn, { allowClosed });
  const payloadHash = canonicalPayloadHash(payload);
  return mutate(id, { env }, (state, reqEnv) => {
    state.idempotency ||= {};
    const key = `${callerKey}:${action}:${requestId}`;
    const existing = state.idempotency[key];
    if (existing) {
      if (existing.payloadHash !== payloadHash) throw Object.assign(new Error('409 Idempotency Conflict'), { statusCode: 409 });
      return { ...existing.response, idempotentReplay: true };
    }
    const response = fn(state, reqEnv);
    if (response && typeof response.then === 'function') throw new Error('Idempotent mutation callback must be synchronous');
    if (Buffer.byteLength(JSON.stringify(response ?? null)) > 4096) throw new Error('Idempotency response exceeds 4 KiB');
    state.idempotency[key] = { requestId, callerKey, action, payloadHash, createdAt: new Date().toISOString(), seq: state.lastSeq || 0, response: response ?? null };
    return response;
  }, { allowClosed });
}

export function bumpTaskVersionOnSwitch(id, { name, env = process.env, ...guards } = {}) {
  return mutate(id, { env }, state => {
    const member = memberOf(state, name); checkVersion(member, guards);
    if (member.currentTaskId && !FINAL_TASK_STATES.has(member.taskState)) { member.taskVersion = (member.taskVersion || 1) + 1; syncMemberTask(state, member); }
    return member;
  });
}
export function bumpTaskAttempt(id, { name, actor = 'coordinator', grantVersion, env = process.env, ...guards } = {}) {
  return mutate(id, { env }, state => {
    const member = memberOf(state, name);
    if (actor !== 'coordinator') assertLeadAuthority(state, { memberName: actor, channel: member.activeChannel || 'main', grantVersion });
    checkVersion(member, guards);
    if (member.currentTaskId && !FINAL_TASK_STATES.has(member.taskState)) {
      const from = member.taskState;
      const fromVersion = member.taskVersion || 1;
      member.taskVersion = fromVersion + 1;
      clearStaleIfUpstreamsSettled(state, state.tasks?.[member.currentTaskId]);
      syncMemberTask(state, member);
      if (from === 'failed') {
        const dagEvents = evaluateDagAfterTransition(state, {
          taskId: member.currentTaskId, fromState: 'failed', toState: 'active', fromVersion, toVersion: member.taskVersion, now: new Date().toISOString(),
        });
        if (dagEvents.length) state.lastDagEvents = dagEvents;
      }
    }
    return member;
  });
}

export async function dispatchTask(id, { name, brief, dependsOn = [], autoDispatch = true, channel = 'main', sessionId, capability, baseCommit, boundaryNote, parentLead = null, grantVersion = null, requestId = null, callerKey = null, reason = 'dispatch_task', env = process.env } = {}) {
  if (typeof brief !== 'string' || !brief.trim()) throw new Error('Public brief is required');
  if (capability !== undefined && !VALID_CAPABILITIES.has(capability)) throw new Error(`Invalid capability: ${capability}`);
  const payload = { name, brief: brief.trim(), dependsOn, autoDispatch: autoDispatch !== false, channel, sessionId, capability, parentLead };
  const resolvedCaller = callerKey || parentLead || sessionId || 'coordinator';
  return executeIdempotentMutation(id, { requestId, callerKey: resolvedCaller, action: 'dispatch_task', payload, env }, (state, reqEnv) => {
    const member = memberOf(state, name);
    if (!isPoolIdle(state, member)) throw conflict('Member Busy');
    if (channel !== 'main') channelOf(state, channel);
    const resolvedSession = sessionId || state.conversationId || null;
    let leadGrant = null;
    if (parentLead) {
      leadGrant = assertLeadAuthority(state, { memberName: parentLead, channel, grantVersion });
      const activeSubCount = (leadGrant.subworkers || []).filter(subName => {
        const sub = state.members[subName];
        return sub && sub.status !== 'killed' && !FINAL_TASK_STATES.has(sub.taskState);
      }).length;
      if (activeSubCount >= (leadGrant.maxSubworkers || 4)) throw statusError(409, `Scoped Lead ${parentLead} subworker quota exceeded (${leadGrant.maxSubworkers || 4})`);
    }
    const normalizedDeps = normalizeDependsOn(state, dependsOn, { sessionId: resolvedSession });
    const now = new Date().toISOString();
    const dagInit = computeInitialDagStatus(state, normalizedDeps, { autoDispatch: autoDispatch !== false, now });
    const prevSessionOwner = member.sessionOwner || member.lastSessionOwner || null;
    const crossSession = Boolean(prevSessionOwner && resolvedSession && prevSessionOwner !== resolvedSession);
    const from = member.taskState;
    Object.assign(member, {
      brief: brief.trim(), activeChannel: channel, sessionOwner: resolvedSession, lastSessionOwner: resolvedSession, boundaryNote: boundaryNote || null,
      status: dagInit.dispatchStatus === 'dispatched' ? 'working' : 'waiting',
      error: null, stopReason: null, errorSummary: null, infraFailStreak: 0, infraFailTimestamps: [],
    });
    if (capability !== undefined) member.capability = capability;
    if (baseCommit !== undefined) member.baseCommit = baseCommit;
    const task = createMemberTask(state, member, (member.leaseVersion || 1) + 1, {
      dependsOn: normalizedDeps, autoDispatch: autoDispatch !== false, parentLead, grantVersion: leadGrant?.grantVersion ?? grantVersion ?? null,
      sessionId: resolvedSession, channel, dagInit,
    });
    if (leadGrant) leadGrant.subworkers = [...new Set([...(leadGrant.subworkers || []), name])];
    const post = appendPost(state, { sender: parentLead || 'coordinator', channel, sessionId: resolvedSession, text: `@${name} ${brief.trim()}`, skipAutoReopen: true }, reqEnv);
    member.taskSeq = post.seq;
    syncMemberTask(state, member);
    recordTaskEvent(state, { member: name, from, to: member.taskState, actor: parentLead || 'coordinator', reason, force: true }, reqEnv);
    const dagEvents = dagInit.dispatchStatus === 'ready_manual'
      ? [{ type: 'ready_manual', taskId: task.taskId, taskVersion: task.taskVersion, readyCycle: task.readyCycle, assignee: name, sessionId: resolvedSession, channel, eventKey: `ready_manual_notify:${state.swarmId}:${task.taskId}:${task.taskVersion}:${task.readyCycle}` }]
      : [];
    return { swarmId: id, taskId: task.taskId, taskVersion: task.taskVersion, leaseVersion: member.leaseVersion, dispatchStatus: task.dispatchStatus, state: task.state, crossSession, postSeq: post.seq, dagEvents };
  });
}

export async function confirmDispatch(id, { name, taskId, leaseVersion, actor = 'coordinator', actorSessionId = null, grantVersion = null, requestId = null, callerKey = null, env = process.env } = {}) {
  const payload = { name: name || null, taskId: taskId || null, leaseVersion: leaseVersion ?? null, actor, actorSessionId };
  const resolvedCaller = callerKey || actorSessionId || actor || 'coordinator';
  return executeIdempotentMutation(id, { requestId, callerKey: resolvedCaller, action: 'confirm_dispatch', payload, env }, (state, reqEnv) => {
    const member = name ? memberOf(state, name) : (taskId && state.tasks?.[taskId]?.assignee ? memberOf(state, state.tasks[taskId].assignee) : null);
    if (!member) throw new Error('Member or valid taskId is required');
    const resolvedTaskId = taskId || member.currentTaskId;
    const task = resolvedTaskId ? state.tasks?.[resolvedTaskId] : null;
    if (!task) throw new Error(`Unknown task: ${resolvedTaskId || ''}`);
    if (actor !== 'coordinator') {
      assertLeadAuthority(state, { memberName: actor, channel: task.channel || 'main', grantVersion });
    } else if (actorSessionId && task.sessionId && task.sessionId !== actorSessionId) {
      throw statusError(403, 'Cross-session confirm_dispatch is forbidden');
    }
    if (task.taskId !== member.currentTaskId) throw conflict('Stale Task Version');
    if (leaseVersion !== undefined && leaseVersion !== null && member.leaseVersion !== leaseVersion) throw conflict('Stale Lease Version');
    if (task.dispatchStatus !== 'ready_manual' || task.state !== 'queued') throw conflict('Already Dispatched');
    const now = new Date().toISOString();
    task.dispatchStatus = 'dispatched';
    task.state = 'active';
    task.dispatchClaimed = true;
    task.updatedAt = now;
    member.dispatchStatus = 'dispatched';
    member.taskState = 'active';
    member.taskUpdatedAt = now;
    if (member.status !== 'killed') member.status = 'working';
    recordTaskEvent(state, { member: member.name, from: 'queued', to: 'active', actor, reason: 'confirm_dispatch' }, reqEnv);
    return { swarmId: id, name: member.name, taskId: task.taskId, taskVersion: task.taskVersion, leaseVersion: member.leaseVersion, state: task.state, dispatchStatus: task.dispatchStatus };
  });
}

export async function grantLead(id, { memberName, channel, sessionId = null, maxSubworkers = 4, actor = 'coordinator', requestId = null, callerKey = null, env = process.env } = {}) {
  if (actor !== 'coordinator') throw statusError(403, 'Depth=1 violation: only coordinator may grant Scoped Lead authority');
  if (!memberName || memberName === 'coordinator') throw new Error('Valid worker memberName is required');
  if (!channel || channel === 'main') throw new Error('Scoped Lead must be bound to a non-main sub-channel');
  if (!Number.isInteger(maxSubworkers) || maxSubworkers < 1 || maxSubworkers > 20) throw new Error('maxSubworkers must be between 1 and 20');
  const payload = { memberName, channel, sessionId, maxSubworkers };
  const resolvedCaller = callerKey || sessionId || 'coordinator';
  return executeIdempotentMutation(id, { requestId, callerKey: resolvedCaller, action: 'lead_grant', payload, env }, state => {
    const member = memberOf(state, memberName);
    if (member.status === 'killed') throw new Error('Member is killed');
    if (member.parentLead) throw statusError(403, 'Depth=1 violation: subworker cannot be granted Lead authority');
    const ch = channelOf(state, channel);
    const resolvedSession = sessionId || ch.sessionId || state.conversationId || null;
    state.leadGrants ||= {};
    const prev = state.leadGrants[memberName];
    const grantVersion = (prev?.grantVersion || 0) + 1;
    const now = new Date().toISOString();
    const grant = { memberName, channel, sessionId: resolvedSession, maxSubworkers, grantVersion, grantedAt: now, active: true, subworkers: [] };
    state.leadGrants[memberName] = grant;
    member.activeChannel = channel;
    member.sessionOwner = resolvedSession;
    member.grantVersion = grantVersion;
    if (!ch.members.includes(memberName)) ch.members.push(memberName);
    return { swarmId: id, grant };
  });
}

export async function revokeLead(id, { memberName, sessionId = null, actor = 'coordinator', requestId = null, callerKey = null, env = process.env } = {}) {
  if (actor !== 'coordinator') throw statusError(403, 'Only coordinator may revoke Scoped Lead authority');
  if (!memberName) throw new Error('memberName is required');
  const payload = { memberName, sessionId };
  const resolvedCaller = callerKey || sessionId || 'coordinator';
  return executeIdempotentMutation(id, { requestId, callerKey: resolvedCaller, action: 'lead_revoke', payload, env }, state => {
    state.leadGrants ||= {};
    const grant = state.leadGrants[memberName];
    if (!grant) throw new Error(`No lead grant found for ${memberName}`);
    if (sessionId && grant.sessionId && grant.sessionId !== sessionId) throw statusError(403, 'Cross-session lead_revoke is forbidden');
    const now = new Date().toISOString();
    grant.active = false;
    grant.revokedAt = now;
    const subworkers = [...(grant.subworkers || [])];
    return { swarmId: id, grant: { ...grant }, subworkers };
  });
}

export function attachSessionLane(id, { conversationId, label = null, env = process.env } = {}) {
  if (typeof conversationId !== 'string' || !conversationId.trim()) throw new Error('Conversation ID is required');
  const file = getConvIndexPath(env);
  return withDirLock(`${file}.lock`, () => mutate(id, { env }, state => {
    const index = readConvIndex(env);
    const previousId = Object.hasOwn(index, conversationId) ? index[conversationId] : null;
    const previous = previousId && isSafeId(previousId) ? readJsonSafe(statePath(previousId, env)) : null;
    if (previousId && previousId !== id && isPlainObject(previous) && !previous.closed) throw new Error('Conversation already bound');
    const now = new Date().toISOString();
    state.sessionLanes ||= {};
    state.sessionLanes[conversationId] = { sessionId: conversationId, label, attachedAt: state.sessionLanes[conversationId]?.attachedAt || now, active: true, closedAt: null };
    if (!state.conversationId) {
      state.conversationId = conversationId;
      state.members.coordinator.conversationId = conversationId;
    }
    Object.defineProperty(index, conversationId, { value: id, enumerable: true, configurable: true, writable: true });
    writeJsonAtomic(file, index);
    return state;
  }));
}

export function closeSessionLane(id, { sessionId, closeProject = false, env = process.env } = {}) {
  return mutate(id, { env }, (state, reqEnv) => {
    const now = new Date().toISOString();
    state.sessionLanes ||= {};
    if (state.conversationId && !state.sessionLanes[state.conversationId]) {
      state.sessionLanes[state.conversationId] = { sessionId: state.conversationId, label: state.title || null, attachedAt: state.createdAt || now, active: true, closedAt: null };
    }
    const targetSession = sessionId || state.conversationId || null;
    if (closeProject) {
      for (const lane of Object.values(state.sessionLanes)) { lane.active = false; lane.closedAt ||= now; }
    } else if (targetSession && state.sessionLanes[targetSession]) {
      state.sessionLanes[targetSession].active = false;
      state.sessionLanes[targetSession].closedAt = now;
    }
    const laneMembers = [];
    for (const member of Object.values(state.members || {})) {
      if (member.name === 'coordinator') continue;
      const belongs = closeProject || (targetSession && member.sessionOwner === targetSession);
      if (!belongs) continue;
      laneMembers.push({
        name: member.name, leaseVersion: member.leaseVersion || 1, pid: member.pid || null,
        workspace: member.workspace || null, managed: Boolean(member.managed), mode: member.mode || 'inherit',
        branch: member.branch || null, baseCommit: member.baseCommit || null, quarantined: Boolean(member.quarantined),
      });
      if (isWorkerMember(member) && !FINAL_TASK_STATES.has(member.taskState)) {
        const from = member.taskState ?? null;
        applyTaskTransition(state, member, 'cancelled', { seq: state.lastSeq || 0, now, note: null });
        recordTaskEvent(state, { member: member.name, from, to: 'cancelled', actor: 'coordinator', reason: closeProject ? 'close_project' : 'close_lane' }, reqEnv);
      }
      if (!member.fenced && !member.quarantined) {
        if (member.sessionOwner) member.lastSessionOwner = member.sessionOwner;
        member.sessionOwner = null;
        member.activeChannel = null;
        member.leaseReleased = true;
        if (member.status === 'working') member.status = 'waiting';
      }
      if (member.activeTurnId) member.activeTurnId = null;
    }
    if (state.leadGrants) {
      for (const grant of Object.values(state.leadGrants)) {
        if (closeProject || (targetSession && grant.sessionId === targetSession)) {
          grant.active = false;
          grant.revokedAt ||= now;
        }
      }
    }
    const remainingActiveLanes = Object.values(state.sessionLanes).filter(lane => lane.active).map(lane => lane.sessionId);
    const shouldCloseProject = Boolean(closeProject || remainingActiveLanes.length === 0);
    if (shouldCloseProject) {
      state.closed = true;
      for (const member of Object.values(state.members || {})) {
        if (member.status === 'working') member.status = 'waiting';
        if (member.pid) member.pid = null;
        if (member.activeTurnId) member.activeTurnId = null;
      }
    }
    return { swarmId: id, sessionId: targetSession, closed: shouldCloseProject, closedProject: shouldCloseProject, remainingActiveLanes, laneMembers };
  }, { allowClosed: true });
}
