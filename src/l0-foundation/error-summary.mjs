import { redactSecrets } from './redact.mjs';

export const STOP_REASONS = Object.freeze([
  'completed',
  'permission_blocked',
  'quota_exhausted',
  'aborted_loop',
  'exited_nonzero',
  'timeout',
  'killed',
  'empty_reply',
  'api_error',
  'error',
]);

const QUOTA_RE = /(?:(?:http|status(?:code)?|api\s+error|error)\s*[:=]?\s*(?:402|429)\b|\(\s*(?:402|429)\s*\))|quota|rate[ _-]?limit|resource_exhausted|too many requests|insufficient_quota|insufficient[ _-]?balance|subscription.{0,40}ended/i;
const PERMISSION_RE = /permission[ _-]?denied|approval required|not allowed|permission_denials/i;
const TIMEOUT_RE = /timed?\s*out|\bETIMEDOUT\b/i;
const HTTP_RE = /\bHTTP\s+[45]\d\d\b|APIError|statusCode["']?\s*[:=]\s*[45]\d\d/i;

function cleanLine(text, maxLen = 180) {
  const single = redactSecrets(String(text ?? '')).replace(/\s+/g, ' ').trim();
  if (single.length <= maxLen) return single;
  return `${single.slice(0, maxLen - 1).trimEnd()}…`;
}

function tryParseJson(input) {
  if (input && typeof input === 'object') {
    if (input instanceof Error) return null;
    return input;
  }
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed) return null;
  try { return JSON.parse(trimmed); } catch {}
  for (const line of trimmed.split(/\r?\n/)) {
    const t = line.trim();
    if ((t.startsWith('{') && t.endsWith('}')) || (t.startsWith('[') && t.endsWith(']'))) {
      try { return JSON.parse(t); } catch {}
    }
  }
  for (const ch of ['{', '[']) {
    const idx = trimmed.indexOf(ch);
    if (idx > 0) {
      try { return JSON.parse(trimmed.slice(idx)); } catch {}
    }
  }
  return null;
}

function extractDenialsArray(parsed) {
  const list = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.permission_denials) ? parsed.permission_denials : null;
  if (!list || !list.length) return null;
  const looksLikeDenial = list.some(item => item && typeof item === 'object'
    && (typeof item.tool_name === 'string' || typeof item.tool === 'string' || typeof item.tool_use_id === 'string'));
  return looksLikeDenial ? list : null;
}

function formatDenials(list) {
  const counts = new Map();
  for (const item of list) {
    const tool = (item && typeof item === 'object' ? (item.tool_name || item.tool || item.name) : null) || 'tool';
    counts.set(String(tool), (counts.get(String(tool)) || 0) + 1);
  }
  const parts = [...counts.entries()].map(([tool, count]) => `${tool} (×${count})`);
  return cleanLine(`Permission denied: ${parts.join(', ')}`);
}

function unwrapMessage(value) {
  if (typeof value === 'string') {
    const nested = tryParseJson(value);
    if (nested && typeof nested === 'object' && !Array.isArray(nested)) {
      const inner = unwrapMessage(nested.data?.message ?? nested.error?.message ?? nested.message ?? nested.detail);
      if (inner) return inner;
    }
    return value;
  }
  if (value && typeof value === 'object') {
    return unwrapMessage(value.data?.message ?? value.error?.message ?? value.message ?? value.detail ?? value.reason);
  }
  return '';
}

function extractApiError(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const root = parsed.error && typeof parsed.error === 'object' ? parsed.error : parsed;
  const data = root.data && typeof root.data === 'object' ? root.data : root;
  const rawStatus = data.statusCode ?? data.status ?? root.statusCode ?? root.status ?? (typeof root.code === 'number' ? root.code : null);
  const statusCode = Number.isInteger(rawStatus) && rawStatus >= 400 && rawStatus <= 599 ? rawStatus : null;
  const isApi = root.name === 'APIError' || parsed.name === 'APIError' || statusCode !== null || parsed.type === 'error' || Boolean(parsed.error);
  if (!isApi) return null;

  let msg = unwrapMessage(data.message ?? root.message ?? data.error ?? root.detail ?? data.responseBody);
  if (!msg && typeof data.responseBody === 'string') {
    const body = tryParseJson(data.responseBody);
    msg = unwrapMessage(body) || data.responseBody;
  }
  const combined = `${statusCode || ''} ${root.code || ''} ${root.type || ''} ${msg}`;
  return { statusCode, name: root.name || parsed.name || 'API error', message: msg, combined };
}

function defaultSummaryFor(stopReason, { code = null, exitSignal = null } = {}) {
  switch (stopReason) {
    case 'aborted_loop': return 'Aborted repeated permission-denial loop';
    case 'timeout': return 'Turn timed out';
    case 'killed': return exitSignal ? `Process terminated (${exitSignal})` : 'Worker stopped';
    case 'empty_reply': return 'Worker exited without a text reply or board post';
    case 'quota_exhausted': return 'Provider quota or rate limit exceeded';
    case 'permission_blocked': return 'Provider permission request denied';
    case 'api_error': return 'Provider API error';
    case 'exited_nonzero': return `Provider exited with code ${code}`;
    default: return 'Worker error';
  }
}

function extractTruncatedDenials(text) {
  if (typeof text !== 'string' || !/"tool(?:_name)?"\s*:/.test(text)) return null;
  const matches = [...text.matchAll(/"tool(?:_name)?"\s*:\s*"([^"\\\r\n]{1,80})"/g)];
  if (!matches.length) return null;
  return matches.map(m => ({ tool_name: m[1] }));
}

function extractTruncatedApiMessage(text) {
  if (typeof text !== 'string') return null;
  if (!/"(?:name|message|statusCode|error)"\s*:/.test(text)) return null;
  const msgMatch = text.match(/"message"\s*:\s*"((?:[^"\\\r\n]|\\.){3,240})/);
  if (!msgMatch) return null;
  const msg = msgMatch[1].replace(/\\"/g, '"').replace(/\\n/g, ' ').replace(/\\+$/, '').trim();
  if (!msg) return null;
  const statusMatch = text.match(/"status(?:Code)?"\s*:\s*(\d{3})/);
  const statusCode = statusMatch ? Number(statusMatch[1]) : null;
  const nameMatch = text.match(/"name"\s*:\s*"([^"\\\r\n]{1,40})"/);
  const name = nameMatch ? nameMatch[1] : 'API error';
  return { statusCode, name, message: msg, combined: `${statusCode || ''} ${name} ${msg}` };
}

export function summarizeError(rawError, { permissionDenied = false, code = null, exitSignal = null, timedOut = false, abortedLoop = false, emptyReply = false } = {}) {
  const hasRaw = rawError !== null && rawError !== undefined && rawError !== '';
  const hasFailureFlag = permissionDenied || timedOut || abortedLoop || emptyReply || Boolean(exitSignal) || (typeof code === 'number' && code !== 0);
  if (!hasRaw && !hasFailureFlag) {
    return { stopReason: 'completed', errorSummary: null };
  }

  const parsed = tryParseJson(rawError);
  const denials = extractDenialsArray(parsed) || extractTruncatedDenials(typeof rawError === 'string' ? rawError : '');
  if (denials) {
    return {
      stopReason: abortedLoop ? 'aborted_loop' : 'permission_blocked',
      errorSummary: formatDenials(denials),
    };
  }

  const api = extractApiError(parsed) || extractTruncatedApiMessage(typeof rawError === 'string' ? rawError : '');
  if (api) {
    const isQuota = api.statusCode === 402 || api.statusCode === 429 || QUOTA_RE.test(api.combined);
    const stopReason = abortedLoop ? 'aborted_loop'
      : timedOut ? 'timeout'
      : isQuota ? 'quota_exhausted'
      : 'api_error';
    const headline = api.statusCode
      ? `HTTP ${api.statusCode}: ${api.message || 'API request failed'}`
      : `${api.name}: ${api.message || 'Request failed'}`;
    return { stopReason, errorSummary: cleanLine(headline) };
  }

  let extractedText = '';
  if (rawError instanceof Error) {
    extractedText = rawError.message || String(rawError);
  } else if (parsed && typeof parsed === 'object') {
    extractedText = unwrapMessage(parsed);
    if (!extractedText) {
      const pairs = Object.entries(parsed)
        .filter(([, v]) => ['string', 'number', 'boolean'].includes(typeof v))
        .slice(0, 4)
        .map(([k, v]) => `${k}: ${v}`);
      extractedText = pairs.join(', ');
    }
  } else if (hasRaw) {
    extractedText = String(rawError);
  }

  const cleanText = cleanLine(extractedText);
  let stopReason;
  if (abortedLoop) stopReason = 'aborted_loop';
  else if (timedOut || TIMEOUT_RE.test(extractedText)) stopReason = 'timeout';
  else if (exitSignal || /^worker stopped$/i.test(cleanText)) stopReason = 'killed';
  else if (emptyReply && !hasRaw) stopReason = 'empty_reply';
  else if (QUOTA_RE.test(extractedText)) stopReason = 'quota_exhausted';
  else if (permissionDenied || PERMISSION_RE.test(extractedText)) stopReason = 'permission_blocked';
  else if (HTTP_RE.test(extractedText)) stopReason = 'api_error';
  else if (typeof code === 'number' && code !== 0) stopReason = 'exited_nonzero';
  else stopReason = 'error';

  return {
    stopReason,
    errorSummary: cleanText || defaultSummaryFor(stopReason, { code, exitSignal }),
  };
}
