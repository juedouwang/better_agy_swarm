import { takeover, recordStep, recordError, recordPermissionDenial, resetPermissionStreak, jsonEvent } from './common.mjs';

function isPermissionDenialOutput(output) {
  const lines = String(output).split(/\r?\n/).filter(line => !/^\s*(?:[^:\n]+:\d+(?::\d+)?\s*:|\d+:\s)/.test(line));
  return /\b(?:permission denied|eacces|eperm|operation not permitted|approval required|requires approval|rejected by user|not allowed by|command not allowed|blocked by (?:policy|sandbox)|sandbox(?: policy)? (?:denied|blocked|violation|error|restriction)|read-only file system)\b/i.test(lines.join('\n'));
}

function hasCapabilityOverride(args) {
  return args.some(arg =>
    arg === '-s'
    || arg === '--sandbox'
    || arg.startsWith('--sandbox=')
    || arg === '--full-auto'
    || arg === '--approve-for-me'
    || arg === '--dangerously-bypass-approvals-and-sandbox'
    || arg === '-a'
    || arg === '--ask-for-approval'
    || arg.startsWith('--ask-for-approval=')
    || /^sandbox_mode\s*=/.test(arg)
    || /^approval_policy\s*=/.test(arg));
}

export function buildTurnCommand({
  prompt,
  cwd,
  sessionId,
  forkFromSessionId,
  model,
  profile,
  reasoningEffort,
  capability = 'workspace',
  workerMcp,
  extraArgs = [],
  bin = 'codex',
} = {}) {
  const skipGitCheck = !extraArgs.some(arg => arg === '--skip-git-repo-check' || arg.startsWith('--skip-git-repo-check='));
  const fork = !sessionId && forkFromSessionId;
  const args = sessionId
    ? ['exec', 'resume', '--json', ...(skipGitCheck ? ['--skip-git-repo-check'] : [])]
    : fork ? ['exec', 'fork', '--json', ...(skipGitCheck ? ['--skip-git-repo-check'] : [])]
    : ['exec', '--json', ...(skipGitCheck ? ['--skip-git-repo-check'] : []), '-C', cwd];
  if (!sessionId && !fork && profile) args.push('-p', profile);
  if (!hasCapabilityOverride(extraArgs)) {
    if (!sessionId && !fork) {
      if (capability === 'readonly') args.push('-s', 'read-only', '-c', 'approval_policy="never"');
      else if (capability === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
      else args.push('-s', 'workspace-write', '-c', 'approval_policy="never"');
    } else {
      if (capability === 'readonly') args.push('-c', 'sandbox_mode="read-only"', '-c', 'approval_policy="never"');
      else if (capability === 'full') args.push('--dangerously-bypass-approvals-and-sandbox');
      else args.push('-c', 'sandbox_mode="workspace-write"', '-c', 'approval_policy="never"');
    }
  }
  if (workerMcp?.command && Array.isArray(workerMcp?.args)) {
    args.push('-c', 'mcp_servers.bswarm.command=' + JSON.stringify(workerMcp.command));
    args.push('-c', 'mcp_servers.bswarm.args=' + JSON.stringify(workerMcp.args));
    args.push('-c', 'mcp_servers.bswarm.default_tools_approval_mode="approve"');
  }
  if (model) args.push('-m', model);
  if (reasoningEffort) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(reasoningEffort));
  args.push(...extraArgs, ...(sessionId || fork ? [sessionId || forkFromSessionId, '-'] : ['-']));
  return { bin, args, cwd, prompt, promptMode: 'stdin' };
}

export function parseStreamLine(line, state) {
  const event = jsonEvent(line);
  if (!event) return null;
  if (event.type === 'thread.started' && typeof event.thread_id === 'string') state.sessionId = event.thread_id;
  if (event.type === 'item.started' || event.type === 'item.completed') {
    const item = event.item && typeof event.item === 'object' ? event.item : {};
    recordStep(state, { ...item, event: event.type });
    if (item.type === 'agent_message' && event.type === 'item.completed' && typeof item.text === 'string' && item.text.trim()) {
      state.finalText = item.text;
    }
    if (event.type === 'item.completed' && item.type === 'command_execution') {
      const output = String(item.aggregated_output || item.error || '');
      if ((item.status === 'failed' || (typeof item.exit_code === 'number' && item.exit_code !== 0))
        && isPermissionDenialOutput(output)) {
        recordPermissionDenial(state, output);
      } else if (item.status === 'completed' || item.exit_code === 0) {
        resetPermissionStreak(state);
        if (!state._topLevelPermissionDenied && !state.abortedLoop) state.permissionDenied = false;
      }
    }
  }
  if (event.type === 'turn.failed') state.turnFailed = true;
  if (event.type === 'turn.failed' || event.type === 'error') {
    const msg = event.error?.message || event.message || event.error || 'Codex turn failed';
    recordError(state, msg);
    if (/approval|permission|denied|not allowed|sandbox/i.test(typeof msg === 'string' ? msg : JSON.stringify(msg))) {
      state._topLevelPermissionDenied = true;
      recordPermissionDenial(state, msg);
    }
  }
  if (event.type === 'turn.completed') {
    if (event.usage && typeof event.usage === 'object') state.usage = event.usage;
    if (!state.turnFailed && !state.permissionDenied) state.error = null;
  }
  state.lastActivity = new Date().toISOString();
  return event;
}

export function buildTakeoverCommand({ cwd, sessionId, bin = 'codex' }) {
  return takeover(cwd, bin, sessionId ? ['resume', sessionId] : []);
}
