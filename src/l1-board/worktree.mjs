import { createHash } from 'node:crypto';
import { execFile, execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { assertSafeId, isSafeMemberName, getWorktreesRoot, isPathInside, canonicalPath } from '../l0-foundation/paths.mjs';
import { writeJsonAtomic, readJsonSafe } from '../l0-foundation/fs-atomic.mjs';

function gitEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
}
function git(dir, args) {
  return execFileSync('git', ['--literal-pathspecs', '-C', dir, ...args], {
    encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  }).trimEnd();
}
const execFileAsync = promisify(execFile);

function normPath(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function packedRef(gitDir, ref) {
  try {
    for (const line of readFileSync(path.join(gitDir, 'packed-refs'), 'utf8').split(/\r?\n/)) {
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const split = line.indexOf(' ');
      if (split > 0 && line.slice(split + 1) === ref) return line.slice(0, split);
    }
  } catch {}
  return null;
}

function resolveGitDir(dotGit, repoRoot) {
  if (statSync(dotGit).isDirectory()) return realpathSync(dotGit);
  const content = readFileSync(dotGit, 'utf8').trim();
  const match = /^gitdir:\s*(.+)$/i.exec(content);
  if (!match) return null;
  return realpathSync(path.resolve(repoRoot, match[1]));
}

function commonGitDir(gitDir) {
  try { return realpathSync(path.resolve(gitDir, readFileSync(path.join(gitDir, 'commondir'), 'utf8').trim())); }
  catch { return gitDir; }
}

function readHeadFromGitDir(gitDir) {
  const text = readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
  if (/^[a-f0-9]{40}$/i.test(text)) return text.toLowerCase();
  const match = /^ref:\s*(.+)$/.exec(text);
  if (!match) return null;
  const ref = match[1];
  const commonDir = commonGitDir(gitDir);
  for (const base of new Set([gitDir, commonDir])) {
    try {
      const loose = readFileSync(path.join(base, ...ref.split('/')), 'utf8').trim();
      if (/^[a-f0-9]{40}$/i.test(loose)) return loose.toLowerCase();
    } catch {}
  }
  const packed = packedRef(gitDir, ref) || (commonDir !== gitDir ? packedRef(commonDir, ref) : null);
  return packed && /^[a-f0-9]{40}$/i.test(packed) ? packed.toLowerCase() : null;
}

export function readGitHeadFast(dir) {
  let current;
  try { current = realpathSync(dir); } catch { return null; }
  for (;;) {
    const dotGit = path.join(current, '.git');
    try {
      const gitDir = resolveGitDir(dotGit, current);
      if (gitDir) {
        const head = readHeadFromGitDir(gitDir);
        if (head) return { gitDir, repoRoot: current, head };
        break;
      }
    } catch {}
    const parent = path.dirname(current);
    if (parent === current) return null;
    current = parent;
  }
  try {
    const repoRoot = realpathSync(git(dir, ['rev-parse', '--show-toplevel']));
    const gitDir = realpathSync(git(repoRoot, ['rev-parse', '--absolute-git-dir']));
    const head = git(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']);
    return { gitDir, repoRoot, head };
  } catch { return null; }
}

function directMarkerPath(workspace) {
  const dotGit = path.join(workspace, '.git');
  try { return path.join(resolveGitDir(dotGit, workspace), 'bswarm-workspace.json'); }
  catch { return markerPath(workspace); }
}

function branchExists(root, branch) {
  const ref = `refs/heads/${branch}`;
  const fast = readGitHeadFast(root);
  if (fast) {
    const commonDir = commonGitDir(fast.gitDir);
    for (const base of new Set([fast.gitDir, commonDir])) {
      try { statSync(path.join(base, ...ref.split('/'))); return true; } catch {}
      if (packedRef(base, ref)) return true;
    }
  }
  const verify = spawnSync('git', ['--literal-pathspecs', '-C', root, 'show-ref', '--verify', '--quiet', '--', ref], {
    env: gitEnv(), stdio: 'ignore', windowsHide: true,
  });
  return verify.status === 0;
}

function assertWorkspaceTarget({ root, mode, swarmId, memberName, leaseVersion, env }) {
  if (leaseVersion !== undefined && (!Number.isSafeInteger(leaseVersion) || leaseVersion < 1)) throw new Error('Invalid leaseVersion');
  const leaseName = leaseVersion === undefined ? memberName : `${memberName}-L${leaseVersion}`;
  const worktreesRoot = getWorktreesRoot(env);
  const workspace = path.join(worktreesRoot, swarmId, leaseName);
  if (!isPathInside(worktreesRoot, workspace) || isPathInside(root, worktreesRoot) || normPath(worktreesRoot) === normPath(root)
      || isPathInside(workspace, root)) throw new Error('Unsafe workspace repository boundary');
  mkdirSync(path.dirname(workspace), { recursive: true });
  if (!isPathInside(worktreesRoot, workspace) || existsSync(workspace)) throw new Error('Workspace path already exists or escapes root');
  const asciiSlug = swarmId.toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^[._-]+|[._-]+$/g, '').slice(0, 8);
  const branchTag = asciiSlug || createHash('sha256').update(swarmId).digest('hex').slice(0, 8);
  return { worktreesRoot, workspace, branch: `bswarm/${branchTag}/${leaseName}` };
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
export function provisionWorkspace({ mode = 'inherit', repoRoot, swarmId, memberName, leaseVersion, env = process.env }) {
  assertSafeId(swarmId);
  if (leaseVersion !== undefined && (!Number.isSafeInteger(leaseVersion) || leaseVersion < 1)) throw new Error('Invalid leaseVersion');
  if (!isSafeMemberName(memberName)) throw new Error('Unsafe member name');
  const root = realpathSync(repoRoot);
  const fast = readGitHeadFast(root);
  const baseCommit = fast?.head || null;
  if (mode === 'inherit') return { workspace: root, mode, branch: null, managed: false, baseCommit };
  if (!['share', 'branch'].includes(mode)) throw new Error('Unknown workspace mode');
  exactRepo(root);
  if (!baseCommit) throw new Error('Workspace must be a repository root');
  const { worktreesRoot, workspace, branch } = assertWorkspaceTarget({ root, mode, swarmId, memberName, leaseVersion, env });
  if (mode === 'share' && branchExists(root, branch)) throw new Error('Workspace branch already exists or cannot be checked');
  mkdirSync(workspace);
  let branchCreated = false;
  try {
    if (mode === 'share') {
      git(root, ['worktree', 'add', '-b', branch, '--', workspace, 'HEAD']);
      branchCreated = true;
    } else {
      git(root, ['clone', '--no-hardlinks', '--', root, workspace]);
      git(workspace, ['checkout', '-b', branch]);
    }
    const result = { workspace: realpathSync(workspace), mode, branch, managed: true, baseCommit };
    writeJsonAtomic(directMarkerPath(workspace), { ...result, repoRoot: root });
    return result;
  } catch (error) {
    if (mode === 'share' && isPathInside(worktreesRoot, workspace)) {
      try { git(root, ['worktree', 'remove', '--force', '--', workspace]); } catch {}
      if (branchCreated) { try { git(root, ['branch', '-D', '--', branch]); } catch {} }
      try { rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } catch {}
    } else if (isPathInside(worktreesRoot, workspace)) rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    throw error;
  }
}

export async function provisionWorkspaceAsync({ mode = 'inherit', repoRoot, swarmId, memberName, leaseVersion, env = process.env }) {
  assertSafeId(swarmId);
  if (leaseVersion !== undefined && (!Number.isSafeInteger(leaseVersion) || leaseVersion < 1)) throw new Error('Invalid leaseVersion');
  if (!isSafeMemberName(memberName)) throw new Error('Unsafe member name');
  const root = realpathSync(repoRoot);
  const fast = readGitHeadFast(root);
  const baseCommit = fast?.head || null;
  if (mode === 'inherit') return { workspace: root, mode, branch: null, managed: false, baseCommit };
  if (!['share', 'branch'].includes(mode)) throw new Error('Unknown workspace mode');
  exactRepo(root);
  if (!baseCommit) throw new Error('Workspace must be a repository root');
  const { worktreesRoot, workspace, branch } = assertWorkspaceTarget({ root, mode, swarmId, memberName, leaseVersion, env });
  if (mode === 'share' && branchExists(root, branch)) throw new Error('Workspace branch already exists or cannot be checked');
  mkdirSync(workspace);
  let branchCreated = false;
  try {
    if (mode === 'share') {
      await execFileAsync('git', ['--literal-pathspecs', '-C', root, 'worktree', 'add', '-b', branch, '--', workspace, 'HEAD'], {
        env: gitEnv(), windowsHide: true, maxBuffer: 64 * 1024 * 1024,
      });
      branchCreated = true;
    } else {
      await execFileAsync('git', ['--literal-pathspecs', '-C', root, 'clone', '--no-hardlinks', '--', root, workspace], {
        env: gitEnv(), windowsHide: true, maxBuffer: 64 * 1024 * 1024,
      });
      await execFileAsync('git', ['--literal-pathspecs', '-C', workspace, 'checkout', '-b', branch], {
        env: gitEnv(), windowsHide: true, maxBuffer: 64 * 1024 * 1024,
      });
    }
    const result = { workspace: realpathSync(workspace), mode, branch, managed: true, baseCommit };
    writeJsonAtomic(directMarkerPath(workspace), { ...result, repoRoot: root });
    return result;
  } catch (error) {
    if (mode === 'share' && isPathInside(worktreesRoot, workspace)) {
      await execFileAsync('git', ['--literal-pathspecs', '-C', root, 'worktree', 'remove', '--force', '--', workspace], { env: gitEnv(), windowsHide: true }).catch(() => {});
      if (branchCreated) await execFileAsync('git', ['--literal-pathspecs', '-C', root, 'branch', '-D', '--', branch], { env: gitEnv(), windowsHide: true }).catch(() => {});
      try { rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 }); } catch {}
    } else if (isPathInside(worktreesRoot, workspace)) rmSync(workspace, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    throw error;
  }
}

function countPorcelainPaths(output) {
  const records = output.split('\0');
  let count = 0;
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    if (record.length < 4) continue;
    count++;
    const status = record.slice(0, 2);
    if (status.includes('R') || status.includes('C')) index++;
  }
  return count;
}

export function getWorkspaceChangeCount(workspace, { baseRef = 'HEAD' } = {}) {
  const fast = readGitHeadFast(workspace);
  const root = fast?.repoRoot || exactRepo(workspace);
  const head = fast?.head || getHeadCommit(root);
  if (baseRef === 'HEAD' || baseRef === head) {
    const output = execFileSync('git', ['--literal-pathspecs', '-C', root, 'status', '--porcelain=v1', '-z', '--untracked-files=all'], {
      encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, windowsHide: true,
    });
    return countPorcelainPaths(output);
  }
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
      { encoding: 'utf8', env: gitEnv(), stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024, windowsHide: true });
    if (result.error || ![0, 1].includes(result.status)) throw result.error || new Error(result.stderr);
    diff += `\n${result.stdout}`;
  }
  const changedFiles = [...new Set([...git(root, ['diff', '--name-only', '-z', base, '--']).split('\0').filter(Boolean), ...untracked])];
  return { statusShort, diffStat, diff: diff.slice(0, maxChars), truncated: diff.length > maxChars, changedFiles };
}
export function isWorkspaceCleanForClose(workspace, { repoRoot, baseCommit } = {}) {
  if (getWorkspaceChangeCount(workspace, { baseRef: 'HEAD' }) !== 0) return false;
  const fast = readGitHeadFast(workspace);
  const wsHead = fast?.head || getHeadCommit(exactRepo(workspace));
  if (!baseCommit || wsHead === baseCommit) return true;
  if (!repoRoot) return false;
  const check = spawnSync('git', ['--literal-pathspecs', '-C', exactRepo(repoRoot), 'merge-base', '--is-ancestor', wsHead, 'HEAD'], {
    env: gitEnv(), stdio: 'ignore', windowsHide: true,
  });
  return check.status === 0;
}

export function refreshCleanWorktree(workspace, { repoRoot, baseCommit } = {}) {
  if (!isWorkspaceCleanForClose(workspace, { repoRoot, baseCommit })) return { refreshed: false, reason: 'dirty' };
  if (!repoRoot) return { refreshed: false, reason: 'dirty' };
  const head = getHeadCommit(exactRepo(repoRoot));
  git(workspace, ['reset', '--hard', head]);
  return { refreshed: true, head };
}

function pruneEmptyParentDir(worktreesRoot, targetPath) {
  const parentDir = path.dirname(targetPath);
  if (isPathInside(worktreesRoot, parentDir)) {
    try {
      if (readdirSync(parentDir).length === 0) rmSync(parentDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    } catch {}
  }
}

export function quarantineWorkspaceMarker({ workspace, reason }) {
  const file = markerPath(exactRepo(workspace));
  const marker = readJsonSafe(file);
  if (!marker) throw new Error('Workspace ownership could not be verified');
  writeJsonAtomic(file, { ...marker, quarantined: true, quarantineReason: reason ?? null });
}

export function cleanupWorkspace({ workspace, mode, repoRoot, branch, managed, quarantined = false, force = false, env = process.env }) {
  if (!managed) return false;
  if (!['share', 'branch'].includes(mode)) throw new Error('Invalid managed workspace mode');
  const worktreesRoot = getWorktreesRoot(env);
  if (!isPathInside(worktreesRoot, workspace)) throw new Error('Refusing cleanup outside worktrees root');
  if (!existsSync(workspace)) {
    pruneEmptyParentDir(worktreesRoot, workspace);
    return false;
  }
  const root = exactRepo(workspace);
  const origin = exactRepo(repoRoot);
  if (normPath(root) === normPath(origin) || isPathInside(root, origin)) throw new Error('Refusing cleanup of source repository');
  const marker = readJsonSafe(markerPath(root));
  if ((marker?.quarantined || quarantined) && !force) throw new Error('Refusing cleanup of quarantined workspace');
  if (!marker || normPath(marker.workspace) !== normPath(root) || normPath(marker.repoRoot) !== normPath(origin) || marker.mode !== mode || marker.branch !== branch
      || !/^bswarm\/[a-z0-9._-]{1,8}\/[a-z0-9][a-z0-9_-]{0,31}(?:-L\d+)?$/.test(branch)) throw new Error('Workspace ownership could not be verified');
  if (mode === 'share') {
    const registered = git(origin, ['worktree', 'list', '--porcelain', '-z'])
      .split('\0')
      .filter(entry => entry.startsWith('worktree '))
      .some(entry => {
        const rawEntry = entry.slice('worktree '.length);
        try { return normPath(canonicalPath(rawEntry)) === normPath(root); }
        catch { return normPath(rawEntry) === normPath(root); }
      });
    if (!registered) throw new Error('Worktree does not belong to repository');
    git(origin, ['worktree', 'remove', '--force', '--', root]);
    if (branchExists(origin, branch)) {
      try { git(origin, ['branch', '-D', '--', branch]); } catch {}
    }
  } else {
    if (normPath(realpathSync(git(root, ['remote', 'get-url', 'origin']))) !== normPath(origin)) throw new Error('Clone origin does not match repository');
    rmSync(root, { recursive: true, maxRetries: 5, retryDelay: 20 });
  }
  pruneEmptyParentDir(worktreesRoot, root);
  return true;
}
