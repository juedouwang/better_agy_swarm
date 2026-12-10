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

export function recordPermissionDenial(state, detail) {
  state.permissionDenied = true;
  state.permissionDenialStreak = (state.permissionDenialStreak || 0) + 1;
  state.permissionDenialCount = (state.permissionDenialCount || 0) + 1;
  state.permissionDenials ||= [];
  if (detail !== undefined) state.permissionDenials.push(detail);
}

export function resetPermissionStreak(state) {
  state.permissionDenialStreak = 0;
}

export function jsonEvent(line) {
  try {
    const parsed = JSON.parse(line);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch { return null; }
}
