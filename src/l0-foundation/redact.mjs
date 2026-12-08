export function stripHostInternalEnv(env = process.env) {
  const result = {};
  for (const [key, value] of Object.entries(env)) {
    if (!/^(?:ANTIGRAVITY_|AGY_|GEMINI_CODE_ASSIST_)/i.test(key)) result[key] = value;
  }
  result.BSWARM_WORKER = '1';
  return result;
}
export function redactEnvMap(env) {
  return Object.fromEntries(Object.entries(env).map(([key, value]) => [key,
    /token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|authorization|cookie|csrf/i.test(key) ? '[REDACTED]' : value]));
}
