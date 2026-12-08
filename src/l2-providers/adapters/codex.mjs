import { takeover, recordStep, recordError, jsonEvent } from './common.mjs';

export function buildTurnCommand({ prompt, cwd, sessionId, model, profile, reasoningEffort, extraArgs = [], bin = 'codex' }) {
  const args = sessionId ? ['exec', 'resume', '--json'] : ['exec', '--json', '-C', cwd];
  if (profile) args.push('-p', profile);
  if (model) args.push('-m', model);
  if (reasoningEffort) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(reasoningEffort));
  args.push(...extraArgs, ...(sessionId ? [sessionId, '-'] : ['-']));
  return { bin, args, cwd, prompt, promptMode: 'stdin' };
}

export function parseStreamLine(line, state) {
  const event = jsonEvent(line);
  if (!event) return null;
  if (event.type === 'thread.started' && typeof event.thread_id === 'string') state.sessionId = event.thread_id;
  if (event.type === 'item.started' || event.type === 'item.completed') {
    const item = event.item && typeof event.item === 'object' ? event.item : {};
    recordStep(state, { ...item, event: event.type });
    if (item.type === 'agent_message' && event.type === 'item.completed' && typeof item.text === 'string') {
      state.finalText = item.text;
    }
  }
  if (event.type === 'turn.failed') state.turnFailed = true;
  if (event.type === 'turn.failed' || event.type === 'error') {
    recordError(state, event.error?.message || event.message || event.error || 'Codex turn failed');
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
