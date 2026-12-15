import { takeover, recordStep, recordError, recordPermissionDenial, resetPermissionStreak, jsonEvent } from './common.mjs';

export const NATIVE_ANTIGRAVITY_MODELS = new Set(['inherit', 'pro', 'flash', 'flash_lite']);
const AGY_EFFORTS = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

function hasFlag(args, ...flags) {
  return args.some(arg => flags.some(flag => arg === flag || arg.startsWith(flag + '=')));
}

export function isNativeAntigravityMember(member) {
  if (!member || member.name === 'coordinator' || member.role === 'coordinator') return true;
  if (member.role === 'listener') return false;
  if ((member.engine || 'antigravity') !== 'antigravity') return false;
  return !member.model || NATIVE_ANTIGRAVITY_MODELS.has(member.model);
}

export function buildNativeWorkerPrompt({ swarmId, name, brief, briefSeq, workspace, mode, branch, channels = [], capability = 'workspace', recentMessages = [], maxMessages = 5, maxChars = 1500 }) {
  const limit = Math.max(0, Math.min(1500, Math.floor(Number(maxChars) || 0)));
  const count = Math.max(0, Math.min(5, Math.floor(Number(maxMessages) || 0)));
  const context = count ? recentMessages.slice(-count).map(message =>
    typeof message === 'string' ? message : `#${message.seq ?? '?'} ${message.sender || '?'}: ${message.text || ''}`
  ).join('\n') : '';
  const block = context && limit >= 'Recent context:\n'.length
    ? ('Recent context:\n' + context).slice(0, limit) : '';
  return [
    `You are ${name} in swarm ${swarmId}. Workspace: ${workspace} (${mode || 'inherit'}${branch ? `, branch ${branch}` : ''}; ${capability}).`,
    `Brief #${briefSeq}: ${brief}`,
    ...(channels.length ? [`Channels: ${channels.join(', ')}.`] : []),
    ...(block ? [block] : []),
    `Use bswarm_board MCP directly (never shell bswarm):`,
    `When inline context is sufficient, skip join/read and post once directly (implicit auto-join). For extra history, join and read first.`,
    `1. bswarm_board({ action:"join", swarm_id:"${swarmId}", name:"${name}", conversation_id:"<your-conv-id>" })`,
    `2. bswarm_board({ action:"read", swarm_id:"${swarmId}", since_seq:0 })`,
    `3. bswarm_board({ action:"post", swarm_id:"${swarmId}", sender:"${name}", conversation_id:"<your-conv-id>", text:"@coordinator [done] <summary>" }) (use task_state:"blocked" if blocked).`,
  ].join('\n');
}

export function buildTurnCommand({
  prompt,
  cwd,
  sessionId,
  model,
  reasoningEffort,
  capability = 'workspace',
  extraArgs = [],
  bin = 'agy',
} = {}) {
  const args = ['--output-format', 'stream-json'];
  if (sessionId) args.push('--conversation', sessionId);
  if (model && !NATIVE_ANTIGRAVITY_MODELS.has(model) && !hasFlag(extraArgs, '--model')) {
    args.push('--model', model);
  }
  if (reasoningEffort && AGY_EFFORTS.has(reasoningEffort) && !hasFlag(extraArgs, '--effort')) {
    args.push('--effort', reasoningEffort);
  }
  if (!hasFlag(extraArgs, '--mode', '--sandbox', '--dangerously-skip-permissions')) {
    if (capability === 'readonly') args.push('--sandbox');
    else if (capability === 'full') args.push('--dangerously-skip-permissions');
    else args.push('--mode', 'accept-edits');
  }
  args.push(...extraArgs, '-p', prompt);
  return { bin: bin || 'agy', args, cwd, prompt, promptMode: 'arg' };
}

export function parseStreamLine(line, state) {
  const event = jsonEvent(line);
  if (!event) return null;
  const convId = event.conversation_id || event.step_update?.conversation_id || event.result?.conversation_id;
  if (typeof convId === 'string' && convId) state.sessionId = convId;
  if (event.event === 'step_update' && event.step_update && typeof event.step_update === 'object') {
    const step = event.step_update;
    recordStep(state, step);
    if (step.step_type === 'agent_response' && typeof step.text_delta === 'string') {
      const stepKey = String(step.step_id ?? step.id ?? step.index ?? '');
      if (stepKey && state._lastStepKey && state._lastStepKey !== stepKey && state._textBuf) {
        state._textBuf += '\n';
      }
      if (stepKey) state._lastStepKey = stepKey;
      state._textBuf = (state._textBuf || '') + step.text_delta;
      if (state._textBuf.trim()) state.finalText = state._textBuf.trim();
    }
    if (step.usage && typeof step.usage === 'object') state.usage = step.usage;
    if (step.error) {
      const msg = typeof step.error === 'string' ? step.error : JSON.stringify(step.error);
      recordError(state, msg);
      if (/permission|denied|approval|not allowed/i.test(msg)) recordPermissionDenial(state, step.error);
    } else if (step.state === 'DONE' && step.step_type && step.step_type !== 'user_input' && step.step_type !== 'system_message') {
      resetPermissionStreak(state);
    }
  }
  if (event.event === 'result' && event.result && typeof event.result === 'object') {
    const res = event.result;
    if (res.usage && typeof res.usage === 'object') state.usage = res.usage;
    const status = String(res.status || '').toUpperCase();
    if (!status || status === 'SUCCESS' || status === 'OK') {
      state.error = null;
      if (!state.abortedLoop) state.permissionDenied = false;
      if (typeof res.response === 'string' && res.response.trim()) state.finalText = res.response.trim();
    } else {
      state.turnFailed = true;
      recordError(state, res.error || res.message || res.response || `Antigravity CLI turn failed (${res.status})`);
    }
  }
  if (event.event === 'error') {
    state.turnFailed = true;
    recordError(state, event.error || event.message || 'Antigravity CLI error');
  }
  state.lastActivity = new Date().toISOString();
  return event;
}

export function buildTakeoverCommand({ cwd, sessionId, bin = 'agy' }) {
  return takeover(cwd, bin || 'agy', sessionId ? ['--conversation', sessionId] : []);
}
