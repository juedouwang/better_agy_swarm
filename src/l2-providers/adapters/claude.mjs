import { takeover, recordStep, recordError, jsonEvent } from './common.mjs';

export function buildTurnCommand({ prompt, cwd, sessionId, model, extraArgs = [], bin = 'claude' }) {
  const args = ['-p'];
  if (sessionId) args.push('--resume', sessionId);
  args.push('--output-format', 'stream-json', '--verbose');
  if (model) args.push('--model', model);
  return { bin, args: [...args, ...extraArgs], cwd, prompt, promptMode: 'stdin' };
}

export function parseStreamLine(line, state) {
  const event = jsonEvent(line);
  if (!event) return null;
  if (typeof event.session_id === 'string' && event.session_id) state.sessionId = event.session_id;
  if (event.type === 'assistant' || event.type === 'user') {
    const blocks = Array.isArray(event.message?.content) ? event.message.content : [];
    for (const block of blocks) {
      if (!block || typeof block !== 'object') continue;
      recordStep(state, block);
      if (block.type === 'text' && typeof block.text === 'string') state.finalText = block.text;
      if (block.is_error) recordError(state, block.content);
    }
  }
  if (event.type === 'result') {
    if (event.is_error !== true && !(Array.isArray(event.permission_denials) && event.permission_denials.length)) state.error = null;
    if (typeof event.result === 'string' && event.result) state.finalText = event.result;
    if (event.usage && typeof event.usage === 'object') state.usage = event.usage;
    if (event.is_error) recordError(state, event.result || event.errors || event.subtype || 'Claude turn failed');
    if (Array.isArray(event.permission_denials) && event.permission_denials.length) {
      state.permissionDenied = true;
      recordError(state, event.permission_denials);
    }
  }
  state.lastActivity = new Date().toISOString();
  return event;
}

export function buildTakeoverCommand({ cwd, sessionId, bin = 'claude' }) {
  return takeover(cwd, bin, sessionId ? ['--resume', sessionId] : []);
}
