// Shared pure routing primitives keep every L1 module dependent on L0 only.
export const CALLSIGN_POOL = Object.freeze([
  'Turing', 'Lovelace', 'Kepler', 'Curie', 'Euler', 'Planck', 'Noether', 'Feynman',
  'Gauss', 'Tesla', 'Darwin', 'Newton', 'Aristotle', 'Socrates', 'Faraday', 'Dirac',
  'Ramanujan', 'Maxwell', 'Galileo', 'Hooke', 'Volta', 'Hertz', 'Fermi', 'Pasteur',
  'Shannon', 'Knuth', 'Hopper', 'Dijkstra', 'Babbage', 'Euclid', 'Hilbert', 'Bohr',
  'Hubble', 'Sagan', 'Mendel', 'Leibniz', 'Laplace', 'Lorentz', 'Riemann', 'Lagrange',
]);
function hashSeed32(seed) {
  let h = 2166136261;
  const text = String(seed);
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}
function seededCallsignOrder(seed) {
  const pool = [...CALLSIGN_POOL];
  if (seed === undefined || seed === null || seed === '') return pool;
  let state = hashSeed32(seed) || 0x9e3779b9;
  const nextRand = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  return pool;
}
export function pickCallsign(used = [], { seed } = {}) {
  const taken = new Set(used.filter(Boolean).map(value => String(value).toLowerCase()));
  const pool = seededCallsignOrder(seed);
  const first = pool.find(name => !taken.has(name.toLowerCase()));
  if (first) return first;
  for (let suffix = 2; ; suffix++) { const candidate = `${pool[0]}-${suffix}`; if (!taken.has(candidate.toLowerCase())) return candidate; }
}
const CALLSIGN_POOL_LOWER = new Map(CALLSIGN_POOL.map(name => [name.toLowerCase(), name]));
export function normalizeMemberCallsign(requested, memberName, used = []) {
  const trimmed = typeof requested === 'string' ? requested.trim() : '';
  if (!trimmed || trimmed.length > 24) return null;
  const lower = trimmed.toLowerCase();
  if (lower === 'coordinator' || lower === 'queen') return null;
  const taken = new Set(used.filter(Boolean).map(value => String(value).toLowerCase()));
  if (taken.has(lower)) return null;
  if (CALLSIGN_POOL_LOWER.has(lower)) return CALLSIGN_POOL_LOWER.get(lower);
  const nameLower = String(memberName || '').trim().toLowerCase();
  if (!nameLower) return trimmed;
  if (lower === nameLower || /[-_\s]/.test(trimmed)) return null;
  if (nameLower.split(/[-_]+/).includes(lower)) return null;
  return trimmed;
}
function isFenceOpener(line, marker) {
  if (!marker) return false;
  if (marker[1][0] === '`' && line.slice(marker[0].length).includes('`')) return false;
  return true;
}

function prose(text) {
  let fence = null;
  let inline = null;
  const output = [];
  for (const line of String(text).split('\n')) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length
          && line.slice(marker[0].length).trim() === '') fence = null;
      output.push('');
      continue;
    }
    if (isFenceOpener(line, marker) && !inline) { fence = marker[1]; output.push(''); continue; }
    let result = '';
    let start = 0;
    for (const token of line.matchAll(/`+/g)) {
      if (!inline) { result += line.slice(start, token.index); inline = token[0]; }
      else if (token[0] === inline) { inline = null; result += ' '; }
      start = token.index + token[0].length;
    }
    if (!inline) result += line.slice(start);
    output.push(result);
  }
  return output.join('\n');
}
export function extractMentions(text) {
  const names = new Set();
  const channels = new Set();
  for (const match of prose(text).matchAll(/(?:^|[^\w@])@(#[a-z0-9][a-z0-9_-]{0,31}|[a-z0-9][a-z0-9_-]{0,31})(?![\w-])/gi)) {
    const token = match[1].toLowerCase();
    if (token.startsWith('#')) channels.add(token.slice(1));
    else names.add(token);
  }
  return { names: [...names], channels: [...channels] };
}
export const PROCESS_STATUSES = Object.freeze(['working', 'waiting', 'error', 'killed']);
export const TASK_STATES = Object.freeze(['queued', 'active', 'review', 'done', 'blocked', 'failed', 'cancelled']);
export const WORKER_POST_TASK_STATES = Object.freeze(['active', 'review', 'blocked', 'failed']);
export const TERMINAL_TURN_STATES = Object.freeze(['review', 'done', 'blocked', 'failed', 'cancelled']);
export const DEPARTMENTS = Object.freeze(['idea', 'builder', 'inspector']);

const TASK_STATE_SET = new Set(TASK_STATES);
const DONE_TAG_RE = /^\[(done)\]/i;
const CHECKPOINT_TAG_RE = /^\[(checkpoint)\]/i;
const TASK_SIGNAL_RE = /^\[(done|review|blocked|failed|checkpoint)\]/i;
const TASK_SIGNAL_MAP = Object.freeze({
  done: 'review',
  review: 'review',
  blocked: 'blocked',
  failed: 'failed',
  checkpoint: 'active',
});

function matchWrapper(text, index) {
  for (const token of ['**', '__', '*', '_']) {
    if (text.startsWith(token, index)) return token;
  }
  return '';
}

function parseLeadingTagged(text, tagRe) {
  const source = String(text ?? '');
  let i = 0;
  const len = source.length;
  while (i < len && /\s/.test(source[i])) i++;
  if (i >= len || source.startsWith('```', i) || source.startsWith('~~~', i) || source[i] === '`') return null;

  let mentionsEnd = i;
  while (i < len) {
    const start = i;
    const open = matchWrapper(source, i);
    const afterOpen = i + open.length;
    const mentionMatch = source.slice(afterOpen).match(/^@#?[a-z0-9][a-z0-9_-]{0,31}(?![\w-])/i);
    if (!mentionMatch) break;
    i = afterOpen + mentionMatch[0].length;
    if (open && source.startsWith(open, i)) i += open.length;
    mentionsEnd = i;
    while (i < len && /[\s,:;–—-]/.test(source[i])) i++;
    if (i === start) break;
  }

  if (i >= len || source.startsWith('```', i) || source.startsWith('~~~', i) || source[i] === '`') return null;
  const openTag = matchWrapper(source, i);
  const afterOpenTag = i + openTag.length;
  const tagMatch = source.slice(afterOpenTag).match(tagRe);
  if (!tagMatch) return null;
  let tagEnd = afterOpenTag + tagMatch[0].length;
  if (openTag && source.startsWith(openTag, tagEnd)) tagEnd += openTag.length;
  if (tagEnd < len && /[\w\[]/.test(source[tagEnd])) return null;

  let restStart = tagEnd;
  while (restStart < len && /[\s,:;.–—\-：]/.test(source[restStart])) restStart++;
  return {
    tag: tagMatch[1].toLowerCase(),
    prefix: source.slice(0, mentionsEnd).trim(),
    rest: source.slice(restStart),
  };
}

function parseLeadingDone(text) {
  return parseLeadingTagged(text, DONE_TAG_RE);
}

function lastUnfencedNonEmptyLine(text) {
  let fence = null;
  let last = '';
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const marker = line.match(/^ {0,3}(`{3,}|~{3,})/);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length
          && line.slice(marker[0].length).trim() === '') fence = null;
      continue;
    }
    if (isFenceOpener(line, marker)) { fence = marker[1]; continue; }
    if (line.trim()) last = line;
  }
  return last;
}

export function isDone(text) {
  if (parseLeadingDone(text) !== null) return true;
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines.length < 2) return false;
  const tail = lastUnfencedNonEmptyLine(text);
  return Boolean(tail) && parseLeadingDone(tail) !== null;
}

export function isCheckpoint(text) {
  if (parseLeadingTagged(text, CHECKPOINT_TAG_RE) === null) return false;
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines.length >= 2) {
    const tail = lastUnfencedNonEmptyLine(text);
    const trailing = tail ? parseLeadingTagged(tail, TASK_SIGNAL_RE) : null;
    if (trailing && trailing.tag !== 'checkpoint') return false;
  }
  return true;
}

export function parsePostTaskSignal(text) {
  const leading = parseLeadingTagged(text, TASK_SIGNAL_RE);
  const lines = String(text ?? '').split(/\r?\n/);
  const tail = lines.length >= 2 ? lastUnfencedNonEmptyLine(text) : '';
  const trailing = tail ? parseLeadingTagged(tail, TASK_SIGNAL_RE) : null;
  const trailingState = trailing ? (TASK_SIGNAL_MAP[trailing.tag] || null) : null;
  if (leading) {
    const leadingState = TASK_SIGNAL_MAP[leading.tag] || null;
    if (leadingState === 'active' && trailingState && trailingState !== 'active') return trailingState;
    return leadingState;
  }
  return trailingState;
}

export function inferPostTaskState(message) {
  if (!message || (message.control && typeof message.control === 'object')) return null;
  if (typeof message.taskState === 'string' && TASK_STATE_SET.has(message.taskState)) return message.taskState;
  const fromText = parsePostTaskSignal(message.text || '');
  if (fromText) return fromText;
  return message.done === true ? 'review' : null;
}

export function resolveEffectiveTaskState(member, { rawStatus, postedDoneAfterWake = false, hasPost = false } = {}) {
  if (!member || member.name === 'coordinator' || (member.role && member.role !== 'worker')) return null;
  const effStatus = rawStatus || member.status || 'waiting';
  const stored = typeof member.taskState === 'string' && TASK_STATE_SET.has(member.taskState) ? member.taskState : null;
  if (stored) {
    if (stored === 'done' || stored === 'cancelled') return stored;
    if (effStatus === 'killed') return stored === 'failed' ? 'failed' : 'cancelled';
    if (member.status === 'working' && effStatus === 'waiting' && postedDoneAfterWake && stored === 'active') return 'review';
    return stored;
  }
  if (effStatus === 'killed') return 'cancelled';
  if (effStatus === 'error') return 'failed';
  if (effStatus === 'working') return 'active';
  if (postedDoneAfterWake) return 'review';
  return hasPost ? 'active' : 'queued';
}
export function stripDonePrefix(text) {
  const parsed = parseLeadingDone(text);
  if (!parsed) return String(text ?? '');
  if (parsed.prefix && parsed.rest) return `${parsed.prefix} ${parsed.rest}`;
  return parsed.prefix || parsed.rest;
}
export function extractRefs(text) {
  return [...new Set([...prose(text).matchAll(/(?:^|[^\w@])#([1-9][0-9]*)\b/g)].map(match => Number(match[1])))];
}
function roster(members) { return Array.isArray(members) ? members : Object.values(members || {}); }
export function resolveRecipients(text, members, channels = {}, sender) {
  const mentions = extractMentions(text);
  const active = roster(members).filter(member => member.status !== 'killed');
  const isBroadcastEligible = member => !member.role || member.role === 'worker' || member.role === 'coordinator';
  const targets = mentions.channels.filter(name => Object.hasOwn(channels, name) && !channels[name].archived);
  const recipients = active.filter(member => mentions.names.some(name => (name === 'all' && isBroadcastEligible(member))
    || name === member.name
    || (member.name.startsWith(`${name}-`) && /^\d+$/.test(member.name.slice(name.length + 1)))))
    .map(member => member.name);
  for (const name of targets) {
    for (const member of active) {
      if ((channels[name].members || []).includes(member.name)) recipients.push(member.name);
    }
  }
  return { recipients: [...new Set(recipients)].filter(name => name !== sender), channels: targets };
}
export function isMessageVisibleTo(msg, memberName, members, channels = {}) {
  if (msg.sender === memberName || msg.recipients?.includes(memberName)) return true;
  if (msg.channel && msg.channel !== 'main') {
    return Boolean(channels[msg.channel]?.members?.includes(memberName));
  }
  if (msg.channels?.some(name => channels[name]?.members?.includes(memberName))) return true;
  const mentions = extractMentions(msg.text || '');
  return mentions.names.length === 0 && mentions.channels.length === 0;
}
export function unreadMessagesFor(messages, memberName, sinceSeq = 0, members, channels) {
  return messages.filter(msg => msg.seq > sinceSeq && msg.sender !== memberName
    && isMessageVisibleTo(msg, memberName, members, channels));
}
