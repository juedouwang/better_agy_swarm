import { readFileSync, writeSync, createReadStream } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createInterface } from 'node:readline';
import * as board from '../l1-board/board.mjs';
import { waitForBoardEvent } from '../l1-board/waiter.mjs';
import { provisionWorkspace, cleanupWorkspace, getWorkspaceDiff } from '../l1-board/worktree.mjs';
import { getSwarmDir, isSafeMemberName } from '../l0-foundation/paths.mjs';
import { detectProviders, getProvider } from '../l2-providers/registry.mjs';
import { triggerWorkerWakeup, wakeMentionedWorkers, stopWorkerProcess } from '../l2-providers/runner.mjs';
import { buildNativeWorkerPrompt } from '../l2-providers/adapters/antigravity.mjs';
import { snapshot, workerDetail, activeSwarmId, exportArchive } from './board-view-model.mjs';

const resource = { uri: 'ui://better-agy-swarm/board.html', name: 'Better Swarm Board', mimeType: 'text/html;profile=mcp-app' };
const str = { type: 'string' };
const bool = { type: 'boolean' };
const seq = { type: 'integer', minimum: 0 };
const choice = values => ({ type: 'string', enum: values });
const actions = ['switch', 'kill', 'close', 'channel_create', 'channel_join', 'channel_leave', 'channel_archive', 'diff', 'export'];
function tool(name, description, properties, required = [], app = false) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    ...(app ? { _meta: { ui: { visibility: ['app'] } } } : {}) };
}
const tools = [
  { ...tool('bswarm_init', 'Open the board or create and title a swarm.', { title: str, repo_root: str, conversation_id: str, swarm_id: str }),
    _meta: { ui: { resourceUri: resource.uri }, 'com.google.antigravity/ui': { entrypoints: [{ type: 'aux_pane', title: 'Better Swarm' }, { type: 'global', title: 'Better Swarm' }] } } },
  tool('bswarm_add', 'Provision and dispatch native or external workers.', { swarm_id: str, engine: { ...str, default: 'antigravity' }, name: str, brief: str,
    workspace: choice(['inherit', 'share', 'branch']), model: str, channel: str, extra_args: { type: 'array', items: str }, tasks: { type: 'array', items: str, minItems: 1 }, no_spawn: bool }, ['name', 'brief']),
  tool('bswarm_post', 'Post to the board and wake mentioned external workers.', { swarm_id: str, text: str, sender: { ...str, default: 'coordinator' } }, ['text']),
  tool('bswarm_read', 'Read chronological board messages.', { swarm_id: str, since_seq: { ...seq, default: 0 }, all: { ...bool, default: true } }),
  tool('bswarm_status', 'Summarize the roster and available providers.', { swarm_id: str, include_providers: { ...bool, default: true } }),
  tool('bswarm_wait', 'Wait reactively for a board event.', { swarm_id: str, since_seq: seq, timeout_ms: { type: 'integer', default: 30000 }, all: bool }),
  tool('bswarm_manage', 'Manage workers, channels, diffs and Markdown archives.', { swarm_id: str, action: choice(actions), name: str, engine: str, model: str, reset_session: bool, channel: str, base_ref: str }, ['action']),
  tool('ui_snapshot', 'Read the board, roster and weighted mention graph.', { swarm_id: str, since_seq: seq, etag: str }, [], true),
  tool('ui_worker_detail', 'Read worker logs, diff, takeover command and native transcript.', { swarm_id: str, name: str, log_limit: seq, include_diff: bool }, ['swarm_id', 'name'], true),
  tool('ui_direct_message', 'Send a private follow-up to an external worker.', { swarm_id: str, name: str, text: str }, ['swarm_id', 'name', 'text'], true),
  tool('ui_worker_action', 'Manage a worker or close the swarm.', { swarm_id: str, action: choice(['kill', 'retry', 'switch', 'close']), name: str, engine: str, model: str, reset_session: bool }, ['swarm_id', 'action'], true),
  tool('ui_post_coordinator', 'Post a coordinator message and wake mentioned workers.', { swarm_id: str, text: str }, ['swarm_id', 'text'], true),
];
function validate(schema, value, label = 'arguments') {
  const validType = schema.type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
    : schema.type === 'array' ? Array.isArray(value) : schema.type === 'integer' ? Number.isSafeInteger(value) : typeof value === schema.type;
  if (!validType || (schema.enum && !schema.enum.includes(value)) || (schema.minimum !== undefined && value < schema.minimum)) throw new Error(`Invalid ${label}`);
  if (schema.type === 'object') {
    for (const key of schema.required) if (!Object.hasOwn(value, key)) throw new Error(`Missing ${key}`);
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) throw new Error(`Unknown argument ${key}`);
      validate(schema.properties[key], item, key);
    }
  }
  if (schema.type === 'array') {
    if (value.length < (schema.minItems || 0)) throw new Error(`Invalid ${label}`);
    for (const item of value) validate(schema.items, item, label);
  }
}
export function createMcpHandler({ env = process.env } = {}) {
  const guard = () => { if (env.BSWARM_WORKER === '1') throw new Error('Recursion guard: workers cannot create nested swarms or mutate swarm management'); };
  const resolve = args => {
    const id = activeSwarmId(args.swarm_id, env);
    if (!id) throw new Error('No active swarm. Initialize a swarm first.');
    return id;
  };
  async function manage(id, args) {
    const state = board.getSwarmState(id, { env });
    if (args.action === 'export') return exportArchive(id, env);
    if (args.action === 'close') {
      const closed = await board.closeSwarm(id, { env });
      for (const member of Object.values(closed.members)) if (member.name !== 'coordinator') await stopWorkerProcess({ swarmId: id, memberName: member.name, env });
      return closed;
    }
    const channelActions = { channel_create: board.createChannel, channel_join: board.subscribeChannel, channel_leave: board.unsubscribeChannel, channel_archive: board.archiveChannel };
    if (Object.hasOwn(channelActions, args.action)) return channelActions[args.action](id, { name: args.channel, memberName: args.name || 'coordinator', env });
    if (args.action === 'diff') {
      const name = args.name || env.BSWARM_AGENT || 'coordinator';
      if (!Object.hasOwn(state.members, name)) throw new Error('Unknown member');
      const member = state.members[name];
      return getWorkspaceDiff(member.workspace || state.repoRoot, { baseRef: args.base_ref || member.baseCommit || 'HEAD' });
    }
    if (!Object.hasOwn(state.members, args.name) || args.name === 'coordinator') throw new Error('Unknown worker');
    const member = state.members[args.name];
    if (args.action === 'retry') {
      await board.updateMember(id, { name: args.name, patch: { status: 'waiting', error: null }, env });
      await board.postMessage(id, { sender: 'coordinator', text: `@${args.name} Retry your assigned task. ${member.brief || ''}`, env });
      return triggerWorkerWakeup({ swarmId: id, memberName: args.name, env });
    }
    if (args.engine) getProvider(args.engine, { repoRoot: state.repoRoot, env });
    await stopWorkerProcess({ swarmId: id, memberName: args.name, env });
    if (args.action === 'kill') {
      const killed = await board.killMember(id, { name: args.name, env });
      cleanupWorkspace({ ...killed, repoRoot: state.repoRoot, env });
      return killed;
    }
    const patch = { status: 'waiting', error: null };
    if (args.engine) patch.engine = args.engine;
    if (args.model !== undefined) patch.model = args.model;
    if (args.reset_session || (args.engine && args.engine !== member.engine)) patch.sessionId = null;
    return board.updateMember(id, { name: args.name, patch, env });
  }
  async function call(name, args) {
    if (['bswarm_init', 'bswarm_add', 'ui_worker_action'].includes(name)
      || (name === 'bswarm_manage' && !['diff', 'export'].includes(args.action))) guard();
    if (name === 'bswarm_init') {
      if (args.title === undefined && args.repo_root === undefined && args.swarm_id === undefined) return snapshot({}, env);
      const conversationId = args.conversation_id || env.ANTIGRAVITY_CONVERSATION_ID;
      let id;
      if (args.swarm_id) {
        id = args.swarm_id;
      } else if (conversationId) {
        try { id = board.resolveSwarmId({ conversationId, env: { ...env, BSWARM_SWARM_ID: '' } }); } catch (error) {
          if (!error.message.startsWith('No active swarm')) throw error;
        }
      }
      const existing = id && board.listSwarms({ env }).find(state => state.swarmId === id);
      const swarm = existing ? (args.title !== undefined ? await board.setTitle(id, { title: args.title, env }) : existing)
        : await board.createSwarm({ swarmId: id, title: args.title, repoRoot: args.repo_root, conversationId, env });
      return { swarm, providers: detectProviders({ repoRoot: swarm.repoRoot, env }) };
    }
    if (name === 'ui_snapshot') return snapshot(args, env);
    if (name === 'ui_worker_detail') return workerDetail(args, env);
    const id = resolve(args);
    if (name === 'bswarm_manage' || name === 'ui_worker_action') return manage(id, args);
    if (name === 'ui_direct_message') return triggerWorkerWakeup({ swarmId: id, memberName: args.name, directMessage: args.text, env });
    if (name === 'bswarm_post' || name === 'ui_post_coordinator') {
      const message = await board.postMessage(id, { text: args.text, sender: name === 'ui_post_coordinator' ? 'coordinator' : args.sender || 'coordinator', env });
      wakeMentionedWorkers(id, [message], env);
      return message;
    }
    if (name === 'bswarm_read') return { messages: board.readMessages(id, { sinceSeq: args.since_seq || 0, all: args.all ?? true, memberName: env.BSWARM_AGENT || 'coordinator', env }) };
    if (name === 'bswarm_wait') return waitForBoardEvent({ swarmDir: getSwarmDir(id, env), agentName: env.BSWARM_AGENT || 'coordinator', sinceSeq: args.since_seq || 0, all: args.all || false, timeoutMs: Math.max(1000, Math.min(90000, args.timeout_ms ?? 30000)) });
    const state = board.getSwarmState(id, { env });
    if (name === 'bswarm_status') {
      const roster = Object.values(state.members);
      const workers = roster.filter(member => member.name !== 'coordinator');
      const counts = { active: workers.filter(member => member.status === 'working').length, waiting: workers.filter(member => member.status === 'waiting').length, error: workers.filter(member => member.status === 'error').length };
      return { swarm_id: id, title: state.title, closed: state.closed, summary: `${state.title || id}: ${counts.active} active, ${counts.waiting} waiting, ${counts.error} error`, roster, ...counts,
        ...(args.include_providers === false ? {} : { providers: detectProviders({ repoRoot: state.repoRoot, env }) }) };
    }
    const engine = args.engine || 'antigravity';
    getProvider(engine, { repoRoot: state.repoRoot, env });
    const plans = (args.tasks || [args.brief]).map((brief, index) => ({ name: args.tasks ? `${args.name}-${index + 1}` : args.name, brief }));
    for (const plan of plans) {
      if (!isSafeMemberName(plan.name) || Object.hasOwn(state.members, plan.name) || !plan.brief.trim()) throw new Error('Invalid or duplicate worker name or empty brief');
    }
    if (state.closed) throw new Error('Swarm is closed');
    if (args.channel && (!Object.hasOwn(state.channels, args.channel) || state.channels[args.channel].archived)) throw new Error('Unknown or archived channel');
    const members = [];
    for (const plan of plans) {
      const workspace = provisionWorkspace({ mode: args.workspace || 'inherit', repoRoot: state.repoRoot, swarmId: id, memberName: plan.name, env });
      let result;
      try { result = await board.addMember(id, { ...plan, engine, model: args.model, channel: args.channel, extraArgs: args.extra_args, ...workspace, env }); }
      catch (error) { cleanupWorkspace({ ...workspace, repoRoot: state.repoRoot, env }); throw error; }
      if (engine === 'antigravity') result.nativePrompt = buildNativeWorkerPrompt({ swarmId: id, ...plan, ...workspace, briefSeq: result.briefPost.seq, channels: args.channel ? [args.channel] : [] });
      else if (!args.no_spawn) result.wakeup = triggerWorkerWakeup({ swarmId: id, memberName: plan.name, env });
      members.push(result);
    }
    return args.tasks ? { members } : members[0];
  }
  return async function handle(request) {
    const hasId = request && Object.hasOwn(request, 'id');
    const id = hasId ? request.id : null;
    const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string' || (hasId && id !== null && typeof id !== 'string' && typeof id !== 'number')) return error(-32600, 'Invalid Request');
    if (!hasId) return undefined;
    try {
      const params = request.params || {};
      let result;
      switch (request.method) {
        case 'initialize': result = { protocolVersion: params.protocolVersion || '2025-03-26', serverInfo: { name: 'better-agy-swarm', version: '0.1.0' }, capabilities: { tools: {}, resources: {}, extensions: { 'io.modelcontextprotocol/ui': {} } } }; break;
        case 'ping': result = {}; break;
        case 'tools/list': result = { tools }; break;
        case 'resources/list': result = { resources: [resource] }; break;
        case 'resources/read': {
          if (params.uri !== resource.uri) return error(-32602, 'Unknown resource URI');
          let html;
          try { html = readFileSync(env.BSWARM_BOARD_HTML || fileURLToPath(new URL('../../dist/board.html', import.meta.url)), 'utf8'); }
          catch (err) { if (err.code !== 'ENOENT') throw err; html = '<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Better Swarm Board</title></head><body><main><h1>Better Swarm Board</h1><p>The board UI is being prepared.</p></main></body></html>'; }
          result = { contents: [{ ...resource, text: html, _meta: { ui: { csp: {} } } }] }; break;
        }
        case 'tools/call': {
          const definition = tools.find(item => item.name === params.name);
          if (!definition) return error(-32602, 'Unknown tool');
          try {
            validate(definition.inputSchema, params.arguments ?? {});
            const structuredContent = await call(params.name, params.arguments ?? {});
            result = { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
          } catch (err) { result = { isError: true, content: [{ type: 'text', text: err.message }] }; }
          break;
        }
        default: return error(-32601, 'Method not found');
      }
      return { jsonrpc: '2.0', id, result };
    } catch (err) { return error(-32603, err.message); }
  };
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const handler = createMcpHandler();
  const input = createInterface({ input: createReadStream(null, { fd: 0, autoClose: false }), crlfDelay: Infinity });
  input.on('line', async line => {
    if (!line.trim()) return;
    let response;
    try { response = await handler(JSON.parse(line)); }
    catch { response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }; }
    if (response) writeSync(1, `${JSON.stringify(response)}\n`);
  });
}
