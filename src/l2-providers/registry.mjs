import path from 'node:path';
import { homedir } from 'node:os';
import { readFileSync } from 'node:fs';
import { readJsonSafe, writeJsonAtomic, withDirLock } from '../l0-foundation/fs-atomic.mjs';
import { isSafeId } from '../l0-foundation/paths.mjs';
import { resolveExecutable, clearExecutableCache } from '../l0-foundation/process-exec.mjs';
import { discoverVariants, discoverModelCatalog, discoverModelCatalogAsync } from './discover.mjs';
import * as claude from './adapters/claude.mjs';
import * as codex from './adapters/codex.mjs';
import * as antigravity from './adapters/antigravity.mjs';
import { createAdapter } from './adapters/generic.mjs';

const CAPABILITIES = ['readonly', 'workspace', 'full'];

const defaults = {
  antigravity: { id: 'antigravity', native: true, bin: 'agy' },
  claude: { id: 'claude', bin: 'claude', adapter: 'claude' },
  codex: { id: 'codex', bin: 'codex', adapter: 'codex' },
  dsh: {
    id: 'dsh', bin: 'dsh',
    args: ['--json', '{{?model:--model}}', '{{model}}', '{{?sessionId:--session-id}}', '{{sessionId}}', '{{prompt}}'],
    promptMode: 'arg', outputFormat: 'ndjson', sessionIdField: 'session_id',
    takeoverTemplate: 'cd {{cwd}} && {{bin}} {{?sessionId:--session-id}} {{sessionId}}',
  },
  opencode: {
    id: 'opencode', bin: 'opencode',
    forkArgs: ['run', '--format', 'json', '--session', '{{forkFromSessionId}}', '--fork', '{{?model:--model}}', '{{model}}', '{{prompt}}'],
    args: ['run', '--format', 'json', '{{?model:--model}}', '{{model}}', '{{?sessionId:--session}}', '{{sessionId}}', '{{prompt}}'],
    promptMode: 'arg', outputFormat: 'ndjson', sessionIdField: 'sessionID',
  },
  pi: {
    id: 'pi', bin: 'pi',
    forkArgs: ['-p', '--mode', 'json', '--fork', '{{forkFromSessionId}}', '{{?model:--model}}', '{{model}}', '{{?thinking:--thinking}}', '{{thinking}}', '{{prompt}}'],
    args: ['-p', '--mode', 'json', '{{?model:--model}}', '{{model}}', '{{?thinking:--thinking}}', '{{thinking}}', '{{?sessionId:--session}}', '{{sessionId}}', '{{prompt}}'],
    promptMode: 'arg', outputFormat: 'ndjson', sessionIdField: 'sessionId',
  },
};

const visuals = {
  codex: { creature: 'bee', color: '#f4f1e8', highlight: '#bfcce1', badge: 'CX' },
  claude: { creature: 'bee', color: '#d58363', highlight: '#ffc88f', badge: 'CL' },
  antigravity: { creature: 'bee', color: '#a78bfa', highlight: '#ddd0ff', badge: 'AGY' },
  dsh: { creature: 'whale', color: '#4b9cdd', highlight: '#b2e6ff', badge: 'DSH' },
  opencode: { creature: 'bee', color: '#262934', highlight: '#e0e5f0', badge: 'OC' },
  pi: { creature: 'bee', color: '#b2cf86', highlight: '#e0f4bf', badge: 'PI' },
};
const providerFields = ['id', 'bin', 'adapter', 'enabled', 'model', 'args', 'resumeArgs', 'forkArgs', 'turnTemplate', 'modelArgs', 'promptMode', 'outputFormat', 'sessionIdField', 'sessionIdRegex', 'takeoverTemplate', 'visual', 'variants'];
const variantFields = ['id', 'label', 'model', 'profile', 'reasoningEffort', 'capability', 'extraArgs', 'accent', 'enabled'];
const pick = (value, keys) => Object.fromEntries(keys.filter(key => Object.hasOwn(value, key)).map(key => [key, value[key]]));
const safeId = value => isSafeId(value) && !['constructor', 'prototype', '__proto__'].includes(value);
const accents = ['#9bb9ed', '#f4ba8d', '#b5a0ef', '#7acbd1', '#ddb4d8'];

export function providerConfigPath({ env = process.env } = {}) {
  return path.join(env.HOME || env.USERPROFILE || homedir(), '.gemini/config/better-agy-swarm/providers.json');
}

function readConfig(options) {
  try {
    const config = JSON.parse(readFileSync(providerConfigPath(options), 'utf8'));
    if (!config || typeof config !== 'object' || Array.isArray(config)) throw new Error('Invalid provider config');
    const entries = config.providers || config;
    return { providers: Object.fromEntries(Array.isArray(entries) ? entries.map(entry => [entry.id, entry]) : Object.entries(entries)) };
  } catch (error) {
    if (error.code === 'ENOENT') return { providers: {} };
    throw error;
  }
}

function validateArgs(value, label) {
  if (!Array.isArray(value) || value.length > 64 || value.some(arg => typeof arg !== 'string' || arg.length > 2048 || /[\0\r\n]/.test(arg))) throw new Error('Invalid ' + label);
  if (value.some(arg => /(?:api[_-]?key|access[_-]?token|authorization|credential|password|secret)/i.test(arg))) throw new Error('Credential arguments are not supported');
}

function validateVariant(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => !variantFields.includes(key))) throw new Error('Unknown variant field');
  if (!safeId(value.id)) throw new Error('Invalid variant ID');
  for (const key of ['label', 'model', 'profile']) if (value[key] != null && (typeof value[key] !== 'string' || value[key].length > 160 || /[\0\r\n]/.test(value[key]))) throw new Error('Invalid ' + key);
  if (value.reasoningEffort != null && !['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].includes(value.reasoningEffort)) throw new Error('Invalid reasoning effort');
  if (value.capability != null && !CAPABILITIES.includes(value.capability)) throw new Error('Invalid capability');
  if (value.accent !== undefined && !/^#[a-fA-F0-9]{6}$/.test(value.accent)) throw new Error('Invalid accent color');
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new Error('Invalid enabled flag');
  if (value.extraArgs !== undefined) validateArgs(value.extraArgs, 'extraArgs');
  return structuredClone(value);
}

function validateProvider(id, value) {
  if (!safeId(id) || !value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid provider ID or definition');
  if (Object.keys(value).some(key => !providerFields.includes(key))) throw new Error('Unknown provider field');
  if (value.enabled !== undefined && typeof value.enabled !== 'boolean') throw new Error('Invalid enabled flag');
  for (const key of ['bin', 'sessionIdField', 'sessionIdRegex', 'takeoverTemplate', 'model']) if (value[key] !== undefined && (typeof value[key] !== 'string' || value[key].length > 2048 || /[\0\r\n]/.test(value[key]))) throw new Error('Invalid ' + key);
  if (value.sessionIdRegex) { try { new RegExp(value.sessionIdRegex); } catch { throw new Error('Invalid sessionIdRegex'); } }
  if (value.adapter !== undefined && !['claude', 'codex', 'generic'].includes(value.adapter)) throw new Error('Invalid adapter');
  if (value.promptMode !== undefined && !['stdin', 'arg'].includes(value.promptMode)) throw new Error('Invalid prompt mode');
  if (value.outputFormat !== undefined && !['text', 'ndjson'].includes(value.outputFormat)) throw new Error('Invalid output format');
  for (const key of ['args', 'resumeArgs', 'forkArgs', 'turnTemplate', 'modelArgs']) if (value[key] !== undefined) validateArgs(value[key], key);
  if (value.visual) {
    if (Object.keys(value.visual).some(key => !['creature', 'color', 'highlight', 'badge'].includes(key))) throw new Error('Unknown visual field');
    if (value.visual.creature && !['bee', 'whale'].includes(value.visual.creature)) throw new Error('Invalid creature');
    for (const key of ['color', 'highlight']) if (value.visual[key] && !/^#[a-fA-F0-9]{6}$/.test(value.visual[key])) throw new Error('Invalid visual color');
    if (value.visual.badge && !/^[A-Za-z0-9]{1,6}$/.test(value.visual.badge)) throw new Error('Invalid badge');
  }
  if (value.variants !== undefined) {
    if (!Array.isArray(value.variants)) throw new Error('Invalid variants');
    value.variants.forEach(validateVariant);
  }
  return value;
}

export function saveProviderConfig(config, options = {}) {
  if (!config || Object.keys(config).some(key => key !== 'providers') || !config.providers || typeof config.providers !== 'object' || Array.isArray(config.providers)) throw new Error('Invalid provider config');
  const ids = new Set();
  for (const [id, provider] of Object.entries(config.providers)) {
    validateProvider(id, provider);
    for (const variant of provider.variants || []) {
      if (ids.has(variant.id)) throw new Error('Duplicate variant ID');
      ids.add(variant.id);
    }
  }
  writeJsonAtomic(providerConfigPath(options), config, { mode: 0o600 });
  return config;
}

export async function upsertVariant(engine, variant, options = {}) {
  validateVariant(variant);
  return withDirLock(providerConfigPath(options) + '.lock', () => {
    const provider = getProvider(engine, { ...options, includeDisabled: true });
    const allProviders = catalog(options);
    if (variant.id === engine || (Object.hasOwn(allProviders, variant.id) && variant.id !== engine)) throw new Error('Variant ID conflicts with engine');
    for (const other of Object.values(allProviders)) if (other.id !== engine && other.variants.some(item => item.id === variant.id)) throw new Error('Variant ID belongs to another engine');
    if (variant.profile && (provider.adapter || engine) !== 'codex') throw new Error('Profiles require Codex');
    const config = readConfig(options);
    const entry = config.providers[engine] || {};
    const variants = [...(entry.variants || [])];
    const index = variants.findIndex(item => item.id === variant.id);
    const updated = { enabled: true, ...variants[index], ...variant };
    if (index === -1) variants.push(updated);
    else variants[index] = updated;
    config.providers[engine] = { ...entry, variants };
    saveProviderConfig(config, options);
    return { ...updated, source: 'custom' };
  });
}

export async function deleteVariant(engine, id, options = {}) {
  if (!safeId(engine) || !safeId(id)) throw new Error('Invalid engine or variant ID');
  return withDirLock(providerConfigPath(options) + '.lock', () => {
    const config = readConfig(options);
    const entry = config.providers[engine];
    if (!entry?.variants?.some(variant => variant.id === id)) throw new Error('Unknown custom variant');
    entry.variants = entry.variants.filter(variant => variant.id !== id);
    saveProviderConfig(config, options);
    return { deleted: id, engine };
  });
}

export async function setProviderEnabled(engine, enabled, options = {}) {
  if (!safeId(engine)) throw new Error('Invalid engine ID');
  if (typeof enabled !== 'boolean') throw new Error('Invalid enabled flag');
  return withDirLock(providerConfigPath(options) + '.lock', () => {
    getProvider(engine, { ...options, includeDisabled: true });
    const config = readConfig(options);
    const entry = config.providers[engine] || {};
    config.providers[engine] = { ...entry, enabled };
    saveProviderConfig(config, options);
    return { engine, enabled };
  });
}

export async function upsertCustomProvider(provider, options = {}) {
  validateProvider(provider?.id, provider);
  if (Object.hasOwn(defaults, provider.id)) throw new Error('Use variants to configure a built-in engine');
  if (!provider.bin?.trim()) throw new Error('Executable is required');
  return withDirLock(providerConfigPath(options) + '.lock', () => {
    const config = readConfig(options);
    config.providers[provider.id] = { ...config.providers[provider.id], ...provider };
    saveProviderConfig(config, options);
    return getProvider(provider.id, { ...options, includeDisabled: true });
  });
}

function catalog({ repoRoot, env = process.env, refresh = false } = {}) {
  const providers = structuredClone(defaults);
  const files = [providerConfigPath({ env }), env.PLUGIN_DATA && path.join(env.PLUGIN_DATA, 'providers.json'), repoRoot && path.join(repoRoot, '.agents/bswarm-providers.json')].filter(Boolean);
  for (const file of files) {
    const config = readJsonSafe(file, {});
    if (!config || typeof config !== 'object' || Array.isArray(config)) continue;
    const entries = config.providers && typeof config.providers === 'object' ? config.providers : config;
    const pairs = Array.isArray(entries)
      ? entries.filter(entry => entry && typeof entry === 'object' && !Array.isArray(entry)).map(entry => [entry.id, entry])
      : Object.entries(entries);
    const repoFile = repoRoot && path.resolve(file) === path.resolve(repoRoot, '.agents/bswarm-providers.json');
    for (const [key, value] of pairs) {
      if (!safeId(key) || !value || typeof value !== 'object' || Array.isArray(value)) continue;
      try { validateProvider(key, value); } catch { continue; }
      const existing = Object.hasOwn(providers, key) ? providers[key] : {};
      if (repoFile && env.BSWARM_TRUST_REPO_PROVIDERS !== '1') {
        if (!Object.hasOwn(providers, key)) continue;
        const safe = pick(value, ['enabled', 'model', 'visual']);
        if (Array.isArray(value.variants) && value.variants.every(v => !Object.hasOwn(v, 'extraArgs'))) {
          safe.variants = [...(existing.variants || []), ...value.variants];
        }
        Object.assign(providers[key], safe, { overridden: true });
        continue;
      }
      const variants = [...(existing.variants || []), ...(Array.isArray(value.variants) ? value.variants : [])];
      providers[key] = { ...existing, ...pick(value, providerFields), id: key, variants, overridden: true };
    }
  }
  const discovered = discoverVariants({ env, refresh });
  for (const provider of Object.values(providers)) {
    provider.visual = { ...(visuals[provider.id] || visuals.pi), ...provider.visual };
    const builtin = provider.native ? ['inherit', 'pro', 'flash', 'flash_lite'].map(model => ({ id: provider.id + '-' + model, label: model, model: model === 'inherit' ? null : model, source: 'builtin', enabled: true }))
      : [{ id: provider.id + '-default', label: 'CLI default', model: provider.model || null, source: 'builtin', enabled: true }];
    const variants = new Map([...builtin, ...(discovered[provider.id] || [])].map(variant => [variant.id, variant]));
    for (const value of provider.variants || []) {
      try { validateVariant(value); } catch { continue; }
      variants.set(value.id, { ...variants.get(value.id), ...value, source: 'custom' });
    }
    provider.variants = [...variants.values()].map((variant, index) => ({ ...variant, accent: variant.accent || accents[index % accents.length], extraArgs: variant.extraArgs || [], enabled: variant.enabled !== false }));
  }
  return providers;
}

export function detectProviders(options = {}) {
  const env = options.env || process.env;
  return Object.values(catalog(options)).map(provider => ({ ...provider, available: !!provider.native || Boolean(resolveExecutable(provider.bin || provider.id, env)) }))
    .filter(provider => options.includeUnavailable || (provider.enabled !== false && (provider.available || provider.overridden)));
}

export function providerSummary(options = {}) {
  return detectProviders(options).map(provider => ({ id: provider.id, native: !!provider.native, bin: provider.bin || null, available: provider.available,
    enabled: provider.enabled !== false, visual: provider.visual, variants: provider.variants }));
}

function buildProviderModelCatalog(providers, discovered) {
  const result = {};
  for (const provider of providers) {
    const base = discovered[provider.id] || { models: [], profiles: [], capabilities: [...CAPABILITIES] };
    const models = [...(base.models || [])];
    const seenModels = new Set(models.map(item => item.id));
    const profiles = [...(base.profiles || [])];
    const seenProfiles = new Set(profiles.map(item => item.id));
    const addModel = (id, description, effort = null) => {
      if (!id || typeof id !== 'string' || seenModels.has(id)) return;
      seenModels.add(id);
      models.push({
        id,
        label: id,
        description,
        defaultEffort: effort,
        supportedEfforts: effort ? [effort] : [],
        group: 'Custom',
      });
    };
    if (provider.model) addModel(provider.model, 'Configured provider default model');
    for (const variant of provider.variants || []) {
      if (variant.model) addModel(variant.model, `From variant ${variant.label || variant.id}`, variant.reasoningEffort || null);
      if (variant.profile && !seenProfiles.has(variant.profile)) {
        seenProfiles.add(variant.profile);
        profiles.push({
          id: variant.profile,
          label: variant.profile,
          model: variant.model || null,
          reasoningEffort: variant.reasoningEffort || null,
        });
      }
    }
    result[provider.id] = {
      id: provider.id,
      native: !!provider.native,
      available: provider.available,
      enabled: provider.enabled !== false,
      visual: provider.visual,
      models,
      profiles,
      capabilities: [...(base.capabilities || CAPABILITIES)],
    };
  }
  return result;
}

export function providerModelCatalog({ repoRoot, env = process.env, refresh = false, engine } = {}) {
  if (refresh) clearExecutableCache();
  const providers = detectProviders({ repoRoot, env, includeUnavailable: true, refresh })
    .filter(provider => !engine || provider.id === engine);
  return buildProviderModelCatalog(providers, discoverModelCatalog({ env, refresh, engine }));
}

export async function providerModelCatalogAsync({ repoRoot, env = process.env, refresh = false, engine } = {}) {
  if (refresh) clearExecutableCache();
  const [providers, discovered] = await Promise.all([
    Promise.resolve(detectProviders({ repoRoot, env, includeUnavailable: true, refresh })
      .filter(provider => !engine || provider.id === engine)),
    discoverModelCatalogAsync({ env, refresh, engine }),
  ]);
  return buildProviderModelCatalog(providers, discovered);
}

export function getProvider(id, options = {}) {
  const providers = catalog(options);
  if (!Object.hasOwn(providers, id) || (!options.includeDisabled && providers[id].enabled === false)) throw new Error('Unknown or disabled provider: ' + id);
  return providers[id];
}

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];

export function resolveEngineAndVariant(spec, options = {}) {
  const request = typeof spec === 'string'
    ? { engine: spec, ...pick(options, ['variant', 'model', 'profile', 'reasoningEffort', 'capability', 'extraArgs']) }
    : spec;
  const providers = catalog(options);
  const requestedEngine = request.engine || Object.values(providers).find(item => item.variants.some(variant => variant.id === request.variant))?.id || 'antigravity';
  let provider = Object.hasOwn(providers, requestedEngine) ? providers[requestedEngine] : Object.values(providers).find(item => item.variants.some(variant => variant.id === requestedEngine));
  if (!provider || provider.enabled === false) throw new Error('Unknown or disabled provider: ' + requestedEngine);
  const fallbackVariant = provider.variants.find(item => item.enabled !== false) || provider.variants[0];
  const id = request.variant || (provider.id === requestedEngine ? fallbackVariant?.id : requestedEngine);
  const variant = provider.variants.find(item => item.id === id);
  if (!variant || !variant.enabled) throw new Error('Unknown or disabled variant: ' + id);
  if (request.model != null && (typeof request.model !== 'string' || request.model.length > 160 || /[\0\r\n]/.test(request.model))) throw new Error('Invalid model');
  if (request.profile != null) {
    if (typeof request.profile !== 'string' || request.profile.length > 160 || /[\0\r\n]/.test(request.profile)) throw new Error('Invalid profile');
    if (request.profile && (provider.adapter || provider.id) !== 'codex') throw new Error('Profiles require Codex');
  }
  if (request.reasoningEffort != null && request.reasoningEffort !== '' && !EFFORTS.includes(request.reasoningEffort)) throw new Error('Invalid reasoning effort');
  if (request.capability != null && !CAPABILITIES.includes(request.capability)) throw new Error('Invalid capability');
  if (request.extraArgs !== undefined) validateArgs(request.extraArgs, 'extraArgs');
  return {
    engine: provider.id,
    variant: variant.id,
    model: request.model !== undefined ? request.model || null : (variant.model || provider.model || null),
    profile: request.profile !== undefined ? request.profile || null : variant.profile || null,
    reasoningEffort: request.reasoningEffort !== undefined ? request.reasoningEffort || null : variant.reasoningEffort || null,
    capability: request.capability || variant.capability || 'workspace',
    extraArgs: [...variant.extraArgs, ...(request.extraArgs || [])],
    variantAccent: variant.accent,
    visual: { ...provider.visual, accent: variant.accent },
  };
}

export function resolveAdapter(engine, options = {}) {
  if (!safeId(engine)) throw new Error('Invalid engine ID');
  const { env = process.env, repoRoot } = options;
  let provider = defaults[engine] ? structuredClone(defaults[engine]) : {};
  const files = [providerConfigPath({ env }), env.PLUGIN_DATA && path.join(env.PLUGIN_DATA, 'providers.json'), repoRoot && path.join(repoRoot, '.agents/bswarm-providers.json')].filter(Boolean);
  for (const file of files) {
    const config = readJsonSafe(file, {});
    if (!config || typeof config !== 'object' || Array.isArray(config)) continue;
    const entries = config.providers && typeof config.providers === 'object' ? config.providers : config;
    const entry = Array.isArray(entries) ? entries.find(item => item && typeof item === 'object' && !Array.isArray(item) && item.id === engine) : entries[engine];
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      try { validateProvider(engine, entry); } catch { continue; }
      const repoFile = repoRoot && path.resolve(file) === path.resolve(repoRoot, '.agents/bswarm-providers.json');
      if (repoFile && env.BSWARM_TRUST_REPO_PROVIDERS !== '1') {
        if (!provider.id) continue;
        const safe = pick(entry, ['enabled', 'model', 'visual']);
        if (Array.isArray(entry.variants) && entry.variants.every(v => !Object.hasOwn(v, 'extraArgs'))) {
          safe.variants = [...(provider.variants || []), ...entry.variants];
        }
        provider = { ...provider, ...safe, id: engine, overridden: true };
      } else provider = { ...provider, ...pick(entry, providerFields), id: engine, overridden: true };
    }
  }
  if (!provider.id || provider.enabled === false) throw new Error('Unknown or disabled provider: ' + engine);
  provider.visual = { ...(visuals[engine] || visuals.pi), ...provider.visual };
  provider.available = Boolean(provider.native || resolveExecutable(provider.bin || provider.id, env));
  const adapter = { claude, codex, antigravity }[provider.adapter || engine];
  if (adapter) return { ...adapter, provider };
  return { ...createAdapter(provider), provider };
}

export function mapPiThinking(effort) {
  return ({ none: 'off', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'xhigh', ultra: 'xhigh' })[effort];
}

export function supportsNativeFork(engineOrProvider) {
  const provider = typeof engineOrProvider === 'string' ? defaults[engineOrProvider] : engineOrProvider;
  return Boolean(provider && (['codex', 'claude'].includes(provider.adapter || provider.id) || provider.forkArgs?.length));
}

export function buildForkIdentityHeader({ memberName, sourceMember, workspace }) {
  return `You are ${memberName}. Do not impersonate ${sourceMember}.\nYour workspace is ${workspace}. Work as ${memberName} in this workspace.`;
}
