import { shellQuote, takeover, recordStep, recordError, recordPermissionDenial, resetPermissionStreak, jsonEvent } from './common.mjs';

export function interpolate(template, values) {
  return String(template).replace(/\{\{\?(\w+):([^}]+)\}\}/g, (_, key, flag) => values[key] ? flag : '')
    .replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ?? '');
}
function fieldAt(object, field) { return field.split('.').reduce((value, key) => value?.[key], object); }

export function createAdapter(provider) {
  return {
    buildTurnCommand(options) {
      const values = { ...options, ...Object.fromEntries(Object.entries(options).filter(([, value]) => value != null)) };
      const template = options.sessionId && provider.resumeArgs ? provider.resumeArgs : provider.args || provider.turnTemplate || [];
      if (!Array.isArray(template)) throw new Error('Provider command template must be an array of arguments');
      const args = template.map(arg => interpolate(arg, values)).filter(arg => arg !== '');
      if (options.model && provider.modelArgs) args.push(...provider.modelArgs.map(arg => interpolate(arg, values)).filter(Boolean));
      args.push(...(options.extraArgs || []));
      return {
        bin: options.bin || provider.bin || provider.id,
        args,
        cwd: options.cwd,
        prompt: options.prompt,
        promptMode: provider.promptMode || 'stdin',
      };
    },
    parseStreamLine(line, state) {
      if (provider.outputFormat === 'text') {
        state.finalText = state.finalText ? `${state.finalText}\n${line}` : line;
        state.lastActivity = new Date().toISOString();
        if (provider.sessionIdRegex) {
          const match = line.match(new RegExp(provider.sessionIdRegex));
          if (match) state.sessionId = match[1] || match[0];
        }
        return { type: 'text', text: line };
      }
      const event = jsonEvent(line);
      if (!event) return null;
      recordStep(state, event);
      const session = provider.sessionIdField && fieldAt(event, provider.sessionIdField);
      if (typeof session === 'string' && session) state.sessionId = session;
      const text = event.text ?? event.result ?? event.part?.text ?? event.message?.content;
      if (typeof text === 'string') state.finalText = text;
      if (event.error || event.is_error) {
        const err = event.error || text || 'Provider turn failed';
        recordError(state, err);
        if (/approval|permission|denied|not allowed|sandbox/i.test(typeof err === 'string' ? err : JSON.stringify(err))) {
          recordPermissionDenial(state, err);
        }
      } else if (event.type === 'tool_result' || event.type === 'step_finish') {
        resetPermissionStreak(state);
      }
      return event;
    },
    buildTakeoverCommand(options) {
      if (!provider.takeoverTemplate) return takeover(options.cwd, options.bin || provider.bin || provider.id);
      const values = { ...options, bin: options.bin || provider.bin || provider.id };
      return interpolate(provider.takeoverTemplate, Object.fromEntries(Object.entries(values).map(([key, value]) => [key, shellQuote(value ?? '')])));
    },
  };
}
export function buildTurnCommand(options) { return createAdapter(options.provider || options.template || {}).buildTurnCommand(options); }
export function parseStreamLine(line, state, provider = {}) { return createAdapter(provider).parseStreamLine(line, state); }
export function buildTakeoverCommand(options) { return createAdapter(options.provider || {}).buildTakeoverCommand(options); }
