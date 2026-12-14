import { execFile, spawnSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { promisify } from 'node:util';
import path from 'node:path';
import { clearExecutableCache, prepareSpawn, resolveExecutable } from '../l0-foundation/process-exec.mjs';
import { readJsonSafe, writeJsonAtomic } from '../l0-foundation/fs-atomic.mjs';
import { isPathInside } from '../l0-foundation/paths.mjs';
import { redactSecrets } from '../l0-foundation/redact.mjs';

const execFileAsync = promisify(execFile);
const DISK_CATALOG_TTL_MS = 6 * 60 * 60 * 1000;
const cache = new Map();
const opencodeCliCache = new Map();
const agyCliCache = new Map();
const OPENCODE_CACHE_TTL_MS = 60_000;
const AGY_CACHE_TTL_MS = 5 * 60_000;
const CLI_FAILURE_TTL_MS = 5_000;
const CODEX_MODELS_MAX_BYTES = 4 * 1024 * 1024;
const CAPABILITIES = ['readonly', 'workspace', 'full'];
const EFFORT_ORDER = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
const EFFORT_SET = new Set(EFFORT_ORDER);

function catalogCachePath(home) {
  return path.join(home, '.gemini/config/better-agy-swarm/model-catalog-cache.json');
}

function catalogBinaryStamp(binary) {
  try {
    const stat = statSync(binary);
    return `${stat.mtimeMs}:${stat.size}`;
  } catch { return null; }
}

function readDiskCatalog(engine, binary, home) {
  const stamp = catalogBinaryStamp(binary);
  if (!stamp) return null;
  const file = readJsonSafe(catalogCachePath(home), {});
  const entry = file.entries?.[JSON.stringify([engine, path.resolve(binary), stamp])];
  if (!entry || Date.now() - entry.fetchedAt >= DISK_CATALOG_TTL_MS || !Array.isArray(entry.models)) return null;
  return structuredClone(entry.models);
}

function writeDiskCatalog(engine, binary, home, models) {
  const stamp = catalogBinaryStamp(binary);
  if (!stamp) return;
  const filePath = catalogCachePath(home);
  const file = readJsonSafe(filePath, {});
  const entries = file.entries && typeof file.entries === 'object' ? file.entries : {};
  entries[JSON.stringify([engine, path.resolve(binary), stamp])] = { fetchedAt: Date.now(), models };
  writeJsonAtomic(filePath, { version: 1, entries });
}

const safeName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+\[\] -]{0,159}$/.test(value);
const safeCatalogPath = value => typeof value === 'string' && value.trim().length > 0 && value.length <= 512 && !/[\0\r\n]/.test(value) && /\.json$/i.test(value.trim());
const slug = value => String(value).toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/-{2,}/g, '-').replace(/\.{2,}/g, '.').slice(0, 48).replace(/^[.-]+|[.-]+$/g, '') || 'local';
const sortEfforts = list => [...new Set((list || []).filter(e => typeof e === 'string' && EFFORT_SET.has(e)))]
  .sort((a, b) => EFFORT_ORDER.indexOf(a) - EFFORT_ORDER.indexOf(b));
const CLAUDE_ENV_MODEL_KEYS = [
  'ANTHROPIC_MODEL',
  'ANTHROPIC_DEFAULT_FABLE_MODEL',
  'ANTHROPIC_DEFAULT_OPUS_MODEL',
  'ANTHROPIC_DEFAULT_SONNET_MODEL',
  'ANTHROPIC_DEFAULT_HAIKU_MODEL',
  'ANTHROPIC_REASONING_MODEL',
  'CLAUDE_CODE_SUBAGENT_MODEL',
];
const CLAUDE_ALIAS_TIERS = [
  { id: 'fable', baseLabel: 'Claude Fable', envKey: 'ANTHROPIC_DEFAULT_FABLE_MODEL', fallbackDesc: 'Flagship alias for deep reasoning and complex tasks' },
  { id: 'opus', baseLabel: 'Claude Opus', envKey: 'ANTHROPIC_DEFAULT_OPUS_MODEL', fallbackDesc: 'Most capable model for complex architecture and reasoning' },
  { id: 'sonnet', baseLabel: 'Claude Sonnet', envKey: 'ANTHROPIC_DEFAULT_SONNET_MODEL', fallbackDesc: 'Balanced speed and quality for daily coding tasks' },
  { id: 'haiku', baseLabel: 'Claude Haiku', envKey: 'ANTHROPIC_DEFAULT_HAIKU_MODEL', fallbackDesc: 'Fast lightweight model for quick edits and lookups', efforts: ['low', 'medium', 'high'] },
];

function readAllowed(file, parse, { maxBytes = 1024 * 1024, refresh = false, fallback = {} } = {}) {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > maxBytes) return structuredClone(fallback);
    const stamp = stat.mtimeMs + ':' + stat.size;
    if (!refresh && cache.get(file)?.stamp === stamp) return structuredClone(cache.get(file).value);
    const value = parse(readFileSync(file, 'utf8'));
    cache.set(file, { stamp, value });
    return structuredClone(value);
  } catch { return structuredClone(fallback); }
}

// Skip non-whitelisted JSON values without constructing their objects or strings.
export function extractModelFields(text, allowed = ['model', 'small_model']) {
  let index = 0;
  const result = {};
  function whitespace() {
    while (index < text.length) {
      if (/\s/.test(text[index])) { index++; continue; }
      if (text.slice(index, index + 2) === '//') { index = text.indexOf('\n', index + 2); if (index < 0) index = text.length; continue; }
      if (text.slice(index, index + 2) === '/*') { const end = text.indexOf('*/', index + 2); index = end < 0 ? text.length : end + 2; continue; }
      break;
    }
  }
  function stringEnd() {
    index++;
    while (index < text.length) {
      if (text[index] === '\\') { index += 2; continue; }
      if (text[index++] === '"') return;
    }
    throw new Error('Unterminated string');
  }
  try {
    whitespace();
    if (text[index++] !== '{') return {};
    for (;;) {
      whitespace();
      if (text[index] === '}') return result;
      if (text[index] !== '"') return {};
      const keyStart = index;
      stringEnd();
      const key = JSON.parse(text.slice(keyStart, index));
      whitespace();
      if (text[index++] !== ':') return {};
      whitespace();
      const valueStart = index;
      if (text[index] === '"') {
        stringEnd();
        if (allowed.includes(key)) {
          const value = JSON.parse(text.slice(valueStart, index));
          if (safeName(value)) result[key] = value;
        }
      } else {
        let depth = 0;
        while (index < text.length) {
          whitespace();
          const char = text[index];
          if (char === '"') { stringEnd(); continue; }
          if (!depth && (char === ',' || char === '}')) break;
          if (char === '{' || char === '[') depth++;
          if (char === '}' || char === ']') depth--;
          index++;
        }
      }
      whitespace();
      if (text[index] === '}') return result;
      if (text[index++] !== ',') return {};
    }
  } catch { return {}; }
}

// Track multiline literals and arrays without parsing their contents as configuration fields.
function* tomlStatementLines(text) {
  let quote = '';
  let depth = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!quote && depth === 0) yield line;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (quote) {
        if (quote[0] === '"' && ch === '\\') { i++; continue; }
        if (line.startsWith(quote, i)) {
          i += quote.length - 1;
          if (quote.length === 3) while (line[i + 1] === ch) i++;
          quote = '';
        }
      } else if (ch === '#') break;
      else if (ch === '"' || ch === "'") {
        quote = line.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        i += quote.length - 1;
      } else if (ch === '[' || ch === '{') depth++;
      else if (ch === ']' || ch === '}') depth = Math.max(0, depth - 1);
    }
    if (quote.length === 1) quote = '';
  }
}

export function extractCodexModels(text) {
  const result = { default: {}, profiles: Object.create(null) };
  let section = result.default;
  for (const line of tomlStatementLines(text)) {
    if (line.trimStart().startsWith('[')) {
      const table = line.match(/^\s*\[([^\]]+)\]\s*(?:#.*)?$/);
      const profile = table?.[1].match(/^profiles\.(?:([a-zA-Z0-9_-]+)|"([a-zA-Z0-9_.-]+)")$/);
      const name = profile?.[1] || profile?.[2];
      section = name ? (result.profiles[name] ??= {}) : null;
      continue;
    }
    const field = section && line.match(/^\s*(model|model_reasoning_effort|model_catalog_json)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/);
    if (!field) continue;
    try {
      const value = field[2][0] === '"' ? JSON.parse(field[2]) : field[2].slice(1, -1);
      if (field[1] === 'model_catalog_json') {
        if (safeCatalogPath(value)) section.model_catalog_json = value.trim();
      } else if (safeName(value)) {
        section[field[1]] = value;
      }
    } catch {}
  }
  return result;
}

function opencodeConfigPaths(home, env) {
  return [
    path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode/opencode.json'),
    path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode/opencode.jsonc'),
    path.join(home, '.opencode/opencode.json'),
    env.APPDATA && path.join(env.APPDATA, 'opencode/opencode.json'),
  ].filter(Boolean);
}

function resolveCodexCatalogPath(codexDir, rawPath, home) {
  if (!safeCatalogPath(rawPath)) return null;
  const trimmed = rawPath.trim();
  const candidate = (trimmed.startsWith('~/') || trimmed.startsWith('~\\'))
    ? path.join(home, trimmed.slice(2))
    : (path.isAbsolute(trimmed) ? path.normalize(trimmed) : path.join(codexDir, trimmed));
  return isPathInside(codexDir, candidate) ? candidate : null;
}

function collectCodexCustomCatalogFiles(codexConfig, codexDir, home) {
  const files = [];
  const seen = new Set();
  const add = raw => {
    const resolved = resolveCodexCatalogPath(codexDir, raw, home);
    if (resolved && !seen.has(resolved)) { seen.add(resolved); files.push(resolved); }
  };
  add(codexConfig.default?.model_catalog_json);
  for (const fields of Object.values(codexConfig.profiles || {})) add(fields?.model_catalog_json);
  return files;
}

function extractClaudeSettings(text) {
  const models = [];
  const seen = new Set();
  const aliasTargets = Object.create(null);
  const modelEfforts = Object.create(null);
  let effortLevel = null;
  const push = value => {
    if (safeName(value) && !seen.has(value)) { seen.add(value); models.push(value); }
  };
  const top = extractModelFields(text, ['model', 'effortLevel']);
  if (top.model) push(top.model);
  if (top.effortLevel && EFFORT_SET.has(top.effortLevel)) effortLevel = top.effortLevel;
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const envObj = parsed.env && typeof parsed.env === 'object' && !Array.isArray(parsed.env) ? parsed.env : null;
      if (envObj) {
        for (const key of CLAUDE_ENV_MODEL_KEYS) {
          if (Object.hasOwn(envObj, key) && typeof envObj[key] === 'string') push(envObj[key]);
        }
        for (const tier of CLAUDE_ALIAS_TIERS) {
          if (Object.hasOwn(envObj, tier.envKey) && typeof envObj[tier.envKey] === 'string' && safeName(envObj[tier.envKey])) {
            aliasTargets[tier.id] = envObj[tier.envKey];
          }
        }
      }
      const ms = parsed.modelSettings && typeof parsed.modelSettings === 'object' && !Array.isArray(parsed.modelSettings) ? parsed.modelSettings : null;
      if (ms) {
        for (const [modelId, cfg] of Object.entries(ms)) {
          if (!safeName(modelId) || !cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
          const eff = typeof cfg.effortLevel === 'string' && EFFORT_SET.has(cfg.effortLevel) ? cfg.effortLevel : null;
          if (eff) modelEfforts[modelId] = eff;
        }
      }
    }
  } catch {}
  return { models, aliasTargets, modelEfforts, effortLevel };
}

export function parseAgyModelsOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return [];
  const grouped = new Map();
  const order = [];
  const standaloneSeen = new Set();
  for (const rawLine of stdout.split(/\r?\n/)) {
    const clean = rawLine.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!clean) continue;
    const tab = clean.indexOf('\t');
    const id = (tab > 0 ? clean.slice(0, tab) : clean).trim();
    const label = (tab > 0 ? clean.slice(tab + 1) : id).trim();
    if (!safeName(id) || /\s/.test(id)) continue;
    const idMatch = id.match(/^(.*)-(none|minimal|low|medium|high|xhigh|max|ultra)$/i);
    const labelMatch = label.match(/^(.*?)\s*\((none|minimal|low|medium|high|xhigh|max|ultra)\)\s*$/i);
    const baseId = idMatch?.[1] || '';
    const effort = idMatch?.[2]?.toLowerCase() || '';
    const labelEffortMatches = tab < 0 || (labelMatch && labelMatch[2].toLowerCase() === effort);
    if (idMatch && safeName(baseId) && EFFORT_SET.has(effort) && labelEffortMatches) {
      let entry = grouped.get(baseId);
      if (!entry) {
        entry = {
          kind: 'group',
          id: baseId,
          label: (labelMatch?.[1] || baseId).trim() || baseId,
          defaultEffort: effort,
          efforts: [],
          effortModelIds: Object.create(null),
        };
        grouped.set(baseId, entry);
        order.push(entry);
      }
      if (!entry.efforts.includes(effort)) entry.efforts.push(effort);
      entry.effortModelIds[effort] = id;
    } else {
      if (standaloneSeen.has(id)) continue;
      standaloneSeen.add(id);
      order.push({
        kind: 'single',
        id,
        label: label || id,
        defaultEffort: null,
        efforts: [],
      });
    }
  }
  return order.map(entry => {
    const supportedEfforts = sortEfforts(entry.efforts);
    return {
      id: entry.id,
      label: entry.label,
      description: supportedEfforts.length ? `agy /model · 支持 ${supportedEfforts.join(' / ')}` : 'agy /model',
      defaultEffort: entry.defaultEffort,
      supportedEfforts,
      ...(entry.effortModelIds ? { effortModelIds: { ...entry.effortModelIds } } : {}),
      group: 'agy CLI (/model)',
    };
  });
}

function queryAgyCliModels(home, env, refresh) {
  if (refresh) clearExecutableCache();
  const resolved = resolveExecutable('agy', env);
  if (!resolved) return [];
  const now = Date.now();
  const key = `${resolved}\0${home}`;
  const cached = agyCliCache.get(key);
  const ttl = cached?.ok ? AGY_CACHE_TTL_MS : CLI_FAILURE_TTL_MS;
  if (!refresh && cached && now - cached.fetchedAt < ttl) {
    return structuredClone(cached.models);
  }
  const diskModels = !refresh ? readDiskCatalog('antigravity', resolved, home) : null;
  if (diskModels) { agyCliCache.set(key, { fetchedAt: now, models: diskModels, ok: true }); return structuredClone(diskModels); }
  let models = [];
  let ok = false;
  try {
    const prepared = prepareSpawn(resolved, ['models'], env);
    const result = spawnSync(prepared.command, prepared.args, {
      env,
      encoding: 'utf8',
      timeout: 8000,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...prepared.options,
    });
    if (result.status === 0 && typeof result.stdout === 'string') {
      models = parseAgyModelsOutput(result.stdout);
      ok = models.length > 0;
    }
  } catch {}
  if (!ok && cached?.ok && cached.models.length) {
    agyCliCache.set(key, { fetchedAt: now, models: cached.models, ok: false });
    return structuredClone(cached.models);
  }
  agyCliCache.set(key, { fetchedAt: now, models, ok });
  if (ok) writeDiskCatalog('antigravity', resolved, home, models);
  return structuredClone(models);
}

export function discoverVariants({ env = process.env } = {}) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const codexDir = path.join(home, '.codex');
  const variants = { codex: [], claude: [], opencode: [] };
  const codex = readAllowed(path.join(codexDir, 'config.toml'), extractCodexModels);
  const codexSeen = new Set();
  for (const [profile, fields] of [['', codex.default || {}], ...Object.entries(codex.profiles || {})]) {
    if (!fields.model && !fields.model_reasoning_effort) continue;
    const name = !profile ? fields.model || 'local' : profile;
    const rawId = 'codex-' + slug(name);
    const id = rawId === 'codex-default' ? 'codex-profile-default' : rawId;
    if (codexSeen.has(id)) continue;
    codexSeen.add(id);
    variants.codex.push({ id, label: name, model: fields.model || null,
      profile: profile || null, reasoningEffort: fields.model_reasoning_effort || null, source: 'detected', enabled: true });
  }
  for (const catalogFile of collectCodexCustomCatalogFiles(codex, codexDir, home)) {
    const entries = readAllowed(catalogFile, parseCodexModelsCache, { maxBytes: CODEX_MODELS_MAX_BYTES, fallback: [] });
    let added = 0;
    for (const entry of entries) {
      if (entry.visibility === 'hide' || added >= 16) continue;
      const id = 'codex-' + slug(entry.id);
      if (codexSeen.has(id)) continue;
      codexSeen.add(id);
      variants.codex.push({
        id,
        label: entry.label || entry.id,
        model: entry.id,
        profile: null,
        reasoningEffort: entry.defaultEffort || null,
        source: 'detected',
        enabled: true,
      });
      added++;
    }
  }
  const claudeSettings = readAllowed(path.join(home, '.claude/settings.json'), extractClaudeSettings, {
    fallback: { models: [], aliasTargets: {}, modelEfforts: {}, effortLevel: null },
  });
  for (const model of claudeSettings.models) {
    const id = 'claude-' + slug(model);
    if (!variants.claude.some(variant => variant.id === id)) {
      variants.claude.push({
        id,
        label: model,
        model,
        reasoningEffort: claudeSettings.modelEfforts[model] || claudeSettings.effortLevel || null,
        source: 'detected',
        enabled: true,
      });
    }
  }
  for (const file of opencodeConfigPaths(home, env)) {
    const fields = readAllowed(file, extractModelFields);
    for (const [kind, model] of Object.entries(fields)) {
      const id = 'opencode-' + slug(model);
      if (!variants.opencode.some(variant => variant.id === id)) variants.opencode.push({ id, label: model + (kind === 'small_model' ? ' (small)' : ''), model, source: 'detected', enabled: true });
    }
  }
  return variants;
}

function parseCodexModelsCache(text) {
  try {
    const parsed = JSON.parse(text);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.models)) return [];
    const items = [];
    for (const entry of parsed.models) {
      if (!entry || typeof entry !== 'object' || !safeName(entry.slug)) continue;
      const supportedEfforts = Array.isArray(entry.supported_reasoning_levels)
        ? [...new Set(entry.supported_reasoning_levels
          .map(level => (typeof level === 'string' ? level : level?.effort))
          .filter(effort => typeof effort === 'string' && safeName(effort)))]
        : [];
      const defaultEffort = typeof entry.default_reasoning_level === 'string' && safeName(entry.default_reasoning_level)
        ? entry.default_reasoning_level
        : null;
      items.push({
        id: entry.slug,
        label: redactSecrets(typeof entry.display_name === 'string' && entry.display_name.trim() ? entry.display_name.trim().slice(0, 160) : entry.slug),
        description: redactSecrets(typeof entry.description === 'string' ? entry.description.trim().slice(0, 240) : ''),
        defaultEffort,
        supportedEfforts,
        visibility: typeof entry.visibility === 'string' ? entry.visibility : 'list',
      });
    }
    return items;
  } catch { return []; }
}

function discoverCodexCatalog(home, refresh) {
  const codexDir = path.join(home, '.codex');
  const config = readAllowed(path.join(codexDir, 'config.toml'), extractCodexModels, { refresh });
  const profiles = Object.entries(config.profiles || {}).map(([id, fields]) => ({
    id,
    label: id,
    model: fields.model || null,
    reasoningEffort: fields.model_reasoning_effort || null,
  }));
  const configuredModels = new Map();
  if (config.default?.model) configuredModels.set(config.default.model, config.default.model_reasoning_effort || null);
  for (const profile of profiles) {
    if (profile.model && !configuredModels.has(profile.model)) configuredModels.set(profile.model, profile.reasoningEffort || null);
  }
  const models = [];
  const seen = new Set();
  const customFiles = collectCodexCustomCatalogFiles(config, codexDir, home);
  let hasCustomEntries = false;
  for (const catalogFile of customFiles) {
    const customEntries = readAllowed(catalogFile, parseCodexModelsCache, {
      maxBytes: CODEX_MODELS_MAX_BYTES,
      refresh,
      fallback: [],
    });
    for (const entry of customEntries) {
      if (entry.visibility === 'hide' && !configuredModels.has(entry.id)) continue;
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      hasCustomEntries = true;
      models.push({
        id: entry.id,
        label: entry.label,
        description: entry.description || `来自 ${path.basename(catalogFile)}`,
        defaultEffort: configuredModels.get(entry.id) || entry.defaultEffort,
        supportedEfforts: entry.supportedEfforts,
        group: '自定义目录',
      });
    }
  }
  if (!hasCustomEntries) {
    const cachedEntries = readAllowed(path.join(codexDir, 'models_cache.json'), parseCodexModelsCache, {
      maxBytes: CODEX_MODELS_MAX_BYTES,
      refresh,
      fallback: [],
    });
    for (const entry of cachedEntries) {
      if (entry.visibility === 'hide' && !configuredModels.has(entry.id)) continue;
      if (seen.has(entry.id)) continue;
      seen.add(entry.id);
      models.push({
        id: entry.id,
        label: entry.label,
        description: entry.description,
        defaultEffort: configuredModels.get(entry.id) || entry.defaultEffort,
        supportedEfforts: entry.supportedEfforts,
        group: 'Codex',
      });
    }
  }
  for (const [modelId, effort] of configuredModels.entries()) {
    if (seen.has(modelId)) continue;
    seen.add(modelId);
    models.push({
      id: modelId,
      label: modelId,
      description: 'Configured in ~/.codex/config.toml',
      defaultEffort: effort,
      supportedEfforts: effort ? [effort] : [],
      group: 'Codex',
    });
  }
  return { models, profiles, capabilities: [...CAPABILITIES] };
}

function queryOpencodeCliModels(home, env, refresh) {
  if (refresh) clearExecutableCache();
  const resolved = resolveExecutable('opencode', env);
  if (!resolved) return [];
  const now = Date.now();
  const key = `${resolved}\0${home}`;
  const cached = opencodeCliCache.get(key);
  const ttl = cached?.ok ? OPENCODE_CACHE_TTL_MS : CLI_FAILURE_TTL_MS;
  if (!refresh && cached && now - cached.fetchedAt < ttl) {
    return structuredClone(cached.models);
  }
  const diskModels = !refresh ? readDiskCatalog('opencode', resolved, home) : null;
  if (diskModels) { opencodeCliCache.set(key, { fetchedAt: now, models: diskModels, ok: true }); return structuredClone(diskModels); }
  const models = [];
  const seen = new Set();
  let ok = false;
  try {
    const prepared = prepareSpawn(resolved, ['models'], env);
    const result = spawnSync(prepared.command, prepared.args, {
      env,
      encoding: 'utf8',
      timeout: 8000,
      maxBuffer: 4 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      ...prepared.options,
    });
    if (result.status === 0 && typeof result.stdout === 'string') {
      for (const rawLine of result.stdout.split(/\r?\n/)) {
        const line = rawLine.replace(/\x1b\[[0-9;]*m/g, '').trim();
        if (!line || !line.includes('/') || /\s/.test(line) || !safeName(line) || seen.has(line)) continue;
        seen.add(line);
        const slash = line.indexOf('/');
        const group = line.slice(0, slash) || 'OpenCode';
        models.push({
          id: line,
          label: line,
          description: '',
          defaultEffort: null,
          supportedEfforts: [],
          group,
        });
      }
      ok = models.length > 0;
    }
  } catch {}
  if (!ok && cached?.ok && cached.models.length) {
    opencodeCliCache.set(key, { fetchedAt: now, models: cached.models, ok: false });
    return structuredClone(cached.models);
  }
  opencodeCliCache.set(key, { fetchedAt: now, models, ok });
  if (ok) writeDiskCatalog('opencode', resolved, home, models);
  return structuredClone(models);
}

function discoverOpencodeCatalog(home, env, refresh) {
  const cliModels = queryOpencodeCliModels(home, env, refresh);
  const models = [...cliModels];
  const seen = new Set(models.map(item => item.id));
  for (const file of opencodeConfigPaths(home, env)) {
    const fields = readAllowed(file, extractModelFields, { refresh });
    for (const [kind, model] of Object.entries(fields)) {
      if (!safeName(model) || seen.has(model)) continue;
      seen.add(model);
      const slash = model.indexOf('/');
      models.push({
        id: model,
        label: model,
        description: kind === 'small_model' ? 'Configured small_model' : 'Configured default model',
        defaultEffort: null,
        supportedEfforts: [],
        group: slash > 0 ? model.slice(0, slash) : 'Configured',
      });
    }
  }
  return { models, profiles: [], capabilities: [...CAPABILITIES] };
}

function discoverClaudeCatalog(home, env, refresh) {
  const claudeEfforts = ['low', 'medium', 'high', 'xhigh', 'max'];
  const settings = readAllowed(path.join(home, '.claude/settings.json'), extractClaudeSettings, {
    refresh,
    fallback: { models: [], aliasTargets: {}, modelEfforts: {}, effortLevel: null },
  });
  const models = CLAUDE_ALIAS_TIERS.map(tier => {
    const mapped = (safeName(env[tier.envKey]) ? env[tier.envKey] : null) || settings.aliasTargets[tier.id] || null;
    return {
      id: tier.id,
      label: mapped ? `${tier.baseLabel} → ${mapped}` : tier.baseLabel,
      description: mapped ? `本地 /model 别名映射至 ${mapped}` : tier.fallbackDesc,
      defaultEffort: settings.effortLevel || null,
      supportedEfforts: [...(tier.efforts || claudeEfforts)],
      group: 'Aliases',
    };
  });
  const seen = new Set(models.map(item => item.id));
  const configuredCandidates = [
    ...settings.models.map(m => [m, 'Configured in ~/.claude/settings.json']),
    [env.ANTHROPIC_MODEL, 'Configured via ANTHROPIC_MODEL'],
    ...Object.keys(settings.modelEfforts).map(m => [m, 'Configured in ~/.claude/settings.json (modelSettings)']),
  ];
  for (const [candidate, description] of configuredCandidates) {
    if (safeName(candidate) && !seen.has(candidate)) {
      seen.add(candidate);
      models.push({
        id: candidate,
        label: candidate,
        description,
        defaultEffort: settings.modelEfforts[candidate] || settings.effortLevel || null,
        supportedEfforts: [...claudeEfforts],
        group: 'Configured',
      });
    }
  }
  return { models, profiles: [], capabilities: [...CAPABILITIES] };
}

function discoverAntigravityCatalog(home, env, refresh) {
  const cliModels = queryAgyCliModels(home, env, refresh);
  const nativeGroup = cliModels.length ? 'Host 原生 Subagent' : 'Antigravity';
  const nativeModels = [
    { id: 'inherit', label: 'Inherit (Follow Coordinator)', description: 'Use the coordinator conversation default model', defaultEffort: null, supportedEfforts: [], group: nativeGroup },
    { id: 'pro', label: 'Pro', description: 'High-capability model for complex tasks', defaultEffort: null, supportedEfforts: [], group: nativeGroup },
    { id: 'flash', label: 'Flash', description: 'Fast balanced model for general tasks', defaultEffort: null, supportedEfforts: [], group: nativeGroup },
    { id: 'flash_lite', label: 'Flash Lite', description: 'Ultra-fast lightweight model', defaultEffort: null, supportedEfforts: [], group: nativeGroup },
  ];
  return {
    models: [...cliModels, ...nativeModels],
    profiles: [],
    capabilities: [...CAPABILITIES],
  };
}

function parseOpencodeModels(text) {
  const models = [];
  const seen = new Set();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.replace(/\x1b\[[0-9;]*m/g, '').trim();
    if (!line || !line.includes('/') || /\s/.test(line) || !safeName(line) || seen.has(line)) continue;
    seen.add(line);
    models.push({ id: line, label: line, description: '', defaultEffort: null, supportedEfforts: [], group: line.slice(0, line.indexOf('/')) || 'OpenCode' });
  }
  return models;
}

async function discoverCliCatalogAsync(engine, env, home, refresh) {
  const bin = engine === 'antigravity' ? 'agy' : 'opencode';
  const resolved = resolveExecutable(bin, env);
  if (!resolved) return [];
  const memKey = `${resolved}\0${home}`;
  const memCache = engine === 'antigravity' ? agyCliCache : opencodeCliCache;
  const now = Date.now();
  const existingMem = memCache.get(memKey);
  const ttl = existingMem?.ok ? (engine === 'antigravity' ? AGY_CACHE_TTL_MS : OPENCODE_CACHE_TTL_MS) : CLI_FAILURE_TTL_MS;
  if (!refresh && existingMem && now - existingMem.fetchedAt < ttl) return structuredClone(existingMem.models);
  const diskModels = !refresh ? readDiskCatalog(engine, resolved, home) : null;
  if (diskModels) {
    memCache.set(memKey, { fetchedAt: now, models: diskModels, ok: true });
    return structuredClone(diskModels);
  }
  let models = [];
  let ok = false;
  try {
    const prepared = prepareSpawn(resolved, ['models'], env);
    const { stdout } = await execFileAsync(prepared.command, prepared.args, {
      env, encoding: 'utf8', timeout: 8000,
      maxBuffer: engine === 'antigravity' ? 2 * 1024 * 1024 : 4 * 1024 * 1024,
      windowsHide: true, ...prepared.options,
    });
    models = engine === 'antigravity' ? parseAgyModelsOutput(stdout) : parseOpencodeModels(stdout);
    ok = models.length > 0;
  } catch {}
  if (!ok) {
    const fallback = (existingMem?.ok && existingMem.models.length ? existingMem.models : null)
      || (!refresh ? readDiskCatalog(engine, resolved, home) : null)
      || [];
    memCache.set(memKey, { fetchedAt: Date.now(), models: fallback, ok: false });
    return structuredClone(fallback);
  }
  writeDiskCatalog(engine, resolved, home, models);
  memCache.set(memKey, { fetchedAt: Date.now(), models, ok: true });
  return structuredClone(models);
}

export async function discoverModelCatalogAsync({ env = process.env, refresh = false, engine } = {}) {
  if (refresh) clearExecutableCache();
  const home = env.HOME || env.USERPROFILE || homedir();
  const requested = engine ? [engine] : ['antigravity', 'opencode'];
  await Promise.all(requested.filter(id => id === 'antigravity' || id === 'opencode')
    .map(id => discoverCliCatalogAsync(id, env, home, refresh)));
  return discoverModelCatalog({ env, refresh, engine, _cliPrefetched: true });
}

export function discoverModelCatalog({ env = process.env, refresh = false, engine, _cliPrefetched = false } = {}) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const cliRefresh = _cliPrefetched ? false : refresh;
  const all = {
    antigravity: () => discoverAntigravityCatalog(home, env, cliRefresh),
    claude: () => discoverClaudeCatalog(home, env, refresh),
    codex: () => discoverCodexCatalog(home, refresh),
    opencode: () => discoverOpencodeCatalog(home, env, cliRefresh),
    dsh: () => ({ models: [], profiles: [], capabilities: [...CAPABILITIES] }),
    pi: () => ({ models: [], profiles: [], capabilities: [...CAPABILITIES] }),
  };
  if (engine && Object.hasOwn(all, engine)) {
    return { [engine]: all[engine]() };
  }
  return Object.fromEntries(Object.entries(all).map(([id, fn]) => [id, fn()]));
}
