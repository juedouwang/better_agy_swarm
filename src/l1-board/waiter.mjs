import { watch } from 'node:fs';
import path from 'node:path';
import { readJsonSafe, readJsonl } from '../l0-foundation/fs-atomic.mjs';

export function waitForBoardEvent({ swarmDir, agentName = 'coordinator', sinceSeq = 0, all = false, timeoutMs = 30000, signal }) {
  return new Promise((resolve, reject) => {
    let watcher;
    let poll;
    let timeout;
    let pendingCheck = false;
    let settled = false;
    function finish(result, error) {
      if (settled) return;
      settled = true;
      watcher?.close();
      clearInterval(poll);
      clearTimeout(timeout);
      signal?.removeEventListener('abort', abort);
      if (error) reject(error);
      else resolve(result);
    }
    function abort() { finish(null, signal.reason || new Error('Aborted')); }
    function scheduleCheck(_eventType, filename) {
      if (settled) return;
      if (filename && filename !== 'members.json' && filename !== 'board.jsonl') return;
      if (pendingCheck) return;
      pendingCheck = true;
      setImmediate(() => {
        pendingCheck = false;
        if (!settled) check();
      });
    }
    function check() {
      try {
        const state = readJsonSafe(path.join(swarmDir, 'members.json'));
        if (!state) return finish(null, new Error('Unknown or corrupt swarm'));
        if (state.closed) return finish({ reason: 'closed', messages: [] });
        if (!Object.hasOwn(state.members, agentName)) return finish(null, new Error(`Unknown member: ${agentName}`));
        if (state.members[agentName].status === 'killed') return finish({ reason: 'killed', messages: [] });
        const messages = readJsonl(path.join(swarmDir, 'board.jsonl')).filter(msg => msg.seq > sinceSeq && msg.sender !== agentName
          && (all || msg.recipients?.includes(agentName)
            || msg.channels?.some(name => state.channels[name]?.members?.includes(agentName))));
        if (messages.length) finish({ reason: 'messages', messages });
      } catch (error) { finish(null, error); }
    }
    if (signal?.aborted) return abort();
    signal?.addEventListener('abort', abort, { once: true });
    check();
    if (settled) return;
    try {
      watcher = watch(swarmDir, scheduleCheck);
      watcher.on('error', () => {
        try { watcher?.close(); } catch {}
        watcher = null;
      });
    } catch {
      watcher = null;
    }
    poll = setInterval(check, 500);
    timeout = setTimeout(() => finish({ reason: 'timeout', messages: [] }), timeoutMs);
    check();
  });
}
