import { createHash } from 'node:crypto';
import path from 'node:path';
import { getDataRoot, normalizeRepoKey } from '../l0-foundation/paths.mjs';
import { withDirLock } from '../l0-foundation/fs-atomic.mjs';

const VALID_AFTER = new Set(['done', 'review']);

export function statusError(statusCode, message) {
  return Object.assign(new Error(`${statusCode} ${message}`), { statusCode });
}

export function isDepSatisfied(upTask, after) {
  if (!upTask) return false;
  if (after === 'review') return upTask.state === 'review' || upTask.state === 'done';
  return upTask.state === 'done';
}

export function normalizeDependsOn(state, rawDependsOn, { sessionId = null, selfTaskId = null } = {}) {
  if (rawDependsOn === undefined || rawDependsOn === null) return [];
  if (!Array.isArray(rawDependsOn)) throw new Error('dependsOn must be an array');
  const tasks = state.tasks || {};
  const members = state.members || {};
  const byTaskId = new Map();
  for (const raw of rawDependsOn) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('Invalid dependsOn entry');
    const after = raw.after === undefined ? 'done' : raw.after;
    if (!VALID_AFTER.has(after)) throw new Error(`Invalid dependsOn after mode: ${after}`);
    let taskId = typeof raw.taskId === 'string' && raw.taskId.trim() ? raw.taskId.trim() : null;
    if (!taskId && typeof raw.task_id === 'string' && raw.task_id.trim()) taskId = raw.task_id.trim();
    const upstreamMember = typeof raw.upstream_member === 'string' && raw.upstream_member.trim()
      ? raw.upstream_member.trim()
      : (typeof raw.upstreamMember === 'string' && raw.upstreamMember.trim() ? raw.upstreamMember.trim() : null);
    if (!taskId && upstreamMember) {
      const m = Object.hasOwn(members, upstreamMember) ? members[upstreamMember] : null;
      if (!m || !m.currentTaskId || !Object.hasOwn(tasks, m.currentTaskId)) {
        throw new Error(`Upstream member has no active or queued task: ${upstreamMember}`);
      }
      taskId = m.currentTaskId;
    }
    if (!taskId || !Object.hasOwn(tasks, taskId)) throw new Error(`Unknown upstream taskId: ${taskId || ''}`);
    if (selfTaskId && taskId === selfTaskId) throw new Error('Cyclic DAG dependency detected');
    const upTask = tasks[taskId];
    if (sessionId && upTask.sessionId && upTask.sessionId !== sessionId) {
      throw statusError(403, 'Cross-session DAG dependency is forbidden');
    }
    const prev = byTaskId.get(taskId);
    if (!prev || after === 'done') byTaskId.set(taskId, { taskId, after });
  }
  const normalized = [...byTaskId.values()];
  if (selfTaskId && hasDagCycle(tasks, selfTaskId, normalized)) {
    throw new Error('Cyclic DAG dependency detected');
  }
  return normalized;
}

export function hasDagCycle(tasks, startTaskId, edges = []) {
  const visited = new Set();
  const stack = edges.map(edge => edge.taskId);
  while (stack.length) {
    const id = stack.pop();
    if (id === startTaskId) return true;
    if (visited.has(id)) continue;
    visited.add(id);
    const task = tasks?.[id];
    if (!task || !Array.isArray(task.dependsOn)) continue;
    for (const dep of task.dependsOn) {
      if (dep?.taskId) stack.push(dep.taskId);
    }
  }
  return false;
}

export function computeInitialDagStatus(state, dependsOn, { autoDispatch = true, now = new Date().toISOString() } = {}) {
  const tasks = state.tasks || {};
  if (!dependsOn.length) {
    if (autoDispatch === false) {
      return { taskState: 'queued', dispatchStatus: 'ready_manual', dispatchClaimed: false, readyAt: now, readyCycle: 1, blockedOn: null };
    }
    return { taskState: 'active', dispatchStatus: 'dispatched', dispatchClaimed: true, readyAt: null, readyCycle: 0, blockedOn: null };
  }
  for (const dep of dependsOn) {
    const up = tasks[dep.taskId];
    if (up?.state === 'cancelled') {
      return { taskState: 'queued', dispatchStatus: 'blocked_upstream', dispatchClaimed: false, readyAt: null, readyCycle: 0, blockedOn: `upstream_cancelled:${dep.taskId}` };
    }
  }
  for (const dep of dependsOn) {
    const up = tasks[dep.taskId];
    if (up?.state === 'failed') {
      return { taskState: 'queued', dispatchStatus: 'blocked_upstream', dispatchClaimed: false, readyAt: null, readyCycle: 0, blockedOn: `upstream:${dep.taskId}` };
    }
  }
  const allSatisfied = dependsOn.every(dep => isDepSatisfied(tasks[dep.taskId], dep.after));
  if (allSatisfied) {
    if (autoDispatch === false) {
      return { taskState: 'queued', dispatchStatus: 'ready_manual', dispatchClaimed: false, readyAt: now, readyCycle: 1, blockedOn: null };
    }
    return { taskState: 'active', dispatchStatus: 'dispatched', dispatchClaimed: true, readyAt: null, readyCycle: 0, blockedOn: null };
  }
  return { taskState: 'queued', dispatchStatus: 'waiting_deps', dispatchClaimed: false, readyAt: null, readyCycle: 0, blockedOn: null };
}

function mirrorTaskToMember(state, task, { now, setWorking = false } = {}) {
  const member = state.members?.[task.assignee];
  if (!member || member.currentTaskId !== task.taskId) return;
  member.taskState = task.state;
  member.taskVersion = task.taskVersion;
  member.dispatchStatus = task.dispatchStatus;
  member.blockedOn = task.blockedOn ?? null;
  member.taskNote = task.note ?? null;
  member.taskUpdatedAt = now || task.updatedAt;
  if (setWorking && member.status !== 'killed') member.status = 'working';
}

function upsertStaleUpstream(task, entry) {
  task.staleUpstream = Array.isArray(task.staleUpstream) ? task.staleUpstream : [];
  const idx = task.staleUpstream.findIndex(item => item.taskId === entry.taskId);
  if (idx >= 0) task.staleUpstream[idx] = { ...task.staleUpstream[idx], ...entry };
  else task.staleUpstream.push(entry);
}

export function clearStaleIfUpstreamsSettled(state, task) {
  if (!task?.upstreamStale) return;
  const stale = Array.isArray(task.staleUpstream) ? task.staleUpstream : [];
  const allSettled = stale.every(item => {
    const up = state.tasks?.[item.taskId];
    return up && (up.state === 'review' || up.state === 'done');
  });
  if (allSettled) task.upstreamStale = false;
}

export function evaluateDagAfterTransition(state, { taskId, fromState, toState, fromVersion, toVersion, cleanReview = true, now = new Date().toISOString() }) {
  const dagEvents = [];
  if (!taskId || !state.tasks) return dagEvents;
  const allTasks = Object.values(state.tasks);

  // 1. Upstream permanently cancelled -> permanent blocked_upstream
  if (toState === 'cancelled') {
    for (const down of allTasks) {
      if (down.state !== 'queued' || !Array.isArray(down.dependsOn)) continue;
      if (!down.dependsOn.some(dep => dep.taskId === taskId)) continue;
      down.dispatchStatus = 'blocked_upstream';
      down.blockedOn = `upstream_cancelled:${taskId}`;
      down.readyAt = null;
      down.updatedAt = now;
      mirrorTaskToMember(state, down, { now });
    }
    return dagEvents;
  }

  // 2. Upstream failed -> recoverable blocked_upstream (unless already upstream_cancelled)
  if (toState === 'failed') {
    for (const down of allTasks) {
      if (down.state !== 'queued' || !Array.isArray(down.dependsOn)) continue;
      if (!down.dependsOn.some(dep => dep.taskId === taskId)) continue;
      if (String(down.blockedOn || '').startsWith('upstream_cancelled:')) continue;
      down.dispatchStatus = 'blocked_upstream';
      down.blockedOn = `upstream:${taskId}`;
      down.readyAt = null;
      down.updatedAt = now;
      mirrorTaskToMember(state, down, { now });
    }
    return dagEvents;
  }

  // 3. Upstream retry (failed -> active keeping same taskId) -> auto-recover blocked_upstream to waiting_deps
  if (fromState === 'failed' && toState === 'active') {
    for (const down of allTasks) {
      if (down.state !== 'queued' || down.dispatchStatus !== 'blocked_upstream' || !Array.isArray(down.dependsOn)) continue;
      if (!down.dependsOn.some(dep => dep.taskId === taskId)) continue;
      if (String(down.blockedOn || '').startsWith('upstream_cancelled:')) continue;
      const stillCancelled = down.dependsOn.find(dep => state.tasks[dep.taskId]?.state === 'cancelled');
      if (stillCancelled) {
        down.blockedOn = `upstream_cancelled:${stillCancelled.taskId}`;
        down.updatedAt = now;
        mirrorTaskToMember(state, down, { now });
        continue;
      }
      const stillFailed = down.dependsOn.find(dep => state.tasks[dep.taskId]?.state === 'failed');
      if (stillFailed) {
        down.blockedOn = `upstream:${stillFailed.taskId}`;
        down.updatedAt = now;
        mirrorTaskToMember(state, down, { now });
        continue;
      }
      down.dispatchStatus = 'waiting_deps';
      down.blockedOn = null;
      down.updatedAt = now;
      mirrorTaskToMember(state, down, { now });
    }
    return dagEvents;
  }

  // 4. Upstream rework (review -> active) -> deterministic 3-case invalidation for after:'review' edges
  if (fromState === 'review' && toState === 'active') {
    for (const down of allTasks) {
      if (!Array.isArray(down.dependsOn)) continue;
      const reviewEdge = down.dependsOn.find(dep => dep.taskId === taskId && dep.after === 'review');
      if (!reviewEdge) continue;
      // Case A: not yet dispatched (queued + ready_manual) -> retract readiness
      if (down.state === 'queued' && down.dispatchStatus === 'ready_manual') {
        down.dispatchStatus = 'waiting_deps';
        down.readyAt = null;
        down.updatedAt = now;
        mirrorTaskToMember(state, down, { now });
        continue;
      }
      // Case B: already dispatched (active / review / blocked) -> mark upstreamStale, hard-block done, emit D2
      if (['active', 'review', 'blocked'].includes(down.state)) {
        down.upstreamStale = true;
        upsertStaleUpstream(down, { taskId, triggeredAtVersion: fromVersion ?? 1, currentUpstreamVersion: toVersion ?? 2 });
        down.updatedAt = now;
        mirrorTaskToMember(state, down, { now });
        dagEvents.push({
          type: 'upstream_rework_stale',
          downstreamTaskId: down.taskId,
          assignee: down.assignee,
          upstreamTaskId: taskId,
          upstreamTaskVersion: toVersion ?? 2,
          sessionId: down.sessionId || null,
          channel: down.channel || 'main',
          eventKey: `upstream_rework_stale:${state.swarmId}:${down.taskId}:${taskId}:${toVersion ?? 2}`,
        });
        continue;
      }
      // Case C: already terminal done -> keep done immutable, attach staleUpstream advisory, emit D2
      if (down.state === 'done') {
        upsertStaleUpstream(down, { taskId, triggeredAtVersion: fromVersion ?? 1, currentUpstreamVersion: toVersion ?? 2 });
        dagEvents.push({
          type: 'upstream_rework_stale',
          advisoryOnly: true,
          downstreamTaskId: down.taskId,
          assignee: down.assignee,
          upstreamTaskId: taskId,
          upstreamTaskVersion: toVersion ?? 2,
          sessionId: down.sessionId || null,
          channel: down.channel || 'main',
          eventKey: `upstream_rework_stale:${state.swarmId}:${down.taskId}:${taskId}:${toVersion ?? 2}`,
        });
      }
    }
    return dagEvents;
  }

  // 5. Downstream unlock on * -> done OR clean active -> review
  const triggersDone = toState === 'done';
  const triggersReview = (fromState === 'active' || fromState === 'queued') && toState === 'review' && cleanReview;
  if (!triggersDone && !triggersReview) return dagEvents;

  for (const down of allTasks) {
    if (down.state !== 'queued' || down.dispatchStatus !== 'waiting_deps' || down.dispatchClaimed === true) continue;
    if (!Array.isArray(down.dependsOn) || !down.dependsOn.length) continue;
    const touches = down.dependsOn.some(dep => dep.taskId === taskId && (triggersDone || (triggersReview && dep.after === 'review')));
    if (!touches) continue;
    if (!down.dependsOn.every(dep => isDepSatisfied(state.tasks[dep.taskId], dep.after))) continue;

    if (down.autoDispatch !== false) {
      down.dispatchStatus = 'dispatched';
      down.state = 'active';
      down.dispatchClaimed = true;
      down.updatedAt = now;
      mirrorTaskToMember(state, down, { now, setWorking: true });
      dagEvents.push({
        type: 'auto_dispatched',
        taskId: down.taskId,
        assignee: down.assignee,
        sessionId: down.sessionId || null,
        channel: down.channel || 'main',
      });
    } else {
      down.dispatchStatus = 'ready_manual';
      down.readyAt = now;
      down.readyCycle = (down.readyCycle || 0) + 1;
      down.updatedAt = now;
      mirrorTaskToMember(state, down, { now });
      dagEvents.push({
        type: 'ready_manual',
        taskId: down.taskId,
        taskVersion: down.taskVersion || 1,
        readyCycle: down.readyCycle,
        assignee: down.assignee,
        sessionId: down.sessionId || null,
        channel: down.channel || 'main',
        eventKey: `ready_manual_notify:${state.swarmId}:${down.taskId}:${down.taskVersion || 1}:${down.readyCycle}`,
      });
    }
  }
  return dagEvents;
}

export function assertLeadAuthority(state, { memberName, channel, grantVersion } = {}) {
  const grants = state.leadGrants || {};
  const grant = memberName && Object.hasOwn(grants, memberName) ? grants[memberName] : null;
  if (!grant || !grant.active) throw statusError(403, `Inactive or missing Scoped Lead grant for ${memberName}`);
  if (channel && grant.channel !== channel) throw statusError(403, `Scoped Lead ${memberName} is restricted to channel #${grant.channel}`);
  if (grantVersion !== undefined && grantVersion !== null && grant.grantVersion !== grantVersion) {
    throw statusError(409, 'Stale Lead Grant Version');
  }
  return grant;
}

export function withRepoIntegrationLock(repoRoot, { env = process.env } = {}, fn) {
  if (typeof repoRoot !== 'string' || !repoRoot.trim()) throw new Error('repoRoot is required');
  const key = createHash('sha256').update(normalizeRepoKey(repoRoot)).digest('hex').slice(0, 16);
  const lockPath = path.join(getDataRoot(env), 'locks', `repo-int-${key}.lock`);
  return withDirLock(lockPath, fn);
}
