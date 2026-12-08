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
  if (event.session_id) state.sessionId = event.session_id;
  if (event.type === 'assistant' || event.type === 'user') {
    for (const block of event.message?.content || []) {
      recordStep(state, block);
      if (block.type === 'text') state.finalText = block.text;
      if (block.is_error) recordError(state, block.content);
    }
  }
  if (event.type === 'result') {
    if (event.is_error !== true && !event.permission_denials?.length) state.error = null;
    if (event.result) state.finalText = event.result;
    if (event.is_error) recordError(state, event.result || event.errors || event.subtype || 'Claude turn failed');
    if (event.permission_denials?.length) {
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
