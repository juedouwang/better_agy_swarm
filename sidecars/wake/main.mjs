import { execFile } from 'node:child_process';
import { mkdirSync, watch, writeSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { getDataRoot, getSwarmsRoot, getSwarmDir } from '../../src/l0-foundation/paths.mjs';
import { readJsonSafe, writeJsonAtomic } from '../../src/l0-foundation/fs-atomic.mjs';
import { listSwarms, getSwarmState, readMessages } from '../../src/l1-board/board.mjs';

const execute = promisify(execFile);
export function createWakeWatcher({ env = process.env, agentApiBin = 'agentapi', debounceMs = 150, pollMs = 1000 } = {}) {
  const stateFile = path.join(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || getDataRoot(env), 'wake-state.json');
  const cursors = readJsonSafe(stateFile, {});
  const watchers = new Map();
  const timers = new Map();
  const running = new Map();
  let stopped = false;
  let started = false;
  let poll;
  let rootWatcher;
  function candidate(swarm) {
    const cursor = Object.hasOwn(cursors, swarm.swarmId) ? cursors[swarm.swarmId] : { lastWokenSeq: 0, lastErrorKey: '' };
    const workers = Object.values(swarm.members).filter(member => member.name !== 'coordinator' && member.status !== 'killed');
    const external = workers.filter(member => member.engine !== 'antigravity');
    const errors = workers.filter(member => member.status === 'error')
      .map(member => [member.name, typeof member.error === 'string' ? member.error : JSON.stringify(member.error || 'Unknown worker error')])
      .sort((a, b) => a[0].localeCompare(b[0]));
    const previousErrors = new Map(JSON.parse(cursor.lastErrorKey || '[]'));
    const newErrors = errors.filter(([name, error]) => previousErrors.get(name) !== error);
    const errorKey = errors.length ? JSON.stringify(errors) : '';
    const messages = readMessages(swarm.swarmId, { sinceSeq: cursor.lastWokenSeq, all: true, env }).filter(message => message.sender !== 'coordinator'
      && (message.recipients?.includes('coordinator') || (message.done && external.length > 0 && external.every(member => member.status === 'waiting'))));
    return { cursor, messages, newErrors, errorKey, needed: messages.length > 0 || newErrors.length > 0 };
  }
  async function deliver(id) {
    if (stopped) return;
    const swarm = getSwarmState(id, { env });
    if (swarm.closed || !swarm.conversationId) return;
    const event = candidate(swarm);
    if (!event.needed) return;
    const updates = event.messages.map(message => `#${message.seq} ${message.sender}: ${message.text.slice(0, 400)}`);
    const errors = event.newErrors.map(([name, error]) => `${name} error: ${String(error).slice(0, 400)}`);
    const message = `Better Swarm ${swarm.title || id} has updates. Read the board and coordinate next steps.\n${[...updates, ...errors].join('\n').slice(-4000)}`;
    await execute(agentApiBin, ['send-message', swarm.conversationId, message], { env, timeout: 30000, maxBuffer: 1024 * 1024 });
    Object.defineProperty(cursors, id, { value: { lastWokenSeq: Math.max(event.cursor.lastWokenSeq, ...event.messages.map(item => item.seq)), lastErrorKey: event.errorKey }, enumerable: true, configurable: true, writable: true });
    writeJsonAtomic(stateFile, cursors);
  }
  function report(error) { writeSync(2, `Better Swarm Wake: ${error.message}\n`); }
  function scan() {
    if (stopped) return;
    const active = new Set();
    for (const swarm of listSwarms({ env })) {
      if (swarm.closed || !swarm.conversationId) continue;
      const id = swarm.swarmId;
      active.add(id);
      if (started && !watchers.has(id)) {
        try {
          const watcher = watch(getSwarmDir(id, env), () => safeScan());
          watcher.on('error', error => { watcher.close(); watchers.delete(id); report(error); });
          watchers.set(id, watcher);
        } catch (error) { report(error); }
      }
      const event = candidate(swarm);
      // Remember recovery so the same error after a recovery is a new transition.
      if (event.errorKey !== event.cursor.lastErrorKey && !event.newErrors.length && !running.has(id)) {
        cursors[id].lastErrorKey = event.errorKey;
        writeJsonAtomic(stateFile, cursors);
      }
      if (event.needed && !timers.has(id) && !running.has(id)) {
        timers.set(id, setTimeout(() => {
          timers.delete(id);
          const delivery = deliver(id).catch(report).finally(() => running.delete(id));
          running.set(id, delivery);
        }, debounceMs));
      }
    }
    for (const [id, watcher] of watchers) if (!active.has(id)) { watcher.close(); watchers.delete(id); }
    for (const [id, timer] of timers) if (!active.has(id)) { clearTimeout(timer); timers.delete(id); }
  }
  function safeScan() { try { scan(); } catch (error) { report(error); } }
  return {
    stateFile,
    scan: safeScan,
    start() {
      if (started || stopped) return this;
      started = true;
      mkdirSync(getSwarmsRoot(env), { recursive: true });
      rootWatcher = watch(getSwarmsRoot(env), safeScan);
      rootWatcher.on('error', report);
      poll = setInterval(safeScan, pollMs);
      safeScan();
      return this;
    },
    async stop() {
      stopped = true;
      clearInterval(poll);
      rootWatcher?.close();
      for (const watcher of watchers.values()) watcher.close();
      for (const timer of timers.values()) clearTimeout(timer);
      await Promise.all(running.values());
    },
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const watcher = createWakeWatcher().start();
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void watcher.stop(); });
}
