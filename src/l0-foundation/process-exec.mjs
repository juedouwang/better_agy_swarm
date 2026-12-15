import { spawnSync } from 'node:child_process';
import { accessSync, constants, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const win32 = process.platform === 'win32';
const defaultPathext = ['.com', '.exe', '.bat', '.cmd'];
const unsafeCmdChars = /[\r\n"&|<>^%!]/;
const unsafeBatchArgChars = /[\r\n"&|<>^%!();=]/;
const emptyDirectory = new Set();
const directoryIndexCache = new Map();

function envValue(env, name) {
  if (!env) return undefined;
  if (Object.hasOwn(env, name)) return env[name];
  const lower = name.toLowerCase();
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === lower) return env[key];
  }
  return undefined;
}

export function getPathEnv(env = process.env) {
  return envValue(env, 'PATH') || '';
}

export function withPrependedPath(env = process.env, dir) {
  const base = getPathEnv(env);
  const result = { ...env };
  if (win32) {
    for (const key of Object.keys(result)) {
      if (key.toLowerCase() === 'path') delete result[key];
    }
  }
  result.PATH = base ? `${dir}${path.delimiter}${base}` : dir;
  return result;
}

function getPathext(env) {
  const raw = envValue(env, 'PATHEXT');
  if (!raw) return defaultPathext;
  const parsed = raw.split(';').map(ext => ext.trim().toLowerCase()).filter(ext => ext.startsWith('.'));
  return parsed.length ? parsed : defaultPathext;
}

function isFile(file) {
  try { return statSync(file).isFile(); } catch { return false; }
}

function isExecutablePosix(file) {
  try { accessSync(file, constants.X_OK); return isFile(file); } catch { return false; }
}

export function clearExecutableCache() {
  directoryIndexCache.clear();
}

function directoryIndex(dir) {
  let mtimeMs = null;
  try {
    const st = statSync(dir);
    if (st.isDirectory()) mtimeMs = st.mtimeMs;
  } catch {}
  if (mtimeMs === null) {
    directoryIndexCache.delete(dir);
    return emptyDirectory;
  }
  const cached = directoryIndexCache.get(dir);
  if (cached && cached.mtimeMs === mtimeMs && Math.abs(Date.now() - mtimeMs) >= 100) return cached.names;
  let names = emptyDirectory;
  try { names = new Set(readdirSync(dir).map(name => name.toLowerCase())); } catch {}
  directoryIndexCache.set(dir, { names, mtimeMs });
  return names;
}

export function resolveExecutable(bin, env = process.env) {
  if (!bin || typeof bin !== 'string') return null;
  const hasSep = bin.includes('/') || (win32 && bin.includes('\\'));
  if (hasSep) {
    if (!win32) return isExecutablePosix(bin) ? path.resolve(bin) : null;
    const ext = path.extname(bin).toLowerCase();
    const exts = getPathext(env);
    const candidate = ext && exts.includes(ext) ? bin : exts.map(suffix => `${bin}${suffix}`).find(isFile);
    return candidate && isFile(candidate) ? path.resolve(candidate) : null;
  }
  const pathValue = getPathEnv(env);
  const dirs = pathValue.split(path.delimiter)
    .map(entry => (win32 ? entry.trim().replace(/^"(.*)"$/, '$1') : entry))
    .filter(Boolean);
  let result = null;
  if (!win32) {
    for (const dir of dirs) {
      if (!directoryIndex(dir).has(bin.toLowerCase())) continue;
      const candidate = path.join(dir, bin);
      if (isExecutablePosix(candidate)) { result = path.resolve(candidate); break; }
    }
  } else {
    const exts = getPathext(env);
    const ext = path.extname(bin).toLowerCase();
    const hasExecExt = ext !== '' && exts.includes(ext);
    for (const dir of dirs) {
      const names = directoryIndex(dir);
      const base = path.join(dir, bin);
      const candidates = hasExecExt ? [base] : exts.map(suffix => `${base}${suffix}`);
      result = candidates.find(candidate => names.has(path.basename(candidate).toLowerCase()) && isFile(candidate)) || null;
      if (result) { result = path.resolve(result); break; }
    }
  }
  return result;
}

function tokenizeCommandLine(line) {
  const tokens = [];
  let current = '';
  let inQuotes = false;
  let hasToken = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') { inQuotes = !inQuotes; hasToken = true; continue; }
    if (!inQuotes && /\s/.test(ch)) {
      if (hasToken) { tokens.push(current); current = ''; hasToken = false; }
      continue;
    }
    current += ch;
    hasToken = true;
  }
  if (inQuotes) return null;
  if (hasToken) tokens.push(current);
  return tokens;
}

function isBoilerplateBatchLine(line) {
  if (line === '' || /^(?:rem\b|::)/i.test(line)) return true;
  if (/[&|<>]/.test(line)) return false;
  return /^@(?:echo\s+off|setlocal)$/i.test(line)
    || /^(?:echo\s+off|setlocal|endlocal|goto\s+:?\S+|:\S+|exit\s+\/b(?:\s+\S+)?|call\s+:\S+)$/i.test(line)
    || /^set\s+dp0=%~dp0$/i.test(line)
    || /^if\s+exist\s+"%dp0%\\node\.exe"\s*\($/i.test(line)
    || /^set\s+"_prog=.*node(?:\.exe)?"$/i.test(line)
    || /^\)(\s*else\s*\()?$/i.test(line)
    || /^set\s+PATHEXT=%PATHEXT:.*;%$/i.test(line);
}

function normalizeShimToken(token, isTarget, shimDir) {
  if (!token) return token;
  if (!isTarget && (token.startsWith('-') || /^[a-z][a-z0-9+.-]*:\/\//i.test(token))) return token;
  if (isTarget && /^\.\.?[\\/]/.test(token)) return path.resolve(shimDir, token);
  return token.includes('\\') || token.includes('/') ? path.normalize(token) : token;
}

export function resolveNodeExecutable(env = process.env) {
  const base = path.basename(process.execPath || '').toLowerCase();
  if (!process.versions?.electron && (base === 'node' || base === 'node.exe')) return process.execPath;
  return resolveExecutable('node', env) || process.execPath;
}

function unwrapCodexJsEntrypoint(jsFile) {
  if (!win32 || typeof jsFile !== 'string') return null;
  const normalized = jsFile.replace(/\//g, '\\').toLowerCase();
  if (!normalized.endsWith('\\@openai\\codex\\bin\\codex.js')) return null;
  const triple = process.arch === 'arm64' ? 'aarch64-pc-windows-msvc' : 'x86_64-pc-windows-msvc';
  const pkg = process.arch === 'arm64' ? '@openai/codex-win32-arm64' : '@openai/codex-win32-x64';
  const candidates = [];
  try {
    const req = createRequire(jsFile);
    const pkgJson = req.resolve(`${pkg}/package.json`);
    candidates.push(path.join(path.dirname(pkgJson), 'vendor', triple, 'bin', 'codex.exe'));
  } catch {}
  candidates.push(path.join(path.dirname(jsFile), '..', 'vendor', triple, 'bin', 'codex.exe'));
  return candidates.find(isFile) || null;
}

function unwrapWindowsShim(file, env, depth = 0) {
  if (depth > 2) return null;
  let content;
  try {
    const stat = statSync(file);
    if (stat.size > 16384) return null;
    content = readFileSync(file, 'utf8');
  } catch { return null; }
  const lines = content.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
  if (!lines.length) return null;
  let execIndex = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/\s%\*\s*$/.test(lines[i])) { execIndex = i; break; }
  }
  if (execIndex < 0) return null;
  for (let i = 0; i < lines.length; i++) {
    if (i === execIndex) continue;
    if (!isBoilerplateBatchLine(lines[i])) return null;
  }
  const dir = path.dirname(file) + path.sep;
  let cmdLine = lines[execIndex].replace(/\s%\*\s*$/, '').trim();
  cmdLine = cmdLine.replace(/^endLocal\s*&\s*goto\s+#_undefined_#\s+2>NUL\s*\|\|\s*title\s+%COMSPEC%\s*&\s*/i, '');
  if (/[&|<>]/.test(cmdLine)) return null;
  cmdLine = cmdLine.replace(/%dp0%/gi, () => dir).replace(/%~dp0/gi, () => dir).replace(/%_prog%/gi, () => resolveNodeExecutable(env));
  if (/%[^%]+%/.test(cmdLine)) return null;
  const tokens = tokenizeCommandLine(cmdLine);
  if (!tokens || !tokens.length) return null;
  const shimDir = path.dirname(file);
  const [rawTarget, ...prefixArgs] = tokens.map((token, index) => normalizeShimToken(token, index === 0, shimDir));
  const target = resolveExecutable(rawTarget, env) || (isFile(rawTarget) ? path.resolve(rawTarget) : null);
  if (!target) return null;
  if (/\.(?:cmd|bat)$/i.test(target)) {
    const nested = unwrapWindowsShim(target, env, depth + 1);
    return nested ? { command: nested.command, prefixArgs: [...nested.prefixArgs, ...prefixArgs] } : null;
  }
  if (/^node(?:\.exe)?$/i.test(path.basename(target)) && prefixArgs.length === 1) {
    const nativeCodex = unwrapCodexJsEntrypoint(prefixArgs[0]);
    if (nativeCodex) return { command: nativeCodex, prefixArgs: [] };
  }
  return { command: target, prefixArgs };
}

function quoteSafeCmdArg(value) {
  const str = String(value);
  if (unsafeBatchArgChars.test(str) || /\\+$/.test(str)) {
    throw new Error('Refusing to pass unsafe shell metacharacters to non-unwrappable Windows batch file');
  }
  return /[\s\t]/.test(str) || str === '' ? `"${str}"` : str;
}

export function prepareSpawn(bin, args = [], env = process.env) {
  if (!win32) return { command: bin, args, options: {} };
  const resolved = resolveExecutable(bin, env);
  if (!resolved) return { command: bin, args, options: { windowsHide: true } };
  if (!/\.(?:cmd|bat)$/i.test(resolved)) return { command: resolved, args, options: { windowsHide: true } };
  const unwrapped = unwrapWindowsShim(resolved, env);
  if (unwrapped) {
    return { command: unwrapped.command, args: [...unwrapped.prefixArgs, ...args], options: { windowsHide: true } };
  }
  if (unsafeCmdChars.test(resolved)) {
    throw new Error('Refusing to execute Windows batch path containing unsafe shell metacharacters');
  }
  const cmdLine = `"${resolved}"${args.length ? ' ' + args.map(quoteSafeCmdArg).join(' ') : ''}`;
  return {
    command: envValue(env, 'ComSpec') || 'cmd.exe',
    args: ['/d', '/s', '/c', `"${cmdLine}"`],
    options: { windowsHide: true, windowsVerbatimArguments: true },
  };
}

export function terminateChild(child, signal = 'SIGTERM') {
  if (!child?.pid) return;
  if (!win32) {
    try { process.kill(-child.pid, signal); }
    catch { try { child.kill(signal); } catch {} }
    return;
  }
  // On Windows, walk and kill the full process tree BEFORE killing the parent PID,
  // otherwise child.kill('SIGTERM') exits the parent immediately and orphans descendants.
  spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
    stdio: 'ignore', windowsHide: true, timeout: 5000,
  });
  try { child.kill('SIGKILL'); } catch {}
}

export function terminatePid(pid, signal = 'SIGTERM') {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (!win32) {
    try { process.kill(-pid, signal); return; } catch {}
    try { process.kill(pid, signal); } catch {}
    return;
  }
  spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
    stdio: 'ignore', windowsHide: true, timeout: 5000,
  });
  try { process.kill(pid, 'SIGKILL'); } catch {}
}
