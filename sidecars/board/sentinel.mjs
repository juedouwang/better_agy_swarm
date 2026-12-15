import { execFile } from 'node:child_process';
import { statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { getSwarmDir } from '../../src/l0-foundation/paths.mjs';
import { readJsonSafe, readJsonl, writeJsonAtomic } from '../../src/l0-foundation/fs-atomic.mjs';
import { prepareSpawn } from '../../src/l0-foundation/process-exec.mjs';
import { listSwarms } from '../../src/l1-board/board.mjs';
import { isNativeAntigravityMember } from '../../src/l2-providers/adapters/antigravity.mjs';
import { probePid } from '../../src/l2-providers/runner.mjs';

const execute = promisify(execFile);
export function createSentinel({ env = process.env, agentApiBin, tickMs, nowFn = () => Date.now(), probePidFn = probePid, notifyFn } = {}) {
  const interval = tickMs || Number(env.BSWARM_SENTINEL_TICK_MS) || 15000;
  const deadMs = Number(env.BSWARM_SENTINEL_DEAD_MS) || 10000;
  const silentMs = Number(env.BSWARM_SENTINEL_SILENT_MS) || 180000;
  const reviewMs = Number(env.BSWARM_SENTINEL_REVIEW_MS) || 300000;
  const readyMs = Number(env.BSWARM_SENTINEL_READY_MS) || 60000;
  const huddleMs = Number(env.BSWARM_SENTINEL_HUDDLE_MS) || 60000;
  let timer = null, busy = false;
  const timestamp = value => Date.parse(value) || 0;
  const notify = notifyFn || (async (target, message) => { const executable = agentApiBin || env.ANTIGRAVITY_AGENTAPI_EXE || 'agentapi'; const prefix = !agentApiBin && env.ANTIGRAVITY_AGENTAPI_EXE ? ['agentapi'] : []; const cmd = prepareSpawn(executable, [...prefix, 'send-message', target, message], env); await execute(cmd.command, cmd.args, { ...cmd.options, env, windowsHide: true, timeout: 30000 }); });
  async function scanOnce() {
    if (busy) return [];
    busy = true;
    const emitted = [];
    try {
      for (const swarm of listSwarms({ env })) {
        if (swarm.closed) continue;
        const id = swarm.swarmId, dir = getSwarmDir(id, env), file = path.join(dir, 'sentinel-dedup.json');
        const dedup = readJsonSafe(file, { keys: {}, deadFirstSeen: {} }) || { keys: {}, deadFirstSeen: {} };
        dedup.keys ||= {}; dedup.deadFirstSeen ||= {};
        const active = new Set(), deadActive = new Set(), now = nowFn();
        const tasks = swarm.tasks || {}, members = swarm.members || {};
        const targetFor = (task, member) => { const match = Object.entries(swarm.leadGrants || {}).find(([,g]) => g.active && g.channel === task?.channel && g.sessionId === task?.sessionId); const lead = match && members[match[1].memberName || match[0]]; return (lead && isNativeAntigravityMember(lead) && lead.conversationId) || task?.sessionId || member?.sessionOwner || swarm.conversationId || null; };
        const emit = async (key, kind, target) => { active.add(key); if (dedup.keys[key] || !target) return; dedup.keys[key] = { notifiedAt: new Date(now).toISOString(), target, kind }; writeJsonAtomic(file, dedup); try { await notify(target, 'Better Swarm ' + id + ' ' + kind + ' ' + key, { eventKey: key, kind, swarmId: id }); emitted.push({ eventKey: key, target, kind }); } catch { delete dedup.keys[key]; } };
        for (const [name,m] of Object.entries(members)) {
          if (m.status !== 'working' || isNativeAntigravityMember(m) || m.taskState !== 'active') continue;
          const task = tasks[m.currentTaskId] || {}; const memberKey = name + ':' + (m.currentTaskId || '') + ':' + (m.taskVersion || 1) + ':' + (m.activeTurnId || m.turnId || '');
          const key = 'dead_or_silent:' + id + ':' + name + ':' + (m.currentTaskId || '') + ':' + (m.taskVersion || 1) + ':' + (m.activeTurnId || m.turnId || '');
          let stalled = false;
          if (m.pid && probePidFn(m.pid) === 'exited') { deadActive.add(memberKey); if (dedup.deadFirstSeen[memberKey] == null) dedup.deadFirstSeen[memberKey] = now; stalled = now - dedup.deadFirstSeen[memberKey] >= deadMs; }
          else { delete dedup.deadFirstSeen[memberKey]; let logMtime = 0; try { logMtime = statSync(path.join(dir, 'logs', name + '.jsonl')).mtimeMs; } catch {} const last = Math.max(timestamp(m.lastActivity), logMtime, timestamp(m.taskUpdatedAt)); stalled = last > 0 && now - last >= silentMs; }
          if (stalled) await emit(key, 'S1', targetFor(task, m));
        }
        for (const key of Object.keys(dedup.deadFirstSeen)) if (!deadActive.has(key)) delete dedup.deadFirstSeen[key];
        for (const [taskId,t] of Object.entries(tasks)) {
          const m = members[t.assignee] || {}, version = t.taskVersion || 1, target = targetFor(t,m);
          if (t.state === 'review' && timestamp(t.updatedAt) && now - timestamp(t.updatedAt) >= reviewMs) await emit('review_stale:' + id + ':' + taskId + ':' + version, 'S2', target);
          if ((t.dispatchStatus === 'ready_manual' && timestamp(t.readyAt || t.updatedAt) && now - timestamp(t.readyAt || t.updatedAt) >= readyMs) || (t.dispatchStatus === 'dispatched' && isNativeAntigravityMember(m) && !m.conversationId && !m.lastPostSeq && timestamp(t.updatedAt) && now - timestamp(t.updatedAt) >= readyMs)) await emit('dag_ready_stale:' + id + ':' + taskId + ':' + version + ':' + t.dispatchStatus, 'S3', target);
          if (t.dispatchStatus === 'ready_manual') await emit('ready_manual_notify:' + id + ':' + taskId + ':' + version + ':' + (t.readyCycle || 1), 'D1', target);
          for (const stale of t.staleUpstream || []) await emit('upstream_rework_stale:' + id + ':' + taskId + ':' + stale.taskId + ':' + (stale.currentUpstreamVersion || tasks[stale.taskId]?.taskVersion || 1), 'D2', target);
        }
        let posts = []; try { posts = readJsonl(path.join(dir, 'board.jsonl')); } catch {}
        for (const [channel,ch] of Object.entries(swarm.channels || {})) { if (ch.kind !== 'huddle' || ch.archived || !ch.pausedByRoundCap) continue; const last = Math.max(0, ...posts.filter(m => m.channel === channel).map(m => timestamp(m.time || m.timestamp))); if (last && now - last >= huddleMs) await emit('huddle_stalled:' + id + ':' + channel + ':' + (ch.roundCount || 0), 'S4', ch.ownerConversationId || ch.sessionId || swarm.conversationId); }
        for (const key of Object.keys(dedup.keys)) if (!active.has(key)) delete dedup.keys[key];
        writeJsonAtomic(file, dedup);
      }
      return emitted;
    } finally { busy = false; }
  }
  return { scanOnce, start() { if (!timer) { timer = setInterval(() => { void scanOnce().catch(() => {}); }, interval); timer.unref?.(); void scanOnce().catch(() => {}); } }, stop() { if (timer) clearInterval(timer); timer = null; } };
}
