import { takeover, recordStep, recordError, recordPermissionDenial, resetPermissionStreak, jsonEvent } from './common.mjs';

const CLAUDE_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function hasFlag(args, ...flags) {
  return args.some(arg => flags.some(flag => arg === flag || arg.startsWith(flag + '=')));
}

function textContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(part => (typeof part === 'string' ? part : part?.text || '')).join('\n');
  return content == null ? '' : String(content);
}

export function buildTurnCommand({
  prompt,
  cwd,
  sessionId,
  forkFromSessionId,
  model,
  reasoningEffort,
  capability = 'workspace',
  mcpConfigPath,
  maxTurns = 30,
  extraArgs = [],
  bin = 'claude',
} = {}) {
  const args = ['-p'];
  if (sessionId) args.push('--resume', sessionId);
  else if (forkFromSessionId) args.push('--resume', forkFromSessionId, '--fork-session');
  args.push('--output-format', 'stream-json', '--verbose');
  if (model && !hasFlag(extraArgs, '--model')) args.push('--model', model);
  if (reasoningEffort && CLAUDE_EFFORTS.has(reasoningEffort) && !hasFlag(extraArgs, '--effort')) {
    args.push('--effort', reasoningEffort);
  }
  if (mcpConfigPath && !hasFlag(extraArgs, '--mcp-config')) {
    args.push('--mcp-config', mcpConfigPath);
  }
  if (Number.isInteger(maxTurns) && maxTurns > 0 && !hasFlag(extraArgs, '--max-turns')) {
    args.push('--max-turns', String(maxTurns));
  }
  const hasPermOverride = hasFlag(extraArgs, '--permission-mode', '--dangerously-skip-permissions');
  const hasAllowedOverride = hasFlag(extraArgs, '--allowedTools', '--allowed-tools');
  if (!hasPermOverride) {
    if (capability === 'readonly') {
      args.push('--permission-mode', 'dontAsk');
      if (!hasAllowedOverride) args.push('--allowedTools', 'Read,Glob,Grep,WebSearch,WebFetch,mcp__bswarm__*');
    } else if (capability === 'full') {
      args.push('--dangerously-skip-permissions');
    } else {
      args.push('--permission-mode', 'acceptEdits');
      if (!hasAllowedOverride) args.push('--allowedTools', 'Read,Edit,Write,Glob,Grep,Bash,PowerShell,mcp__bswarm__*');
    }
  }
  return { bin, args: [...args, ...extraArgs], cwd, prompt, promptMode: 'stdin' };
}

export function parseStreamLine(line, state) {
  const event = jsonEvent(line);
  if (!event) return null;
  if (typeof event.session_id === 'string' && event.session_id) state.sessionId = event.session_id;
  if (event.type === 'system' && event.subtype === 'permission_denied') {
    recordStep(state, event);
    recordPermissionDenial(state, event);
  }
  if (event.type === 'assistant' || event.type === 'user') {
    const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      recordStep(state, block);
      if (event.type === 'assistant' && block.type === 'text' && typeof block.text === 'string' && block.text.trim()) state.finalText = block.text;
      if (event.type === 'user' && block.type === 'tool_result') {
        const text = textContent(block.content);
        if (block.is_error && /approval|permission|denied|not allowed/i.test(text)) {
          recordPermissionDenial(state, block.content);
        } else if (!block.is_error) {
          resetPermissionStreak(state);
        }
      }
      if (block.is_error) recordError(state, block.content);
    }
  }
  if (event.type === 'result') {
    const hasDenials = Array.isArray(event.permission_denials) && event.permission_denials.length > 0;
    if (event.is_error !== true && !hasDenials) {
      state.error = null;
      if (!state.abortedLoop) state.permissionDenied = false;
    }
    if (typeof event.result === 'string' && event.result) state.finalText = event.result;
    if (event.usage && typeof event.usage === 'object') state.usage = event.usage;
    if (event.is_error) {
      const errList = Array.isArray(event.errors) && event.errors.length ? event.errors : null;
      recordError(state, event.result || errList || event.subtype || 'Claude turn failed');
    }
    if (hasDenials) {
      state.permissionDenied = true;
      state.permissionDenials = [...(state.permissionDenials || []), ...event.permission_denials];
      recordError(state, event.permission_denials);
    }
  }
  state.lastActivity = new Date().toISOString();
  return event;
}

export function buildTakeoverCommand({ cwd, sessionId, bin = 'claude' }) {
  return takeover(cwd, bin, sessionId ? ['--resume', sessionId] : []);
}
