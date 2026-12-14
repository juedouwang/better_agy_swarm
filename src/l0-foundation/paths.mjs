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

export function isSafeId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(id) && !id.includes('..') && !/\s/.test(id);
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
