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
import * as board from '../../src/l1-board/board.mjs';
import { cleanupWorkspace, provisionWorkspace } from '../../src/l1-board/worktree.mjs';
import { providerSummary, resolveEngineAndVariant, upsertVariant, deleteVariant, upsertCustomProvider } from '../../src/l2-providers/registry.mjs';
import { stopWorkerProcess, triggerWorkerWakeup, wakeMentionedWorkers } from '../../src/l2-providers/runner.mjs';
import { activeSwarmId, exportArchive, readRawFiles, snapshot, workerDetail } from '../../src/l3-surfaces/board-view-model.mjs';

const execute = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const uiDir = path.join(__dirname, 'ui');

const STATIC = {
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/graph.js': ['graph.js', 'application/javascript; charset=utf-8'],
  '/creatures.js': ['creatures.js', 'application/javascript; charset=utf-8'],
  '/agents.js': ['agents.js', 'application/javascript; charset=utf-8'],
  '/inspector.js': ['inspector.js', 'application/javascript; charset=utf-8'],
};

function sidecarDataRoot(env) {
  return env.BSWARM_DATA_DIR || env.PLUGIN_DATA || path.join(env.HOME || homedir(), '.gemini/antigravity/better_agy_swarm');
}

function resolveWakeExecutable(agentApiBin, env) {
  if (agentApiBin) return { file: agentApiBin, prefixArgs: [] };
  const exe = env.ANTIGRAVITY_AGENTAPI_EXE;
  if (exe) return { file: exe, prefixArgs: ['agentapi'] };
  return { file: 'agentapi', prefixArgs: [] };
}

export function createWakeWatcher({ env = process.env, agentApiBin, debounceMs = 150, pollMs = 1000 } = {}) {
  const dataEnv = { ...env, BSWARM_DATA_DIR: sidecarDataRoot(env) };
  const stateFile = path.join(env.ANTIGRAVITY_EXECUTABLE_DATA_DIR || getDataRoot(dataEnv), 'wake-state.json');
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
    let previousErrors = new Map();
    try { previousErrors = new Map(JSON.parse(cursor.lastErrorKey || '[]')); } catch {}
    const newErrors = errors.filter(([name, error]) => previousErrors.get(name) !== error);
    const errorKey = errors.length ? JSON.stringify(errors) : '';
    const messages = board.readMessages(swarm.swarmId, { sinceSeq: cursor.lastWokenSeq, all: true, env: dataEnv })
      .filter(message => message.sender !== 'coordinator'
        && (message.recipients?.includes('coordinator') || (message.done && external.length > 0 && external.every(member => member.status === 'waiting'))));
    return { cursor, messages, newErrors, errorKey, needed: messages.length > 0 || newErrors.length > 0 };
  }

  async function deliver(id) {
    if (stopped) return;
    const swarm = board.getSwarmState(id, { env: dataEnv });
    if (swarm.closed || !swarm.conversationId) return;
    const event = candidate(swarm);
    if (!event.needed) return;
    const updates = event.messages.map(message => `#${message.seq} ${message.sender}: ${String(message.text || '').slice(0, 400)}`);
    const errors = event.newErrors.map(([name, error]) => `${name} error: ${String(error).slice(0, 400)}`);
    const message = redactSecrets(`Better Swarm ${swarm.title || id} has updates. Read the board and coordinate next steps.\n${[...updates, ...errors].join('\n').slice(-4000)}`);
    const { file, prefixArgs } = resolveWakeExecutable(agentApiBin, dataEnv);
    const command = prepareSpawn(file, [...prefixArgs, 'send-message', swarm.conversationId, message], dataEnv);
    await execute(command.command, command.args, {
      ...command.options,
      env: dataEnv, timeout: 30000, maxBuffer: 1024 * 1024, windowsHide: true,
    });
    Object.defineProperty(cursors, id, {
      value: { lastWokenSeq: Math.max(event.cursor.lastWokenSeq, ...event.messages.map(item => item.seq)), lastErrorKey: event.errorKey },
      enumerable: true, configurable: true, writable: true,
    });
    writeJsonAtomic(stateFile, cursors);
  }

  function report(error) { writeSync(2, `Better Swarm Wake: ${error.message}\n`); }

  function scan() {
    if (stopped) return;
    const active = new Set();
    for (const swarm of board.listSwarms({ env: dataEnv })) {
      if (swarm.closed || !swarm.conversationId) continue;
      const id = swarm.swarmId;
      active.add(id);
      if (started && !watchers.has(id)) {
        try {
          const watcher = watch(getSwarmDir(id, dataEnv), () => safeScan());
          watcher.on('error', error => { watcher.close(); watchers.delete(id); report(error); });
          watchers.set(id, watcher);
        } catch (error) { report(error); }
      }
      const event = candidate(swarm);
      if (event.errorKey !== event.cursor.lastErrorKey && !event.newErrors.length && !running.has(id)) {
        cursors[id] ??= { lastWokenSeq: 0, lastErrorKey: '' };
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
  const swarm = snap.swarm;
  if (!swarm) return null;
  const members = Object.values(swarm.members || {});
  const workers = members.filter(m => m.name !== 'coordinator');
  const attention = [];
  const workstreams = [];
  const milestones = [];

  for (const m of workers) {
    if (m.status === 'error') {
      attention.push({
        id: `att-${m.name}-error`,
        kind: /quota|429|rate.?limit/i.test(m.error || '') ? 'quota' : 'failure',
        severity: 'high',
        title: `${m.name}: ${m.error ? String(m.error).slice(0, 120) : 'Worker error'}`,
        member: m.name,
        engine: m.engine,
      });
    }
    workstreams.push({
      id: `ws-${m.name}`,
      title: m.name,
      engine: m.engine,
      model: m.model || null,
      state: m.status === 'working' ? 'active' : m.status === 'error' ? 'failed' : m.status === 'killed' ? 'killed' : 'done',
      note: m.activity || (m.brief ? String(m.brief).slice(0, 120) : ''),
      mode: m.mode,
      branch: m.branch,
      steps: m.stepCount || 0,
      posts: m.posts || 0,
      lastPostSeq: m.lastPostSeq || 0,
      usage: m.usage || null,
    });
  }

  for (const msg of snap.messages || []) {
    if (msg.done) {
      milestones.push({ id: `m-${msg.seq}`, seq: msg.seq, sender: msg.sender, text: String(msg.text || '').replace(/^\s*\[done\]\s*/i, '').slice(0, 140), timestamp: msg.timestamp });
    }
  }

  const counts = {
    active: workers.filter(m => m.status === 'working').length,
    waiting: workers.filter(m => m.status === 'waiting').length,
    error: workers.filter(m => m.status === 'error').length,
    killed: workers.filter(m => m.status === 'killed').length,
  };
  return {
    headline: swarm.title || swarm.swarmId,
    closed: Boolean(swarm.closed),
    counts,
    attention,
    workstreams,
    milestones: milestones.slice(-12),
  };
}

export function createBoardApiHandler({ env = process.env } = {}) {
  const dataEnv = { ...env, BSWARM_DATA_DIR: sidecarDataRoot(env) };
  const resolveEnv = (conv) => (conv ? { ...dataEnv, ANTIGRAVITY_CONVERSATION_ID: conv } : dataEnv);

  const api = {
    getProviders() {
      return { providers: providerSummary({ env: dataEnv, includeUnavailable: true }) };
    },
    saveVariant(data) { return upsertVariant(data.engine, data.variant, { env: dataEnv }); },
    removeVariant(data) { return deleteVariant(data.engine, data.id, { env: dataEnv }); },
    saveCustomProvider(data) { return upsertCustomProvider(data.provider, { env: dataEnv }); },
    getSwarm(query = {}) {
      const conv = query.conversationId || dataEnv.ANTIGRAVITY_CONVERSATION_ID || '';
      const reqEnv = resolveEnv(conv);
      const sinceSeq = Number(query.since_seq ?? query.since ?? 0);
      const requestedId = query.swarmId || query.swarm_id || '';
      const snap = snapshot({ swarm_id: requestedId || undefined, since_seq: 0 }, reqEnv);
      const etag = createHash('sha256').update(`${conv}|${snap.etag}`).digest('hex').slice(0, 32);
      if (query.etag && query.etag === etag) {
        return { conversationId: conv || null, activeSwarmId: snap.activeSwarmId, unchanged: true, etag };
      }
      const allMessages = snap.messages || [];
      const delta = sinceSeq > 0 ? allMessages.filter(m => m.seq > sinceSeq) : allMessages;
      const omitRaw = query.omitRaw === true || query.omitRaw === '1' || query.omitRaw === 'true';
      return {
        conversationId: conv || null,
        swarms: snap.swarms.map(s => ({ swarmId: s.swarmId, title: s.title, closed: s.closed, updatedAt: s.updatedAt, lastSeq: s.lastSeq, memberCount: Object.keys(s.members || {}).length })),
        activeSwarmId: snap.activeSwarmId,
        swarm: snap.swarm,
        head: snap.swarm?.lastSeq || 0,
        messages: delta,
        delta: sinceSeq > 0,
        totalMessages: allMessages.length,
        graph: snap.graph,
        providers: snap.providers,
        overview: buildOverview(snap),
        raw: !omitRaw && snap.swarm ? readRawFiles(snap.swarm.swarmId, reqEnv) : undefined,
        etag,
      };
    },
    getRaw(query = {}) {
      const reqEnv = resolveEnv(query.conversationId || '');
      const id = activeSwarmId(query.swarmId || query.swarm_id, reqEnv);
      if (!id) return { swarmId: null, raw: { members: '', board: '' } };
      return { swarmId: id, raw: readRawFiles(id, reqEnv) };
    },
    getWorkerDetail(query = {}) {
      const reqEnv = resolveEnv(query.conversationId || '');
      const id = activeSwarmId(query.swarmId || query.swarm_id, reqEnv);
      if (!id) throw new Error('No active swarm');
      if (!query.name) throw new Error('Worker name is required');
      const limit = Number.isFinite(Number(query.log_limit)) ? Number(query.log_limit) : 150;
      const includeDiff = !['0', 'false', false].includes(query.include_diff);
      return workerDetail({ swarm_id: id, name: query.name, log_limit: limit, include_diff: includeDiff }, reqEnv);
    },
    async postCoordinator(data = {}) {
      const reqEnv = resolveEnv(data.conversationId || '');
      const id = activeSwarmId(data.swarmId || data.swarm_id, reqEnv);
      if (!id) throw new Error('No active swarm');
      const message = await board.postMessage(id, { text: data.text, sender: 'coordinator', env: reqEnv });
      wakeMentionedWorkers(id, [message], reqEnv);
      return message;
    },
    directMessage(data = {}) {
      const reqEnv = resolveEnv(data.conversationId || '');
      const id = activeSwarmId(data.swarmId || data.swarm_id, reqEnv);
      if (!id) throw new Error('No active swarm');
      return triggerWorkerWakeup({ swarmId: id, memberName: data.name, directMessage: data.text, env: reqEnv });
    },
    async workerAction(data = {}) {
      const reqEnv = resolveEnv(data.conversationId || '');
      const id = activeSwarmId(data.swarmId || data.swarm_id, reqEnv);
      if (!id) throw new Error('No active swarm');
      const state = board.getSwarmState(id, { env: reqEnv });
      if (data.action === 'export') return exportArchive(id, reqEnv);
      if (data.action === 'close') {
        const closed = await board.closeSwarm(id, { env: reqEnv });
        for (const m of Object.values(closed.members)) if (m.name !== 'coordinator') await stopWorkerProcess({ swarmId: id, memberName: m.name, env: reqEnv });
        return closed;
      }
      if (!Object.hasOwn(state.members, data.name) || data.name === 'coordinator') throw new Error('Unknown worker');
      const member = state.members[data.name];
      if (data.action === 'retry') {
        await board.updateMember(id, { name: data.name, patch: { status: 'waiting', error: null }, env: reqEnv });
        await board.postMessage(id, { sender: 'coordinator', text: `@${data.name} Retry your assigned task. ${member.brief || ''}`, env: reqEnv });
        return triggerWorkerWakeup({ swarmId: id, memberName: data.name, env: reqEnv });
      }
      if (data.action === 'switch') {
        const selection = data.engine || data.variant ? resolveEngineAndVariant({ engine: data.engine, variant: data.variant, model: data.model, profile: data.profile }, { repoRoot: state.repoRoot, env: reqEnv }) : null;
        await stopWorkerProcess({ swarmId: id, memberName: data.name, env: reqEnv });
        const patch = { status: 'waiting', error: null };
        if (selection) { const { visual, ...fields } = selection; Object.assign(patch, fields); }
        if (data.model !== undefined) patch.model = data.model || null;
        if ([true, 'true', '1'].includes(data.resetSession) || (selection && selection.engine !== member.engine)) patch.sessionId = null;
        return board.updateMember(id, { name: data.name, patch, env: reqEnv });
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
      const reqEnv = resolveEnv(data.conversationId || '');
      const id = activeSwarmId(data.swarmId || data.swarm_id, reqEnv);
      if (!id) throw new Error('No active swarm');
      const state = board.getSwarmState(id, { env: reqEnv });
      const { visual, ...selection } = resolveEngineAndVariant({ engine: data.engine || (data.variant ? undefined : 'codex'), variant: data.variant, model: data.model, profile: data.profile, extraArgs: data.extra_args }, { repoRoot: state.repoRoot, env: reqEnv });
      const engine = selection.engine;
      const workspace = provisionWorkspace({ mode: data.workspace || 'inherit', repoRoot: state.repoRoot, swarmId: id, memberName: data.name, env: reqEnv });
      let result;
      try {
        result = await board.addMember(id, {
          name: data.name, ...selection, brief: data.brief,
          channel: data.channel || undefined, ...workspace, env: reqEnv,
        });
      } catch (error) {
        cleanupWorkspace({ ...workspace, repoRoot: state.repoRoot, env: reqEnv });
        throw error;
      }
      if (engine !== 'antigravity') {
        result.wakeup = triggerWorkerWakeup({ swarmId: id, memberName: data.name, env: reqEnv });
      }
      return result;
    },
  };
  const common = ['swarmId', 'swarm_id', 'conversationId'];
  const fields = {
    getProviders: [], saveVariant: ['engine', 'variant'], removeVariant: ['engine', 'id'], saveCustomProvider: ['provider'],
    getSwarm: [...common, 'since_seq', 'since', 'etag', 'omitRaw'],
    getRaw: common,
    getWorkerDetail: [...common, 'name', 'log_limit', 'include_diff'],
    postCoordinator: [...common, 'text'],
    directMessage: [...common, 'name', 'text'],
    workerAction: [...common, 'name', 'action', 'engine', 'variant', 'profile', 'model', 'resetSession'],
    addWorker: [...common, 'name', 'engine', 'variant', 'profile', 'extra_args', 'model', 'brief', 'workspace', 'channel'],
  };
  const required = { saveVariant: ['engine'], removeVariant: ['engine', 'id'], getWorkerDetail: ['name'], postCoordinator: ['text'], directMessage: ['name', 'text'], workerAction: ['action'], addWorker: ['name', 'brief'] };
  return Object.fromEntries(Object.entries(api).map(([name, handler]) => [name, (input = {}) => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Expected request object');
    for (const key of Object.keys(input)) {
      if (!fields[name].includes(key)) throw new Error('Unknown field ' + key);
      const value = input[key];
      if ((name === 'saveVariant' && key === 'variant') || (name === 'saveCustomProvider' && key === 'provider')) {
        if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Expected ' + key + ' object');
      } else if (key === 'extra_args') {
        if (!Array.isArray(value) || value.some(arg => typeof arg !== 'string')) throw new Error('Invalid extra_args');
      } else if (['since_seq', 'since', 'log_limit'].includes(key)) {
        const numeric = typeof value === 'number' || (typeof value === 'string' && /^\d+$/.test(value));
        if (!numeric || !Number.isSafeInteger(Number(value)) || Number(value) < 0) throw new Error('Invalid ' + key);
      } else if (['resetSession', 'include_diff', 'omitRaw'].includes(key)) {
        if (![true, false, 'true', 'false', '1', '0'].includes(value)) throw new Error('Invalid ' + key);
      } else if (typeof value !== 'string') throw new Error('Invalid ' + key);
    }
    for (const key of required[name] || []) if (typeof input[key] !== 'string' || !input[key].trim()) throw new Error(key + ' is required');
    if (name === 'workerAction' && !['export', 'close', 'retry', 'switch', 'kill'].includes(input.action)) throw new Error('Unsupported action');
    return handler(input);
  }]));
}

const API_ROUTES = [
  ['GET', '/api/providers', 'getProviders'],
  ['POST', '/api/providers/variant', 'saveVariant'],
  ['DELETE', '/api/providers/variant', 'removeVariant'],
  ['POST', '/api/providers/custom', 'saveCustomProvider'],
  ['GET', '/api/swarm', 'getSwarm'],
  ['GET', '/api/swarm/raw', 'getRaw'],
  ['GET', '/api/worker', 'getWorkerDetail'],
  ['POST', '/api/post', 'postCoordinator'],
  ['POST', '/api/direct', 'directMessage'],
  ['POST', '/api/worker/action', 'workerAction'],
  ['POST', '/api/worker/add', 'addWorker'],
];

function registerRoutes(app, api, { SidecarResponse }) {
  app.page('/', () => readFileSync(path.join(uiDir, 'index.html'), 'utf8'));
  for (const [route, [file, contentType]] of Object.entries(STATIC)) {
    app.api(route, () => new SidecarResponse(readFileSync(path.join(uiDir, file), 'utf8'), { contentType }), 'GET');
  }
  for (const [method, route, handler] of API_ROUTES) app.api(route, data => api[handler](data), method);
}

export function createStandaloneServer({ env = process.env, api = createBoardApiHandler({ env }) } = {}) {
  return createServer(async (req, res) => {
    const send = (status, type, body) => { res.writeHead(status, { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff' }); res.end(body); };
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      if (req.headers.origin && new URL(req.headers.origin).host !== req.headers.host) return send(403, 'application/json', JSON.stringify({ error: 'Invalid origin' }));
      if (req.method === 'GET' && url.pathname === '/') return send(200, 'text/html; charset=utf-8', readFileSync(path.join(uiDir, 'index.html'), 'utf8'));
      if (req.method === 'GET' && url.pathname === '/preload.js') return send(200, 'application/javascript; charset=utf-8', 'window.sidecar = { conversationId: new URLSearchParams(location.search).get("conversationId") || "", fetch: (url, options) => fetch(url, options) };');
      if (req.method === 'GET' && Object.hasOwn(STATIC, url.pathname)) {
        const [file, type] = STATIC[url.pathname];
        return send(200, type, readFileSync(path.join(uiDir, file), 'utf8'));
      }
      const route = API_ROUTES.find(([method, routePath]) => req.method === method && url.pathname === routePath);
      if (!route) return send(API_ROUTES.some(([, routePath]) => routePath === url.pathname) ? 405 : 404, 'application/json', JSON.stringify({ error: 'Unknown route or method' }));
      let body = '';
      for await (const chunk of req) {
        body += chunk;
        if (Buffer.byteLength(body) > 65536) return send(413, 'application/json', JSON.stringify({ error: 'Request body exceeds 64 KB' }));
      }
      if (body && !/^application\/json\b/i.test(req.headers['content-type'] || '')) return send(415, 'application/json', JSON.stringify({ error: 'Expected application/json' }));
      const data = body ? JSON.parse(body) : {};
      if (!data || typeof data !== 'object' || Array.isArray(data)) throw new Error('Expected request object');
      const result = await api[route[2]]({ ...Object.fromEntries(url.searchParams), ...data });
      send(200, 'application/json; charset=utf-8', JSON.stringify(result));
    } catch (error) {
      send(400, 'application/json; charset=utf-8', JSON.stringify({ error: redactSecrets(error.message) }));
    }
  });
}

async function startSidecar() {
  const wake = createWakeWatcher().start();
  for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => { void wake.stop(); });

  const hasSidecarEnv = Boolean(process.env.ANTIGRAVITY_LS_ADDRESS && process.env.ANTIGRAVITY_CSRF_TOKEN && process.env.ANTIGRAVITY_SIDECAR_WEB_PORT);
  if (hasSidecarEnv) {
    try {
      const { SidecarApp, Response } = await import('sidecar_sdk');
      const app = new SidecarApp();
      const api = createBoardApiHandler({
        env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: app.config.conversationId || process.env.ANTIGRAVITY_CONVERSATION_ID || '' },
      });
      registerRoutes(app, api, { SidecarResponse: Response });
      await app.run();
      return;
    } catch (error) {
      writeSync(2, `Better Swarm Sidecar SDK unavailable, falling back to standalone HTTP: ${error.message}\n`);
    }
  }

  if (process.env.BSWARM_STANDALONE_PORT) {
    const server = createStandaloneServer();
    server.listen(Number(process.env.BSWARM_STANDALONE_PORT), '127.0.0.1');
    for (const signal of ['SIGTERM', 'SIGINT']) process.once(signal, () => server.close());
  }
}

if (isMainModule(import.meta.url)) {
  void startSidecar();
}
