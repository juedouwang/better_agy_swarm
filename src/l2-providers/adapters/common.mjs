export function shellQuote(value) { return `'${String(value).replaceAll("'", "'\\''")}'`; }
export function takeover(cwd, bin, args = []) {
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
  try { return JSON.parse(line); } catch { return null; }
}
