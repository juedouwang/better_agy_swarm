import { mkdirSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { mapPiThinking } from '../registry.mjs';
import { shellQuote, takeover, recordStep, recordError, recordPermissionDenial, resetPermissionStreak, jsonEvent } from './common.mjs';

export function interpolate(template, values) {
  return String(template).replace(/\{\{\?(\w+):([^}]+)\}\}/g, (_, key, flag) => values[key] ? flag : '')
    .replace(/\{\{(\w+)\}\}/g, (_, key) => values[key] ?? '');
}
function fieldAt(object, field) { return field.split('.').reduce((value, key) => value?.[key], object); }

function extractContentText(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value
      .map(part => (typeof part === 'string' ? part : (part && typeof part === 'object' && typeof part.text === 'string' ? part.text : '')))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function isWindowsPath(value) {
  return typeof value === 'string' && (/^[a-zA-Z]:[\\/]/.test(value) || value.startsWith('\\\\'));
}

export function createAdapter(provider) {
  let compiledSessionRegex = null;
  if (provider?.sessionIdRegex) {
    try { compiledSessionRegex = new RegExp(provider.sessionIdRegex); }
    catch { compiledSessionRegex = null; }
  }
  return {
    buildTurnCommand(options) {
      const values = { ...options, ...Object.fromEntries(Object.entries(options).filter(([, value]) => value != null)) };
      if (provider.id === 'pi' && values.thinking == null) values.thinking = mapPiThinking(options.reasoningEffort);
      const template = options.sessionId && provider.resumeArgs ? provider.resumeArgs
        : !options.sessionId && options.forkFromSessionId && provider.forkArgs ? provider.forkArgs
        : provider.args || provider.turnTemplate || [];
      if (!Array.isArray(template)) throw new Error('Provider command template must be an array of arguments');
      const promptMode = provider.promptMode || 'stdin';
      let promptFile;
      if (promptMode === 'arg' && String(options.prompt || '').length > (options.maxArgPromptChars ?? 4000)) {
        const dir = options.promptDir || os.tmpdir();
        mkdirSync(dir, { recursive: true });
        promptFile = path.resolve(dir, `bswarm-prompt-${randomUUID()}.txt`);
        writeFileSync(promptFile, String(options.prompt || ''), { mode: 0o600, flag: 'wx' });
        values.prompt = `Read and execute the full instructions from file: ${promptFile}`;
      }
      const extraModelArgs = options.model && provider.modelArgs
        ? provider.modelArgs.map(arg => interpolate(arg, values)).filter(Boolean)
        : [];
      const args = [];
      let insertedModelArgs = false;
      for (const rawArg of template) {
        if (!insertedModelArgs && extraModelArgs.length && promptMode === 'arg' && String(rawArg).includes('{{prompt}}')) {
          args.push(...extraModelArgs);
          insertedModelArgs = true;
        }
        const rendered = interpolate(rawArg, values);
        if (rendered !== '') args.push(rendered);
      }
      if (!insertedModelArgs && extraModelArgs.length) args.push(...extraModelArgs);
      if (options.extraArgs?.length) args.push(...options.extraArgs);
      return {
        bin: options.bin || provider.bin || provider.id,
        args,
        cwd: options.cwd,
        prompt: options.prompt,
        promptMode,
        ...(promptFile ? { promptFile } : {}),
      };
    },
    parseStreamLine(line, state) {
      if (provider.outputFormat === 'text') {
        state.finalText = state.finalText ? `${state.finalText}\n${line}` : line;
        state.lastActivity = new Date().toISOString();
        if (compiledSessionRegex) {
          const match = line.match(compiledSessionRegex);
          if (match) state.sessionId = match[1] || match[0];
        }
        return { type: 'text', text: line };
      }
      const event = jsonEvent(line);
      if (!event) return null;
      recordStep(state, event);
      const session = provider.sessionIdField && fieldAt(event, provider.sessionIdField);
      if (typeof session === 'string' && session) state.sessionId = session;
      const usage = event.usage || event.message?.usage || event.part?.tokens;
      if (usage && typeof usage === 'object') state.usage = usage;
      const rawText = event.text ?? event.result ?? event.part?.text ?? event.message?.content;
      const text = extractContentText(rawText);
      if (text && text.trim()) state.finalText = text;
      if (event.error || event.is_error || event.type === 'error') {
        const err = event.error || event.message || text || 'Provider turn failed';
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
      const bin = options.bin || provider.bin || provider.id;
      if (!provider.takeoverTemplate) return takeover(options.cwd, bin);
      if (isWindowsPath(options.cwd)) {
        const tmpl = String(provider.takeoverTemplate);
        const tokens = [];
        if (options.sessionId) {
          const m = tmpl.match(/\{\{\?sessionId:([^}]+)\}\}/);
          if (m) tokens.push(...m[1].trim().split(/\s+/).filter(Boolean), options.sessionId);
        }
        return takeover(options.cwd, bin, tokens);
      }
      const values = { ...options, bin };
      const quoted = Object.fromEntries(Object.entries(values).map(([key, value]) => [key, value ? shellQuote(value) : '']));
      return interpolate(provider.takeoverTemplate, quoted).replace(/\s+/g, ' ').trim();
    },
  };
}
export function buildTurnCommand(options) { return createAdapter(options.provider || options.template || {}).buildTurnCommand(options); }
export function parseStreamLine(line, state, provider = {}) { return createAdapter(provider).parseStreamLine(line, state); }
export function buildTakeoverCommand(options) { return createAdapter(options.provider || {}).buildTakeoverCommand(options); }
