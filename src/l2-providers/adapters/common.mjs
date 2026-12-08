export function shellQuote(value) { return `'${String(value).replaceAll("'", "'\\''")}'`; }
function psQuote(value) { return `'${String(value).replaceAll("'", "''")}'`; }
function isWindowsPath(value) { return typeof value === 'string' && (/^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')); }

export function takeover(cwd, bin, args = []) {
  if (isWindowsPath(cwd)) return `Set-Location -LiteralPath ${psQuote(cwd)}; & ${[bin, ...args].map(psQuote).join(' ')}`;
  return `cd ${shellQuote(cwd)} && ${[bin, ...args].map(shellQuote).join(' ')}`;
}

export function recordStep(state, event) {
  state.steps ||= [];
  state.steps.push(event);
  state.lastActivity = new Date().toISOString();
}

export function recordError(state, error) {
  state.error = typeof error === 'string' ? error : JSON.stringify(error);
  if (/permission|denied|not allowed|approval required|sandbox/i.test(state.error || '')) state.permissionDenied = true;
}

export function jsonEvent(line) {
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}
