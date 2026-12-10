const SENSITIVE_KEY_RE = /token|secret|password|passwd|credential|api[_-]?key|private[_-]?key|(?:^|_)key(?:_|$)|database[_-]?url|connection[_-]?string|authorization|cookie|csrf/i;

const secretPatterns = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED_PRIVATE_KEY]'],
  [/\b(?:sk-ant-[A-Za-z0-9_-]{10,}|sk-proj-[A-Za-z0-9_-]{10,}|sk-[A-Za-z0-9_-]{16,})\b/g, '[REDACTED_KEY]'],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|xox[baprs]-[0-9A-Za-z-]{10,}|AKIA[0-9A-Z]{16})\b/g, '[REDACTED_KEY]'],
  [/(\bBearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED]'],
  [/(\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret|password|passwd|x-api-key|authorization)["']?\s*[:=]\s*["']?)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[REDACTED]'],
];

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
    SENSITIVE_KEY_RE.test(key) ? '[REDACTED]' : value]));
}

export function redactSecrets(value) {
  if (typeof value === 'string') {
    let text = value;
    for (const [pattern, replacement] of secretPatterns) text = text.replace(pattern, replacement);
    return text;
  }
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [
      k,
      typeof v === 'string' && SENSITIVE_KEY_RE.test(k) ? '[REDACTED]' : redactSecrets(v),
    ]));
  }
  return value;
}
