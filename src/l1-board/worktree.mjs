import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import { assertSafeId, isSafeMemberName, getWorktreesRoot, isPathInside } from '../l0-foundation/paths.mjs';
import { writeJsonAtomic, readJsonSafe } from '../l0-foundation/fs-atomic.mjs';

function gitEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
}
function git(dir, args) {
  return execFileSync('git', ['--literal-pathspecs', '-C', dir, ...args], {
    encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024,
  }).trimEnd();
}
function normPath(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}
export function isGitRepo(dir) {
  try { return git(dir, ['rev-parse', '--is-inside-work-tree']) === 'true'; } catch { return false; }
}
export function getRepoRoot(dir) { return realpathSync(git(dir, ['rev-parse', '--show-toplevel'])); }
export function getHeadCommit(dir) { return git(dir, ['rev-parse', '--verify', 'HEAD^{commit}']); }
function exactRepo(dir) {
  const root = realpathSync(dir);
  if (normPath(getRepoRoot(root)) !== normPath(root)) throw new Error('Workspace must be a repository root');
  return root;
}
function markerPath(workspace) { return path.join(git(workspace, ['rev-parse', '--absolute-git-dir']), 'bswarm-workspace.json'); }
function checkedBase(workspace, baseRef) {
  if (typeof baseRef !== 'string' || !baseRef || baseRef.startsWith('-')) throw new Error('Invalid base reference');
  return git(workspace, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]);
}
export function provisionWorkspace({ mode = 'inherit', repoRoot, swarmId, memberName, env = process.env }) {
  assertSafeId(swarmId);
  if (!isSafeMemberName(memberName)) throw new Error('Unsafe member name');
  const root = realpathSync(repoRoot);
  const baseCommit = isGitRepo(root) ? getHeadCommit(root) : null;
  if (mode === 'inherit') return { workspace: root, mode, branch: null, managed: false, baseCommit };
  if (!['share', 'branch'].includes(mode)) throw new Error('Unknown workspace mode');
  exactRepo(root);
  getHeadCommit(root);
  const worktreesRoot = getWorktreesRoot(env);
  const workspace = path.join(worktreesRoot, swarmId, memberName);
  if (!isPathInside(worktreesRoot, workspace) || isPathInside(root, worktreesRoot) || normPath(worktreesRoot) === normPath(root)
      || isPathInside(workspace, root)) throw new Error('Unsafe workspace repository boundary');
  mkdirSync(path.dirname(workspace), { recursive: true });
  if (!isPathInside(worktreesRoot, workspace) || existsSync(workspace)) throw new Error('Workspace path already exists or escapes root');
  const branch = `bswarm/${swarmId.slice(0, 8)}/${memberName}`;
  // Check the branch before any operation that could partially provision a workspace.
  if (mode === 'share') {
    const check = spawnSync('git', ['--literal-pathspecs', '-C', root, 'show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'] });
    if (check.status !== 1) throw new Error('Workspace branch already exists or cannot be checked');
  }
  // Reserve the destination atomically before Git can create any branch.
  mkdirSync(workspace);
  let shareProvisioned = false;
  try {
    if (mode === 'share') {
      git(root, ['worktree', 'add', '-b', branch, '--', workspace, 'HEAD']);
      shareProvisioned = true;
    }
    else {
      git(root, ['clone', '--no-hardlinks', '--', root, workspace]);
      git(workspace, ['checkout', '-b', branch]);
    }
    const result = { workspace: realpathSync(workspace), mode, branch, managed: true, baseCommit };
    writeJsonAtomic(markerPath(workspace), { ...result, repoRoot: root });
    return result;
  } catch (error) {
    if (shareProvisioned) {
      git(root, ['worktree', 'remove', '--force', '--', workspace]);
      git(root, ['branch', '-D', '--', branch]);
    } else if (isPathInside(worktreesRoot, workspace)) rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    throw error;
  }
}
export function getWorkspaceChangeCount(workspace, { baseRef = 'HEAD' } = {}) {
  const root = exactRepo(workspace);
  const base = checkedBase(root, baseRef);
  const tracked = git(root, ['diff', '--name-only', '-z', base, '--']).split('\0').filter(Boolean);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  return new Set([...tracked, ...untracked]).size;
}
export function getWorkspaceDiff(workspace, { baseRef = 'HEAD', maxChars = 20000 } = {}) {
  const root = exactRepo(workspace);
  if (!Number.isSafeInteger(maxChars) || maxChars < 0) throw new Error('Invalid maxChars');
  const base = checkedBase(root, baseRef);
  const statusShort = git(root, ['status', '--short', '--untracked-files=all']);
  const diffStat = git(root, ['diff', '--stat', base, '--']);
  let diff = git(root, ['diff', '--no-ext-diff', '--no-textconv', base, '--']);
  const untracked = git(root, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);
  for (const file of untracked) {
    const result = spawnSync('git', ['--literal-pathspecs', '-C', root, 'diff', '--no-ext-diff', '--no-textconv', '--no-index', '--', '/dev/null', file],
      { encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
    if (result.error || ![0, 1].includes(result.status)) throw result.error || new Error(result.stderr);
    diff += `\n${result.stdout}`;
  }
  const changedFiles = [...new Set([...git(root, ['diff', '--name-only', '-z', base, '--']).split('\0').filter(Boolean), ...untracked])];
  return { statusShort, diffStat, diff: diff.slice(0, maxChars), truncated: diff.length > maxChars, changedFiles };
}
export function cleanupWorkspace({ workspace, mode, repoRoot, branch, managed, env = process.env }) {
  if (!managed) return false;
  if (!['share', 'branch'].includes(mode)) throw new Error('Invalid managed workspace mode');
  if (!isPathInside(getWorktreesRoot(env), workspace)) throw new Error('Refusing cleanup outside worktrees root');
  if (!existsSync(workspace)) return false;
  const root = exactRepo(workspace);
  const origin = exactRepo(repoRoot);
  if (normPath(root) === normPath(origin) || isPathInside(root, origin)) throw new Error('Refusing cleanup of source repository');
  const marker = readJsonSafe(markerPath(root));
  if (!marker || normPath(marker.workspace) !== normPath(root) || normPath(marker.repoRoot) !== normPath(origin) || marker.mode !== mode || marker.branch !== branch
      || !/^bswarm\/[a-z0-9._-]{1,8}\/[a-z0-9][a-z0-9_-]{0,31}$/.test(branch)) throw new Error('Workspace ownership could not be verified');
  if (mode === 'share') {
    const registered = git(origin, ['worktree', 'list', '--porcelain', '-z'])
      .split('\0')
      .filter(entry => entry.startsWith('worktree '))
      .some(entry => normPath(entry.slice('worktree '.length)) === normPath(root));
    if (!registered) throw new Error('Worktree does not belong to repository');
    git(origin, ['worktree', 'remove', '--force', '--', root]);
    git(origin, ['branch', '-D', '--', branch]);
  } else {
    if (normPath(realpathSync(git(root, ['remote', 'get-url', 'origin']))) !== normPath(origin)) throw new Error('Clone origin does not match repository');
    rmSync(root, { recursive: true, maxRetries: 5, retryDelay: 20 });
  }
  const parentDir = path.dirname(root);
  if (isPathInside(getWorktreesRoot(env), parentDir)) {
    try {
      if (readdirSync(parentDir).length === 0) rmSync(parentDir, { recursive: true, force: true });
    } catch {}
  }
  return true;
}
