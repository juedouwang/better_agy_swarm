import { createReadStream, writeSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { assertSafeId, isMainModule, isSafeMemberName } from '../l0-foundation/paths.mjs';
import { WORKER_POST_TASK_STATES } from '../l0-foundation/board-routing.mjs';
import * as board from '../l1-board/board.mjs';
import { provisionWorkspaceAsync, cleanupWorkspace } from '../l1-board/worktree.mjs';
import { resolveEngineAndVariant } from '../l2-providers/registry.mjs';
import { isNativeAntigravityMember } from '../l2-providers/adapters/antigravity.mjs';

const str = { type: 'string' };
const bool = { type: 'boolean' };
const seq = { type: 'integer', minimum: 0 };

function tool(name, description, properties, required = [], annotations) {
  return {
    name,
    description,
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    ...(annotations ? { annotations } : {}),
  };
}

const baseTools = [
  tool('read_board', 'Read chronological messages from the current swarm board.', {
    since_seq: { ...seq, default: 0 },
    all: { ...bool, default: true },
    channel: str,
  }, [], { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }),
  tool('post_message', 'Post a message to the current swarm board. Mid-turn progress: prefix text with [checkpoint] and use task_state active; use review only for the final completed delivery.', {
    text: str,
    channel: str,
    task_state: { type: 'string', enum: [...WORKER_POST_TASK_STATES] },
    blocked_on: str,
  }, ['text'], { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }),
  tool('swarm_status', 'Read a concise roster summary of the current swarm.', {}, [], {
    readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false,
  }),
];

const version = { type: 'integer', minimum: 1 };
const leadTools = [
  tool('lead_dispatch', 'Dispatch an external sub-worker in the granted channel. End your turn after dispatch to release your concurrency slot.', {
    name: str, brief: str, engine: str, model: str, reasoning_effort: str,
    workspace: { ...str, enum: ['inherit', 'share', 'branch'] },
    capability: { ...str, enum: ['readonly', 'workspace', 'full'] },
    depends_on: { type: 'array', items: {
      type: 'object', properties: {
        taskId: str, task_id: str, upstream_member: str, upstreamMember: str,
        after: { ...str, enum: ['done', 'review'] },
      }, required: [], additionalProperties: false,
    } },
    auto_dispatch: bool, request_id: str,
  }, ['name', 'brief']),
  tool('lead_accept', 'Accept, reactivate, or cancel a task in the granted channel.', {
    name: str, task_state: { ...str, enum: ['done', 'active', 'cancelled'] },
    note: str, ack_stale: bool, task_id: str, task_version: version, lease_version: version,
  }, ['name', 'task_state']),
  tool('lead_confirm_dispatch', 'Confirm a ready manual DAG dispatch in the granted channel.', {
    name: str, task_id: str, lease_version: version, request_id: str,
  }, ['name']),
  tool('lead_retry', 'Retry a task in the granted channel.', {
    name: str, task_id: str, task_version: version, lease_version: version,
  }, ['name']),
];

function parseGrantVersion(value) {
  if (value === undefined || value === null) return null;
  const parsed = typeof value === 'string' && /^[1-9]\d*$/.test(value) ? Number(value) : value;
  if (!Number.isSafeInteger(parsed) || parsed < 1) throw new Error('Invalid grantVersion');
  return parsed;
}

function validate(schema, value, label = 'arguments') {
  const validType = schema.type === 'object'
    ? value !== null && typeof value === 'object' && !Array.isArray(value)
    : schema.type === 'array'
      ? Array.isArray(value)
      : schema.type === 'integer'
      ? Number.isSafeInteger(value)
      : typeof value === schema.type;
  if (!validType || (schema.enum && !schema.enum.includes(value)) || (schema.minimum !== undefined && value < schema.minimum)) {
    throw new Error(`Invalid ${label}`);
  }
  if (schema.type === 'array') {
    for (const item of value) validate(schema.items, item, label);
  }
  if (schema.type === 'object') {
    for (const key of schema.required) {
      if (!Object.hasOwn(value, key)) throw new Error(`Missing ${key}`);
    }
    for (const [key, item] of Object.entries(value)) {
      if (!Object.hasOwn(schema.properties, key)) throw new Error(`Unknown argument ${key}`);
      validate(schema.properties[key], item, key);
    }
  }
}

export function parseWorkerMcpArgs(argv = process.argv.slice(2), env = process.env) {
  const parsed = {};
  const allowed = new Set(['data-dir', 'swarm', 'as', 'turn-id', 'grant-version']);
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) throw new Error(`Unexpected argument: ${arg}`);
    const eq = arg.indexOf('=');
    const key = arg.slice(2, eq < 0 ? undefined : eq);
    if (!allowed.has(key)) throw new Error(`Unknown option: --${key}`);
    const value = eq < 0 ? argv[++i] : arg.slice(eq + 1);
    if (!value || value.startsWith('--')) throw new Error(`Missing value for --${key}`);
    parsed[key] = value;
  }
  if (!parsed['data-dir']) throw new Error('Missing required --data-dir');
  if (!parsed.swarm) throw new Error('Missing required --swarm');
  if (!parsed.as) throw new Error('Missing required --as');
  return {
    dataDir: path.resolve(parsed['data-dir']),
    swarmId: assertSafeId(parsed.swarm),
    memberName: parsed.as,
    ...(parsed['turn-id'] ? { turnId: parsed['turn-id'] } : {}),
    grantVersion: parseGrantVersion(parsed['grant-version'] ?? env.BSWARM_LEAD_GRANT_VERSION),
  };
}

export function createWorkerMcpHandler({ dataDir, swarmId, memberName, turnId = null, grantVersion = null, env = process.env }) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new Error('dataDir is required');
  assertSafeId(swarmId);
  if (!isSafeMemberName(memberName)) throw new Error(`Unsafe or reserved worker name: ${memberName}`);

  const effectiveTurnId = (typeof turnId === 'string' && turnId.trim())
    ? turnId.trim()
    : (typeof env.BSWARM_TURN_ID === 'string' && env.BSWARM_TURN_ID.trim() ? env.BSWARM_TURN_ID.trim() : null);

  const effectiveGrantVersion = parseGrantVersion(grantVersion ?? env.BSWARM_LEAD_GRANT_VERSION);

  const scopedEnv = {
    ...env,
    BSWARM_DATA_DIR: path.resolve(dataDir),
    BSWARM_SWARM_ID: swarmId,
    BSWARM_AGENT: memberName,
    BSWARM_WORKER: '1',
    ...(effectiveTurnId ? { BSWARM_TURN_ID: effectiveTurnId } : {}),
    ...(effectiveGrantVersion !== null ? { BSWARM_LEAD_GRANT_VERSION: String(effectiveGrantVersion) } : {}),
  };

  function leadContext() {
    const state = board.getSwarmState(swarmId, { env: scopedEnv });
    const grant = state.leadGrants?.[memberName]?.active ? state.leadGrants[memberName] : null;
    return { state, grant };
  }

  async function wakeDagEvents(events) {
    const names = [...new Set((events || []).filter(event => event.type === 'auto_dispatched').map(event => event.assignee))];
    if (!names.length) return;
    const state = board.getSwarmState(swarmId, { env: scopedEnv });
    const { triggerWorkerWakeup } = await import('../l2-providers/runner.mjs');
    for (const name of names) {
      const member = state.members[name];
      if (member && !isNativeAntigravityMember(member)) triggerWorkerWakeup({ swarmId, memberName: name, env: scopedEnv });
    }
  }

  async function call(name, args) {
    if (leadTools.some(item => item.name === name)) {
      const { state, grant } = leadContext();
      board.assertLeadAuthority(state, { memberName, channel: grant?.channel, grantVersion: effectiveGrantVersion });
      const authorityVersion = effectiveGrantVersion ?? grant.grantVersion;
      if (name === 'lead_dispatch') {
        const selection = resolveEngineAndVariant({
          engine: args.engine, model: args.model, reasoningEffort: args.reasoning_effort, capability: args.capability,
        }, { env: scopedEnv, repoRoot: state.repoRoot });
        const { engine, model, reasoningEffort, capability } = selection;
        if (isNativeAntigravityMember({ engine, model, role: 'worker' })) {
          throw new Error('403 External Scoped Lead cannot spawn native Antigravity sub-workers');
        }
        const workspaceMode = capability !== 'readonly' && args.workspace !== 'branch' ? 'share' : (args.workspace || 'inherit');
        const workspace = await provisionWorkspaceAsync({
          mode: workspaceMode, repoRoot: state.repoRoot, swarmId, memberName: args.name, leaseVersion: 1, env: scopedEnv,
        });
        let res;
        try {
          res = await board.addMember(swarmId, {
            name: args.name, brief: args.brief, ...selection, engine, model, reasoningEffort, capability,
            channel: grant.channel, sessionId: grant.sessionId, parentLead: memberName, grantVersion: authorityVersion,
            dependsOn: args.depends_on, autoDispatch: args.auto_dispatch, ...workspace, env: scopedEnv,
          });
        } catch (error) {
          try { cleanupWorkspace({ ...workspace, repoRoot: state.repoRoot, env: scopedEnv }); } catch {}
          throw error;
        }
        if (res.task?.dispatchStatus === 'dispatched') {
          const { triggerWorkerWakeup } = await import('../l2-providers/runner.mjs');
          triggerWorkerWakeup({ swarmId, memberName: args.name, env: scopedEnv });
        }
        return { swarm_id: swarmId, member: res.member, task: res.task, grant_version: grant.grantVersion,
          note: 'End your turn now to release your concurrency pool slot while sub-workers run.' };
      }
      if (name === 'lead_accept') {
        const res = await board.updateTaskState(swarmId, {
          name: args.name, taskState: args.task_state, note: args.note, ackStale: args.ack_stale === true,
          taskId: args.task_id, taskVersion: args.task_version, leaseVersion: args.lease_version,
          actor: memberName, grantVersion: authorityVersion, env: scopedEnv,
        });
        if (args.task_state === 'cancelled') {
          const { stopWorkerProcess } = await import('../l2-providers/runner.mjs');
          await stopWorkerProcess({ swarmId, memberName: args.name, env: scopedEnv });
        }
        if (res.dagEvents?.length) await wakeDagEvents(res.dagEvents);
        return res;
      }
      if (name === 'lead_confirm_dispatch') {
        const res = await board.confirmDispatch(swarmId, {
          name: args.name, taskId: args.task_id, leaseVersion: args.lease_version,
          actor: memberName, grantVersion: authorityVersion, requestId: args.request_id, callerKey: memberName, env: scopedEnv,
        });
        const { triggerWorkerWakeup } = await import('../l2-providers/runner.mjs');
        triggerWorkerWakeup({ swarmId, memberName: args.name, env: scopedEnv });
        return res;
      }
      const target = state.members[args.name];
      if (!target || args.name === 'coordinator') throw new Error('Unknown worker');
      board.assertLeadAuthority(state, { memberName, channel: target.activeChannel || 'main', grantVersion: authorityVersion });
      await board.bumpTaskAttempt(swarmId, {
        name: args.name, taskId: args.task_id, taskVersion: args.task_version, leaseVersion: args.lease_version,
        actor: memberName, grantVersion: authorityVersion, env: scopedEnv,
      });
      await board.updateMember(swarmId, {
        name: args.name, patch: { status: 'waiting', taskState: 'active', error: null, stopReason: null, errorSummary: null },
        eventReason: 'retry', eventActor: memberName, env: scopedEnv,
      });
      const message = await board.postMessage(swarmId, {
        sender: memberName, channel: grant.channel, text: 'Retry assigned task for ' + args.name + '.', skipAutoReopen: true, env: scopedEnv,
      });
      if (message.dagEvents?.length) await wakeDagEvents(message.dagEvents);
      const { triggerWorkerWakeup } = await import('../l2-providers/runner.mjs');
      return triggerWorkerWakeup({ swarmId, memberName: args.name, env: scopedEnv });
    }
    if (name === 'read_board') {
      const messages = board.readMessages(swarmId, {
        sinceSeq: args.since_seq || 0,
        memberName,
        all: args.all ?? true,
        channel: args.channel,
        env: scopedEnv,
      });
      return { swarm_id: swarmId, messages };
    }
    if (name === 'post_message') {
      const message = await board.postMessage(swarmId, {
        sender: memberName,
        text: args.text,
        channel: args.channel,
        taskState: args.task_state,
        blockedOn: args.blocked_on,
        ...(effectiveTurnId ? { turnId: effectiveTurnId } : {}),
        env: scopedEnv,
      });
      if (message.recipients?.length > 0) {
        const { wakeMentionedWorkers } = await import('../l2-providers/runner.mjs');
        wakeMentionedWorkers(swarmId, [message], scopedEnv);
      }
      if (message.dagEvents?.length > 0) await wakeDagEvents(message.dagEvents);
      return message;
    }
    if (name === 'swarm_status') {
      const state = board.getSwarmState(swarmId, { env: scopedEnv });
      const channelsFor = member => Object.values(state.channels || {})
        .filter(ch => !ch.archived && Array.isArray(ch.members) && ch.members.includes(member))
        .map(ch => ch.name);
      return {
        swarm_id: state.swarmId,
        title: state.title,
        closed: state.closed,
        members: Object.values(state.members).map(m => ({
          name: m.name,
          engine: m.engine,
          status: m.status,
          taskState: m.taskState ?? null,
          blockedOn: m.blockedOn ?? null,
          lastPostSeq: m.lastPostSeq || 0,
          channels: channelsFor(m.name),
        })),
      };
    }
    throw new Error(`Unknown tool: ${name}`);
  }

  return async function handle(request) {
    const hasId = request && Object.hasOwn(request, 'id');
    const id = hasId ? request.id : null;
    const error = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });
    if (!request || request.jsonrpc !== '2.0' || typeof request.method !== 'string'
      || (hasId && id !== null && typeof id !== 'string' && typeof id !== 'number')) {
      return error(-32600, 'Invalid Request');
    }
    if (!hasId) return undefined;
    try {
      const params = request.params || {};
      let result;
      switch (request.method) {
        case 'initialize':
          result = {
            protocolVersion: params.protocolVersion || '2025-03-26',
            serverInfo: { name: 'better-agy-swarm-worker', version: '0.7.0' },
            capabilities: { tools: {} },
          };
          break;
        case 'ping':
          result = {};
          break;
        case 'tools/list':
          result = { tools: leadContext().grant ? [...baseTools, ...leadTools] : baseTools };
          break;
        case 'tools/call': {
          const { grant } = leadContext();
          const availableTools = grant ? [...baseTools, ...leadTools] : baseTools;
          const definition = availableTools.find(item => item.name === params.name);
          if (!definition && leadTools.some(item => item.name === params.name)) {
            result = { isError: true, content: [{ type: 'text', text: '403 Inactive or missing Scoped Lead grant' }] };
            break;
          }
          if (!definition) return error(-32602, 'Unknown tool');
          try {
            const rawArgs = { ...(params.arguments ?? {}) };
            delete rawArgs.toolSummary;
            validate(definition.inputSchema, rawArgs);
            const structuredContent = await call(params.name, rawArgs);
            result = { content: [{ type: 'text', text: JSON.stringify(structuredContent) }], structuredContent };
          } catch (err) {
            result = { isError: true, content: [{ type: 'text', text: err.message }] };
          }
          break;
        }
        default:
          return error(-32601, 'Method not found');
      }
      return { jsonrpc: '2.0', id, result };
    } catch (err) {
      return error(-32603, err.message);
    }
  };
}

if (isMainModule(import.meta.url)) {
  try {
    const config = parseWorkerMcpArgs(process.argv.slice(2));
    const handler = createWorkerMcpHandler(config);
    const input = createInterface({ input: createReadStream(null, { fd: 0, autoClose: false }), crlfDelay: Infinity });
    let queue = Promise.resolve();
    input.on('line', line => {
      if (!line.trim()) return;
      queue = queue.then(async () => {
        let response;
        try { response = await handler(JSON.parse(line)); }
        catch { response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }; }
        if (response) writeSync(1, `${JSON.stringify(response)}\n`);
      });
    });
  } catch (err) {
    writeSync(2, `worker-mcp: ${err.message}\n`);
    process.exitCode = 1;
  }
}
