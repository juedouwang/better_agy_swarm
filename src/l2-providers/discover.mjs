import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

const cache = new Map();
const safeName = value => typeof value === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._:/@+ -]{0,159}$/.test(value);
const slug = value => String(value).toLowerCase().replace(/[^a-z0-9.-]+/g, '-').replace(/\.{2,}/g, '.').slice(0, 48).replace(/[.-]+$/, '') || 'local';

function readAllowed(file, parse) {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 1024 * 1024) return {};
    const stamp = stat.mtimeMs + ':' + stat.size;
    if (cache.get(file)?.stamp === stamp) return structuredClone(cache.get(file).value);
    const value = parse(readFileSync(file, 'utf8'));
    cache.set(file, { stamp, value });
    return structuredClone(value);
  } catch { return {}; }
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
    const field = section && line.match(/^\s*(model|model_reasoning_effort)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')\s*(?:#.*)?$/);
    if (!field) continue;
    try {
      const value = field[2][0] === '"' ? JSON.parse(field[2]) : field[2].slice(1, -1);
      if (safeName(value)) section[field[1]] = value;
    } catch {}
  }
  return result;
}

export function discoverVariants({ env = process.env } = {}) {
  const home = env.HOME || env.USERPROFILE || homedir();
  const variants = { codex: [], claude: [], opencode: [] };
  const codex = readAllowed(path.join(home, '.codex/config.toml'), extractCodexModels);
  for (const [profile, fields] of [['', codex.default || {}], ...Object.entries(codex.profiles || {})]) {
    if (!fields.model && !fields.model_reasoning_effort) continue;
    const name = !profile ? fields.model || 'local' : profile;
    variants.codex.push({ id: 'codex-' + slug(name), label: name, model: fields.model || null,
      profile: profile || null, reasoningEffort: fields.model_reasoning_effort || null, source: 'detected', enabled: true });
  }
  const claude = readAllowed(path.join(home, '.claude/settings.json'), text => extractModelFields(text, ['model']));
  if (claude.model) variants.claude.push({ id: 'claude-' + slug(claude.model), label: claude.model, model: claude.model, source: 'detected', enabled: true });
  const opencodePaths = [
    path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode/opencode.json'),
    path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode/opencode.jsonc'),
    path.join(home, '.opencode/opencode.json'),
    env.APPDATA && path.join(env.APPDATA, 'opencode/opencode.json'),
  ].filter(Boolean);
  for (const file of opencodePaths) {
    const fields = readAllowed(file, extractModelFields);
    for (const [kind, model] of Object.entries(fields)) {
      const id = 'opencode-' + slug(model);
      if (!variants.opencode.some(variant => variant.id === id)) variants.opencode.push({ id, label: model + (kind === 'small_model' ? ' (small)' : ''), model, source: 'detected', enabled: true });
    }
  }
  return variants;
}
