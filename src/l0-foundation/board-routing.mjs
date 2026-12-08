// Shared pure routing primitives keep every L1 module dependent on L0 only.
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
    if (marker && !inline) { fence = marker[1]; output.push(''); continue; }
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
  for (const match of prose(text).matchAll(/(?:^|[^\w@])@(#[a-z0-9][a-z0-9_-]{0,31}|[a-z0-9][a-z0-9_-]{0,31})(?![\w-])/g)) {
    if (match[1].startsWith('#')) channels.add(match[1].slice(1));
    else names.add(match[1]);
  }
  return { names: [...names], channels: [...channels] };
}
export function isDone(text) { return /^\s*\[done\](?:\s|$)/i.test(text); }
export function extractRefs(text) {
  return [...new Set([...prose(text).matchAll(/(?:^|[^\w@])#([1-9][0-9]*)\b/g)].map(match => Number(match[1])))];
}
function roster(members) { return Array.isArray(members) ? members : Object.values(members || {}); }
export function resolveRecipients(text, members, channels = {}, sender) {
  const mentions = extractMentions(text);
  const active = roster(members).filter(member => member.status !== 'killed');
  const targets = mentions.channels.filter(name => Object.hasOwn(channels, name) && !channels[name].archived);
  const recipients = active.filter(member => mentions.names.some(name => name === 'all' || name === member.name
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
  if (msg.channels?.some(name => channels[name]?.members?.includes(memberName))) return true;
  const mentions = extractMentions(msg.text || '');
  return mentions.names.length === 0 && mentions.channels.length === 0;
}
export function unreadMessagesFor(messages, memberName, sinceSeq = 0, members, channels) {
  return messages.filter(msg => msg.seq > sinceSeq && msg.sender !== memberName
    && isMessageVisibleTo(msg, memberName, members, channels));
}
