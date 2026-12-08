import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, realpathSync, readFileSync, truncateSync, appendFileSync } from 'node:fs';
import path from 'node:path';
import { getSwarmDir, getSwarmsRoot, getConvIndexPath, assertSafeId, isSafeMemberName } from '../l0-foundation/paths.mjs';
import { writeJsonAtomic, appendJsonl, readJsonSafe, readJsonl, withDirLock } from '../l0-foundation/fs-atomic.mjs';
import { resolveRecipients, isDone, extractRefs, isMessageVisibleTo } from '../l0-foundation/board-routing.mjs';

function statePath(id, env) { return path.join(getSwarmDir(id, env), 'members.json'); }
function boardPath(id, env) { return path.join(getSwarmDir(id, env), 'board.jsonl'); }
export function getSwarmState(swarmId, { env = process.env } = {}) {
  const state = readJsonSafe(statePath(swarmId, env));
  if (!state) throw new Error(`Unknown or corrupt swarm: ${swarmId}`);
  return state;
}
function save(state, env) {
  state.updatedAt = new Date().toISOString();
  writeJsonAtomic(statePath(state.swarmId, env), state);
}
function mutate(id, options, fn, { allowClosed = false } = {}) {
  const env = options.env || process.env;
  return withDirLock(path.join(getSwarmDir(id, env), '.lock'), () => {
    const state = getSwarmState(id, { env });
    if (state.closed && !allowClosed) throw new Error('Swarm is closed');
    const result = fn(state, env);
    save(state, env);
    return result ?? state;
  });
}
function memberOf(state, name) {
  const member = state.members[name];
  if (!Object.hasOwn(state.members, name)) throw new Error(`Unknown member: ${name}`);
  return member;
}
function channelOf(state, name) {
  const channel = state.channels[name];
  if (!Object.hasOwn(state.channels, name) || channel.archived) throw new Error(`Unknown or archived channel: ${name}`);
  return channel;
}
function appendPost(state, { sender = 'coordinator', text }, env) {
  const member = memberOf(state, sender);
  if (member.status === 'killed') throw new Error('Member is killed');
  if (typeof text !== 'string' || !text.trim()) throw new Error('Message text is required');
  const file = boardPath(state.swarmId, env);
  const messages = readJsonl(file);
  // Repair a crash-truncated final record before appending a new complete record.
  let raw = '';
  try { raw = readFileSync(file, 'utf8'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  if (raw.trim()) {
    const end = raw.trimEnd().length;
    const lastLineStart = raw.lastIndexOf('\n', end - 1) + 1;
    try {
      JSON.parse(raw.slice(lastLineStart, end));
      if (!raw.endsWith('\n')) appendFileSync(file, '\n');
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      truncateSync(file, Buffer.byteLength(raw.slice(0, lastLineStart)));
    }
  }
  const seq = messages.reduce((maximum, message) => Math.max(maximum, message.seq), state.lastSeq || 0) + 1;
  const message = { seq, timestamp: new Date().toISOString(), sender, text,
    ...resolveRecipients(text, state.members, state.channels, sender), done: isDone(text), refs: extractRefs(text) };
  appendJsonl(file, message);
  state.lastSeq = seq;
  member.lastPostSeq = seq;
  if (member.engine === 'antigravity' || !member.pid) member.status = message.done ? 'waiting' : 'working';
  return message;
}
export async function createSwarm({ swarmId = randomUUID(), title = '', repoRoot = process.cwd(), conversationId, env = process.env } = {}) {
  assertSafeId(swarmId);
  const root = realpathSync(repoRoot);
  const indexPath = getConvIndexPath(env);
  return withDirLock(`${indexPath}.lock`, () => withDirLock(path.join(getSwarmDir(swarmId, env), '.lock'), () => {
    if (readJsonSafe(statePath(swarmId, env))) throw new Error(`Swarm already exists: ${swarmId}`);
    const index = readJsonSafe(indexPath, {});
    if (conversationId && Object.hasOwn(index, conversationId)) throw new Error('Conversation already bound');
    const timestamp = new Date().toISOString();
    const state = { swarmId, title, repoRoot: root, conversationId: conversationId || null,
      createdAt: timestamp, updatedAt: timestamp, lastSeq: 0, closed: false, channels: {},
      members: { coordinator: { name: 'coordinator', engine: 'antigravity', status: 'working', conversationId: conversationId || null, joinedAt: timestamp } } };
    mkdirSync(getSwarmDir(swarmId, env), { recursive: true });
    appendFileSync(boardPath(swarmId, env), '', { mode: 0o600 });
    save(state, env);
    if (conversationId) { Object.defineProperty(index, conversationId, { value: swarmId, enumerable: true, configurable: true, writable: true }); writeJsonAtomic(indexPath, index); }
    return state;
  }));
}
export function resolveSwarmId({ swarmId, conversationId, env = process.env } = {}) {
  const explicit = swarmId || env.BSWARM_SWARM_ID;
  if (explicit) return assertSafeId(explicit);
  const conversation = conversationId || env.ANTIGRAVITY_CONVERSATION_ID;
  const index = readJsonSafe(getConvIndexPath(env), {});
  if (conversation && Object.hasOwn(index, conversation)) return assertSafeId(index[conversation]);
  throw new Error('No active swarm. Supply --swarm or initialize a conversation.');
}
export function setTitle(id, { title, ...options } = {}) {
  if (typeof title !== 'string') throw new Error('Title is required');
  return mutate(id, options, state => { state.title = title; });
}
export function addMember(id, options = {}) {
  const { name, engine = 'antigravity', brief, model, variant = null, variantAccent = null, profile = null, reasoningEffort = null, workspace, mode = 'inherit', branch = null, managed = false, channel, extraArgs = [], baseCommit = null } = options;
  if (!Array.isArray(extraArgs) || extraArgs.some(arg => typeof arg !== 'string')) throw new Error('extraArgs must be a string array');
  if (!isSafeMemberName(name)) throw new Error(`Unsafe or reserved member name: ${name}`);
  if (typeof brief !== 'string' || !brief.trim()) throw new Error('Public brief is required');
  return mutate(id, options, (state, env) => {
    if (Object.hasOwn(state.members, name)) throw new Error(`Member already exists: ${name}`);
    if (channel) channelOf(state, channel);
    const member = { name, engine, variant, variantAccent, profile, reasoningEffort, brief, model: model || null, workspace: workspace || state.repoRoot,
      mode, branch, managed, baseCommit, extraArgs: [...extraArgs], sessionId: null, lastReadSeq: 0,
      lastStepCount: 0, lastActivity: null, lastUsage: null, pid: null, turnCount: 0, error: null, status: 'working', conversationId: null, joinedAt: new Date().toISOString() };
    state.members[name] = member;
    if (channel) state.channels[channel].members.push(name);
    const briefPost = appendPost(state, { sender: 'coordinator', text: `@${name} ${brief}` }, env);
    return { swarmId: id, member, briefPost };
  });
}
export async function joinMember(id, options = {}) {
  const { name, conversationId, env = process.env } = options;
  if (!conversationId || typeof conversationId !== 'string') throw new Error('Conversation ID is required');
  const indexPath = getConvIndexPath(env);
  return withDirLock(`${indexPath}.lock`, () => mutate(id, options, state => {
    const member = memberOf(state, name);
    if (member.status === 'killed') throw new Error('Member is killed');
    const index = readJsonSafe(indexPath, {});
    if (Object.hasOwn(index, conversationId) && index[conversationId] !== id) throw new Error('Conversation already bound');
    if (Object.values(state.members).some(other => other.name !== name && other.conversationId === conversationId)) throw new Error('Conversation already bound to a member');
    if (member.conversationId && member.conversationId !== conversationId) delete index[member.conversationId];
    member.conversationId = conversationId;
    Object.defineProperty(index, conversationId, { value: id, enumerable: true, configurable: true, writable: true });
    writeJsonAtomic(indexPath, index);
    return member;
  }));
}
export function updateMember(id, options = {}) {
  const { name, patch = {} } = options;
  const allowed = new Set(['status', 'engine', 'variant', 'variantAccent', 'profile', 'reasoningEffort', 'model', 'extraArgs', 'sessionId', 'lastReadSeq', 'lastStepCount', 'lastActivity', 'lastUsage', 'pid', 'turnCount', 'error']);
  for (const key of Object.keys(patch)) if (!allowed.has(key)) throw new Error(`Unsupported member field: ${key}`);
  if (patch.extraArgs !== undefined && (!Array.isArray(patch.extraArgs) || patch.extraArgs.some(arg => typeof arg !== 'string'))) throw new Error('extraArgs must be a string array');
  if (patch.status && !['working', 'waiting', 'killed', 'error'].includes(patch.status)) throw new Error('Invalid member status');
  return mutate(id, options, state => {
    const member = memberOf(state, name);
    if (member.status === 'killed') throw new Error('Member is killed');
    Object.assign(member, patch);
    return member;
  });
}
export function postMessage(id, options = {}) { return mutate(id, options, (state, env) => appendPost(state, options, env)); }
export function readMessages(id, { sinceSeq = 0, memberName, all = false, env = process.env } = {}) {
  const state = getSwarmState(id, { env });
  return readJsonl(boardPath(id, env)).filter(msg => msg.seq > sinceSeq
    && (all || !memberName || isMessageVisibleTo(msg, memberName, state.members, state.channels)));
}
export function createChannel(id, options = {}) {
  assertSafeId(options.name);
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(options.name)) throw new Error('Invalid channel name');
  return mutate(id, options, state => {
    if (Object.hasOwn(state.channels, options.name)) throw new Error('Channel already exists');
    const channel = { name: options.name, members: [], archived: false };
    state.channels[options.name] = channel;
    return channel;
  });
}
export function subscribeChannel(id, options = {}) {
  return mutate(id, options, state => {
    const member = memberOf(state, options.memberName);
    if (member.status === 'killed') throw new Error('Member is killed');
    const channel = channelOf(state, options.name);
    channel.members = [...new Set([...channel.members, options.memberName])];
    return channel;
  });
}
export function unsubscribeChannel(id, options = {}) {
  return mutate(id, options, state => {
    memberOf(state, options.memberName);
    const channel = channelOf(state, options.name);
    channel.members = channel.members.filter(name => name !== options.memberName);
    return channel;
  });
}
export function archiveChannel(id, options = {}) {
  return mutate(id, options, state => { channelOf(state, options.name).archived = true; });
}
export function killMember(id, options = {}) {
  if (options.name === 'coordinator') throw new Error('Cannot kill coordinator');
  return mutate(id, options, state => {
    const member = memberOf(state, options.name);
    member.status = 'killed';
    return member;
  }, { allowClosed: true });
}
export function closeSwarm(id, options = {}) {
  return mutate(id, options, state => { state.closed = true; }, { allowClosed: true });
}
export function listSwarms({ env = process.env } = {}) {
  let entries;
  try { entries = readdirSync(getSwarmsRoot(env), { withFileTypes: true }); }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
  return entries.filter(entry => entry.isDirectory()).flatMap(entry => {
    const state = readJsonSafe(statePath(entry.name, env));
    return state ? [state] : [];
  });
}
