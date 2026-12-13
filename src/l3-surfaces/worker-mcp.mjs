import { createReadStream, writeSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { assertSafeId, isMainModule, isSafeMemberName } from '../l0-foundation/paths.mjs';
import { WORKER_POST_TASK_STATES } from '../l0-foundation/board-routing.mjs';
import * as board from '../l1-board/board.mjs';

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

const tools = [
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

function validate(schema, value, label = 'arguments') {
  const validType = schema.type === 'object'
    ? value !== null && typeof value === 'object' && !Array.isArray(value)
    : schema.type === 'integer'
      ? Number.isSafeInteger(value)
      : typeof value === schema.type;
  if (!validType || (schema.enum && !schema.enum.includes(value)) || (schema.minimum !== undefined && value < schema.minimum)) {
    throw new Error(`Invalid ${label}`);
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

export function parseWorkerMcpArgs(argv = process.argv.slice(2)) {
  const parsed = {};
  const allowed = new Set(['data-dir', 'swarm', 'as', 'turn-id']);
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
  };
}

export function createWorkerMcpHandler({ dataDir, swarmId, memberName, turnId = null, env = process.env }) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) throw new Error('dataDir is required');
  assertSafeId(swarmId);
  if (!isSafeMemberName(memberName)) throw new Error(`Unsafe or reserved worker name: ${memberName}`);

  const effectiveTurnId = (typeof turnId === 'string' && turnId.trim())
    ? turnId.trim()
    : (typeof env.BSWARM_TURN_ID === 'string' && env.BSWARM_TURN_ID.trim() ? env.BSWARM_TURN_ID.trim() : null);

  const scopedEnv = {
    ...env,
    BSWARM_DATA_DIR: path.resolve(dataDir),
    BSWARM_SWARM_ID: swarmId,
    BSWARM_AGENT: memberName,
    BSWARM_WORKER: '1',
    ...(effectiveTurnId ? { BSWARM_TURN_ID: effectiveTurnId } : {}),
  };

  async function call(name, args) {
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
            serverInfo: { name: 'better-agy-swarm-worker', version: '0.5.0' },
            capabilities: { tools: {} },
          };
          break;
        case 'ping':
          result = {};
          break;
        case 'tools/list':
          result = { tools };
          break;
        case 'tools/call': {
          const definition = tools.find(item => item.name === params.name);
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
