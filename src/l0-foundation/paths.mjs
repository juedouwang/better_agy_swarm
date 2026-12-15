import { createHash } from 'node:crypto';
import { realpathSync, lstatSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

function sameFileUrl(a, b) {
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

export function isMainModule(url, entry = process.argv[1]) {
  if (!entry) return false;
  if (sameFileUrl(url, pathToFileURL(entry).href)) return true;
  try { return sameFileUrl(url, pathToFileURL(realpathSync(entry)).href); }
  catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

const WINDOWS_RESERVED_ID_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const FORBIDDEN_ID_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isSafeId(id) {
  if (typeof id !== 'string' || !id || id.length > 64) return false;
  if (/[A-Z]/.test(id) || id.includes('..') || /[\s/\\<>:"|?*\x00-\x1f\x7f]/.test(id)) return false;
  if (id.startsWith('.') || id.endsWith('.') || id.startsWith('-')) return false;
  if (WINDOWS_RESERVED_ID_RE.test(id)) return false;
  return /^[\p{Ll}\p{Lo}\p{N}][\p{Ll}\p{Lo}\p{N}._-]{0,63}$/u.test(id);
}

export function deriveProjectSwarmName(repoRoot) {
  if (!repoRoot || typeof repoRoot !== 'string') return '';
  let resolved;
  try { resolved = realpathSync(repoRoot); } catch { resolved = path.resolve(repoRoot); }
  return path.basename(resolved).trim();
}

export function deriveProjectSwarmId(repoRoot, { disambiguate = false } = {}) {
  const key = normalizeRepoKey(repoRoot);
  const hash = createHash('sha256').update(key).digest('hex').slice(0, 6);
  const rawName = deriveProjectSwarmName(repoRoot).toLowerCase();
  let slug = rawName
    .replace(/[\s/\\<>:"|?*\x00-\x1f\x7f]+/g, '-')
    .replace(/[^\p{Ll}\p{Lo}\p{N}._-]+/gu, '-')
    .replace(/\.{2,}/g, '.')
    .replace(/-{2,}/g, '-')
    .replace(/^[._-]+|[._-]+$/g, '');
  if (!slug || WINDOWS_RESERVED_ID_RE.test(slug) || FORBIDDEN_ID_KEYS.has(slug)) {
    slug = `project-${hash}`;
  }
  const base = slug.slice(0, disambiguate ? 56 : 64).replace(/[._-]+$/g, '') || `project-${hash}`;
  const candidate = disambiguate ? `${base}-${hash}` : base;
  return isSafeId(candidate) ? candidate : `project-${hash}`;
}

export function assertSafeId(id) {
  if (!isSafeId(id)) throw new Error(`Unsafe ID: ${String(id)}`);
  return id;
}

export function isSafeMemberName(name) {
  return typeof name === 'string' && /^[a-z0-9][a-z0-9_-]{0,31}$/.test(name)
    && !/\s/.test(name) && name !== 'all' && name !== 'coordinator' && !name.startsWith('coordinator-');
}

export function getDataRoot(env = process.env) {
  return path.resolve(env.BSWARM_DATA_DIR || env.PLUGIN_DATA || path.join(env.HOME || env.USERPROFILE || homedir(), '.gemini/antigravity/plugin_data/better-agy-swarm'));
}
export function getSwarmsRoot(env = process.env) { return path.join(getDataRoot(env), 'swarms'); }
export function getSwarmDir(swarmId, env = process.env) { return path.join(getSwarmsRoot(env), assertSafeId(swarmId)); }
export function getWorktreesRoot(env = process.env) { return path.join(getDataRoot(env), 'worktrees'); }
export function getConvIndexPath(env = process.env) { return path.join(getDataRoot(env), 'conv-index.json'); }
export function getRepoIndexPath(env = process.env) { return path.join(getDataRoot(env), 'repo-index.json'); }
export function normalizeRepoKey(repoRoot) {
  let resolved;
  try { resolved = realpathSync(repoRoot); } catch { resolved = path.resolve(repoRoot); }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
export function getConcurrencyRoot(env = process.env) { return path.join(getDataRoot(env), 'slots'); }

// Resolve existing ancestors so symlinks cannot hide an escape in a missing leaf.
export function canonicalPath(value) {
  let current = path.resolve(value);
  const missing = [];
  for (;;) {
    try { return path.resolve(realpathSync(current), ...missing); }
    catch (error) {
      if (error.code !== 'ENOENT') throw error;
      try { lstatSync(current); throw new Error('Unresolvable existing path'); }
      catch (statError) { if (statError.code !== 'ENOENT') throw statError; }
      const parent = path.dirname(current);
      if (parent === current) throw error;
      missing.unshift(path.basename(current));
      current = parent;
    }
  }
}

export function isPathInside(parent, target) {
  try {
    const relative = path.relative(canonicalPath(parent), canonicalPath(target));
    return relative !== '' && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  } catch { return false; }
}
