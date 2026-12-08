import { accessSync, constants } from 'node:fs';
import path from 'node:path';
import { homedir } from 'node:os';
import { readJsonSafe } from '../l0-foundation/fs-atomic.mjs';
import * as claude from './adapters/claude.mjs';
import * as codex from './adapters/codex.mjs';
import * as antigravity from './adapters/antigravity.mjs';
import { createAdapter } from './adapters/generic.mjs';

const defaults = {
  antigravity: { id: 'antigravity', native: true },
  claude: { id: 'claude', bin: 'claude', adapter: 'claude' },
  codex: { id: 'codex', bin: 'codex', adapter: 'codex' },
  dsh: { id: 'dsh', bin: 'dsh', args: ['--json', '{{?model:--model}}', '{{model}}', '{{?sessionId:--session-id}}', '{{sessionId}}', '{{prompt}}'], promptMode: 'arg', outputFormat: 'ndjson', sessionIdField: 'session_id', takeoverTemplate: 'cd {{cwd}} && {{bin}} {{?sessionId:--session-id}} {{sessionId}}' },
  opencode: { id: 'opencode', bin: 'opencode', args: ['run', '--format', 'json', '{{?model:--model}}', '{{model}}', '{{?sessionId:--session}}', '{{sessionId}}', '{{prompt}}'], promptMode: 'arg', outputFormat: 'ndjson', sessionIdField: 'sessionID' },
  pi: { id: 'pi', bin: 'pi', args: ['-p', '--mode', 'json', '{{?model:--model}}', '{{model}}', '{{?sessionId:--session}}', '{{sessionId}}', '{{prompt}}'], promptMode: 'arg', outputFormat: 'ndjson', sessionIdField: 'sessionId' },
};
function catalog({ repoRoot, env = process.env } = {}) {
  const providers = structuredClone(defaults);
  const files = [path.join(env.HOME || homedir(), '.gemini/config/better-agy-swarm/providers.json'),
    env.PLUGIN_DATA && path.join(env.PLUGIN_DATA, 'providers.json'), repoRoot && path.join(repoRoot, '.agents/bswarm-providers.json')].filter(Boolean);
  for (const file of files) {
    const config = readJsonSafe(file, {});
    const entries = config.providers || config;
    for (const [key, value] of Array.isArray(entries) ? entries.map(entry => [entry.id, entry]) : Object.entries(entries)) {
      if (!/^[a-z0-9][a-z0-9_-]*$/.test(key) || !value || typeof value !== 'object') continue;
      providers[key] = { ...providers[key], ...value, id: key, overridden: true };
    }
  }
  return providers;
}
function available(bin, env) {
  return (bin.includes(path.sep) ? [bin] : (env.PATH || '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, bin)))
    .some(file => { try { accessSync(file, constants.X_OK); return true; } catch { return false; } });
}
export function detectProviders(options = {}) {
  const env = options.env || process.env;
  return Object.values(catalog(options)).map(provider => ({ ...provider,
    available: !!provider.native || available(provider.bin || provider.id, env) }))
    .filter(provider => provider.enabled !== false && (provider.available || provider.overridden));
}
export function getProvider(id, options = {}) {
  const providers = catalog(options);
  if (!Object.hasOwn(providers, id) || providers[id].enabled === false) throw new Error(`Unknown or disabled provider: ${id}`);
  return providers[id];
}
export function resolveAdapter(engine, options = {}) {
  const provider = getProvider(engine, options);
  const adapter = { claude, codex, antigravity }[provider.adapter || engine];
  if (adapter) return { ...adapter, provider };
  return { ...createAdapter(provider), provider };
}
