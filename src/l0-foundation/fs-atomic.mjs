import { randomUUID } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
function sleepSync(ms) { Atomics.wait(sleepBuffer, 0, 0, ms); }

function isTransientWinError(error) {
  return process.platform === 'win32' && ['EPERM', 'EBUSY', 'EACCES'].includes(error?.code);
}

function renameAtomic(source, destination) {
  for (let attempt = 0; ; attempt++) {
    try { renameSync(source, destination); return; }
    catch (error) {
      if (!isTransientWinError(error) || attempt >= 8) throw error;
      sleepSync(5 * (attempt + 1));
    }
  }
}

export function writeJsonAtomic(filePath, data, { mode = 0o600 } = {}) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const temporary = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, `${JSON.stringify(data, null, 2)}\n`, { flag: 'wx', mode });
    renameAtomic(temporary, filePath);
  } finally {
    try { unlinkSync(temporary); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

function rmDirSafe(target) {
  rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
}

export function appendJsonl(filePath, obj) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  const line = `${JSON.stringify(obj)}\n`;
  for (let attempt = 0; ; attempt++) {
    try { appendFileSync(filePath, line, { mode: 0o600 }); return; }
    catch (error) {
      if (!isTransientWinError(error) || attempt >= 8) throw error;
      sleepSync(5 * (attempt + 1));
    }
  }
}

export function readTextSafe(filePath, fallback = '') {
  for (let attempt = 0; ; attempt++) {
    try { return readFileSync(filePath, 'utf8'); }
    catch (error) {
      if (error.code === 'ENOENT') return fallback;
      if (isTransientWinError(error) && attempt < 6) {
        sleepSync(5 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
}

export function readJsonSafe(filePath, fallback = null) {
  for (let attempt = 0; ; attempt++) {
    try { return JSON.parse(readFileSync(filePath, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT' || error instanceof SyntaxError) return fallback;
      if (isTransientWinError(error) && attempt < 6) {
        sleepSync(5 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
}

export function readJsonl(filePath) {
  let text;
  for (let attempt = 0; ; attempt++) {
    try { text = readFileSync(filePath, 'utf8'); break; }
    catch (error) {
      if (error.code === 'ENOENT') return [];
      if (isTransientWinError(error) && attempt < 6) {
        sleepSync(5 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
  const lines = text.trimEnd().split('\n');
  return lines.flatMap((line, index) => {
    if (!line.trim()) return [];
    try { return [JSON.parse(line)]; }
    catch (error) { if (index === lines.length - 1) return []; throw error; }
  });
}

function canRecover(lockDir, staleMs) {
  try {
    const owner = readJsonSafe(path.join(lockDir, 'owner.json'));
    if (owner && Number.isInteger(owner.pid) && owner.pid > 0) {
      try { process.kill(owner.pid, 0); return false; }
      catch (error) { if (error.code !== 'ESRCH') return false; }
      return true;
    }
    return Date.now() - statSync(lockDir).mtimeMs >= staleMs;
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    if (isTransientWinError(error)) return false;
    throw error;
  }
}

export function clearStaleRecovery(claimDir, maxAgeMs = 5000) {
  try {
    const st = statSync(claimDir);
    if (Date.now() - st.mtimeMs >= maxAgeMs) {
      rmDirSafe(claimDir);
      return true;
    }
  } catch (error) {
    if (error.code !== 'ENOENT' && !isTransientWinError(error)) throw error;
  }
  return false;
}

export async function withDirLock(lockDir, fn, { timeoutMs = 10000, staleMs = 30000, retryMs = 20 } = {}) {
  mkdirSync(path.dirname(lockDir), { recursive: true });
  const start = Date.now();
  const token = randomUUID();
  for (;;) {
    try {
      mkdirSync(lockDir);
      try { writeJsonAtomic(path.join(lockDir, 'owner.json'), { pid: process.pid, timestamp: Date.now(), token }); }
      catch (error) { rmDirSafe(lockDir); throw error; }
      break;
    } catch (error) {
      if (error.code !== 'EEXIST' && !isTransientWinError(error)) throw error;
      if (error.code === 'EEXIST' && canRecover(lockDir, staleMs)) {
        // An exclusive recovery claim prevents competing reclaimers deleting a new lock.
        const claim = `${lockDir}.recovery`;
        try {
          mkdirSync(claim);
          try { if (canRecover(lockDir, staleMs)) rmDirSafe(lockDir); }
          finally { rmDirSafe(claim); }
        } catch (claimError) {
          if (claimError.code !== 'EEXIST' && !isTransientWinError(claimError)) throw claimError;
          if (claimError.code === 'EEXIST') clearStaleRecovery(claim);
        }
      }
      if (Date.now() - start >= timeoutMs) throw new Error(`Timed out acquiring lock: ${lockDir}`);
      await delay(retryMs);
    }
  }
  try { return await fn(); }
  finally {
    if (readJsonSafe(path.join(lockDir, 'owner.json'))?.token === token) rmDirSafe(lockDir);
  }
}
