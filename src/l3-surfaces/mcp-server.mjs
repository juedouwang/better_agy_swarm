import { writeSync, createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import * as board from '../l1-board/board.mjs';
import { waitForBoardEvent } from '../l1-board/waiter.mjs';
import { provisionWorkspace, cleanupWorkspace, getWorkspaceDiff } from '../l1-board/worktree.mjs';
import { getSwarmDir, isMainModule, isSafeMemberName } from '../l0-foundation/paths.mjs';
import { TASK_STATES, DEPARTMENTS } from '../l0-foundation/board-routing.mjs';
import { providerSummary, resolveEngineAndVariant } from '../l2-providers/registry.mjs';
import { divisionSummary, resolveDepartmentDefaults } from '../l2-providers/divisions.mjs';
import { closeSwarmAndCleanup, triggerWorkerWakeup, wakeMentionedWorkers, stopWorkerProcess, ensureListenerForSwarm, maybeWakeListener } from '../l2-providers/runner.mjs';
import { buildNativeWorkerPrompt, isNativeAntigravityMember } from '../l2-providers/adapters/antigravity.mjs';
import { snapshot, activeSwarmId, exportArchive, enrichMembers, computeEngineHealth, computeTaskSummary, resolveMemberForConversation } from './board-view-model.mjs';

const str = { type: 'string' };
const bool = { type: 'boolean' };
const seq = { type: 'integer', minimum: 0 };
const obj = { type: 'object' };
const choice = values => ({ type: 'string', enum: values });
const capabilityChoice = choice(['readonly', 'workspace', 'full']);
const actions = ['switch', 'kill', 'close', 'retry', 'plan', 'task', 'channel_create', 'channel_join', 'channel_leave', 'channel_archive', 'diff', 'export'];

function tool(name, description, properties, required = []) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}

const tools = [
  tool('bswarm_init', 'Open the Sidecar board or create and title a swarm.', { title: str, repo_root: str, conversation_id: str, swarm_id: str }),
  tool('bswarm_join', 'Bind a native worker conversation ID to its swarm roster entry.', { swarm_id: str, name: str, conversation_id: str }, ['name', 'conversation_id']),
  tool('bswarm_add', 'Provision and dispatch native or external workers.', {
    swarm_id: str, conversation_id: str, engine: { ...str, default: 'antigravity' }, name: str, brief: str,
    department: choice(DEPARTMENTS),
    workspace: choice(['inherit', 'share', 'branch']), capability: capabilityChoice,
    variant: str, profile: str, model: str, channel: str,
    extra_args: { type: 'array', items: str },
    tasks: { type: 'array', items: str, minItems: 1 },
    n: { type: 'integer', minimum: 1, maximum: 60 },
    no_spawn: bool,
  }, ['name', 'brief']),
  tool('bswarm_post', 'Post to the board and wake mentioned external workers.', {
    swarm_id: str, conversation_id: str, text: str, sender: { ...str, default: 'coordinator' }, channel: str,
    task_state: choice(TASK_STATES), blocked_on: str, task_updates: obj,
  }, ['text']),
  tool('bswarm_read', 'Read chronological board messages.', {
    swarm_id: str, conversation_id: str, since_seq: { ...seq, default: 0 }, all: { ...bool, default: true },
  }),
  tool('bswarm_status', 'Summarize the roster and available providers.', {
    swarm_id: str, conversation_id: str, include_providers: { ...bool, default: true },
  }),
  tool('bswarm_wait', 'Wait reactively for a board event.', {
    swarm_id: str, conversation_id: str, since_seq: seq, timeout_ms: { type: 'integer', default: 30000 }, all: bool,
  }),
  tool('bswarm_manage', 'Manage workers, plans, channels, diffs and Markdown archives.', {
    swarm_id: str, conversation_id: str, action: choice(actions),
    name: str, names: { type: 'array', items: str, minItems: 1 }, engine: str, variant: str, profile: str, model: str, capability: capabilityChoice,
    reset_session: bool, channel: str, base_ref: str,
    task_state: choice(TASK_STATES), note: str, blocked_on: str,
    plan: obj, goal: obj, tasks: obj, threads: { type: 'array', items: obj },
  }, ['action']),
];

function validate(schema, value, label = 'arguments') {
  const validType = schema.type === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value)
    : schema.type === 'array' ? Array.isArray(value) : schema.type === 'integer' ? Number.isSafeInteger(value) : typeof value === schema.type;
  if (!validType || (schema.enum && !schema.enum.includes(value))
    || (schema.minimum !== undefined && value < schema.minimum)
    || (schema.maximum !== undefined && value > schema.maximum)) throw new Error(`Invalid ${label}`);
  if (schema.type === 'object') {
    for (const key of schema.required || []) if (!Object.hasOwn(value, key)) throw new Error(`Missing ${key}`);
    if (schema.properties) {
      for (const [key, item] of Object.entries(value)) {
        if (!Object.hasOwn(schema.properties, key)) throw new Error(`Unknown argument ${key}`);
        validate(schema.properties[key], item, key);
      }
    }
  }
  if (schema.type === 'array') {
    if (value.length < (schema.minItems || 0)) throw new Error(`Invalid ${label}`);
    if (schema.items) for (const item of value) validate(schema.items, item, label);
  }
}

export function createMcpHandler({ env = process.env } = {}) {
  function resolveEnvIdentity() {
    const envIsWorker = env.BSWARM_WORKER === '1';
    const envAgent = typeof env.BSWARM_AGENT === 'string' && env.BSWARM_AGENT.trim() ? env.BSWARM_AGENT.trim() : '';
    const envConv = typeof env.ANTIGRAVITY_CONVERSATION_ID === 'string' && env.ANTIGRAVITY_CONVERSATION_ID.trim()
      ? env.ANTIGRAVITY_CONVERSATION_ID.trim() : '';
    let homeSwarmId = null;
    let homeMember = null;
    if (envConv) {
      try {
        homeSwarmId = board.resolveSwarmId({ conversationId: envConv, env: { ...env, BSWARM_SWARM_ID: '' } });
        const homeState = board.getSwarmState(homeSwarmId, { env });
        homeMember = resolveMemberForConversation(homeState, envConv);
      } catch {
        homeSwarmId = null;
        homeMember = null;
      }
    }
    const isWorker = envIsWorker
      || (Boolean(envAgent) && envAgent !== 'coordinator')
      || (Boolean(homeMember) && homeMember !== 'coordinator');
    return { envIsWorker, envAgent, envConv, homeSwarmId, homeMember, isWorker };
  }

  const guard = () => {
    if (resolveEnvIdentity().isWorker) throw new Error('Recursion guard: workers cannot create nested swarms or mutate swarm management');
  };

  function resolveCallerTrust(state, args = {}) {
    const envId = resolveEnvIdentity();
    const targetEnvMember = envId.envConv ? resolveMemberForConversation(state, envId.envConv) : null;
    const envLocksWorker = envId.isWorker || (Boolean(targetEnvMember) && targetEnvMember !== 'coordinator');
    if (envLocksWorker) {
      const boundSwarmId = envId.homeSwarmId || (envId.envIsWorker && env.BSWARM_SWARM_ID ? env.BSWARM_SWARM_ID : null);
      const crossSwarm = Boolean(boundSwarmId && boundSwarmId !== state.swarmId);
      const lockedMember = (envId.envAgent && envId.envAgent !== 'coordinator')
        ? envId.envAgent
        : (targetEnvMember && targetEnvMember !== 'coordinator' ? targetEnvMember : null);
      return { isWorker: true, envLocked: true, lockedMember, crossSwarm };
    }
    const argConv = typeof args.conversation_id === 'string' && args.conversation_id.trim() ? args.conversation_id.trim() : '';
    const argMember = argConv ? resolveMemberForConversation(state, argConv) : null;
    if (argMember && argMember !== 'coordinator') {
      return { isWorker: true, envLocked: false, lockedMember: argMember, crossSwarm: false };
    }
    return { isWorker: false, envLocked: false, lockedMember: null, crossSwarm: false };
  }

  function guardManage(state, args) {
    if (['diff', 'export'].includes(args.action)) return;
    const trust = resolveCallerTrust(state, args);
    if (trust.isWorker) throw new Error('Recursion guard: workers cannot create nested swarms or mutate swarm management');
  }

  const resolve = (args, { ignoreArgConversation = false } = {}) => {
    const explicit = args.swarm_id || env.BSWARM_SWARM_ID;
    if (explicit) return board.resolveSwarmId({ swarmId: explicit, env });
    const conv = (ignoreArgConversation ? '' : args.conversation_id) || env.ANTIGRAVITY_CONVERSATION_ID || '';
    if (conv) {
      // Strict per-conversation scoping: never silently fall back to another conversation's swarm.
      return board.resolveSwarmId({ conversationId: conv, env: { ...env, BSWARM_SWARM_ID: '' } });
    }
    const id = activeSwarmId(undefined, env, { strictConversation: true, allowFallback: true });
    if (!id) throw new Error('No active swarm. Initialize a swarm first.');
    return id;
  };

  async function manage(id, args) {
    const state = board.getSwarmState(id, { env });
    if (args.action === 'export') return exportArchive(id, env);
    if (args.action === 'plan') {
      const plan = args.plan ?? ((args.goal !== undefined || args.tasks !== undefined || args.threads !== undefined)
        ? {
            ...(args.goal !== undefined ? { goal: args.goal } : {}),
            ...(args.tasks !== undefined ? { tasks: args.tasks } : {}),
            ...(args.threads !== undefined ? { threads: args.threads } : {}),
          }
        : null);
      if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('Plan object is required');
      return board.writePlan(id, { plan, env });
    }
    if (args.action === 'close') {
      return closeSwarmAndCleanup(id, { env });
    }
    if (args.action === 'task') {
      const res = await board.updateTaskState(id, {
        name: args.name,
        names: args.names,
        tasks: args.tasks,
        taskState: args.task_state,
        note: args.note,
        blockedOn: args.blocked_on,
        actor: 'coordinator',
        env,
      });
      for (const cancelledName of res.cancelledNames) {
        await stopWorkerProcess({ swarmId: id, memberName: cancelledName, env }).catch(() => {});
      }
      return {
        updated: res.updated,
        ...(args.name && res.updated[args.name] ? { member: res.updated[args.name] } : {}),
      };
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
      const isListener = member.role === 'listener';
      await board.updateMember(id, {
        name: args.name,
        patch: {
          status: 'waiting', error: null, stopReason: null, errorSummary: null, activeTurnId: null,
          ...(!isListener ? { taskState: 'active', blockedOn: null, taskNote: null } : {}),
        },
        eventReason: 'retry',
        eventActor: 'coordinator',
        env,
      });
      if (!isListener) {
        await board.postMessage(id, { sender: 'coordinator', text: `@${args.name} Retry your assigned task. ${member.brief || ''}`, skipAutoReopen: true, env });
      }
      return triggerWorkerWakeup({ swarmId: id, memberName: args.name, env });
    }
    const selection = args.engine || args.variant
      ? resolveEngineAndVariant({ engine: args.engine, variant: args.variant, model: args.model, profile: args.profile, capability: args.capability }, { repoRoot: state.repoRoot, env })
      : null;
    await stopWorkerProcess({ swarmId: id, memberName: args.name, env });
    if (args.action === 'kill') {
      const killed = await board.killMember(id, { name: args.name, actor: 'coordinator', env });
      cleanupWorkspace({ ...killed, repoRoot: state.repoRoot, env });
      return killed;
    }
    const patch = { status: 'waiting', error: null, stopReason: null, errorSummary: null, activeTurnId: null };
    if (selection) { const { visual, ...fields } = selection; Object.assign(patch, fields); }
    if (args.model !== undefined) patch.model = args.model;
    if (args.capability !== undefined) patch.capability = args.capability;
    if (args.reset_session || (selection && selection.engine !== member.engine)) patch.sessionId = null;
    if (['failed', 'cancelled'].includes(member.taskState)) {
      patch.taskState = 'queued';
      patch.blockedOn = null;
      patch.taskNote = null;
    }
    return board.updateMember(id, { name: args.name, patch, eventReason: 'switch', eventActor: 'coordinator', env });
  }

  async function call(name, args) {
    if (['bswarm_init', 'bswarm_add'].includes(name)
      || (name === 'bswarm_manage' && !['diff', 'export'].includes(args.action))) guard();
    if (name === 'bswarm_init') {
      if (args.title === undefined && args.repo_root === undefined && args.swarm_id === undefined) {
        const conv = args.conversation_id || env.ANTIGRAVITY_CONVERSATION_ID || '';
        return { ...snapshot({ conversationId: conv || undefined }, env), open_board: '[Better Swarm](sidecar://better-agy-swarm/board/)' };
      }
      const conversationId = args.conversation_id || env.ANTIGRAVITY_CONVERSATION_ID;
      let id;
      if (args.swarm_id) {
        id = args.swarm_id;
      } else if (conversationId) {
        try { id = board.resolveSwarmId({ conversationId, env: { ...env, BSWARM_SWARM_ID: '' } }); } catch (error) {
          if (!error.message.startsWith('No active swarm')) throw error;
        }
      }
      let existing = null;
      if (id) {
        try { existing = board.getSwarmState(id, { env }); } catch { existing = null; }
      }
      if (existing?.closed && !args.swarm_id) {
        id = undefined;
        existing = null;
      }
      const swarm = existing ? (args.title !== undefined ? await board.setTitle(id, { title: args.title, env }) : existing)
        : await board.createSwarm({ swarmId: id, title: args.title, repoRoot: args.repo_root, conversationId, env });
      if (!swarm.closed) await ensureListenerForSwarm(swarm.swarmId, { env }).catch(() => {});
      const latestSwarm = board.getSwarmState(swarm.swarmId, { env });
      return {
        swarm: latestSwarm,
        open_board: '[Better Swarm](sidecar://better-agy-swarm/board/)',
        providers: providerSummary({ repoRoot: latestSwarm.repoRoot, env }),
        divisions: divisionSummary({ repoRoot: latestSwarm.repoRoot, env }),
      };
    }
    if (name === 'bswarm_join') {
      const id = resolve(args, { ignoreArgConversation: true });
      return board.joinMember(id, { name: args.name, conversationId: args.conversation_id, env });
    }
    const id = resolve(args);
    const state = board.getSwarmState(id, { env });
    if (name === 'bswarm_manage') {
      guardManage(state, args);
      return manage(id, args);
    }
    if (name === 'bswarm_post') {
      const trust = resolveCallerTrust(state, args);
      let effectiveSender = args.sender || 'coordinator';
      if (trust.isWorker) {
        if (trust.crossSwarm) throw new Error('Recursion guard: workers cannot post to another swarm');
        if (args.task_updates !== undefined) throw new Error('Workers cannot pass task_updates');
        if (args.task_state === 'cancelled') throw new Error('Workers cannot cancel tasks');
        if (trust.lockedMember) {
          if (args.sender && args.sender !== trust.lockedMember) throw new Error('Worker identity mismatch: cannot spoof another sender');
          effectiveSender = trust.lockedMember;
        } else {
          if (!args.sender || args.sender === 'coordinator') throw new Error('Recursion guard: workers cannot post as coordinator');
          effectiveSender = args.sender;
        }
      } else if (effectiveSender !== 'coordinator') {
        if (args.task_updates !== undefined) throw new Error('Only coordinator may pass task_updates');
        if (args.task_state === 'cancelled') throw new Error('Only coordinator may cancel tasks');
      }
      const message = await board.postMessage(id, {
        text: args.text,
        sender: effectiveSender,
        channel: args.channel,
        taskState: args.task_state,
        blockedOn: args.blocked_on,
        taskUpdates: args.task_updates,
        env,
      });
      if (message.taskUpdates) {
        for (const [targetName, spec] of Object.entries(message.taskUpdates)) {
          const nextState = typeof spec === 'string' ? spec : spec?.state;
          if (nextState === 'cancelled') {
            await stopWorkerProcess({ swarmId: id, memberName: targetName, env }).catch(() => {});
          }
        }
      }
      wakeMentionedWorkers(id, [message], env);
      await maybeWakeListener(id, env).catch(() => {});
      return message;
    }
    if (name === 'bswarm_read') return { messages: board.readMessages(id, { sinceSeq: args.since_seq || 0, all: args.all ?? true, memberName: env.BSWARM_AGENT || 'coordinator', env }) };
    if (name === 'bswarm_wait') return waitForBoardEvent({ swarmDir: getSwarmDir(id, env), agentName: env.BSWARM_AGENT || 'coordinator', sinceSeq: args.since_seq || 0, all: args.all || false, timeoutMs: Math.max(1000, Math.min(90000, args.timeout_ms ?? 30000)) });
    if (name === 'bswarm_status') {
      const roster = Object.values(state.members);
      const providers = args.include_providers === false ? undefined : providerSummary({ repoRoot: state.repoRoot, env });
      const messages = board.readMessages(id, { all: true, env });
      const enriched = enrichMembers(state, { head: state.lastSeq || 0, messages, providers: providers || [], env });
      const workers = enriched.filter(member => member.name !== 'coordinator');
      const counts = {
        active: workers.filter(member => member.status === 'working').length,
        waiting: workers.filter(member => member.status === 'waiting' && member.rawStatus !== 'error').length,
        error: workers.filter(member => member.rawStatus === 'error').length,
      };
      const task_counts = computeTaskSummary(enriched);
      const engine_health = computeEngineHealth(enriched);
      const divisions = args.include_providers === false ? undefined : divisionSummary({ repoRoot: state.repoRoot, env });
      const unhealthyNote = Object.values(engine_health)
        .filter(h => h.status === 'unhealthy' || h.status === 'degraded')
        .map(h => `${h.engine}: ${h.reason}`)
        .join(', ');
      const summary = `${state.title || id}: ${counts.active} active, ${counts.waiting} waiting, ${counts.error} error${unhealthyNote ? ` [engine warning: ${unhealthyNote}]` : ''}`;
      return {
        swarm_id: id, title: state.title, closed: state.closed, open_board: '[Better Swarm](sidecar://better-agy-swarm/board/)',
        summary, roster, engine_health, task_counts, ...counts,
        ...(providers === undefined ? {} : { providers }),
        ...(divisions === undefined ? {} : { divisions }),
      };
    }
    if (resolveCallerTrust(state, args).isWorker) throw new Error('Recursion guard: workers cannot add members');
    if (args.tasks && args.n !== undefined) throw new Error('Cannot specify both tasks and n');
    const deptDefaults = args.department ? resolveDepartmentDefaults(args.department, args, { repoRoot: state.repoRoot, env }) : {};
    const { visual, ...selection } = resolveEngineAndVariant({
      engine: args.engine ?? deptDefaults.engine,
      variant: args.variant ?? deptDefaults.variant,
      model: args.model, profile: args.profile,
      capability: args.capability ?? deptDefaults.capability, extraArgs: args.extra_args,
    }, { repoRoot: state.repoRoot, env });
    const capability = args.department === 'listener' ? 'readonly' : (selection.capability || args.capability || deptDefaults.capability || 'workspace');
    const workspaceMode = args.workspace || deptDefaults.workspace || 'inherit';
    const role = args.department === 'listener' ? 'listener' : 'worker';
    const plans = args.tasks
      ? args.tasks.map((brief, index) => ({ name: `${args.name}-${index + 1}`, brief }))
      : args.n !== undefined
        ? Array.from({ length: args.n }, (_, index) => ({ name: `${args.name}-${index + 1}`, brief: args.brief }))
        : [{ name: args.name, brief: args.brief }];
    for (const plan of plans) {
      if (!isSafeMemberName(plan.name) || Object.hasOwn(state.members, plan.name) || !plan.brief.trim()) throw new Error('Invalid or duplicate worker name or empty brief');
    }
    if (state.closed) throw new Error('Swarm is closed');
    if (args.channel && (!Object.hasOwn(state.channels, args.channel) || state.channels[args.channel].archived)) throw new Error('Unknown or archived channel');
    const members = [];
    for (const plan of plans) {
      const workspace = provisionWorkspace({ mode: workspaceMode, repoRoot: state.repoRoot, swarmId: id, memberName: plan.name, env });
      let result;
      try {
        result = await board.addMember(id, {
          ...plan, ...selection, role, department: args.department || null, silentBrief: role === 'listener',
          capability, channel: args.channel, ...workspace, env,
        });
      } catch (error) { cleanupWorkspace({ ...workspace, repoRoot: state.repoRoot, env }); throw error; }
      if (isNativeAntigravityMember(result.member)) {
        result.nativePrompt = buildNativeWorkerPrompt({ swarmId: id, ...plan, ...workspace, briefSeq: result.briefPost?.seq || 0, channels: args.channel ? [args.channel] : [], capability });
      } else if (!args.no_spawn) {
        result.wakeup = triggerWorkerWakeup({ swarmId: id, memberName: plan.name, env });
      }
      members.push(result);
    }
    if (role !== 'listener') await maybeWakeListener(id, env).catch(() => {});
    return (args.tasks || args.n !== undefined) ? { members } : members[0];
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
        case 'initialize': result = { protocolVersion: params.protocolVersion || '2025-03-26', serverInfo: { name: 'better-agy-swarm', version: '0.4.0' }, capabilities: { tools: {} } }; break;
        case 'ping': result = {}; break;
        case 'tools/list': result = { tools }; break;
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

if (isMainModule(import.meta.url)) {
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
