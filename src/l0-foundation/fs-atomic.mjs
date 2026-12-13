import { randomUUID } from 'node:crypto';
import { appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, statSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs';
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

// Crash-safe O(1) tail inspection: scans backward in exponentially growing chunks
// to repair any truncated trailing record and return the last valid JSON record.
export function repairJsonlTailAndReadLast(filePath, { initialChunkBytes = 4096 } = {}) {
  let fd;
  for (let attempt = 0; ; attempt++) {
    try { fd = openSync(filePath, 'r'); break; }
    catch (error) {
      if (error.code === 'ENOENT') return { lastRecord: null, fileSize: 0 };
      if (isTransientWinError(error) && attempt < 6) {
        sleepSync(5 * (attempt + 1));
        continue;
      }
      throw error;
    }
  }
  let fileSize = 0;
  let lastRecord = null;
  let truncateTo = null;
  let needsNewline = false;
  try {
    fileSize = fstatSync(fd).size;
    if (fileSize === 0) return { lastRecord: null, fileSize: 0 };
    let chunkSize = Math.min(fileSize, Math.max(512, initialChunkBytes));
    let tailBuf;
    let startOffset = 0;
    let found = false;
    while (!found) {
      startOffset = Math.max(0, fileSize - chunkSize);
      const readLen = fileSize - startOffset;
      tailBuf = Buffer.allocUnsafe(readLen);
      let totalRead = 0;
      while (totalRead < readLen) {
        const n = readSync(fd, tailBuf, totalRead, readLen - totalRead, startOffset + totalRead);
        if (n <= 0) break;
        totalRead += n;
      }
      tailBuf = tailBuf.subarray(0, totalRead);
      // Scan lines from the end of tailBuf.
      let end = tailBuf.length;
      while (end > 0 && (tailBuf[end - 1] === 0x0a || tailBuf[end - 1] === 0x0d || tailBuf[end - 1] === 0x20 || tailBuf[end - 1] === 0x09)) end--;
      if (end === 0) {
        if (startOffset === 0) { found = true; break; }
        chunkSize = Math.min(fileSize, chunkSize * 4);
        continue;
      }
      let lineEnd = end;
      let checkedTailIntegrity = false;
      while (lineEnd > 0) {
        const prevNl = tailBuf.lastIndexOf(0x0a, lineEnd - 1);
        if (prevNl < 0 && startOffset > 0) {
          // The line crosses startOffset; grow the chunk to read the complete line.
          break;
        }
        const lineStart = prevNl < 0 ? 0 : prevNl + 1;
        const lineStr = tailBuf.subarray(lineStart, lineEnd).toString('utf8').trim();
        if (!lineStr) {
          lineEnd = prevNl < 0 ? 0 : prevNl;
          continue;
        }
        try {
          lastRecord = JSON.parse(lineStr);
          if (!checkedTailIntegrity) {
            needsNewline = tailBuf[tailBuf.length - 1] !== 0x0a;
          }
          found = true;
          break;
        } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          if (!checkedTailIntegrity) {
            // Only the final non-empty line can be crash-truncated; truncate it and continue scanning previous line.
            checkedTailIntegrity = true;
            truncateTo = startOffset + lineStart;
            lineEnd = prevNl < 0 ? 0 : prevNl;
            if (lineEnd === 0 && startOffset === 0) { found = true; break; }
            continue;
          }
          // Earlier line corrupt or partial; grow chunk if not at start of file.
          break;
        }
      }
      if (!found) {
        if (startOffset === 0) break;
        chunkSize = Math.min(fileSize, chunkSize * 4);
      }
    }
  } finally {
    try { closeSync(fd); } catch {}
  }
  if (truncateTo !== null) {
    for (let attempt = 0; ; attempt++) {
      try { truncateSync(filePath, truncateTo); fileSize = truncateTo; break; }
      catch (error) {
        if (!isTransientWinError(error) || attempt >= 8) throw error;
        sleepSync(5 * (attempt + 1));
      }
    }
  } else if (needsNewline) {
    for (let attempt = 0; ; attempt++) {
      try { appendFileSync(filePath, '\n', { mode: 0o600 }); fileSize += 1; break; }
      catch (error) {
        if (!isTransientWinError(error) || attempt >= 8) throw error;
        sleepSync(5 * (attempt + 1));
      }
    }
  }
  return { lastRecord, fileSize };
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
