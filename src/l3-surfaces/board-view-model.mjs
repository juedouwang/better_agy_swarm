import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import * as board from '../l1-board/board.mjs';
import { getWorkspaceDiff, getWorkspaceChangeCount } from '../l1-board/worktree.mjs';
import { getSwarmDir } from '../l0-foundation/paths.mjs';
import { readJsonl } from '../l0-foundation/fs-atomic.mjs';
import { providerSummary, resolveAdapter } from '../l2-providers/registry.mjs';
import { readWorkerLog, readWorkerSummary } from '../l2-providers/runner.mjs';

const changeCounts = new Map();
function changedFileCount(member) {
  const key = JSON.stringify([member.workspace, member.baseCommit]);
  const cached = changeCounts.get(key);
  if (cached && Date.now() - cached.time < 5000) return cached.count;
  let count = null;
  try { count = getWorkspaceChangeCount(member.workspace, { baseRef: member.baseCommit || 'HEAD' }); } catch {}
  changeCounts.set(key, { count, time: Date.now() });
  if (changeCounts.size > 256) changeCounts.delete(changeCounts.keys().next().value);
  return count;
}

export function activeSwarmId(swarmId, env) {
  if (swarmId) return board.resolveSwarmId({ swarmId, env });
  if (env.BSWARM_SWARM_ID || env.ANTIGRAVITY_CONVERSATION_ID) {
    try { return board.resolveSwarmId({ env }); } catch (error) {
      if (env.BSWARM_SWARM_ID || !error.message.startsWith('No active swarm')) throw error;
    }
  }
  return board.listSwarms({ env }).filter(swarm => !swarm.closed)
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]?.swarmId || null;
}

function summarizeWorkerStep(step) {
  if (!step || typeof step !== 'object') return '';
  if (step.type === 'command_execution') {
    const cmd = step.command || step.cmd || '';
    return cmd ? `Run ${String(cmd).slice(0, 64)}` : 'Running command';
  }
  if (step.type === 'file_change') {
    const file = step.file || step.path || '';
    return file ? `Edit ${path.basename(String(file))}` : 'Editing file';
  }
  if (step.type === 'mcp_tool_call') {
    return step.tool ? `MCP ${step.tool}` : 'MCP tool call';
  }
  if (step.type === 'tool_use') {
    const p = step.input?.file_path || step.input?.path || '';
    return p ? `${step.name || 'Tool'} ${path.basename(String(p))}` : (step.name || 'Running tool');
  }
  if (step.type === 'reasoning') return 'Reasoning';
  if (step.type === 'agent_message' || step.type === 'text') return 'Drafting reply';
  return step.name || step.type || '';
}

export function snapshot({ swarm_id, since_seq = 0, etag } = {}, env = process.env) {
  const swarms = board.listSwarms({ env }).sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  const activeSwarmIdValue = activeSwarmId(swarm_id, env);
  const swarm = swarms.find(state => state.swarmId === activeSwarmIdValue) || null;
  const messages = swarm ? board.readMessages(swarm.swarmId, { all: true, env }) : [];
  const providers = providerSummary({ repoRoot: swarm?.repoRoot, env });

  const postStats = new Map();
  const edges = new Map();
  for (const message of messages) {
    const stat = postStats.get(message.sender) || { posts: 0, lastPostSeq: 0, lastPostTime: null };
    stat.posts++;
    stat.lastPostSeq = message.seq;
    stat.lastPostTime = message.timestamp;
    postStats.set(message.sender, stat);
    for (const to of message.recipients || []) {
      const key = JSON.stringify([message.sender, to]);
      const edge = edges.get(key) || { from: message.sender, to, count: 0, direct: 0, viaAll: 0, seqs: [] };
      edge.count++;
      if (/@all\b/i.test(message.text || '')) edge.viaAll++;
      else edge.direct++;
      edge.seqs.push(message.seq);
      edges.set(key, edge);
    }
  }

  let enrichedSwarm = swarm;
  if (swarm) {
    const head = swarm.lastSeq || 0;
    const enrichedMembers = {};
    for (const [name, m] of Object.entries(swarm.members || {})) {
      const stats = postStats.get(name) || { posts: 0, lastPostSeq: 0, lastPostTime: null };
      const summary = name !== 'coordinator' && m.engine !== 'antigravity' ? readWorkerSummary(swarm.swarmId, name, { env }) : null;
      const steps = Array.isArray(summary?.steps) ? summary.steps : [];
      const latestStep = steps.length ? steps[steps.length - 1] : null;
      const activity = m.status === 'working' ? (summarizeWorkerStep(latestStep) || (m.engine !== 'antigravity' ? 'Running turn…' : 'Active')) : '';
      const lastRead = m.lastReadSeq || 0;
      const unread = Math.max(0, head - lastRead);
      const provider = providers.find(provider => provider.id === m.engine);
      const variant = provider?.variants.find(variant => variant.id === m.variant);
      enrichedMembers[name] = {
        ...m,
        variant: m.variant || provider?.variants[0]?.id || null,
        visual: { ...provider?.visual, accent: m.variantAccent || variant?.accent },
        changedFileCount: name === 'coordinator' || m.status === 'killed' ? null : changedFileCount(m),
        posts: stats.posts,
        lastPostSeq: stats.lastPostSeq,
        lastPostTime: stats.lastPostTime,
        unread,
        activity,
        usage: summary?.usage || m.lastUsage || null,
        stepCount: steps.length || m.lastStepCount || 0,
      };
    }
    enrichedSwarm = { ...swarm, members: enrichedMembers };
  }

  const result = {
    swarms,
    activeSwarmId: activeSwarmIdValue,
    swarm: enrichedSwarm,
    messages,
    graph: { nodes: Object.values(enrichedSwarm?.members || {}), edges: [...edges.values()] },
    providers,
  };
  result.etag = createHash('sha256').update(JSON.stringify(result)).digest('hex');
  result.messages = messages.filter(message => message.seq > since_seq);
  if (etag === result.etag) result.unchanged = true;
  return result;
}

function optionalRead(fn) {
  try { return fn(); } catch (error) {
    if (['ENOENT', 'EACCES', 'EPERM'].includes(error.code)) return [];
    throw error;
  }
}

function nativeTranscript(conversationId, limit, env) {
  if (!conversationId || typeof conversationId !== 'string' || conversationId.includes('/') || conversationId.includes('\\') || ['.', '..'].includes(conversationId)) return [];
  const root = path.join(env.HOME || homedir(), '.gemini');
  return optionalRead(() => readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory()).flatMap(entry =>
    optionalRead(() => readFileSync(path.join(root, entry.name, 'brain', conversationId, '.system_generated/logs/transcript.jsonl'), 'utf8')
      .split('\n').filter(Boolean).slice(-limit).map(line => { try { return JSON.parse(line); } catch { return { text: line }; } })))).slice(-limit);
}

export function workerDetail({ swarm_id, name, log_limit = 100, include_diff = true }, env = process.env) {
  const swarm = board.getSwarmState(swarm_id, { env });
  if (!Object.hasOwn(swarm.members, name) || name === 'coordinator') throw new Error('Unknown worker');
  const member = swarm.members[name];
  const adapter = resolveAdapter(member.engine, { repoRoot: swarm.repoRoot, env });
  let diff = null;
  if (include_diff) {
    try { diff = getWorkspaceDiff(member.workspace, { baseRef: member.baseCommit || 'HEAD' }); }
    catch (error) { diff = { error: error.message }; }
  }
  return {
    member,
    summary: readWorkerSummary(swarm_id, name, { env }),
    logs: readWorkerLog(swarm_id, name, { limit: log_limit, env }),
    directMessages: log_limit ? readJsonl(path.join(getSwarmDir(swarm_id, env), 'logs', `${name}.direct.jsonl`)).slice(-log_limit) : [],
    diff,
    takeoverCommand: adapter.buildTakeoverCommand?.({ cwd: member.workspace, sessionId: member.sessionId, bin: adapter.provider.bin }) || null,
    nativeTranscript: log_limit ? nativeTranscript(member.conversationId, log_limit, env) : [],
  };
}

export function exportArchive(swarmId, env) {
  const swarm = board.getSwarmState(swarmId, { env });
  const roster = Object.values(swarm.members).map(member => `- ${member.name} (${member.engine}, ${member.status})`).join('\n');
  const diffs = Object.values(swarm.members).filter(member => member.name !== 'coordinator').map(member => {
    try {
      const diff = getWorkspaceDiff(member.workspace, { baseRef: member.baseCommit || 'HEAD' });
      return `### ${member.name}\n\n${diff.diffStat || diff.statusShort || 'No changes'}\n`;
    } catch (error) { return `### ${member.name}\n\nDiff unavailable. ${error.message}\n`; }
  }).join('\n');
  const transcript = board.readMessages(swarmId, { all: true, env }).map(message =>
    `### #${message.seq} ${message.sender} · ${message.timestamp}\n\n${message.text}\n`).join('\n');
  return { markdown: `# ${swarm.title || swarm.swarmId}\n\n## Roster\n\n${roster}\n\n## Diffs\n\n${diffs}\n## Board transcript\n\n${transcript}` };
}

export function readRawFiles(swarmId, env) {
  const dir = getSwarmDir(swarmId, env);
  let members = '';
  let boardText = '';
  try { members = readFileSync(path.join(dir, 'members.json'), 'utf8'); } catch {}
  try { boardText = readFileSync(path.join(dir, 'board.jsonl'), 'utf8'); } catch {}
  return { members, board: boardText };
}
