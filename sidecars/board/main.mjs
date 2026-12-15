import { createSentinel } from './sentinel.mjs';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, statSync, watch, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { getDataRoot, getSwarmDir, getSwarmsRoot, isMainModule } from '../../src/l0-foundation/paths.mjs';
import { readJsonSafe, writeJsonAtomic } from '../../src/l0-foundation/fs-atomic.mjs';
import { prepareSpawn } from '../../src/l0-foundation/process-exec.mjs';
import { redactSecrets } from '../../src/l0-foundation/redact.mjs';
import { DEPARTMENTS, isCheckpoint } from '../../src/l0-foundation/board-routing.mjs';
import * as board from '../../src/l1-board/board.mjs';
import { cleanupWorkspace, provisionWorkspace } from '../../src/l1-board/worktree.mjs';
import { providerSummary, providerModelCatalog, providerModelCatalogAsync, resolveEngineAndVariant, upsertVariant, deleteVariant, upsertCustomProvider, setProviderEnabled } from '../../src/l2-providers/registry.mjs';
import { divisionSummary, saveDivisionAssignment, resetDivisionAssignments, enforceDivisionPolicy, readTranslatorConfig, saveTranslatorConfig } from '../../src/l2-providers/divisions.mjs';
import { isNativeAntigravityMember } from '../../src/l2-providers/adapters/antigravity.mjs';
import { dispatchDagEvents, closeSwarmAndCleanup, stopWorkerProcess, triggerWorkerWakeup, wakeMentionedWorkers, maybeTriggerTranslator, readTranslatorStatus, stopTranslatorProcess, translateSwarmNow } from '../../src/l2-providers/runner.mjs';
import { activeSwarmId, exportArchive, readRawFiles, snapshot, workerDetail } from '../../src/l3-surfaces/board-view-model.mjs';

const execute = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.join(__dirname, 'ui');
const logoPath = path.resolve(__dirname, '../../assets/logo.svg');

const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/bswarm-ext.css': ['bswarm-ext.css', 'text/css; charset=utf-8'],
  '/creatures.js': ['creatures.js', 'application/javascript; charset=utf-8'],
  '/hive-view.js': ['hive-view.js', 'application/javascript; charset=utf-8'],
  '/agents.js': ['agents.js', 'application/javascript; charset=utf-8'],
  '/inspector.js': ['inspector.js', 'application/javascript; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
};

function sidecarDataRoot(env) {
  return getDataRoot(env);
}

function resolveWakeExecutable(agentApiBin, env) {
  if (agentApiBin) return { file: agentApiBin, prefixArgs: [] };
  const exe = env.ANTIGRAVITY_AGENTAPI_EXE;
  if (exe) return { file: exe, prefixArgs: ['agentapi'] };
  return { file: 'agentapi', prefixArgs: [] };
}

export function createWakeWatcher({ env = process.env, agentApiBin, debounceMs = 150, pollMs = 1000 } = {}) {
  const dataEnv = { ...env, BSWARM_DATA_DIR: sidecarDataRoot(env) };
  const stateFile = path.resolve(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || getDataRoot(dataEnv), 'wake-state.json');
  const cursors = readJsonSafe(stateFile, {});
  const initializedAt = Date.now();
  const swarmStates = new Map();

  function laneIds(swarm) {
    const lanes = Object.values(swarm.sessionLanes || {});
    return lanes.length ? lanes.filter(lane => lane.active).map(lane => lane.sessionId) : [swarm.conversationId].filter(Boolean);
  }
  function cursorKey(swarm, channel = null, laneSessionId = swarm.conversationId) {
    return `${swarm.swarmId}::${channel ? channel.name : laneSessionId}`;
  }
  function initializeSwarm(swarm, legacy = false) {
    if (swarmStates.has(swarm.swarmId)) return;
    const file = path.join(getSwarmDir(swarm.swarmId, dataEnv), 'wake-cursors.json');
    const stored = readJsonSafe(file, null);
    const initialized = stored?.initialized === true;
    const saved = initialized && stored.cursors && typeof stored.cursors === 'object' ? stored.cursors : {};
    const seed = !initialized && (legacy || Date.parse(swarm.createdAt) < initializedAt);
    const targets = [...laneIds(swarm).map(sessionId => ({ sessionId })), ...Object.values(swarm.channels || {}).filter(ch => ch.kind === 'huddle' && ch.ownerConversationId && ch.ownerConversationId !== swarm.conversationId)];
    for (const channel of targets) {
      const key = cursorKey(swarm, channel?.sessionId ? null : channel, channel?.sessionId || swarm.conversationId);
      const oldKey = channel?.name ? `${swarm.swarmId}::${channel.name}` : (channel?.sessionId === swarm.conversationId ? swarm.swarmId : key);
      cursors[key] = saved[key] || cursors[key] || cursors[oldKey] || { lastWokenSeq: seed ? swarm.lastSeq : 0, lastErrorKey: '' };
      saved[key] = cursors[key];
    }
    swarmStates.set(swarm.swarmId, { file, cursors: saved });
    persist(swarm);
  }
  function persist(swarm) {
    const state = swarmStates.get(swarm.swarmId);
    for (const [key, cursor] of Object.entries(cursors)) {
      if (key.startsWith(`${swarm.swarmId}::`)) state.cursors[key] = cursor;
    }
    cursors[swarm.swarmId] = cursors[cursorKey(swarm)];
    writeJsonAtomic(state.file, { initialized: true, cursors: state.cursors });
    writeJsonAtomic(stateFile, cursors);
  }
  for (const swarm of board.listSwarms({ env: dataEnv })) initializeSwarm(swarm, true);
  const watchers = new Map();
  const timers = new Map();
  const running = new Map();
  let stopped = false;
  let started = false;
  let poll;
  let rootWatcher;

  function candidate(swarm, channel = null, laneSessionId = swarm.conversationId) {
    initializeSwarm(swarm);
    const key = cursorKey(swarm, channel, laneSessionId);
    const cursor = Object.hasOwn(cursors, key)
      ? cursors[key]
      : { lastWokenSeq: 0, lastErrorKey: '' };
    const guestHuddles = Object.values(swarm.channels || {}).filter(ch => ch.kind === 'huddle' && !ch.archived && ch.ownerConversationId && ch.ownerConversationId !== swarm.conversationId);
    const belongs = member => guestHuddles.some(ch => member.activeChannel === ch.name || (ch.memberNames || ch.members || []).includes(member.name));
    const workers = Object.values(swarm.members).filter(member => channel || (member.sessionOwner || swarm.conversationId) === laneSessionId).filter(member => !belongs(member)).filter(member => member.name !== 'coordinator' && member.status !== 'killed' && (member.role || 'worker') === 'worker');
    const external = workers.filter(member => !isNativeAntigravityMember(member) && member.taskState !== 'cancelled');
    const errors = workers.filter(member => member.status === 'error' && member.taskState !== 'cancelled')
      .map(member => [member.name, member.errorSummary || (typeof member.error === 'string' ? member.error : JSON.stringify(member.error || 'Unknown worker error'))])
      .sort((a, b) => a[0].localeCompare(b[0]));
    let previousErrors = new Map();
    try { previousErrors = new Map(JSON.parse(cursor.lastErrorKey || '[]')); } catch {}
    const newErrors = errors.filter(([name, error]) => previousErrors.get(name) !== error);
    const errorKey = errors.length ? JSON.stringify(errors) : '';
    const completed = external.length > 0 && external.every(member =>
      ['review', 'done', 'failed', 'cancelled'].includes(member.taskState) || member.status === 'error');
    const cancelled = new Set(workers.filter(member => member.taskState === 'cancelled').map(member => member.name));
    const messages = board.readMessages(swarm.swarmId, { sinceSeq: cursor.lastWokenSeq, all: true, env: dataEnv })
      .filter(message => channel ? message.channel === channel.name : (message.sessionId || swarm.conversationId) === laneSessionId && !guestHuddles.some(ch => message.channel === ch.name))
      .filter(message => message.sender !== 'coordinator' && (channel || !cancelled.has(message.sender)))
      .filter(message => !isCheckpoint(message.text))
      .filter(message => channel || message.recipients?.includes('coordinator')
        || ['blocked', 'failed'].includes(message.taskState)
        || ((message.done || message.taskState === 'review') && completed));
    const paused = Boolean(channel?.pausedByRoundCap);
    return { cursor, messages, newErrors: channel ? [] : newErrors, errorKey: channel ? '' : errorKey, paused,
      needed: messages.length > 0 || (channel ? paused && !cursor.paused : newErrors.length > 0) };
  }
  async function deliver(id, channelName = null, laneSessionId = null) {
    if (stopped) return;
    const swarm = board.getSwarmState(id, { env: dataEnv });
    if (swarm.closed || !swarm.conversationId) return;
    const channel = channelName ? swarm.channels?.[channelName] : null;
    if (channelName && (!channel || channel.archived)) return;
    const target = channel ? channel.ownerConversationId : (laneSessionId || swarm.conversationId);
    if (!channel && !laneIds(swarm).includes(target)) return;
    if (!target) return;
    const key = cursorKey(swarm, channel, target);
    const event = candidate(swarm, channel, target);
    if (!event.needed) return;
    const updates = event.messages.map(message => `#${message.seq} ${message.sender}: ${String(message.text || '').slice(0, 400)}`);
    const errors = event.newErrors.map(([name, error]) => `${name} error: ${String(error).slice(0, 400)}`);
    const message = redactSecrets(`Better Swarm ${swarm.title || id} has updates. Read the board and coordinate next steps.\n${[...updates, ...errors, ...(event.paused ? [`${channel.name} reached its round cap. Conclude or resume the huddle.`] : [])].join('\n').slice(-4000)}`);
    const { file, prefixArgs } = resolveWakeExecutable(agentApiBin, dataEnv);
    const command = prepareSpawn(file, [...prefixArgs, 'send-message', target, message], dataEnv);
    await execute(command.command, command.args, {
      ...command.options,
      env: dataEnv, timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true,
    });
    Object.defineProperty(cursors, key, {
      value: { lastWokenSeq: Math.max(event.cursor.lastWokenSeq, ...event.messages.map(item => item.seq)), lastErrorKey: event.errorKey, paused: event.paused },
      enumerable: true, configurable: true, writable: true,
    });
    persist(swarm);
  }

  function report(error) { writeSync(2, `Better Swarm Wake: ${error.message}\n`); }

  function scan() {
    if (stopped) return;
    const active = new Set();
    for (const swarm of board.listSwarms({ env: dataEnv })) {
      if (swarm.closed || !swarm.conversationId) continue;
      initializeSwarm(swarm);
      const id = swarm.swarmId;
      active.add(id);
      if (started && !watchers.has(id)) {
        try {
          const watcher = watch(getSwarmDir(id, dataEnv), () => safeScan());
          watcher.on('error', error => { watcher.close(); watchers.delete(id); report(error); });
          watchers.set(id, watcher);
        } catch (error) { report(error); }
      }
      for (const ch of Object.values(swarm.channels || {})) {
        if (ch.kind !== 'huddle' || ch.archived || !ch.ownerConversationId || ch.ownerConversationId === swarm.conversationId) continue;
        const key = `${id}::${ch.name}`;
        active.add(key);
        const event = candidate(swarm, ch);
        if (!event.paused && event.cursor.paused) {
          cursors[key] = { ...event.cursor, paused: false };
          persist(swarm);
        }
        if (event.needed && !timers.has(key) && !running.has(key)) {
          timers.set(key, setTimeout(() => {
            timers.delete(key);
            const delivery = deliver(id, ch.name).catch(report).finally(() => running.delete(key));
            running.set(key, delivery);
          }, debounceMs));
        }
      }
      for (const laneSessionId of laneIds(swarm)) {
        const key = cursorKey(swarm, null, laneSessionId);
        if (!Object.hasOwn(cursors, key)) { cursors[key] = { lastWokenSeq: 0, lastErrorKey: '' }; persist(swarm); }
        active.add(key);
        const event = candidate(swarm, null, laneSessionId);
        if (event.errorKey !== event.cursor.lastErrorKey && !event.newErrors.length && !running.has(key)) {
          cursors[key] = { ...event.cursor, lastErrorKey: event.errorKey };
          persist(swarm);
        }
        if (event.needed && !timers.has(key) && !running.has(key)) {
          timers.set(key, setTimeout(() => {
            timers.delete(key);
            const delivery = deliver(id, null, laneSessionId).catch(report).finally(() => running.delete(key));
            running.set(key, delivery);
          }, debounceMs));
        }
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
      mkdirSync(getSwarmsRoot(dataEnv), { recursive: true });
      rootWatcher = watch(getSwarmsRoot(dataEnv), safeScan);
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

function buildOverview(snap) {
  const workers = (snap.members || []).filter(member => member.name !== 'coordinator');
  const attention = [...(snap.systemAttention || [])];
  const milestones = (snap.messages || []).filter(message => message.done).map(message => ({
    id: `m-${message.seq}`,
    seq: message.seq,
    sender: message.sender,
    text: String(message.text || '').replace(/^\s*\[done\]\s*/i, '').slice(0, 140),
    timestamp: message.timestamp,
  }));
  return {
    headline: snap.title || snap.swarm || 'Better Swarm',
    closed: Boolean(snap.closed),
    counts: snap.taskSummary || { active: 0, review: 0, done: 0, failed: 0, blocked: 0, cancelled: 0 },
    attention,
    workstreams: snap.workstreams || [],
    milestones: milestones.slice(-12),
  };
}

function booleanValue(value, name) {
  if ([true, 'true', '1'].includes(value)) return true;
  if ([false, 'false', '0'].includes(value)) return false;
  throw new Error(`Invalid ${name}`);
}

function integerValue(value, name) {
  const numeric = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value));
  if (!numeric || !Number.isSafeInteger(Number(value)) || Number(value) < 0) throw new Error(`Invalid ${name}`);
  return Number(value);
}

function objectValue(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error(`Expected ${name} object`);
  return value;
}

function emptyRaw() {
  return { members: '', board: '', view: '', plan: '' };
}

export function createBoardApiHandler({ env = process.env } = {}) {
  const dataEnv = { ...env, BSWARM_DATA_DIR: sidecarDataRoot(env) };
  const resolveEnv = conversationId => conversationId
    ? { ...dataEnv, ANTIGRAVITY_CONVERSATION_ID: conversationId }
    : dataEnv;

  const api = {
    getProviders() {
      return { providers: providerSummary({ env: dataEnv, includeUnavailable: true }) };
    },
    getProviderModels(query = {}) {
      const refresh = query.refresh === undefined ? false : booleanValue(query.refresh, 'refresh');
      const catalog = providerModelCatalog({ env: dataEnv, refresh, engine: query.engine || undefined });
      const result = { engines: catalog };
      if (query.engine) {
        const selected = catalog[query.engine];
        result.models = selected?.models || [];
        result.profiles = selected?.profiles || [];
      }
      return result;
    },
    async getProviderModelsAsync(query = {}) {
      const refresh = query.refresh === undefined ? false : booleanValue(query.refresh, 'refresh');
      const catalog = await providerModelCatalogAsync({ env: dataEnv, refresh, engine: query.engine || undefined });
      const result = { engines: catalog };
      if (query.engine) {
        const selected = catalog[query.engine];
        result.models = selected?.models || [];
        result.profiles = selected?.profiles || [];
      }
      return result;
    },
    saveVariant(data) {
      return upsertVariant(data.engine, data.variant, { env: dataEnv });
    },
    removeVariant(data) {
      return deleteVariant(data.engine, data.id, { env: dataEnv });
    },
    toggleProvider(data) {
      if (data.enabled === undefined) throw new Error('enabled is required');
      return setProviderEnabled(data.engine, booleanValue(data.enabled, 'enabled'), { env: dataEnv });
    },
    saveCustomProvider(data) {
      return upsertCustomProvider(data.provider, { env: dataEnv });
    },
    getDivisions(query = {}) {
      const conversationId = query.conversationId || query.conversation_id || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const reqEnv = resolveEnv(conversationId);
      const id = activeSwarmId(query.swarmId || query.swarm_id, reqEnv, { strictConversation: true, allowFallback: !conversationId });
      let repoRoot;
      if (id) {
        try { repoRoot = board.getSwarmState(id, { env: reqEnv }).repoRoot; } catch {}
      }
      return { divisions: divisionSummary({ repoRoot, env: reqEnv }) };
    },
    async saveDivision(data = {}) {
      const conversationId = data.conversationId || data.conversation_id || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const reqEnv = resolveEnv(conversationId);
      const id = activeSwarmId(data.swarmId || data.swarm_id, reqEnv, { strictConversation: true, allowFallback: !conversationId });
      let state = null;
      if (id) {
        try { state = board.getSwarmState(id, { env: reqEnv }); } catch {}
      }
      const isReset = data.reset !== undefined && booleanValue(data.reset, 'reset');
      const reqEffort = data.reasoningEffort ?? data.reasoning_effort;
      const hasAssignment = Boolean(data.engine || data.variant || data.model || data.slotId || data.profile !== undefined || reqEffort !== undefined);
      const divisions = isReset
        ? await resetDivisionAssignments({ repoRoot: state?.repoRoot, env: reqEnv })
        : await saveDivisionAssignment(
            data.department,
            hasAssignment
              ? {
                  engine: data.engine || undefined,
                  variant: data.variant || undefined,
                  model: data.model || undefined,
                  profile: data.profile || undefined,
                  reasoningEffort: reqEffort || undefined,
                  label: data.label || undefined, slotId: data.slotId, slotLabel: data.slotLabel, keywords: data.keywords, isDefault: data.isDefault === undefined ? undefined : booleanValue(data.isDefault, 'isDefault'), removeSlot: data.removeSlot === undefined ? undefined : booleanValue(data.removeSlot, 'removeSlot'),
                }
              : null,
            { repoRoot: state?.repoRoot, env: reqEnv },
          );
      return { divisions };
    },
    async setTranslator(data = {}) {
      const conversationId = data.conversationId || data.conversation_id || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const reqEnv = resolveEnv(conversationId);
      const id = activeSwarmId(data.swarmId || data.swarm_id, reqEnv, { strictConversation: true, allowFallback: !conversationId });
      const enabled = booleanValue(data.enabled, 'enabled');
      const cfg = await saveTranslatorConfig(enabled, { env: reqEnv });
      if (id) {
        if (enabled) await maybeTriggerTranslator(id, reqEnv, { allowClosed: true }).catch(() => {});
        else await stopTranslatorProcess(id, { env: reqEnv }).catch(() => {});
      }
      const status = id ? readTranslatorStatus(id, { env: reqEnv }) : { running: false, lastTranslatedSeq: 0, error: null };
      return { translator: { ...cfg, running: status.running, lastTranslatedSeq: status.lastTranslatedSeq, error: status.error } };
    },
    async translateListener(data = {}) {
      const conversationId = data.conversationId || data.conversation_id || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const reqEnv = resolveEnv(conversationId);
      const id = activeSwarmId(data.swarmId || data.swarm_id, reqEnv, { strictConversation: true, allowFallback: !conversationId });
      if (!id) throw new Error('No active swarm');
      const force = data.force !== undefined && booleanValue(data.force, 'force');
      return translateSwarmNow(id, { env: reqEnv, forceRebuild: force });
    },
    getSwarm(query = {}) {
      const conversationId = query.conversationId || query.conversation_id || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const requestedId = query.swarmId || query.swarm_id || '';
      const omitRaw = query.omitRaw === undefined ? false : booleanValue(query.omitRaw, 'omitRaw');
      const rawTab = query.rawTab === undefined
        ? (query.raw === undefined ? dataEnv.BSWARM_RAW_TAB === '1' || dataEnv.BSWARM_RAW_TAB === 'true' : booleanValue(query.raw, 'raw'))
        : booleanValue(query.rawTab, 'rawTab');
      const hasSince = query.since !== undefined || query.since_seq !== undefined;
      const since = hasSince ? integerValue(query.since ?? query.since_seq, 'since') : 0;
      const hasTail = query.tail !== undefined;
      const tail = hasTail ? integerValue(query.tail, 'tail') : null;
      const reqEnv = { ...resolveEnv(conversationId), BSWARM_RAW_TAB: rawTab ? '1' : '0' };
      const snap = snapshot({ swarm_id: requestedId || undefined, conversationId, since_seq: 0, computeEtag: false }, reqEnv);
      if (snap.swarm && snap.translator?.enabled && snap.translator.pendingCount > 0 && !snap.translator.running && !snap.closed && !snap.translator.error) {
        void maybeTriggerTranslator(snap.swarm, reqEnv).catch(() => {});
      }
      const allMessages = snap.messages || [];
      const totalMessages = allMessages.length;
      let messages = hasSince && snap.swarm
        ? allMessages.filter(message => message.seq > since)
        : allMessages;
      let messagesOffset = 0;
      if (!hasSince && hasTail) {
        messagesOffset = Math.max(0, messages.length - tail);
        messages = messages.slice(messagesOffset);
      }
      const translations = snap.swarm && snap.translator?.enabled
        ? allMessages.filter(m => m.translation).map(m => ({ seq: m.seq, ...m.translation }))
        : undefined;
      const raw = !omitRaw && snap.swarm ? readRawFiles(snap.swarm, reqEnv) : undefined;
      const result = {
        ...snap,
        messages,
        ...(translations === undefined ? {} : { translations }),
        delta: Boolean(hasSince && snap.swarm),
        totalMessages,
        messagesOffset,
        pinnedMessages: allMessages.filter(message => message.done).slice(-12),
        rawTab,
        ...(raw === undefined ? {} : { raw }),
        overview: buildOverview({ ...snap, messages: allMessages }),
      };
      const etagPayload = {
        omitRaw,
        rawTab,
        tail,
        conversations: result.conversations, tasks: result.tasks, leadGrants: result.leadGrants, dagEdges: result.dagEdges,
        swarm: result.swarm,
        title: result.title,
        closed: result.closed,
        head: result.head,
        totalMessages,
        rosterKey: result.rosterKey,
        workstreams: result.workstreams,
        taskSummary: result.taskSummary,
        taskEvents: result.taskEvents,
        plan: result.plan,
        jobs: result.jobs,
        engineHealth: result.engineHealth,
        systemAttention: result.systemAttention,
        members: result.members,
        sessions: result.sessions,
        decisions: result.decisions,
        providers: result.providers,
        divisions: result.divisions,
        translator: result.translator,
        listenerMeta: result.listenerMeta,
        translations: result.translations,
        pinnedMessages: result.pinnedMessages,
        overview: result.overview,
        ...(raw === undefined ? {} : { raw }),
      };
      const etag = createHash('sha256').update(JSON.stringify(etagPayload)).digest('hex').slice(0, 32);
      if (query.etag && query.etag === etag && (!hasSince || (result.head || 0) <= since)) return { unchanged: true, etag };
      return { ...result, etag };
    },
    getSwarmMessages(query = {}) {
      const conversationId = query.conversationId || query.conversation_id || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const reqEnv = resolveEnv(conversationId);
      const id = activeSwarmId(query.swarmId || query.swarm_id, reqEnv, { strictConversation: true, allowFallback: !conversationId });
      if (!id) throw new Error('No active swarm');
      const before = integerValue(query.before, 'before');
      const beforeSeq = integerValue(query.beforeSeq ?? query.before_seq, 'beforeSeq');
      const limit = query.limit === undefined ? 80 : integerValue(query.limit, 'limit');
      if (limit < 1 || limit > 500) throw new Error('Invalid limit');
      const snap = snapshot({ swarm_id: id, conversationId }, reqEnv);
      const messages = snap.messages || [];
      const rosterMatches = !query.rosterKey || query.rosterKey === snap.rosterKey;
      const anchorMatches = before < messages.length && messages[before]?.seq === beforeSeq;
      if (!rosterMatches || !anchorMatches) return { messages: [], offset: before, before, stale: true };
      const offset = Math.max(0, before - limit);
      return { messages: messages.slice(offset, before), offset, before, stale: false };
    },
    getRaw(query = {}) {
      const conversationId = query.conversationId || query.conversation_id || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const reqEnv = resolveEnv(conversationId);
      const id = activeSwarmId(query.swarmId || query.swarm_id, reqEnv, { strictConversation: true, allowFallback: !conversationId });
      if (!id) return { conversationId: conversationId || null, swarmId: null, swarm: null, raw: emptyRaw() };
      return { conversationId: conversationId || null, swarmId: id, swarm: id, raw: readRawFiles(id, reqEnv) };
    },
    getWorkerDetail(query = {}) {
      const conversationId = query.conversationId || query.conversation_id || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const reqEnv = resolveEnv(conversationId);
      const id = activeSwarmId(query.swarmId || query.swarm_id, reqEnv, { strictConversation: true, allowFallback: !conversationId });
      if (!id) throw new Error('No active swarm');
      const logLimit = query.log_limit === undefined ? 150 : integerValue(query.log_limit, 'log_limit');
      const includeDiff = query.include_diff === undefined ? true : booleanValue(query.include_diff, 'include_diff');
      return workerDetail({ swarm_id: id, name: query.name, log_limit: logLimit, include_diff: includeDiff }, reqEnv);
    },
    async postCoordinator(data = {}) {
      const conversationId = data.conversationId || data.conversation_id || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const reqEnv = resolveEnv(conversationId);
      const id = activeSwarmId(data.swarmId || data.swarm_id, reqEnv, { strictConversation: true, allowFallback: !conversationId });
      if (!id) throw new Error('No active swarm');
      const requestedSession = data.sessionId || data.session_id;
      if (requestedSession === 'legacy-main' || (requestedSession && requestedSession !== conversationId)) throw Object.assign(new Error('403 Read-only spectator mode'), { statusCode: 403 });
      const taskUpdates = data.task_updates ?? data.taskUpdates;
      if (conversationId && taskUpdates) { const state = board.getSwarmState(id, { env: reqEnv }); for (const name of Object.keys(taskUpdates)) { const m = state.members?.[name]; if (m && (m.sessionOwner || m.lastSessionOwner) !== conversationId) throw Object.assign(new Error('403 Read-only spectator mode'), { statusCode: 403 }); } }
      const message = await board.postMessage(id, {
        text: data.text,
        sender: 'coordinator',
        channel: data.channel || undefined,
        taskState: data.task_state ?? data.taskState,
        blockedOn: data.blocked_on ?? data.blockedOn,
        taskUpdates,
        env: reqEnv,
      });
      if (taskUpdates && typeof taskUpdates === 'object') {
        for (const [name, update] of Object.entries(taskUpdates)) {
          const state = typeof update === 'string' ? update : update?.state;
          if (state === 'cancelled') await stopWorkerProcess({ swarmId: id, memberName: name, env: reqEnv });
        }
      }
      wakeMentionedWorkers(id, [message], reqEnv);
      await maybeTriggerTranslator(id, reqEnv).catch(() => {});
      return message;
    },
    directMessage(data = {}) {
      const conversationId = data.conversationId || data.conversation_id || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const reqEnv = resolveEnv(conversationId);
      const id = activeSwarmId(data.swarmId || data.swarm_id, reqEnv, { strictConversation: true, allowFallback: !conversationId });
      if (!id) throw new Error('No active swarm');
      const target = board.getSwarmState(id, { env: reqEnv }).members?.[data.name];
      const owner = target?.sessionOwner || target?.lastSessionOwner;
      if (conversationId && owner && owner !== conversationId) throw Object.assign(new Error('403 Cross-session spectator mode is read-only'), { statusCode: 403 });
      return triggerWorkerWakeup({ swarmId: id, memberName: data.name, directMessage: data.text, env: reqEnv });
    },
    async workerAction(data = {}) {
      const conversationId = data.conversationId || data.conversation_id || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const reqEnv = resolveEnv(conversationId);
      const id = activeSwarmId(data.swarmId || data.swarm_id, reqEnv, { strictConversation: true, allowFallback: !conversationId });
      if (!id) throw new Error('No active swarm');
      const state = board.getSwarmState(id, { env: reqEnv });
      if (data.action === 'export') return exportArchive(id, reqEnv);
      if (data.action === 'plan') {
        const plan = data.plan ?? ((data.goal !== undefined || data.tasks !== undefined || data.threads !== undefined)
          ? {
              ...(data.goal !== undefined ? { goal: data.goal } : {}),
              ...(data.tasks !== undefined ? { tasks: data.tasks } : {}),
              ...(data.threads !== undefined ? { threads: data.threads } : {}),
            }
          : null);
        return board.writePlan(id, { plan, env: reqEnv });
      }
      if (data.action === 'close') return closeSwarmAndCleanup(id, { env: reqEnv });
      if (!Object.hasOwn(state.members, data.name) || data.name === 'coordinator') throw new Error('Unknown worker');
      const member = state.members[data.name];
      const memberOwner = member.sessionOwner || member.lastSessionOwner || null;
      if (conversationId && memberOwner && memberOwner !== conversationId && ['task', 'retry', 'switch', 'kill', 'confirm_dispatch'].includes(data.action)) {
        throw Object.assign(new Error('403 Cross-session spectator mode is read-only'), { statusCode: 403 });
      }
      if (data.action === 'confirm_dispatch') {
        const confirmed = await board.confirmDispatch(id, {
          name: data.name,
          taskId: data.taskId ?? data.task_id,
          leaseVersion: data.leaseVersion ?? data.lease_version,
          actor: 'coordinator',
          actorSessionId: conversationId || state.conversationId || null,
          requestId: data.requestId ?? data.request_id,
          callerKey: conversationId || state.conversationId || 'coordinator',
          env: reqEnv,
        });
        if (!confirmed.idempotentReplay && !isNativeAntigravityMember(member)) {
          triggerWorkerWakeup({ swarmId: id, memberName: confirmed.name || data.name, env: reqEnv });
        }
        return confirmed;
      }
      if (data.action === 'task') {
        const result = await board.updateTaskState(id, {
          name: data.name,
          taskState: data.task_state ?? data.taskState,
          note: data.note,
          blockedOn: data.blocked_on ?? data.blockedOn,
          callerSessionId: conversationId || undefined,
          ackStale: data.ackStale === true || data.ack_stale === true,
          env: reqEnv,
        });
        dispatchDagEvents?.(id, result.dagEvents || [], { env: reqEnv });
        const updated = result.updated[data.name];
        if (updated?.taskState === 'cancelled') await stopWorkerProcess({ swarmId: id, memberName: data.name, env: reqEnv });
        return updated;
      }
      if (data.action === 'retry') {
        const isListener = member.role === 'listener';
        await board.updateMember(id, {
          name: data.name,
          patch: {
            status: 'waiting', error: null, stopReason: null, errorSummary: null, activeTurnId: null,
            ...(!isListener ? { taskState: 'active', blockedOn: null, taskNote: null } : {}),
          },
          eventReason: 'retry',
          eventActor: 'coordinator',
          env: reqEnv,
        });
        if (!isListener) {
          await board.postMessage(id, { sender: 'coordinator', text: `@${data.name} Retry your assigned task. ${member.brief || ''}`, skipAutoReopen: true, env: reqEnv });
        }
        return triggerWorkerWakeup({ swarmId: id, memberName: data.name, env: reqEnv });
      }
      if (data.action === 'switch') {
        const reqEffort = data.reasoningEffort ?? data.reasoning_effort;
        const hasSelection = data.engine !== undefined || data.variant !== undefined || data.model !== undefined
          || data.profile !== undefined || reqEffort !== undefined || data.roleSlot !== undefined || data.role_slot !== undefined || data.specialty !== undefined;
        const effectiveCap = data.capability || member.capability;
        const switchPolicy = member.department && (hasSelection || data.capability !== undefined)
          ? enforceDivisionPolicy({
              department: member.department, roleSlot: data.roleSlot || data.role_slot, specialty: data.specialty, name: member.name, brief: member.brief,
              engine: data.engine || undefined,
              variant: data.variant || undefined,
              model: data.model || undefined,
              profile: data.profile || undefined,
              reasoningEffort: reqEffort || undefined,
              capability: effectiveCap,
            }, { repoRoot: state.repoRoot, env: reqEnv })
          : null;
        const sameEngine = data.engine === undefined || data.engine === member.engine;
        const sameVariant = data.variant === undefined || data.variant === member.variant;
        const selection = hasSelection
          ? resolveEngineAndVariant(
              switchPolicy?.locked
                ? { ...switchPolicy.enforced, capability: switchPolicy.defaults.capability }
                : {
                    engine: data.engine || (data.variant && data.engine === undefined ? undefined : member.engine),
                    variant: data.variant || (sameEngine ? member.variant : undefined),
                    model: data.model !== undefined ? data.model : (sameEngine && sameVariant ? member.model : undefined),
                    profile: data.profile !== undefined ? data.profile : (sameEngine && sameVariant ? member.profile : undefined),
                    reasoningEffort: reqEffort !== undefined ? reqEffort : (sameEngine && sameVariant ? member.reasoningEffort : undefined),
                    capability: effectiveCap,
                  },
              { repoRoot: state.repoRoot, env: reqEnv },
            )
          : null;
        await stopWorkerProcess({ swarmId: id, memberName: data.name, env: reqEnv });
        const patch = { status: 'waiting', error: null, stopReason: null, errorSummary: null, activeTurnId: null };
        if (selection) {
          const { visual, ...fields } = selection;
          Object.assign(patch, fields);
        }
        if (data.model !== undefined && !switchPolicy?.locked) patch.model = data.model || null;
        if (switchPolicy?.locked) {
          patch.capability = switchPolicy.defaults.capability;
          if (hasSelection) { patch.slotId = switchPolicy.slotId; patch.slotLabel = switchPolicy.slotLabel; }
        } else if (data.capability !== undefined) {
          patch.capability = data.capability;
        }
        if ([true, 'true', '1'].includes(data.resetSession) || (selection && selection.engine !== member.engine)) patch.sessionId = null;
        if (['failed', 'cancelled'].includes(member.taskState)) {
          patch.taskState = 'queued';
          patch.blockedOn = null;
          patch.taskNote = null;
        }
        return board.updateMember(id, { name: data.name, patch, eventReason: 'switch', eventActor: 'coordinator', env: reqEnv });
      }
      if (data.action === 'kill') {
        await stopWorkerProcess({ swarmId: id, memberName: data.name, env: reqEnv });
        const killed = await board.killMember(id, { name: data.name, env: reqEnv });
        cleanupWorkspace({ ...killed, repoRoot: state.repoRoot, env: reqEnv });
        return killed;
      }
      throw new Error(`Unsupported action: ${data.action}`);
    },
    async addWorker(data = {}) {
      const conversationId = data.conversationId || data.conversation_id || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const reqEnv = resolveEnv(conversationId);
      const id = activeSwarmId(data.swarmId || data.swarm_id, reqEnv, { strictConversation: true, allowFallback: !conversationId });
      if (!id) throw new Error('No active swarm');
      const state = board.getSwarmState(id, { env: reqEnv });
      const dept = data.department || undefined;
      const reqEffort = (data.reasoningEffort ?? data.reasoning_effort) || undefined;
      const providers = providerSummary({ repoRoot: state.repoRoot, env: reqEnv, includeUnavailable: true });
      const policy = enforceDivisionPolicy({
        department: dept, roleSlot: data.roleSlot || data.role_slot, specialty: data.specialty, name: data.name, brief: data.brief,
        engine: data.engine || undefined,
        variant: data.variant || undefined,
        model: data.model || undefined,
        profile: data.profile || undefined,
        reasoningEffort: reqEffort,
        capability: data.capability || undefined,
        workspace: data.workspace || undefined,
      }, { repoRoot: state.repoRoot, env: reqEnv, providers });
      const { visual, ...selection } = resolveEngineAndVariant(
        policy.locked
          ? {
              ...policy.enforced,
              capability: data.capability || policy.defaults.capability,
              extraArgs: data.extra_args ?? data.extraArgs,
            }
          : {
              engine: data.engine || (data.variant ? undefined : 'codex'),
              variant: data.variant,
              model: data.model,
              profile: data.profile,
              reasoningEffort: reqEffort,
              capability: data.capability || policy.defaults.capability,
              extraArgs: data.extra_args ?? data.extraArgs,
            },
        { repoRoot: state.repoRoot, env: reqEnv },
      );
      const role = 'worker';
      const capability = policy.locked ? policy.defaults.capability : selection.capability;
      const workspaceMode = policy.defaults.workspace || data.workspace || 'inherit';
      const workspace = provisionWorkspace({ mode: workspaceMode, repoRoot: state.repoRoot, swarmId: id, memberName: data.name, env: reqEnv });
      let result;
      try {
        result = await board.addMember(id, {
          name: data.name,
          role,
          department: dept || null, slotId: policy.slotId, slotLabel: policy.slotLabel,
          ...selection,
          capability,
          brief: data.brief,
          channel: data.channel || undefined,
          ...workspace,
          env: reqEnv,
        });
      } catch (error) {
        cleanupWorkspace({ ...workspace, repoRoot: state.repoRoot, env: reqEnv });
        throw error;
      }
      if (!isNativeAntigravityMember(result.member) && !booleanValue(data.no_spawn ?? false, 'no_spawn')) {
        result.wakeup = triggerWorkerWakeup({ swarmId: id, memberName: data.name, env: reqEnv });
      }
      await maybeTriggerTranslator(id, reqEnv).catch(() => {});
      return result;
    },
  };

  const common = ['swarmId', 'swarm_id', 'conversationId', 'conversation_id'];
  const fields = {
    getProviders: [],
    getProviderModels: ['engine', 'refresh'],
    getProviderModelsAsync: ['engine', 'refresh'],
    saveVariant: ['engine', 'variant'],
    removeVariant: ['engine', 'id'],
    toggleProvider: ['engine', 'enabled'],
    saveCustomProvider: ['provider'],
    getDivisions: common,
    saveDivision: [...common, 'department', 'engine', 'variant', 'model', 'profile', 'reasoningEffort', 'reasoning_effort', 'label', 'slotId', 'slotLabel', 'keywords', 'isDefault', 'removeSlot', 'reset'],
    setTranslator: [...common, 'enabled'],
    translateListener: [...common, 'force'],
    getSwarm: [...common, 'since', 'since_seq', 'tail', 'known', 'rosterKey', 'etag', 'omitRaw', 'raw', 'rawTab'],
    getSwarmMessages: [...common, 'before', 'beforeSeq', 'before_seq', 'rosterKey', 'limit'],
    getRaw: common,
    getWorkerDetail: [...common, 'name', 'log_limit', 'include_diff'],
    postCoordinator: [...common, 'text', 'channel', 'sessionId', 'session_id', 'task_state', 'taskState', 'blocked_on', 'blockedOn', 'task_updates', 'taskUpdates'],
    directMessage: [...common, 'name', 'text'],
    workerAction: [...common, 'name', 'action', 'roleSlot', 'role_slot', 'specialty', 'engine', 'variant', 'profile', 'model', 'reasoningEffort', 'reasoning_effort', 'capability', 'resetSession', 'task_state', 'taskState', 'blocked_on', 'blockedOn', 'note', 'plan', 'goal', 'tasks', 'threads', 'taskId', 'task_id', 'leaseVersion', 'lease_version', 'requestId', 'request_id', 'ackStale', 'ack_stale'],
    addWorker: [...common, 'name', 'department', 'roleSlot', 'role_slot', 'specialty', 'engine', 'variant', 'profile', 'extra_args', 'extraArgs', 'model', 'reasoningEffort', 'reasoning_effort', 'brief', 'workspace', 'channel', 'capability', 'no_spawn'],
  };
  const required = {
    saveVariant: ['engine'],
    removeVariant: ['engine', 'id'],
    toggleProvider: ['engine'],
    getWorkerDetail: ['name'],
    postCoordinator: ['text'],
    directMessage: ['name', 'text'],
    workerAction: ['action'],
    addWorker: ['name', 'brief'],
  };
  const integerFields = new Set(['since', 'since_seq', 'tail', 'known', 'before', 'beforeSeq', 'before_seq', 'limit', 'log_limit', 'leaseVersion', 'lease_version']);
  const booleanFields = new Set(['refresh', 'enabled', 'resetSession', 'include_diff', 'omitRaw', 'raw', 'rawTab', 'no_spawn', 'reset', 'force', 'isDefault', 'removeSlot', 'ackStale', 'ack_stale']);
  const arrayFields = new Set(['extra_args', 'extraArgs', 'keywords']);
  const capabilities = new Set(['readonly', 'workspace', 'full']);
  const workspaceModes = new Set(['inherit', 'share', 'branch']);

  return Object.fromEntries(Object.entries(api).map(([name, handler]) => [name, (input = {}) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected request object');
    for (const [key, value] of Object.entries(input)) {
      if (!fields[name].includes(key)) throw new Error(`Unknown field ${key}`);
      if (key === 'variant' && name === 'saveVariant' || ['provider', 'plan', 'goal', 'tasks', 'task_updates', 'taskUpdates'].includes(key)) objectValue(value, key);
      else if (key === 'threads') { if (!Array.isArray(value)) throw new Error('Expected threads array'); }
      else if (arrayFields.has(key)) { if (!Array.isArray(value) || value.some(arg => typeof arg !== 'string')) throw new Error(`Invalid ${key}`); }
      else if (integerFields.has(key)) integerValue(value, key);
      else if (booleanFields.has(key)) booleanValue(value, key);
      else if (typeof value !== 'string') throw new Error(`Invalid ${key}`);
    }
    if (name === 'addWorker' && input.capability !== undefined && !capabilities.has(input.capability)) throw new Error('Invalid capability');
    if (name === 'addWorker' && input.workspace !== undefined && !workspaceModes.has(input.workspace)) throw new Error('Invalid workspace');
    if (name === 'addWorker' && input.department !== undefined && input.department !== '' && !DEPARTMENTS.includes(input.department)) throw new Error('Invalid department');
    if (name === 'saveDivision') {
      const isReset = input.reset !== undefined && booleanValue(input.reset, 'reset');
      if (!isReset && !DEPARTMENTS.includes(input.department)) throw new Error('Invalid department');
    }
    for (const key of required[name] || []) {
      if (typeof input[key] !== 'string' || !input[key].trim()) throw new Error(`${key} is required`);
    }
    if (name === 'saveVariant' && input.variant === undefined) throw new Error('variant is required');
    if (name === 'saveCustomProvider' && input.provider === undefined) throw new Error('provider is required');
    if (name === 'setTranslator' && input.enabled === undefined) throw new Error('enabled is required');
    if (name === 'workerAction') {
      const supported = ['export', 'plan', 'close', 'task', 'retry', 'switch', 'kill', 'confirm_dispatch'];
      if (!supported.includes(input.action)) throw new Error('Unsupported action');
      if (['retry', 'switch', 'kill', 'task', 'confirm_dispatch'].includes(input.action) && !input.name?.trim()) throw new Error('name is required');
      if (input.action === 'task' && !(input.task_state || input.taskState)) throw new Error('task_state is required');
      if (input.action === 'plan') {
        if (input.plan !== undefined) objectValue(input.plan, 'plan');
        else if (input.goal === undefined && input.tasks === undefined && input.threads === undefined) throw new Error('Expected plan object');
      }
    }
    if (name === 'getSwarmMessages' && (input.before === undefined || (input.beforeSeq === undefined && input.before_seq === undefined))) throw new Error('before and beforeSeq are required');
    return handler(input);
  }]));
}
const API_ROUTES = [
  ['GET', '/api/providers', 'getProviders'],
  ['GET', '/api/providers/models', 'getProviderModelsAsync'],
  ['POST', '/api/providers/variant', 'saveVariant'],
  ['DELETE', '/api/providers/variant', 'removeVariant'],
  ['POST', '/api/providers/toggle', 'toggleProvider'],
  ['POST', '/api/providers/custom', 'saveCustomProvider'],
  ['GET', '/api/divisions', 'getDivisions'],
  ['POST', '/api/divisions', 'saveDivision'],
  ['POST', '/api/translator', 'setTranslator'],
  ['POST', '/api/listener/translate', 'translateListener'],
  ['GET', '/api/swarm', 'getSwarm'],
  ['GET', '/api/swarm/messages', 'getSwarmMessages'],
  ['GET', '/api/swarm/raw', 'getRaw'],
  ['GET', '/api/worker', 'getWorkerDetail'],
  ['POST', '/api/post', 'postCoordinator'],
  ['POST', '/api/direct', 'directMessage'],
  ['POST', '/api/worker/action', 'workerAction'],
  ['POST', '/api/worker/add', 'addWorker'],
];

const LOOPBACK_HOST_RE = /^(?:localhost|127(?:\.(?:25[0-5]|2[0-4]\d|1\d{2}|[1-9]?\d)){3}|\[::1\])(?::(?:0|[1-9]\d{0,4}))?$/i;
function isLoopbackHost(host) {
  if (!LOOPBACK_HOST_RE.test(host)) return false;
  try {
    const hostname = new URL(`http://${host}`).hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(hostname);
  } catch {
    return false;
  }
}
const BOARD_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-src 'none'; child-src 'none'";

const assetCache = new Map();
function assetContents(file) {
  const target = path.join(uiDir, file);
  let stat;
  try { stat = statSync(target); } catch { throw new Error(`Missing sidecar UI asset: ${file}`); }
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  const cached = assetCache.get(target);
  if (cached?.stamp === stamp) return cached.content;
  const content = readFileSync(target, 'utf8');
  assetCache.set(target, { stamp, content });
  return content;
}

function logoSvgContents() {
  let stat;
  try { stat = statSync(logoPath); } catch { throw new Error('Missing plugin logo asset: assets/logo.svg'); }
  const stamp = `${stat.mtimeMs}:${stat.size}`;
  const cached = assetCache.get(logoPath);
  if (cached?.stamp === stamp) return cached.content;
  const content = readFileSync(logoPath, 'utf8');
  assetCache.set(logoPath, { stamp, content });
  return content;
}

function preloadScript(conversationId, token = '') {
  return `(() => {\n  const token = ${JSON.stringify(token)};\n  const sidecar = {\n    conversationId: ${JSON.stringify(conversationId)},\n    fetch: (url, options = {}) => {\n      const headers = new Headers(options.headers || {});\n      const method = String(options.method || 'GET').toUpperCase();\n      if (token && !['GET', 'HEAD', 'OPTIONS'].includes(method)) headers.set('X-Bswarm-Token', token);\n      return window.fetch(url, { ...options, headers, credentials: 'same-origin' });\n    },\n  };\n  window.sidecar = Object.assign(window.sidecar || {}, sidecar);\n})();\n`;
}

function assetStamp(file) {
  const target = path.join(uiDir, file);
  let stat;
  try { stat = statSync(target); } catch { return '0'; }
  return `${Math.trunc(stat.mtimeMs)}-${stat.size}`;
}

function renderIndexHtml() {
  let html = assetContents('index.html');
  for (const [route, [file]] of Object.entries(STATIC)) {
    html = html.replace(`"${route}"`, `"${route}?v=${assetStamp(file)}"`);
  }
  return html;
}

const NO_STORE_HEADERS = {
  'Cache-Control': 'no-store',
  'X-Content-Type-Options': 'nosniff',
};

function registerRoutes(app, api, { SidecarResponse }) {
  app.page('/', () => new SidecarResponse(renderIndexHtml(), {
    contentType: 'text/html; charset=utf-8',
    headers: NO_STORE_HEADERS,
  }));
  for (const [route, [file, contentType]] of Object.entries(STATIC)) {
    app.api(route, () => new SidecarResponse(assetContents(file), { contentType, headers: NO_STORE_HEADERS }), 'GET');
  }
  app.api('/logo.svg', () => new SidecarResponse(logoSvgContents(), { contentType: 'image/svg+xml; charset=utf-8', headers: NO_STORE_HEADERS }), 'GET');
  for (const [method, route, handler] of API_ROUTES) app.api(route, data => api[handler](data), method);
}

export function createStandaloneServer({ env = process.env, api = createBoardApiHandler({ env }) } = {}) {
  const token = env.BSWARM_STANDALONE_TOKEN || '';
  return createServer(async (req, res) => {
    const send = (status, contentType, body) => {
      if (res.headersSent) return;
      res.writeHead(status, {
        'Content-Type': contentType,
        'Cache-Control': 'no-store',
        'Content-Security-Policy': BOARD_CSP,
        'X-Content-Type-Options': 'nosniff',
        'Referrer-Policy': 'same-origin',
      });
      res.end(body);
    };
    const sendJson = (status, value) => send(status, 'application/json; charset=utf-8', JSON.stringify(value));
    try {
      const host = req.headers.host || '';
      if (!isLoopbackHost(host)) return sendJson(403, { error: 'Loopback Host required' });
      const fetchSite = req.headers['sec-fetch-site'];
      if (fetchSite && !['same-origin', 'none'].includes(fetchSite.toLowerCase())) return sendJson(403, { error: 'Cross-origin request denied' });
      const origin = req.headers.origin;
      if (origin) {
        let parsedOrigin;
        try { parsedOrigin = new URL(origin); } catch { return sendJson(403, { error: 'Invalid origin' }); }
        if (parsedOrigin.protocol !== 'http:' || parsedOrigin.host.toLowerCase() !== host.toLowerCase()) {
          return sendJson(403, { error: 'Invalid origin' });
        }
      }
      const url = new URL(req.url, `http://${host}`);
      if (url.pathname === '/' && req.method === 'GET') return send(200, 'text/html; charset=utf-8', renderIndexHtml());
      if (url.pathname === '/preload.js' && req.method === 'GET') {
        const conversationId = url.searchParams.get('conversationId') || env.ANTIGRAVITY_CONVERSATION_ID || '';
        return send(200, 'application/javascript; charset=utf-8', preloadScript(conversationId, token));
      }
      const staticEntry = STATIC[url.pathname];
      if (staticEntry && req.method === 'GET') {
        const [file, contentType] = staticEntry;
        return send(200, contentType, assetContents(file));
      }
      if (url.pathname === '/logo.svg' && req.method === 'GET') {
        return send(200, 'image/svg+xml; charset=utf-8', logoSvgContents());
      }
      const route = API_ROUTES.find(([method, routePath]) => method === req.method && routePath === url.pathname);
      if (!route) {
        const knownApiPath = API_ROUTES.some(([, routePath]) => routePath === url.pathname);
        const knownStaticPath = url.pathname === '/' || url.pathname === '/preload.js' || url.pathname === '/logo.svg'
          || Object.hasOwn(STATIC, url.pathname);
        return sendJson(knownApiPath || knownStaticPath ? 405 : 404, { error: knownApiPath || knownStaticPath ? 'Method not allowed' : 'Unknown route' });
      }
      if (route[0] !== 'GET' && token && req.headers['x-bswarm-token'] !== token) {
        return sendJson(403, { error: 'Invalid standalone token' });
      }
      let body = Buffer.alloc(0);
      if (route[0] !== 'GET') {
        if (!/^application\/json\b/i.test(req.headers['content-type'] || '')) {
          return sendJson(415, { error: 'Expected application/json' });
        }
        if (Number(req.headers['content-length']) > 65536) return sendJson(413, { error: 'Request body exceeds 64 KB' });
        const chunks = [];
        let size = 0;
        for await (const chunk of req) {
          size += chunk.length;
          if (size > 65536) return sendJson(413, { error: 'Request body exceeds 64 KB' });
          chunks.push(chunk);
        }
        body = Buffer.concat(chunks);
      }
      const query = Object.fromEntries(url.searchParams);
      let data = {};
      if (body.length) {
        data = JSON.parse(body.toString('utf8'));
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected request object');
      }
      const result = await api[route[2]]({ ...query, ...data });
      return sendJson(200, result);
    } catch (error) {
      return sendJson([403, 409].includes(error?.statusCode) ? error.statusCode : 400, { error: redactSecrets(error?.message || String(error)) });
    }
  });
}
async function startSidecar() {
  const env = process.env;
  const dataEnv = { ...env, BSWARM_DATA_DIR: sidecarDataRoot(env), BSWARM_HOST_DAEMON: '1' };
  const wake = createWakeWatcher({ env: dataEnv });
  const sentinel = createSentinel({ env: dataEnv });
  if (env.BSWARM_DISABLE_PREWARM !== '1' && env.NODE_ENV !== 'test' && !env.NODE_TEST_CONTEXT) {
    setTimeout(() => { void providerModelCatalogAsync({ env: dataEnv }).catch(() => {}); }, 200).unref();
  }
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void wake.stop(); sentinel.stop(); });

  const hasSidecarEnv = Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN && process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);
  if (hasSidecarEnv) {
    try {
      const { SidecarApp, Response } = await import('sidecar_sdk');
      const app = new SidecarApp();
      const api = createBoardApiHandler({
        env: { ...process.env, BSWARM_HOST_DAEMON: '1', ANTIGRAVITY_CONVERSATION_ID: app.config.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '' },
      });
      registerRoutes(app, api, { SidecarResponse: Response });
      for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void app.close?.(); });
      const running = app.run();
      setImmediate(() => { wake.start(); sentinel.start(); });
      await running;
      return;
    } catch (error) {
      writeSync(2, `Better Swarm Sidecar SDK unavailable, falling back to standalone HTTP: ${error.message}\n`);
    }
  }

  if (process.env.BSWARM_STANDALONE_PORT) {
    const server = createStandaloneServer();
    server.listen(Number(process.env.BSWARM_STANDALONE_PORT), '127.0.0.1');
    setImmediate(() => { wake.start(); sentinel.start(); });
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { server.close(); sentinel.stop(); });
  }
}

if (isMainModule(import.meta.url)) {
  void startSidecar();
}
