import * as runner from '../l2-providers/runner.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { writeFileSync, mkdirSync, writeSync, createReadStream, existsSync, readdirSync, rmSync } from 'node:fs';
import { createInterface } from 'node:readline';
import * as board from '../l1-board/board.mjs';
import * as batchStore from '../l1-board/batch-store.mjs';
import { waitForBoardEvent } from '../l1-board/waiter.mjs';
import { provisionWorkspaceAsync, cleanupWorkspace, getWorkspaceDiff, refreshCleanWorktree, isWorkspaceCleanForClose } from '../l1-board/worktree.mjs';
import { getSwarmDir, isMainModule, isSafeMemberName, assertSafeId, isPathInside, deriveProjectSwarmName } from '../l0-foundation/paths.mjs';
import { TASK_STATES, DEPARTMENTS } from '../l0-foundation/board-routing.mjs';
import { providerSummary, resolveEngineAndVariant, supportsNativeFork } from '../l2-providers/registry.mjs';
import { divisionSummary, enforceDivisionPolicy } from '../l2-providers/divisions.mjs';
import { closeSwarmAndCleanup, triggerWorkerWakeup, wakeMentionedWorkers, stopWorkerProcess, maybeTriggerTranslator } from '../l2-providers/runner.mjs';
import { runBatchJob, spawnBatchScheduler, stopBatchScheduler } from '../l2-providers/batch-runner.mjs';
import { buildNativeWorkerPrompt, isNativeAntigravityMember } from '../l2-providers/adapters/antigravity.mjs';
import { snapshot, activeSwarmId, exportArchive, enrichMembers, computeEngineHealth, computeTaskSummary, resolveMemberForConversation } from './board-view-model.mjs';
const str = { type: 'string' };
const bool = { type: 'boolean' };
const int = { type: 'integer' };
const seq = { type: 'integer', minimum: 0 };
const obj = { type: 'object' };
const strs = { type: 'array', items: str };
const choice = values => ({ type: 'string', enum: values });
const capabilityChoice = choice(['readonly', 'workspace', 'full']);
const workspaceChoice = choice(['inherit', 'share', 'branch']);
const stateChoice = choice(TASK_STATES);
const deptChoice = choice(DEPARTMENTS);
const BSWARM_ACTIONS = ['init', 'add', 'status', 'switch', 'retry', 'kill', 'close', 'task', 'huddle_open', 'huddle_conclude', 'reopen'];
const BOARD_ACTIONS = ['join', 'post', 'read', 'wait'];
const BATCH_ACTIONS = ['create', 'run', 'claim', 'submit', 'status', 'results', 'retry', 'cancel', 'reduce'];
const ADMIN_ACTIONS = ['plan', 'diff', 'export', 'channel_create', 'channel_join', 'channel_leave', 'channel_archive', 'providers', 'divisions', 'dispatch', 'force_cleanup', 'confirm_dispatch', 'lead_grant', 'lead_revoke', 'close_project'];
function tool(name, description, properties, required = ['action']) {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false } };
}
// Public v0.5 surface: 3 compact flat eager tools (each <= 1280B) + 1 lazy admin tool.
export const EAGER_TOOL_NAMES = Object.freeze(['bswarm', 'bswarm_board', 'bswarm_batch']);
const tools = [
  tool('bswarm', 'Coordinate Better Swarm: init, add, status, switch, retry, kill, task, close.', {
    action: choice(BSWARM_ACTIONS),
    swarm_id: str, conversation_id: str, title: str, repo_root: str,
    name: str, names: strs, brief: str, tasks: strs, n: int,
    department: deptChoice, role_slot: str, specialty: str,
    engine: str, variant: str, model: str, reasoning_effort: str,
    workspace: workspaceChoice, capability: capabilityChoice, channel: str,
    task_state: stateChoice, note: str, reset_session: bool, cursor: int, limit: int,
    persistent: bool, takeover: bool, fresh: bool, reuse_idle: bool, callsign: str,
    topic: str, members: strs, count: int, max_rounds: int, summary: str,
  }),
  tool('bswarm_board', 'Join, read, post, or wait on the Better Swarm board.', {
    action: choice(BOARD_ACTIONS),
    swarm_id: str, conversation_id: str, name: str, sender: str, text: str, channel: str,
    task_state: stateChoice, blocked_on: str, accept: strs, task_updates: obj,
    since_seq: int, limit: int, max_chars: int, timeout_ms: int, all: bool, request_id: str,
  }),
  tool('bswarm_batch', 'Run durable high-fanout batch jobs (500+ items) with bounded pools and reduce.', {
    action: choice(BATCH_ACTIONS),
    swarm_id: str, conversation_id: str, job_id: str, title: str, prompt: str,
    items_file: str, items: strs, out_file: str,
    mode: choice(['cli', 'native', 'http']), engine: str, model: str, reasoning_effort: str,
    concurrency: int, batch_size: int, max_retries: int,
    shard_id: str, results_file: str, results_json: str, worker: str,
    offset: int, limit: int, status: choice(['all', 'ok', 'failed']), api_endpoint: str, api_key_env: str,
  }),
  tool('bswarm_admin', 'Low-frequency admin: plan, diff, export, channels, providers, divisions.', {
    action: choice(ADMIN_ACTIONS),
    swarm_id: str, conversation_id: str, name: str, channel: str, base_ref: str,
    request_id: str, brief: str, engine: str, model: str, variant: str, reasoning_effort: str,
    workspace: workspaceChoice, capability: capabilityChoice, department: deptChoice, role_slot: str, specialty: str,
    fork_from: str, force: bool, task_id: str, task_version: int, lease_version: int,
    depends_on: { type: 'array', items: obj }, auto_dispatch: bool, ack_stale: bool,
    max_subworkers: int, grant_version: int, reuse_idle: bool, task_state: stateChoice, note: str,
    goal_title: str, goal_line: str, plan: obj, goal: obj, tasks: obj, threads: { type: 'array', items: obj },
  }),
];
// Legacy v0.4 tool schemas (routed silently inside tools/call, NOT advertised in tools/list).
const workerPlanSchema = {
  type: 'object',
  properties: {
    name: str, brief: str, department: deptChoice, role_slot: str, specialty: str, engine: str, variant: str,
    model: str, profile: str, reasoning_effort: str, workspace: workspaceChoice,
    capability: capabilityChoice, channel: str, extra_args: strs, no_spawn: bool,
  },
  required: ['name', 'brief'],
  additionalProperties: false,
};
const legacyTools = new Map([
  ['bswarm_init', tool('bswarm_init', 'Legacy init.', { title: str, repo_root: str, conversation_id: str, swarm_id: str, plan: obj }, [])],
  ['bswarm_join', tool('bswarm_join', 'Legacy join.', { swarm_id: str, name: str, conversation_id: str }, ['name', 'conversation_id'])],
  ['bswarm_add', tool('bswarm_add', 'Legacy add.', {
    swarm_id: str, conversation_id: str, engine: str, name: str, brief: str,
    department: deptChoice, role_slot: str, specialty: str, workspace: workspaceChoice, capability: capabilityChoice,
    variant: str, profile: str, model: str, reasoning_effort: str, channel: str, extra_args: strs,
    tasks: { type: 'array', items: str, minItems: 1, maxItems: 500 },
    workers: { type: 'array', items: workerPlanSchema, minItems: 1, maxItems: 60 },
    n: { type: 'integer', minimum: 1, maximum: 500 }, no_spawn: bool,
  }, [])],
  ['bswarm_post', tool('bswarm_post', 'Legacy post.', {
    swarm_id: str, conversation_id: str, text: str, sender: { ...str, default: 'coordinator' }, channel: str,
    task_state: stateChoice, blocked_on: str, accept: strs, task_updates: obj,
  }, ['text'])],
  ['bswarm_read', tool('bswarm_read', 'Legacy read.', {
    swarm_id: str, conversation_id: str, since_seq: { ...seq, default: 0 }, all: { ...bool, default: true }, limit: int, max_chars: int,
  }, [])],
  ['bswarm_status', tool('bswarm_status', 'Legacy status.', {
    swarm_id: str, conversation_id: str, include_providers: { ...bool, default: true }, cursor: int, limit: int,
  }, [])],
  ['bswarm_wait', tool('bswarm_wait', 'Legacy wait.', {
    swarm_id: str, conversation_id: str, since_seq: seq, timeout_ms: { type: 'integer', default: 30000 }, all: bool,
  }, [])],
  ['bswarm_manage', tool('bswarm_manage', 'Legacy manage.', {
    swarm_id: str, conversation_id: str,
    action: choice(['switch', 'kill', 'close', 'retry', 'plan', 'task', 'channel_create', 'channel_join', 'channel_leave', 'channel_archive', 'diff', 'export']),
    name: str, role_slot: str, specialty: str, names: { type: 'array', items: str, minItems: 1 }, engine: str, variant: str, profile: str, model: str, reasoning_effort: str, capability: capabilityChoice,
    reset_session: bool, channel: str, base_ref: str, task_state: stateChoice, note: str, blocked_on: str,
    goal_title: str, goal_line: str, plan: obj, goal: obj, tasks: obj, threads: { type: 'array', items: obj },
  }, ['action'])],
]);
// Keep strict runtime validation while omitting redundant host-facing constraints.
const publicTools = tools.map(definition => {
  if (definition.name !== 'bswarm') return definition;
  const inputSchema = structuredClone(definition.inputSchema);
  delete inputSchema.required;
  delete inputSchema.additionalProperties;
  delete inputSchema.properties.action.type;
  for (const key of ['department', 'workspace', 'capability', 'task_state']) inputSchema.properties[key] = str;
  return { ...definition, description: 'Team', inputSchema };
});
export function getPublicTools() {
  return publicTools;
}
function stripHostMeta(rawArgs) {
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) return rawArgs;
  if (!Object.hasOwn(rawArgs, 'toolSummary')) return rawArgs;
  const cleaned = { ...rawArgs };
  delete cleaned.toolSummary;
  return cleaned;
}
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
    if (value.length < (schema.minItems || 0) || (schema.maxItems !== undefined && value.length > schema.maxItems)) throw new Error(`Invalid ${label}`);
    if (schema.items) for (const item of value) validate(schema.items, item, label);
  }
}
function compactDivisions(divisions) {
  const out = {};
  for (const d of divisions || []) {
    if (d.effectiveMode === 'queen') {
      out[d.id] = 'queen';
      continue;
    }
    const readySlots = (d.slots || []).filter(s => s.ready).map(s => s.label || s.id);
    const primary = d.resolved ? `${d.resolved.engine}/${d.resolved.modelLabel || d.resolved.variantLabel || 'default'}` : d.effectiveMode;
    out[d.id] = readySlots.length > 1 ? `${primary} [${readySlots.join(', ')}]` : primary;
  }
  return out;
}
function compactAddedMember(entry, includePrompt = false) {
  const m = entry.result.member;
  const out = {
    name: m.name,
    engine: m.engine,
    ...(m.model ? { model: m.model } : m.variant ? { variant: m.variant } : {}),
    ...(m.department ? { dept: m.department } : {}),
    ...(m.slotLabel ? { slot: m.slotLabel } : {}),
    ws: m.mode || 'inherit',
    cap: m.capability || 'workspace',
    ...(entry.result.briefPost?.seq ? { seq: entry.result.briefPost.seq } : {}),
    ...(entry.result.wakeup?.pid ? { pid: entry.result.wakeup.pid } : {}),
  };
  if (includePrompt && entry.result.nativePrompt) out.nativePrompt = entry.result.nativePrompt;
  return out;
}
function fitCompactAddResponse(swarmId, entries, maxBytes = 2048) {
  const allNative = entries.length > 1 && entries.every(e => isNativeAntigravityMember(e.result.member));
  const compactList = entries.map(e => compactAddedMember(e, entries.length <= 4));
  if (entries.length <= 4) maxBytes = Math.max(maxBytes, 3600);
  const base = {
    swarm_id: swarmId,
    added_count: entries.length,
    ...(allNative ? {
      native_dispatch: `Invoke invoke_subagent(TypeName:"self") per worker; each calls bswarm_board({action:"post",swarm_id:"${swarmId}",sender:"<name>",conversation_id:"<id>",text:"<result>"}) directly (implicit auto-join).`,
    } : {}),
  };
  const included = [];
  for (let i = 0; i < compactList.length; i++) {
    const candidate = {
      ...base,
      members: [...included, compactList[i]],
      ...(i + 1 < compactList.length ? { truncated: true, next_cursor: i + 1 } : {}),
    };
    if (entries.length > 4 && included.length > 0 && Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxBytes) {
      return { ...base, members: included, truncated: true, next_cursor: i };
    }
    included.push(compactList[i]);
  }
  const finalPayload = { ...base, members: included };
  return finalPayload;
}
function fitCompactStatusResponse(base, allRows, cursor = 0, limit = 25, maxBytes = 2560) {
  const start = Math.max(0, Number.isInteger(cursor) ? cursor : 0);
  const maxItems = Math.max(1, Math.min(100, Number.isInteger(limit) ? limit : 25));
  const slice = allRows.slice(start, start + maxItems);
  const members = [];
  for (let i = 0; i < slice.length; i++) {
    const remaining = start + i + 1 < allRows.length;
    const candidate = {
      ...base,
      members: [...members, slice[i]],
      ...(remaining ? { next_cursor: start + i + 1 } : {}),
    };
    if (members.length > 0 && Buffer.byteLength(JSON.stringify(candidate), 'utf8') > maxBytes) {
      return { ...base, members, next_cursor: start + i };
    }
    members.push(slice[i]);
  }
  const next = start + members.length;
  let payload = { ...base, members, ...(next < allRows.length ? { next_cursor: next } : {}) };
  while (Buffer.byteLength(JSON.stringify(payload), 'utf8') > maxBytes && payload.members.length > 0) {
    payload.members.pop();
    payload = { ...base, members: payload.members, truncated: true, ...(payload.members.length ? { next_cursor: start + payload.members.length } : {}) };
  }
  while (Buffer.byteLength(JSON.stringify(payload), 'utf8') > maxBytes && Array.isArray(payload.jobs) && payload.jobs.length > 0) {
    const trimmedJobs = payload.jobs.slice(0, -1);
    const totalJobs = payload.jobs_total || payload.jobs.length;
    payload = { ...payload, ...(trimmedJobs.length ? { jobs: trimmedJobs } : {}), jobs_total: totalJobs, truncated: true };
    if (!trimmedJobs.length) delete payload.jobs;
  }
  return payload;
}
function recentSessionMessages(id, { channel = 'main', env }) {
  return board.readMessages(id, { channel, all: true, env }).filter(message => !message.control && message.kind !== 'control' && message.type !== 'control').slice(-5);
}
const mutationQueues = new Map();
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
    const conv = envId.envConv || argConv;
    if (conv && state.sessionLanes?.[conv]?.active) return { isWorker: false, isGuest: false, conversationId: conv, lockedMember: null };
    if (conv && state.attachedSessions?.[conv]) return { isWorker: false, isGuest: true, conversationId: conv, lockedMember: null };
    const argMember = argConv ? resolveMemberForConversation(state, argConv) : null;
    if (argMember && argMember !== 'coordinator') {
      return { isWorker: true, envLocked: false, lockedMember: argMember, crossSwarm: false };
    }
    return { isWorker: false, envLocked: false, lockedMember: null, crossSwarm: false, conversationId: conv || state.conversationId };
  }
  function guardManage(state, args) {
    if (['diff', 'export', 'providers', 'divisions'].includes(args.action)) return;
    const trust = resolveCallerTrust(state, args);
    if (trust.isWorker) {
      const lead = state.leadGrants?.[trust.lockedMember];
      if (!trust.crossSwarm && lead?.active && isNativeAntigravityMember(state.members[trust.lockedMember]) && ['dispatch', 'confirm_dispatch', 'task', 'retry'].includes(args.action)) {
        const taskMember = state.tasks?.[args.task_id]?.assignee;
        const targets = [...(args.names || []), ...(args.name && state.members[args.name] ? [args.name] : []), ...(taskMember ? [taskMember] : []), ...Object.keys(args.tasks && !Array.isArray(args.tasks) ? args.tasks : {})];
        const channel = args.channel || (args.action === 'dispatch' ? lead.channel : state.members[args.name || taskMember]?.activeChannel);
        if (channel !== lead.channel || targets.some(name => state.members[name]?.activeChannel !== lead.channel)) throw new Error('403 Scoped Lead channel boundary');
        board.assertLeadAuthority(state, { memberName: trust.lockedMember, channel, grantVersion: args.grant_version });
        return;
      }
      throw new Error('Recursion guard: workers cannot create nested swarms or mutate swarm management');
    }
    if (trust.isGuest && !['huddle_open', 'huddle_conclude', 'status'].includes(args.action)) throw new Error('Guest sessions may only manage their own huddles');
  }
  const resolve = (args, { ignoreArgConversation = false } = {}) => {
    const explicit = args.swarm_id || env.BSWARM_SWARM_ID;
    if (explicit) return board.resolveSwarmId({ swarmId: explicit, env });
    const conv = (ignoreArgConversation ? '' : args.conversation_id) || env.ANTIGRAVITY_CONVERSATION_ID || '';
    if (conv) {
      const id = activeSwarmId(undefined, { ...env, BSWARM_SWARM_ID: '', ANTIGRAVITY_CONVERSATION_ID: conv });
      if (!id) throw new Error('No active swarm');
      return id;
    }
    const id = activeSwarmId(undefined, env, { strictConversation: true, allowFallback: true });
    if (!id) throw new Error('No active swarm. Initialize a swarm first.');
    return id;
  };
  async function doInit(args, { compact = true } = {}) {
    guard();
    if (!compact && args.title === undefined && args.repo_root === undefined && args.swarm_id === undefined && args.plan === undefined) {
      const conv = args.conversation_id || env.ANTIGRAVITY_CONVERSATION_ID || '';
      const snap = snapshot({ conversationId: conv || undefined }, env);
      const divisions = snap.divisions || divisionSummary({ repoRoot: snap.swarm?.repoRoot, env });
      return { ...snap, divisionRoster: divisions.map(d => ({ id: d.id, slots: d.slots.map(({ id, label, ready, isDefault }) => ({ id, label, ready, isDefault })) })), open_board: '[Better Swarm](sidecar://better-agy-swarm/board/)' };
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
    if (args.fresh && !args.swarm_id) { id = undefined; existing = null; }
    if (existing?.closed && !args.swarm_id) {
      id = undefined;
      existing = null;
    }
    const wantPersistent = args.persistent !== undefined ? Boolean(args.persistent) : Boolean(compact && args.repo_root && !args.fresh && !args.swarm_id);
    const projectTitle = args.repo_root ? deriveProjectSwarmName(args.repo_root) : '';
    if (!existing && !args.swarm_id && !args.fresh && wantPersistent && args.repo_root) {
      const repoSwarm = board.findPersistentSwarmByRepo(args.repo_root, { env, includeClosed: true });
      if (repoSwarm?.persistent) {
        if (!conversationId) throw new Error('conversation_id is required for persistent swarm attachment');
        let mode;
        if (repoSwarm.closed) {
          await board.reopenSwarm(repoSwarm.swarmId, { conversationId, env });
          mode = 'reopened';
        } else {
          const handover = args.takeover === true;
          await (handover
            ? board.handoverCoordinator(repoSwarm.swarmId, { conversationId, env })
            : board.attachSessionLane(repoSwarm.swarmId, { conversationId, label: args.title || null, env }));
          mode = handover ? 'handover' : 'lane_attached';
        }
        let latest = board.getSwarmState(repoSwarm.swarmId, { env });
        if (projectTitle && !latest.title) {
          latest = await board.setTitle(latest.swarmId, { title: projectTitle, env });
        }
        const providers = providerSummary({ repoRoot: latest.repoRoot, env, includeUnavailable: true });
        return {
          mode, created: false, session_id: conversationId,
          active_lanes: Object.values(latest.sessionLanes || {}).filter(lane => lane.active).map(lane => lane.sessionId),
          swarm_id: latest.swarmId, title: latest.title, persistent: true,
          idle_members: board.findIdleMembers(latest, {}).map(m => m.name),
          active_huddles: Object.values(latest.channels || {}).filter(ch => ch.kind === 'huddle' && !ch.archived),
          recent_decisions: (latest.decisions || []).slice(-5),
          open_board: '[Better Swarm](sidecar://better-agy-swarm/board/)',
          divisions: compactDivisions(divisionSummary({ repoRoot: latest.repoRoot, env, providers })),
          ready_engines: providers.filter(p => p.enabled !== false && (p.native || p.available)).map(p => p.id),
          ...(mode === 'attached_conflict' ? {
            queen_conversation_id: repoSwarm.conversationId,
            busy_members: Object.values(latest.members).filter(board.isMemberBusy).map(m => m.name),
            hint: 'Main queen is active in another session; open a lightweight huddle with action="huddle_open" or pass takeover=true.',
          } : {}),
        };
      }
    }
    if (compact && args.title === undefined && args.repo_root === undefined && args.swarm_id === undefined && args.plan === undefined && existing) {
      const providers = providerSummary({ repoRoot: existing.repoRoot, env, includeUnavailable: true });
      const divisions = divisionSummary({ repoRoot: existing.repoRoot, env, providers });
      return {
        swarm_id: existing.swarmId,
        title: existing.title || '',
        created: false,
        persistent: Boolean(existing.persistent),
        open_board: '[Better Swarm](sidecar://better-agy-swarm/board/)',
        divisions: compactDivisions(divisions),
        ready_engines: providers.filter(p => p.enabled !== false && (p.native || p.available)).map(p => p.id),
      };
    }
    if (!existing && !args.swarm_id && !conversationId) {
      throw new Error('conversation_id is required when creating a new swarm without swarm_id (pass your current conversation ID so the Sidecar board and wakeups stay bound to this conversation).');
    }
    if (!existing && !id && wantPersistent && args.repo_root) {
      id = board.allocateProjectSwarmId(args.repo_root, { env });
    }
    let handoverMode = null;
    if (existing?.persistent && !existing.closed && args.takeover === true && conversationId && existing.conversationId !== conversationId) {
      await board.handoverCoordinator(existing.swarmId, { conversationId, env });
      existing = board.getSwarmState(existing.swarmId, { env });
      handoverMode = 'handover';
    }
    const resolvedTitle = wantPersistent && projectTitle ? projectTitle : args.title;
    let swarm = existing
      ? (!existing.persistent && args.title !== undefined ? await board.setTitle(id, { title: args.title, env }) : existing)
      : await board.createSwarm({ swarmId: id, title: resolvedTitle, repoRoot: args.repo_root, conversationId, persistent: wantPersistent, env });
    if (existing && conversationId && !existing.conversationId && !existing.closed) {
      await board.joinMember(swarm.swarmId, { name: 'coordinator', conversationId, env });
      swarm = board.getSwarmState(swarm.swarmId, { env });
    }
    if (args.plan && !swarm.closed) await board.writePlan(swarm.swarmId, { plan: args.plan, env });
    const providers = providerSummary({ repoRoot: swarm.repoRoot, env, includeUnavailable: true });
    const latestSwarm = board.getSwarmState(swarm.swarmId, { env });
    const divisions = divisionSummary({ repoRoot: latestSwarm.repoRoot, env, providers });
    if (compact) {
      return {
        ...(handoverMode ? { mode: handoverMode } : {}),
        swarm_id: latestSwarm.swarmId,
        title: latestSwarm.title || '',
        created: !existing,
        persistent: Boolean(latestSwarm.persistent),
        open_board: '[Better Swarm](sidecar://better-agy-swarm/board/)',
        divisions: compactDivisions(divisions),
        ready_engines: providers.filter(p => p.enabled !== false && (p.native || p.available)).map(p => p.id),
      };
    }
    return {
      swarm: latestSwarm,
      ...(args.plan ? { plan: args.plan } : {}),
      open_board: '[Better Swarm](sidecar://better-agy-swarm/board/)',
      providers,
      divisions,
      divisionRoster: divisions.map(d => ({ id: d.id, slots: d.slots.map(({ id, label, ready, isDefault }) => ({ id, label, ready, isDefault })) })),
    };
  }
  async function idempotentAdmin(id, state, args, operation) {
    if (!args.request_id) return operation();
    const callerKey = args.action === 'join' ? args.name : (callerContext(state, args).parentLead || callerContext(state, args).sessionId || 'coordinator');
    const key = [getSwarmDir(id, env), callerKey, args.action, args.request_id].join(':');
    const previous = mutationQueues.get(key) || Promise.resolve();
    const pending = previous.catch(() => {}).then(async () => {
      const fresh = board.getSwarmState(id, { env });
      const existing = fresh.idempotency?.[`${callerKey}:${args.action}:${args.request_id}`];
      const payload = { ...args };
      delete payload.request_id;
      const payloadHash = board.canonicalPayloadHash(payload);
      if (existing) {
        if (existing.payloadHash !== payloadHash) throw new Error('409 Idempotency Conflict');
        return { ...existing.response, idempotentReplay: true };
      }
      const response = await operation();
      return board.executeIdempotentMutation(id, { requestId: args.request_id, callerKey, action: args.action, payload, env }, () => response);
    });
    mutationQueues.set(key, pending);
    try { return await pending; } finally { if (mutationQueues.get(key) === pending) mutationQueues.delete(key); }
  }
  function callerContext(state, args) {
    const trust = resolveCallerTrust(state, args);
    const lead = trust.isWorker ? state.leadGrants?.[trust.lockedMember] : null;
    return { sessionId: lead?.sessionId || (trust.isWorker ? state.members[trust.lockedMember]?.sessionOwner : null) || trust.conversationId || env.ANTIGRAVITY_CONVERSATION_ID || args.conversation_id || state.conversationId,
      actor: lead?.active ? trust.lockedMember : 'coordinator', parentLead: lead?.active ? trust.lockedMember : null };
  }
  async function dispatchEvents(id, events) {
    if (runner.dispatchDagEvents) return runner.dispatchDagEvents(id, events || [], { env });
    const state = board.getSwarmState(id, { env });
    for (const event of events || []) {
      const member = state.members[event.assignee];
      if (event.type === 'auto_dispatched' && member && !isNativeAntigravityMember(member)) triggerWorkerWakeup({ swarmId: id, memberName: member.name, env });
    }
  }
  async function clearReusedSession(id, member) {
    await board.updateMember(id, { name: member.name, patch: { sessionId: null, forkSource: null, forkMode: null,
      ...(isNativeAntigravityMember(member) ? { conversationId: null } : {}) }, env });
    if (runner.clearMemberRunnerSessionState) await runner.clearMemberRunnerSessionState(id, member.name, { env });
    else {
      const logs = path.join(getSwarmDir(id, env), 'logs');
      if (existsSync(logs)) for (const file of readdirSync(logs)) {
        if (file.startsWith(member.name + '.') && /summary|fork-context|session/.test(file)) rmSync(path.join(logs, file), { force: true });
      }
    }
  }
  async function wakeDispatched(id, member, result = {}) {
    const state = board.getSwarmState(id, { env });
    const task = state.tasks?.[member.currentTaskId];
    if ((task?.dispatchStatus || member.dispatchStatus) !== 'dispatched') return result;
    if (isNativeAntigravityMember(member)) result.nativePrompt = buildNativeWorkerPrompt({ swarmId: id, ...member,
      channels: member.activeChannel ? [member.activeChannel] : [], recentMessages: recentSessionMessages(id, { channel: member.activeChannel, env }) });
    else result.wakeup = triggerWorkerWakeup({ swarmId: id, memberName: member.name, env });
    return result;
  }
  async function doDispatch(id, state, args) {
    guardManage(state, args);
    if (!args.name || !isSafeMemberName(args.name)) throw new Error('Valid name is required');
    if (args.fork_from && args.fork_from !== 'coordinator' && !state.members[args.fork_from]) throw new Error('Unknown fork source');
    return idempotentAdmin(id, state, args, async () => {
      const context = callerContext(state, args);
      const grant = context.parentLead ? state.leadGrants[context.parentLead] : null;
      const channel = args.channel || grant?.channel || 'main';
      const added = await doAdd(id, state, { ...args, action: 'dispatch', channel,
        reuse_idle: args.reuse_idle === true || Boolean(state.members[args.name] && board.isPoolIdle(state, state.members[args.name])),
        workspace: args.fork_from ? (args.workspace === 'branch' ? 'branch' : 'share') : args.workspace,
        no_spawn: true, isolatedDispatch: Boolean(args.fork_from) }, { compact: false });
      let member = added.member;
      const response = { ...added, swarm_id: id };
      if (args.fork_from) {
        const source = state.members[args.fork_from];
        const summaryFile = path.join(getSwarmDir(id, env), 'logs', member.name + '.fork-context.md');
        const recent = board.readMessages(id, { all: true, env }).filter(message => !message.control && (!message.sessionId || message.sessionId === context.sessionId)).slice(-10);
        mkdirSync(path.dirname(summaryFile), { recursive: true });
        writeFileSync(summaryFile, ['# Fork context', JSON.stringify({ name: args.fork_from, brief: source?.brief, sessionId: source?.sessionId }), ...recent.map(message => JSON.stringify(message)), '## Swarm decisions', JSON.stringify(state.decisions || [])].join('\n'), 'utf8');
        const mode = args.fork_from !== 'coordinator' && !isNativeAntigravityMember(member) && supportsNativeFork(member.engine) && source?.engine === member.engine && source?.sessionId ? 'native' : 'summary';
        member = await board.updateMember(id, { name: member.name, patch: { forkSource: { memberName: args.fork_from, engine: source?.engine || null, sessionId: source?.sessionId || null, summaryFile }, forkMode: mode }, env });
        Object.assign(response, { member, fork_mode: mode, summary_file: summaryFile });
      }
      delete response.nativePrompt;
      return wakeDispatched(id, member, response);
    });
  }
  async function doForceCleanup(id, state, args) {
    guardManage(state, args);
    if (!args.name || args.name === 'coordinator' || !Object.hasOwn(state.members, args.name)) throw new Error('Worker name is required');
    return idempotentAdmin(id, state, args, async () => {
      const member = board.getSwarmState(id, { env }).members[args.name];
      if (member.quarantined && args.force !== true) throw new Error('Quarantined workspace requires force: true');
      cleanupWorkspace({ ...member, repoRoot: state.repoRoot, quarantined: Boolean(member.quarantined), force: args.force === true, env });
      const updated = await board.updateMember(id, { name: args.name, patch: { fenced: false, quarantined: false }, env });
      if (board.getSwarmState(id, { env }).inheritWriteLock?.lockedByMember === args.name) await board.clearInheritWriteLock(id, { env });
      return { ...updated, worktreeCleaned: Boolean(member.managed && member.workspace) };
    });
  }
  async function doJoin(args) {
    if (!args.name || !args.conversation_id) throw new Error('name and conversation_id are required for join');
    const id = resolve(args, { ignoreArgConversation: true });
    const joinState = board.getSwarmState(id, { env });
    const envId = resolveEnvIdentity();
    const envConv = env.ANTIGRAVITY_CONVERSATION_ID || '';
    const boundMember = envConv
      ? Object.values(joinState.members).find(m => m.name !== 'coordinator' && m.conversationId === envConv)
      : null;
    if (args.name === 'coordinator') {
      if (envId.isWorker || boundMember) throw new Error('Recursion guard: workers cannot join as coordinator');
      if (joinState.conversationId && joinState.conversationId !== args.conversation_id) {
        throw new Error('Coordinator conversation is already bound to another conversation');
      }
    } else {
      const existingTarget = Object.hasOwn(joinState.members, args.name) ? joinState.members[args.name] : null;
      if (envId.envIsWorker && existingTarget && !isNativeAntigravityMember(existingTarget)) {
        throw new Error('Recursion guard: external workers cannot run bswarm_join');
      }
      if ((envId.envAgent && envId.envAgent !== 'coordinator' && args.name !== envId.envAgent)
        || (boundMember && boundMember.name !== args.name)) {
        throw new Error('Worker identity mismatch: cannot join as another member');
      }
      if (existingTarget?.conversationId && existingTarget.conversationId !== args.conversation_id && (envId.isWorker || boundMember)) {
        throw new Error('Member conversation is already bound to another conversation');
      }
    }
    return idempotentAdmin(id, joinState, { ...args, action: 'join' }, async () => {
      const member = await board.joinMember(id, { name: args.name, conversationId: args.conversation_id, env });
      const unread = recentSessionMessages(id, { channel: member.activeChannel || 'main', env });
      const unread_messages = [];
      for (const message of unread.reverse()) {
        const row = { seq: message.seq, sender: message.sender, text: String(message.text || '') };
        while (row.text && JSON.stringify([...unread_messages, row]).length > 1500) row.text = row.text.slice(0, -1);
        if (JSON.stringify([...unread_messages, row]).length <= 1500) unread_messages.unshift(row);
      }
      return { ...member, unread_messages };
    });
  }
  async function doAdd(id, state, args, { compact = true } = {}) {
    guardManage(state, { ...args, action: args.action === 'dispatch' ? 'dispatch' : 'add' });
    const context = callerContext(state, args);
    const callerSession = context.sessionId;
    if (state.closed) throw new Error('Swarm is closed');
    if (args.workers !== undefined) {
      if (args.name !== undefined || args.brief !== undefined || args.tasks !== undefined || args.n !== undefined) {
        throw new Error('workers is mutually exclusive with name, brief, tasks, and n');
      }
      if (!Array.isArray(args.workers) || !args.workers.length) throw new Error('workers must be a non-empty array');
    } else if (typeof args.name !== 'string' || !args.name.trim() || typeof args.brief !== 'string' || !args.brief.trim()) {
      throw new Error('name and brief must be non-empty strings');
    }
    if (args.tasks !== undefined) {
      if (!Array.isArray(args.tasks) || args.tasks.length < 1 || args.tasks.length > 500) {
        throw new Error('tasks must be a non-empty string array (1..500)');
      }
      if (args.n !== undefined) throw new Error('Cannot specify both tasks and n');
    }
    if (args.n !== undefined && (!Number.isSafeInteger(args.n) || args.n < 1 || args.n > 500)) {
      throw new Error('n must be an integer between 1 and 500');
    }
    const sharedBrief = typeof args.brief === 'string' ? args.brief.trim() : '';
    const baseName = typeof args.name === 'string' ? args.name.trim() : '';
    const providers = providerSummary({ repoRoot: state.repoRoot, env, includeUnavailable: true });
    const plans = args.workers
      ? args.workers.map(worker => ({ ...worker, name: worker.name.trim(), brief: worker.brief.trim() }))
      : args.tasks
        ? args.tasks.map((slice, index) => {
            const cleanSlice = String(slice ?? '').trim();
            if (!cleanSlice) throw new Error('Invalid or duplicate worker name or empty brief');
            const combined = sharedBrief
              ? `${sharedBrief}\n\nAssigned slice (${index + 1}/${args.tasks.length}): ${cleanSlice}`
              : cleanSlice;
            return { name: `${baseName}-${index + 1}`, brief: combined, callsign: args.callsign };
          })
        : args.n !== undefined
          ? Array.from({ length: args.n }, (_, index) => ({ name: `${baseName}-${index + 1}`, brief: sharedBrief, callsign: args.callsign }))
          : [{ name: baseName, brief: sharedBrief, callsign: args.callsign }];
    if (args.reuse_idle === true && args.workers === undefined && args.tasks === undefined && args.n === undefined) {
      const policy = enforceDivisionPolicy({ department: args.department, roleSlot: args.role_slot, specialty: args.specialty,
        name: baseName, brief: sharedBrief, capability: args.capability, workspace: args.workspace }, { repoRoot: state.repoRoot, env, providers });
      for (const member of board.findIdleMembers(state, { department: args.department, slotId: policy.slotId }).sort((a, b) => Number(b.name === baseName) - Number(a.name === baseName))) {
        if (member.managed && member.workspace) {
          const refresh = await refreshCleanWorktree(member.workspace, { repoRoot: state.repoRoot, baseCommit: member.baseCommit });
          if (refresh.refreshed === false) continue;
        }
        const assigned = await board.dispatchTask(id, { name: member.name, brief: sharedBrief, channel: args.channel,
          sessionId: callerSession, dependsOn: args.depends_on, autoDispatch: args.auto_dispatch !== false,
          parentLead: context.parentLead, grantVersion: args.grant_version, capability: member.capability, baseCommit: member.baseCommit, reason: 'reuse_assign', env });
        if (assigned.crossSession) {
          await clearReusedSession(id, member);
          const workspace = await provisionWorkspaceAsync({ mode: member.capability !== 'readonly' && member.mode === 'inherit' && Object.values(state.members).some(other => other.name !== 'coordinator' && other.name !== member.name && other.mode === 'inherit' && other.capability !== 'readonly' && (other.sessionOwner || state.conversationId) !== callerSession && !['done', 'cancelled'].includes(other.taskState)) ? 'share' : (member.mode || 'inherit'), repoRoot: state.repoRoot, swarmId: id,
            memberName: member.name, leaseVersion: assigned.leaseVersion || member.leaseVersion + 1, env });
          await board.updateMember(id, { name: member.name, patch: workspace, env });
        }
        const result = { ...assigned, member: board.getSwarmState(id, { env }).members[member.name] };
        if (!args.no_spawn) await wakeDispatched(id, result.member, result);
        return compact ? { ...fitCompactAddResponse(id, [{ result, plan: { ...plans[0], name: member.name }, noSpawn: args.no_spawn }]), reused: true } : { ...result, reused: true };
      }
    }
    const seenNames = new Set();
    const specs = [];
    for (const plan of plans) {
      if (!isSafeMemberName(plan.name) || Object.hasOwn(state.members, plan.name) || seenNames.has(plan.name) || !plan.brief.trim()) {
        throw new Error('Invalid or duplicate worker name or empty brief');
      }
      seenNames.add(plan.name);
      const channel = plan.channel || args.channel;
      if (channel && channel !== 'main' && (!Object.hasOwn(state.channels, channel) || state.channels[channel].archived)) throw new Error('Unknown or archived channel');
      const department = plan.department || args.department;
      const reqEngine = plan.engine ?? args.engine;
      const reqVariant = plan.variant ?? args.variant;
      const reqModel = plan.model ?? args.model;
      const reqProfile = plan.profile ?? args.profile;
      const reqEffort = plan.reasoning_effort ?? args.reasoning_effort;
      const reqCapability = plan.capability ?? args.capability;
      const policy = enforceDivisionPolicy({
        department, roleSlot: plan.role_slot ?? args.role_slot, specialty: plan.specialty ?? args.specialty, name: plan.name, brief: plan.brief,
        engine: reqEngine, variant: reqVariant, model: reqModel, profile: reqProfile,
        reasoningEffort: reqEffort, capability: reqCapability, workspace: plan.workspace ?? args.workspace,
      }, { repoRoot: state.repoRoot, env, providers });
      const { visual, ...resolvedSelection } = resolveEngineAndVariant(
        policy.locked
          ? { ...policy.enforced, capability: reqCapability ?? policy.defaults.capability, extraArgs: plan.extra_args ?? args.extra_args }
          : {
              engine: reqEngine || (reqVariant ? undefined : 'antigravity'),
              variant: reqVariant, model: reqModel, profile: reqProfile, reasoningEffort: reqEffort,
              capability: reqCapability ?? policy.defaults.capability, extraArgs: plan.extra_args ?? args.extra_args,
            },
        { repoRoot: state.repoRoot, env },
      );
      const capability = policy.locked ? policy.defaults.capability : (reqCapability || resolvedSelection.capability || policy.defaults.capability || 'workspace');
      let workspaceMode = args.isolatedDispatch ? args.workspace : (policy.defaults.workspace || plan.workspace || args.workspace || 'inherit');
      if (capability !== 'readonly' && workspaceMode === 'inherit' && Object.values(state.members).some(member => member.name !== 'coordinator' && member.mode === 'inherit' && member.capability !== 'readonly' && (member.sessionOwner || state.conversationId) !== callerSession && !['done', 'cancelled'].includes(member.taskState))) workspaceMode = 'share';
      if (capability !== 'readonly' && workspaceMode === 'inherit' && board.isInheritWriteLocked(state)) throw new Error('Inherit write lock is active due to an unverifiable process. Use workspace: "share" or force_cleanup.');
      specs.push({
        plan, department, slotId: policy.slotId, slotLabel: policy.slotLabel,
        selection: { ...resolvedSelection, visual }, capability, workspaceMode, channel,
        noSpawn: plan.no_spawn ?? args.no_spawn,
      });
    }
    const provisioning = await Promise.all(specs.map(async spec => {
      const workspace = await provisionWorkspaceAsync({ mode: spec.workspaceMode, repoRoot: state.repoRoot, swarmId: id, memberName: spec.plan.name, leaseVersion: 1, env });
      return { ...spec, workspace };
    }).map(promise => promise.then(value => ({ ok: true, value }), error => ({ ok: false, error }))));
    const failed = provisioning.find(item => !item.ok);
    if (failed) {
      for (const item of provisioning) if (item.ok) cleanupWorkspace({ ...item.value.workspace, repoRoot: state.repoRoot, env });
      throw failed.error;
    }
    let addedResults;
    try {
      const memberSpecs = provisioning.map(item => {
        const { plan, department, slotId, slotLabel, selection, capability, workspace, channel } = item.value;
        return {
          name: plan.name, callsign: plan.callsign || args.callsign, brief: plan.brief, ...selection, role: 'worker',
          department: department || null, slotId, slotLabel, capability, channel, ...workspace,
          sessionId: callerSession, sessionOwner: callerSession, dependsOn: args.depends_on, autoDispatch: args.auto_dispatch !== false, parentLead: context.parentLead, grantVersion: args.grant_version,
        };
      });
      if (memberSpecs.length > 1 && callerSession === state.conversationId && args.action !== 'dispatch' && !args.depends_on?.length && args.auto_dispatch !== false && !context.parentLead) {
        addedResults = await board.addMembers(id, memberSpecs, { env });
      } else {
        addedResults = [];
        for (const spec of memberSpecs) addedResults.push(await board.addMember(id, { ...spec, env }));
      }
    } catch (error) {
      for (const item of provisioning) {
        try { cleanupWorkspace({ ...item.value.workspace, repoRoot: state.repoRoot, env }); } catch {}
      }
      throw error;
    }
    const entries = provisioning.map((item, idx) => {
      const { plan, capability, workspace, channel, noSpawn } = item.value;
      const result = addedResults[idx];
      if (isNativeAntigravityMember(result.member) && result.member.dispatchStatus === 'dispatched') {
        result.nativePrompt = buildNativeWorkerPrompt({ swarmId: id, ...plan, ...workspace, briefSeq: result.briefPost?.seq || 0, channels: channel ? [channel] : [], capability, recentMessages: recentSessionMessages(id, { channel, env }) });
      }
      if (!isNativeAntigravityMember(result.member) && !noSpawn && result.member.dispatchStatus === 'dispatched') {
        result.wakeup = triggerWorkerWakeup({ swarmId: id, memberName: plan.name, env });
      }
      return { result, plan, noSpawn };
    });
    await maybeTriggerTranslator(id, env).catch(() => {});
    if (compact) return fitCompactAddResponse(id, entries);
    const results = entries.map(entry => entry.result);
    return (args.workers || args.tasks || args.n !== undefined) ? { members: results } : results[0];
  }
  async function doHuddleOpen(id, state, args) {
    guardManage(state, args);
    if (state.closed) throw new Error('Swarm is closed');
    const trust = resolveCallerTrust(state, args);
    const owner = trust.isGuest ? trust.conversationId : (env.ANTIGRAVITY_CONVERSATION_ID || args.conversation_id || state.conversationId);
    const channelName = args.channel || `huddle-${randomUUID().slice(0, 8)}`;
    if (state.channels?.[channelName]) throw new Error('Channel already exists');
    if (!(args.topic || args.brief)?.trim()) throw new Error('Topic is required');
    if (args.max_rounds !== undefined && (args.max_rounds < 1 || args.max_rounds > 20)) throw new Error('max_rounds must be between 1 and 20');
    const count = args.count ?? (args.members?.length || 2);
    if (!Number.isSafeInteger(count) || count < 1 || count > 50) throw new Error('count must be between 1 and 50');
    const names = [...new Set(args.members || [])];
    for (const name of names) {
      const member = state.members[name];
      if (!member || name === 'coordinator' || board.isMemberBusy(member) || Object.values(state.channels || {}).some(ch => ch.kind === 'huddle' && !ch.archived && ch.members?.includes(name))) throw new Error(`Huddle member is not idle: ${name}`);
    }
    for (const member of board.findIdleMembers(state, { department: args.department })) {
      if (names.length >= count) break;
      if (!names.includes(member.name)) names.push(member.name);
    }
    const nativePrompts = [];
    while (names.length < count) {
      const name = `huddle-${randomUUID().slice(0, 8)}`;
      const department = args.department || 'idea';
      const brief = args.topic || args.brief;
      const providers = providerSummary({ repoRoot: state.repoRoot, env, includeUnavailable: true });
      const policy = enforceDivisionPolicy({ department, name, brief, capability: 'readonly', workspace: 'inherit' }, { repoRoot: state.repoRoot, env, providers });
      const selection = resolveEngineAndVariant(policy.locked ? { ...policy.enforced, capability: 'readonly' } : { engine: 'antigravity', capability: 'readonly' }, { repoRoot: state.repoRoot, env });
      await board.addMember(id, { name, brief, ...selection, department, slotId: policy.slotId,
        slotLabel: policy.slotLabel, capability: 'readonly', workspace: undefined,
        mode: 'inherit', managed: false, silentBrief: true, env });
      await board.updateMember(id, { name, patch: { status: 'waiting', taskState: 'done' }, env });
      names.push(name);
    }
    const opened = await board.openHuddle(id, { name: channelName, topic: args.topic || args.brief,
      ownerConversationId: owner, ownerLabel: args.title, memberNames: names, maxRounds: args.max_rounds, env });
    const latest = board.getSwarmState(id, { env });
    const channel = opened.channel?.name || opened.name || channelName;
    for (const name of names) {
      const member = latest.members[name];
      if (isNativeAntigravityMember(member)) nativePrompts.push({ name, nativePrompt: buildNativeWorkerPrompt({ swarmId: id, ...member,
        brief: args.topic || args.brief || member.brief, channels: [channel], capability: member.capability, recentMessages: recentSessionMessages(id, { channel, env }) }) });
      else triggerWorkerWakeup({ swarmId: id, memberName: name, env });
    }
    return { ...opened, ok: true, channel, members: names, nativePrompts };
  }
  async function doHuddleConclude(id, state, args) {
    guardManage(state, args);
    const trust = resolveCallerTrust(state, args);
    if (trust.isGuest && state.channels?.[args.channel]?.ownerConversationId !== trust.conversationId) throw new Error('Guest session may only conclude its own huddle');
    const result = await board.concludeHuddle(id, { name: args.channel, summary: args.summary, env });
    return { ok: true, channel: args.channel, decision: result.decision, released_members: result.released_members || result.releasedMembers || [] };
  }
  function doReopen(id, args) {
    return board.reopenSwarm(id, { conversationId: args.conversation_id || env.ANTIGRAVITY_CONVERSATION_ID, env });
  }
  function resolveForReopen(args) {
    if (args.swarm_id || env.BSWARM_SWARM_ID) return board.resolveSwarmId({ swarmId: args.swarm_id || env.BSWARM_SWARM_ID, env });
    const conv = args.conversation_id || env.ANTIGRAVITY_CONVERSATION_ID;
    const state = board.listSwarms({ env }).find(s => s.conversationId === conv || s.attachedSessions?.[conv]);
    if (!state) throw new Error('No swarm bound to conversation');
    return state.swarmId;
  }
  function guestChannel(state, args, trust) {
    if (!trust.isGuest) return args.channel;
    const owned = Object.values(state.channels || {}).filter(ch => ch.kind === 'huddle' && !ch.archived && ch.ownerConversationId === trust.conversationId);
    const channel = args.channel || (owned.length === 1 ? owned[0].name : null);
    if (!owned.some(ch => ch.name === channel)) throw new Error('Guest sessions may only access their own huddle channel');
    return channel;
  }
  async function doStatus(id, state, args, { compact = true } = {}) {
    const providers = (!compact && args.include_providers === false) ? undefined : providerSummary({ repoRoot: state.repoRoot, env });
    const messages = board.readMessages(id, { all: true, env });
    const postStats = new Map();
    for (const msg of messages) {
      if (!msg || (msg.control && typeof msg.control === 'object')) continue;
      const sender = String(msg.sender ?? msg.agent ?? '');
      if (!sender) continue;
      const stat = postStats.get(sender) || { posts: 0, lastPostSeq: 0, lastPostTime: '', lastPostTs: null };
      stat.posts++;
      stat.lastPostSeq = Number(msg.seq) || stat.lastPostSeq;
      postStats.set(sender, stat);
    }
    const enriched = enrichMembers(state, { head: state.lastSeq || 0, postStats, messages, providers: providers || [], env });
    const workers = enriched.filter(member => member.name !== 'coordinator');
    const counts = {
      active: workers.filter(member => member.status === 'working').length,
      waiting: workers.filter(member => member.status === 'waiting' && member.rawStatus !== 'error').length,
      error: workers.filter(member => member.rawStatus === 'error').length,
    };
    const task_counts = computeTaskSummary(enriched);
    const engine_health = computeEngineHealth(enriched);
    const unhealthyNote = Object.values(engine_health)
      .filter(h => h.status === 'unhealthy' || h.status === 'degraded')
      .map(h => `${h.engine}: ${h.reason}`)
      .join(', ');
    const summary = `${state.title || id}: ${counts.active} active, ${counts.waiting} waiting, ${counts.error} error${unhealthyNote ? ` [engine warning: ${unhealthyNote}]` : ''}`;
    const allJobs = batchStore.listJobs(id, { env });
    const jobs = allJobs.map(j => ({
      job_id: j.job_id, status: j.status, done: j.done, failed: j.failed, total: j.total,
      ...(j.items_per_sec > 0 ? { rate: Math.round(j.items_per_sec * 10) / 10 } : {}),
    }));
    if (compact) {
      const active = jobs.filter(j => !['done','failed','cancelled','canceled'].includes(j.status));
      const orderedJobs = [...active, ...jobs.filter(j => !active.includes(j))].slice(0, 5);
      const compactRows = workers.map(m => ({
        name: m.name,
        ...(m.department ? { dept: m.department } : {}),
        engine: m.engine,
        ...(m.model ? { model: m.model } : m.variant ? { variant: m.variant } : {}),
        status: m.status,
        taskState: m.taskState,
        ...((m.steps || m.stepCount) ? { steps: m.steps || m.stepCount } : {}),
        ...(m.lastPostSeq ? { seq: m.lastPostSeq } : {}),
        ...(m.stopReason && m.stopReason !== 'completed' ? { stop: m.stopReason } : {}),
        ...(m.errorSummary ? { err: String(m.errorSummary).slice(0, 120) } : {}),
      }));
      return fitCompactStatusResponse({
        swarm_id: id,
        title: state.title || '',
        closed: Boolean(state.closed),
        open_board: '[Better Swarm](sidecar://better-agy-swarm/board/)',
        summary,
        counts,
        task_counts,
        ...(orderedJobs.length ? { jobs: orderedJobs, ...(jobs.length > orderedJobs.length ? { jobs_total: jobs.length } : {}) } : {}),
        ...(Object.keys(engine_health).length ? { engine_health } : {}),
      }, compactRows, args.cursor ?? 0, args.limit ?? 25);
    }
    const enrichedByName = new Map(enriched.map(member => [member.name, member]));
    const roster = Object.values(state.members).map(member => {
      const info = enrichedByName.get(member.name);
      return info
        ? { ...member, status: info.status, rawStatus: info.rawStatus, taskState: info.taskState, stopReason: info.stopReason, errorSummary: info.errorSummary }
        : member;
    });
    const divisions = args.include_providers === false ? undefined : divisionSummary({ repoRoot: state.repoRoot, env });
    return {
      swarm_id: id, title: state.title, closed: state.closed, open_board: '[Better Swarm](sidecar://better-agy-swarm/board/)',
      summary, roster, engine_health, task_counts, ...counts, jobs,
      divisionRoster: divisionSummary({ repoRoot: state.repoRoot, env }).map(d => ({ id: d.id, slots: d.slots.map(({ id, label, ready, isDefault }) => ({ id, label, ready, isDefault })) })),
      ...(providers === undefined ? {} : { providers }),
      ...(divisions === undefined ? {} : { divisions }),
    };
  }
  async function doPost(id, state, args) {
    if (typeof args.text !== 'string' || !args.text.trim()) throw new Error('Missing text');
    let trust = resolveCallerTrust(state, args);
    const conversationId = args.conversation_id || env.ANTIGRAVITY_CONVERSATION_ID;
    const target = args.sender && state.members[args.sender];
    if (target && isNativeAntigravityMember(target) && !target.conversationId && conversationId
      && args.sender !== 'coordinator' && !state.sessionLanes?.[conversationId]?.active && !trust.isGuest && !trust.crossSwarm
      && (!trust.lockedMember || trust.lockedMember === args.sender)
      && resolveEnvIdentity().envAgent !== 'coordinator' && conversationId !== state.conversationId) {
      await board.joinMember(id, { name: args.sender, conversationId, env });
      state = board.getSwarmState(id, { env });
      trust = resolveCallerTrust(state, args);
    }
    args = { ...args, channel: guestChannel(state, args, trust) };
    if (trust.isGuest && (args.accept?.length || args.task_updates || args.task_state || args.blocked_on || args.sender && args.sender !== 'coordinator')) throw new Error('Guest sessions cannot mutate tasks or spoof members');
    let effectiveSender = args.sender || 'coordinator';
    const mergedTaskUpdates = args.task_updates ? Object.fromEntries(Object.entries(args.task_updates).map(([name, value]) =>
      [name, value && typeof value === 'object' ? { ...value, ackStale: value.ack_stale === true || value.ackStale === true } : value])) : {};
    if (Array.isArray(args.accept) && args.accept.length) {
      for (const target of args.accept) mergedTaskUpdates[target] = 'done';
    }
    const hasTaskUpdates = Object.keys(mergedTaskUpdates).length > 0;
    if (!trust.isWorker) {
      const callerSession = callerContext(state, args).sessionId;
      for (const name of Object.keys(mergedTaskUpdates)) {
        const owner = state.members[name]?.sessionOwner || state.members[name]?.lastSessionOwner;
        if (owner && owner !== callerSession) throw new Error('403 Cross-session task update forbidden');
      }
    }
    if (trust.isWorker) {
      if (trust.crossSwarm) throw new Error('Recursion guard: workers cannot post to another swarm');
      if (hasTaskUpdates) throw new Error('Workers cannot pass task_updates');
      if (args.task_state === 'cancelled') throw new Error('Workers cannot cancel tasks');
      if (trust.lockedMember) {
        if (args.sender && args.sender !== trust.lockedMember) throw new Error('Worker identity mismatch: cannot spoof another sender');
        effectiveSender = trust.lockedMember;
      } else {
        if (!args.sender || args.sender === 'coordinator') throw new Error('Recursion guard: workers cannot post as coordinator');
        effectiveSender = args.sender;
      }
    } else if (effectiveSender !== 'coordinator') {
      if (state.sessionLanes?.[conversationId]?.active) throw new Error('403 Coordinator lane cannot spoof a worker');
      if (hasTaskUpdates) throw new Error('Only coordinator may pass task_updates');
      if (args.task_state === 'cancelled') throw new Error('Only coordinator may cancel tasks');
    }
    const message = await board.postMessage(id, {
      text: args.text,
      sender: effectiveSender,
      channel: args.channel,
      taskState: args.task_state,
      blockedOn: args.blocked_on,
      taskUpdates: hasTaskUpdates ? mergedTaskUpdates : undefined,
      requestId: args.request_id,
      sessionId: callerContext(state, args).sessionId, ackStale: args.ack_stale === true, grantVersion: args.grant_version,
      callerKey: effectiveSender !== 'coordinator' ? effectiveSender : (args.conversation_id || state.conversationId || 'coordinator'),
      payloadHash: board.canonicalPayloadHash({ text: args.text, sender: effectiveSender, channel: args.channel, taskState: args.task_state, blockedOn: args.blocked_on, taskUpdates: hasTaskUpdates ? mergedTaskUpdates : undefined }),
      env,
    });
    if (message.idempotentReplay === true) return message;
    await dispatchEvents(id, message.dagEvents);
    if (message.taskUpdates) {
      for (const [targetName, spec] of Object.entries(message.taskUpdates)) {
        const nextState = typeof spec === 'string' ? spec : spec?.state;
        if (nextState === 'cancelled') {
          await stopWorkerProcess({ swarmId: id, memberName: targetName, env }).catch(() => {});
        }
      }
    }
    wakeMentionedWorkers(id, [message], env);
    await maybeTriggerTranslator(id, env).catch(() => {});
    return message;
  }
  function doRead(id, state, args, { bounded = true } = {}) {
    const trust = resolveCallerTrust(state, args);
    const channel = guestChannel(state, args, trust);
    const caller = trust.lockedMember || env.BSWARM_AGENT || 'coordinator';
    const sinceSeq = Math.max(0, Number.isSafeInteger(args.since_seq) ? args.since_seq : 0);
    const all = args.all ?? (caller === 'coordinator');
    if (!bounded && args.limit === undefined && args.max_chars === undefined) {
      return { messages: board.readMessages(id, { sinceSeq, all, memberName: caller, env }).filter(m => !channel || m.channel === channel) };
    }
    const full = board.readMessages(id, { sinceSeq, all, memberName: caller, env }).filter(m => !channel || m.channel === channel);
    const limit = Math.max(1, Math.min(100, Number.isSafeInteger(args.limit) ? args.limit : 20));
    const maxChars = Math.max(256, Math.min(40000, Number.isSafeInteger(args.max_chars) ? args.max_chars : 10000));
    const messages = [];
    let chars = 0;
    for (const msg of full) {
      if (messages.length >= limit) break;
      const size = String(msg.text || '').length + 110;
      if (messages.length === 0 && size > maxChars) {
        messages.push({ ...msg, text: String(msg.text || '').slice(0, Math.max(64, maxChars - 140)) + '\u2026', truncated: true });
        chars = maxChars;
        break;
      }
      if (chars + size > maxChars) break;
      messages.push(msg);
      chars += size;
    }
    const hasMore = messages.length < full.length;
    const lastSeq = messages.length ? messages[messages.length - 1].seq : sinceSeq;
    return { messages, ...(hasMore ? { has_more: true, next_since_seq: lastSeq } : {}) };
  }
  async function doWait(id, state, args) {
    const caller = resolveCallerTrust(state, args).lockedMember || env.BSWARM_AGENT || 'coordinator';
    return waitForBoardEvent({
      swarmDir: getSwarmDir(id, env),
      agentName: caller,
      sinceSeq: Math.max(0, Number.isSafeInteger(args.since_seq) ? args.since_seq : 0),
      all: Boolean(args.all),
      timeoutMs: Math.max(1000, Math.min(90000, args.timeout_ms ?? 30000)),
    });
  }
  async function doManage(id, state, args) {
    guardManage(state, args);
    const context = callerContext(state, args);
    const callerSession = context.sessionId;
    const targetName = args.name || state.tasks?.[args.task_id]?.assignee;
    if (['task', 'kill', 'retry', 'switch', 'lead_grant', 'lead_revoke'].includes(args.action)) {
      const targets = [...(args.names || []), ...(targetName ? [targetName] : []), ...Object.keys(args.tasks && !Array.isArray(args.tasks) ? args.tasks : {})];
      for (const name of targets) {
        const owner = state.members[name]?.sessionOwner || state.members[name]?.lastSessionOwner;
        if (owner && owner !== callerSession) throw new Error('403 Cross-session mutation forbidden');
      }
    }
    if (args.action === 'confirm_dispatch') {
      const result = await board.confirmDispatch(id, { name: args.name, taskId: args.task_id, leaseVersion: args.lease_version,
        actor: context.actor, actorSessionId: context.actor === 'coordinator' ? callerSession : null,
        grantVersion: args.grant_version, requestId: args.request_id, callerKey: context.parentLead || callerSession, env });
      if (result.idempotentReplay) return result;
      return wakeDispatched(id, board.getSwarmState(id, { env }).members[result.name], result);
    }
    if (args.action === 'lead_grant') return board.grantLead(id, { memberName: args.name, channel: args.channel,
      sessionId: callerSession, maxSubworkers: args.max_subworkers ?? 4, requestId: args.request_id, callerKey: callerSession, env });
    if (args.action === 'lead_revoke') {
      const result = await board.revokeLead(id, { memberName: args.name, sessionId: callerSession,
        requestId: args.request_id, callerKey: callerSession, env });
      const stopped = [];
      for (const name of result.subworkers || []) stopped.push({ name, ...(await stopWorkerProcess({ swarmId: id, memberName: name, env })), worktreePreserved: true });
      return { ...result, stopped };
    }
    if (args.action === 'close_project') {
      if (runner.closeSessionLaneAndCleanup) return runner.closeSessionLaneAndCleanup(id, { closeProject: true, env });
      await board.closeSessionLane(id, { closeProject: true, env });
      return closeSwarmAndCleanup(id, { env });
    }
    if (args.action === 'dispatch') return doDispatch(id, state, args);
    if (args.action === 'force_cleanup') return doForceCleanup(id, state, args);
    if (args.action === 'export') return exportArchive(id, env);
    if (args.action === 'providers') return { providers: providerSummary({ repoRoot: state.repoRoot, env, includeUnavailable: true }) };
    if (args.action === 'divisions') return { divisions: divisionSummary({ repoRoot: state.repoRoot, env }) };
    if (args.action === 'plan') {
      const flatGoal = (args.goal_title !== undefined || args.goal_line !== undefined)
        ? { ...(args.goal_title !== undefined ? { title: args.goal_title } : {}), ...(args.goal_line !== undefined ? { line: args.goal_line } : {}) }
        : undefined;
      const plan = args.plan ?? ((args.goal !== undefined || flatGoal !== undefined || args.tasks !== undefined || args.threads !== undefined)
        ? {
            ...(args.goal !== undefined ? { goal: args.goal } : flatGoal !== undefined ? { goal: flatGoal } : {}),
            ...(args.tasks !== undefined ? { tasks: args.tasks } : {}),
            ...(args.threads !== undefined ? { threads: args.threads } : {}),
          }
        : null);
      if (!plan || typeof plan !== 'object' || Array.isArray(plan)) throw new Error('Plan object or goal_title/goal_line is required');
      return board.writePlan(id, { plan, env });
    }
    if (args.action === 'close') {
      if (Object.keys(state.sessionLanes || {}).length) {
        if (runner.closeSessionLaneAndCleanup) return runner.closeSessionLaneAndCleanup(id, { sessionId: callerSession, closeProject: false, env });
        const result = await board.closeSessionLane(id, { sessionId: callerSession, closeProject: false, env });
        for (const member of result.laneMembers || []) await stopWorkerProcess({ swarmId: id, memberName: member.name, env });
        if (result.closedProject) await closeSwarmAndCleanup(id, { env });
        return result;
      }
      return closeSwarmAndCleanup(id, { env });
    }
    if (args.action === 'task') {
      const res = await board.updateTaskState(id, {
        name: args.name, names: args.names, tasks: args.tasks, taskState: args.task_state,
        note: args.note, blockedOn: args.blocked_on, actor: context.actor, callerSessionId: callerSession,
        taskId: args.task_id, taskVersion: args.task_version, leaseVersion: args.lease_version,
        ackStale: args.ack_stale === true, grantVersion: args.grant_version, env,
      });
      await dispatchEvents(id, res.dagEvents);
      for (const cancelledName of res.cancelledNames) {
        await stopWorkerProcess({ swarmId: id, memberName: cancelledName, env }).catch(() => {});
        res.updated[cancelledName] = board.getSwarmState(id, { env }).members[cancelledName];
      }
      return {
        updated: res.updated,
        ...(args.name && res.updated[args.name] ? { member: res.updated[args.name] } : {}),
      };
    }
    const channelActions = { channel_create: board.createChannel, channel_join: board.subscribeChannel, channel_leave: board.unsubscribeChannel, channel_archive: board.archiveChannel };
    if (Object.hasOwn(channelActions, args.action)) return channelActions[args.action](id, { name: args.channel, memberName: args.name || 'coordinator', sessionId: callerSession, callerSessionId: callerSession, env });
    if (args.action === 'diff') {
      const name = args.name || env.BSWARM_AGENT || 'coordinator';
      if (!Object.hasOwn(state.members, name)) throw new Error('Unknown member');
      const member = state.members[name];
      return getWorkspaceDiff(member.workspace || state.repoRoot, { baseRef: args.base_ref || member.baseCommit || 'HEAD' });
    }
    if (!Object.hasOwn(state.members, args.name) || args.name === 'coordinator') throw new Error('Unknown worker');
    const member = state.members[args.name];
    if (args.action === 'retry') {
      await board.bumpTaskAttempt(id, { name: args.name, actor: context.actor, grantVersion: args.grant_version, callerSessionId: callerSession, env });
      const isListener = member.role === 'listener';
      await board.updateMember(id, {
        name: args.name,
        patch: {
          status: 'waiting', error: null, stopReason: null, errorSummary: null, activeTurnId: null, infraFailStreak: 0, infraFailTimestamps: [],
          ...(!isListener ? { taskState: 'active', blockedOn: null, taskNote: null } : {}),
        },
        eventReason: 'retry', eventActor: 'coordinator', env,
      });
      if (!isListener) {
        await board.postMessage(id, { sender: 'coordinator', text: `@${args.name} Retry your assigned task. ${member.brief || ''}`, sessionId: callerSession, skipAutoReopen: true, env });
      }
      return triggerWorkerWakeup({ swarmId: id, memberName: args.name, env });
    }
    const hasModelSwitch = args.engine !== undefined || args.variant !== undefined || args.model !== undefined
      || args.profile !== undefined || args.reasoning_effort !== undefined || args.role_slot !== undefined || args.specialty !== undefined;
    const effectiveCap = args.capability ?? member.capability;
    const switchPolicy = member.department && (hasModelSwitch || args.capability !== undefined)
      ? enforceDivisionPolicy({
          department: member.department, roleSlot: args.role_slot, specialty: args.specialty, name: member.name, brief: member.brief,
          engine: args.engine, variant: args.variant, model: args.model, profile: args.profile,
          reasoningEffort: args.reasoning_effort, capability: effectiveCap,
        }, { repoRoot: state.repoRoot, env })
      : null;
    const sameEngine = args.engine === undefined || args.engine === member.engine;
    const sameVariant = args.variant === undefined || args.variant === member.variant;
    const selection = hasModelSwitch
      ? resolveEngineAndVariant(
          switchPolicy?.locked
            ? { ...switchPolicy.enforced, capability: switchPolicy.defaults.capability }
            : {
                engine: args.engine || (args.variant && args.engine === undefined ? undefined : member.engine),
                variant: args.variant || (sameEngine ? member.variant : undefined),
                model: args.model !== undefined ? args.model : (sameEngine && sameVariant ? member.model : undefined),
                profile: args.profile !== undefined ? args.profile : (sameEngine && sameVariant ? member.profile : undefined),
                reasoningEffort: args.reasoning_effort !== undefined ? args.reasoning_effort : (sameEngine && sameVariant ? member.reasoningEffort : undefined),
                capability: effectiveCap,
              },
          { repoRoot: state.repoRoot, env },
        )
      : null;
    const stop = await stopWorkerProcess({ swarmId: id, memberName: args.name, env });
    if (args.action === 'kill') {
      if (stop?.stopped === false) return { ...board.getSwarmState(id, { env }).members[args.name], stopped: false, liveness: stop.liveness || 'unverifiable', fenced: true, worktreePreserved: true, reason: 'unverifiable_process' };
      const killed = await board.killMember(id, { name: args.name, actor: context.actor, callerSessionId: callerSession, env });
      if (killed.managed && killed.workspace) {
        let clean = false;
        if (!killed.quarantined) {
          try { clean = isWorkspaceCleanForClose(killed.workspace, { repoRoot: state.repoRoot, baseCommit: killed.baseCommit }); } catch {}
        }
        if (!clean) return { ...killed, stopped: true, worktreePreserved: true, reason: killed.quarantined ? 'quarantined' : 'dirty_or_unmerged' };
        cleanupWorkspace({ ...killed, repoRoot: state.repoRoot, env });
        return { ...killed, stopped: true, worktreeCleaned: true };
      }
      return { ...killed, stopped: true };
    }
    await board.bumpTaskVersionOnSwitch(id, { name: args.name, env });
    const patch = { status: 'waiting', error: null, stopReason: null, errorSummary: null, activeTurnId: null, infraFailStreak: 0, infraFailTimestamps: [] };
    if (selection) { const { visual, ...fields } = selection; Object.assign(patch, fields); }
    if (args.model !== undefined && !switchPolicy?.locked) patch.model = args.model || null;
    if (switchPolicy?.locked) {
      patch.capability = switchPolicy.defaults.capability;
      if (hasModelSwitch) { patch.slotId = switchPolicy.slotId; patch.slotLabel = switchPolicy.slotLabel; }
    } else if (args.capability !== undefined) {
      patch.capability = args.capability;
    }
    if (args.reset_session || (selection && selection.engine !== member.engine)) patch.sessionId = null;
    if (['failed', 'cancelled'].includes(member.taskState)) {
      patch.taskState = 'queued'; patch.blockedOn = null; patch.taskNote = null;
    }
    return board.updateMember(id, { name: args.name, patch, eventReason: 'switch', eventActor: 'coordinator', env });
  }
  async function doBatch(id, state, args) {
    const trust = resolveCallerTrust(state, args);
    if (trust.isWorker && trust.crossSwarm) throw new Error('Recursion guard: workers cannot access batch jobs in another swarm');
    if (state.closed && !['status', 'results', 'reduce', 'cancel'].includes(args.action)) throw new Error('Swarm is closed');
    const workerAllowed = new Set(['claim', 'submit', 'status', 'results']);
    if (trust.isWorker && !workerAllowed.has(args.action)) {
      throw new Error('Recursion guard: workers may only claim, submit, or inspect batch jobs');
    }
    if (args.action === 'create') {
      const jobId = args.job_id || `job-${randomUUID().slice(0, 8)}`;
      return batchStore.createJob(id, {
        jobId, title: args.title, prompt: args.prompt, itemsFile: args.items_file, items: args.items,
        outFile: args.out_file, mode: args.mode || 'cli', engine: args.engine || 'antigravity',
        model: args.model || null, reasoningEffort: args.reasoning_effort || null,
        concurrency: args.concurrency ?? (args.mode === 'http' ? 32 : args.mode === 'native' ? 20 : 8),
        batchSize: args.batch_size ?? 5, maxRetries: args.max_retries ?? 2,
        apiEndpoint: args.api_endpoint || null, apiKeyEnv: args.api_key_env || null, env,
      });
    }
    if (args.action === 'status' && !args.job_id) {
      return { swarm_id: id, jobs: batchStore.listJobs(id, { env }) };
    }
    if (!args.job_id) throw new Error('job_id is required');
    if (args.action === 'status') return batchStore.getJobStatus(id, args.job_id, { env });
    if (args.action === 'run') {
      const job = batchStore.getJob(id, args.job_id, { env });
      if (job.mode === 'native') return runBatchJob({ swarmId: id, jobId: args.job_id, env });
      return spawnBatchScheduler({ swarmId: id, jobId: args.job_id, env, detached: true });
    }
    if (args.action === 'claim') {
      const worker = trust.lockedMember || args.worker || env.BSWARM_AGENT || 'worker';
      return batchStore.claimShard(id, args.job_id, { worker, shardId: args.shard_id || null, env });
    }
    if (args.action === 'submit') {
      if (!args.shard_id) throw new Error('shard_id is required');
      if (trust.isWorker && args.results_file && !isPathInside(path.join(getSwarmDir(id, env), 'jobs', assertSafeId(args.job_id)), path.resolve(args.results_file))) {
        throw new Error('results_file must be inside the job directory');
      }
      const worker = trust.lockedMember || args.worker || env.BSWARM_AGENT || 'worker';
      return batchStore.submitShardResults(id, args.job_id, {
        shardId: args.shard_id, resultsFile: args.results_file || null, resultsJson: args.results_json || null, worker, env, restrictResultsFile: trust.isWorker,
      });
    }
    if (args.action === 'results') {
      const status = args.status === 'ok' ? 'done' : (args.status || 'all');
      return batchStore.readJobResults(id, args.job_id, { offset: args.offset ?? 0, limit: args.limit ?? 20, status, env });
    }
    if (args.action === 'retry') return batchStore.retryFailedItems(id, args.job_id, { batchSize: args.batch_size ?? 1, env });
    if (args.action === 'cancel') return stopBatchScheduler({ swarmId: id, jobId: args.job_id, env });
    if (args.action === 'reduce') return batchStore.reduceJob(id, args.job_id, { outFile: args.out_file || null, env });
    throw new Error(`Unknown batch action: ${args.action}`);
  }
  async function call(name, args) {
    // Public v0.5 tools (compact bounded responses).
    if (name === 'bswarm') {
      if (args.action === 'init') return doInit(args, { compact: true });
      const id = args.action === 'reopen' ? resolveForReopen(args) : resolve(args);
      const state = board.getSwarmState(id, { env });
      if (args.action === 'huddle_open') return doHuddleOpen(id, state, args);
      if (args.action === 'huddle_conclude') return doHuddleConclude(id, state, args);
      if (args.action === 'reopen') { guardManage(state, args); return doReopen(id, args); }
      if (args.action === 'add') return doAdd(id, state, args, { compact: true });
      if (args.action === 'status') return doStatus(id, state, args, { compact: true });
      return doManage(id, state, args);
    }
    if (name === 'bswarm_board') {
      if (args.action === 'join') return doJoin(args);
      const id = resolve(args);
      const state = board.getSwarmState(id, { env });
      if (args.action === 'post') return doPost(id, state, args);
      if (args.action === 'read') return doRead(id, state, args, { bounded: true });
      if (args.action === 'wait') return doWait(id, state, args);
      throw new Error(`Unknown board action: ${args.action}`);
    }
    if (name === 'bswarm_batch') {
      const id = resolve(args);
      const state = board.getSwarmState(id, { env });
      return doBatch(id, state, args);
    }
    if (name === 'bswarm_admin') {
      if (['providers', 'divisions'].includes(args.action)) {
        let repoRoot;
        try { const id = resolve(args); repoRoot = board.getSwarmState(id, { env }).repoRoot; } catch {}
        return args.action === 'providers'
          ? { providers: providerSummary({ repoRoot, env, includeUnavailable: true }) }
          : { divisions: divisionSummary({ repoRoot, env }) };
      }
      const id = resolve(args);
      const state = board.getSwarmState(id, { env });
      return doManage(id, state, args);
    }
    // Legacy v0.4 compatibility aliases (not listed in tools/list).
    if (name === 'bswarm_init') return doInit(args, { compact: false });
    if (name === 'bswarm_join') return doJoin(args);
    const id = resolve(args);
    const state = board.getSwarmState(id, { env });
    if (name === 'bswarm_add') return doAdd(id, state, args, { compact: false });
    if (name === 'bswarm_post') return doPost(id, state, args);
    if (name === 'bswarm_read') return doRead(id, state, args, { bounded: false });
    if (name === 'bswarm_wait') return doWait(id, state, args);
    if (name === 'bswarm_status') return doStatus(id, state, args, { compact: false });
    if (name === 'bswarm_manage') return doManage(id, state, args);
    throw new Error(`Unknown tool: ${name}`);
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
        case 'initialize': result = { protocolVersion: params.protocolVersion || '2025-03-26', serverInfo: { name: 'better-agy-swarm', version: '0.7.0' }, capabilities: { tools: {} } }; break;
        case 'ping': result = {}; break;
        case 'tools/list': result = { tools: publicTools }; break;
        case 'tools/call': {
          const definition = tools.find(item => item.name === params.name) || legacyTools.get(params.name);
          if (!definition) return error(-32602, 'Unknown tool');
          try {
            const cleanArgs = stripHostMeta(params.arguments ?? {});
            validate(definition.inputSchema, cleanArgs);
            const structuredContent = await call(params.name, cleanArgs);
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
  const handler = createMcpHandler({ env: { ...process.env, BSWARM_HOST_DAEMON: '1' } });
  const input = createInterface({ input: createReadStream(null, { fd: 0, autoClose: false }), crlfDelay: Infinity });
  input.on('line', async line => {
    if (!line.trim()) return;
    let response;
    try { response = await handler(JSON.parse(line)); }
    catch { response = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }; }
    if (response) writeSync(1, `${JSON.stringify(response)}\n`);
  });
}
