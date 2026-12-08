import { createMcpBridge } from './mcp-bridge.js';
import { createGraph, engineLabel } from './graph.js';

const $ = id => document.getElementById(id);
const visible = () => document.visibilityState === 'visible';
const feed = $('board-feed');
const drawer = $('drawer');
const rawDialog = $('raw-dialog');
const graph = createGraph($('graph'), openWorker);
const filters = new Set();
const openGroups = new Set(['Active', 'Standing by']);
const pendingPosts = new Set();
let snapshot;
let selectedSwarm;
let initialResult;
let receivedInitialSwarm = false;
let connected = false;
let boardView = 'board-tab';
let poll;
let polling = false;
let refreshAgain = false;
let following = true;
let readSeq = 0;
let worker;
let archive;
let archiveBusy = false;

function element(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function showMessage(id, text = '', error = false) {
  const node = $(id);
  if (node.textContent !== text) node.textContent = text;
  node.hidden = !text;
  node.toggleAttribute('data-error', error);
}

function setConnection(label, status) {
  if ($('connection').textContent !== label) $('connection').textContent = label;
  if ($('connection').dataset.status !== status) $('connection').dataset.status = status;
}

function bindTabs(firstId, onSelect = () => {}) {
  const tabs = [...$(firstId).parentElement.querySelectorAll('[role="tab"]')];
  function select(id) {
    for (const tab of tabs) {
      const active = tab.id === id;
      tab.setAttribute('aria-selected', String(active));
      tab.tabIndex = active ? 0 : -1;
      $(tab.getAttribute('aria-controls')).hidden = !active;
    }
    onSelect(id);
  }
  for (const tab of tabs) {
    tab.addEventListener('click', () => select(tab.id));
    tab.addEventListener('keydown', event => {
      const index = tabs.indexOf(tab);
      const positions = {
        ArrowRight: (index + 1) % tabs.length,
        ArrowLeft: (index + tabs.length - 1) % tabs.length,
        Home: 0,
        End: tabs.length - 1,
      };
      if (!Object.hasOwn(positions, event.key)) return;
      event.preventDefault();
      const target = tabs[positions[event.key]];
      select(target.id);
      target.focus();
    });
  }
  return select;
}

const bridge = createMcpBridge({
  onToolResult(result) {
    if (!result?.swarm?.swarmId && !Array.isArray(result?.swarms)) return;
    if (!connected) {
      initialResult = result;
      return;
    }
    acceptInitialResult(result);
  },
  onDisconnect(error) {
    connected = false;
    clearTimeout(poll);
    graph.setActive(false);
    renderHeader();
    if (worker) updateWorkerActions();
    setConnection('Disconnected', 'error');
    showMessage('notice', error.message, true);
  },
});

function acceptInitialResult(result) {
  if (receivedInitialSwarm || selectedSwarm !== undefined) return;
  if (result.swarm) {
    receivedInitialSwarm = true;
    selectedSwarm = result.swarm.swarmId;
  }
  if (Array.isArray(result.swarms) && (!snapshot || result.swarm?.swarmId !== snapshot.swarm?.swarmId)) {
    applySnapshot(result);
  }
  refresh();
}

function renderHeader() {
  const swarm = snapshot?.swarm;
  const swarms = snapshot?.swarms || [];
  const select = $('swarm-select');
  const options = swarms.map(item => {
    const option = element('option', '', (item.title || item.swarmId) + (item.closed ? ' (closed)' : ''));
    option.value = item.swarmId;
    return option;
  });
  if (!swarm && options.length) {
    const placeholder = element('option', '', 'Select a swarm');
    placeholder.value = '';
    placeholder.disabled = true;
    options.unshift(placeholder);
  }
  select.replaceChildren(...options);
  select.value = swarm?.swarmId || '';
  select.hidden = swarms.length < 2 && (Boolean(swarm) || !swarms.length);
  select.disabled = !connected;
  $('swarm-title').textContent = swarm?.title || swarm?.swarmId || 'Swarm Board';

  const workers = Object.values(swarm?.members || {}).filter(member => member.name !== 'coordinator');
  for (const [id, status] of [['active-count', 'working'], ['waiting-count', 'waiting'], ['error-count', 'error']]) {
    $(id).textContent = workers.filter(member => member.status === status).length;
  }
  $('refresh').disabled = !connected;
  $('raw-open').disabled = !swarm;
  $('export').disabled = !swarm || archiveBusy;
  $('post-text').disabled = !swarm || swarm.closed || !connected;
  $('post-send').disabled = $('post-text').disabled || pendingPosts.has(swarm.swarmId);
}

function clock(timestamp, relative = false) {
  const date = new Date(timestamp);
  if (!timestamp || Number.isNaN(date.getTime())) return element('span');
  const seconds = Math.max(0, (Date.now() - date.getTime()) / 1000);
  let label = date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  if (relative && seconds < 60) label = 'just now';
  else if (relative && seconds < 3600) label = Math.floor(seconds / 60) + 'm ago';
  else if (date.toDateString() !== new Date().toDateString()) {
    label = date.toLocaleDateString([], { month: 'short', day: 'numeric' }) + ' ' + label;
  }
  const node = element('time', 'clock', label);
  node.dateTime = date.toISOString();
  node.title = date.toLocaleString();
  return node;
}

function renderFilters() {
  const area = $('board-filters');
  const swarm = snapshot?.swarm;
  const members = Object.keys(swarm?.members || {});
  const channels = new Set(Object.keys(swarm?.channels || {}));
  for (const message of snapshot?.messages || []) {
    for (const channel of message.channels || []) channels.add(channel);
  }
  const names = [...members.map(name => '@' + name), ...[...channels].map(name => '@#' + name)];
  if (names.length === area.children.length && names.every((name, index) => area.children[index].textContent === name)) return;
  area.replaceChildren();
  area.hidden = !names.length;
  for (const name of names) {
    const button = element('button', 'chip', name);
    button.type = 'button';
    button.setAttribute('aria-pressed', String(filters.has(name)));
    button.addEventListener('click', () => {
      if (filters.has(name)) filters.delete(name);
      else filters.add(name);
      button.setAttribute('aria-pressed', String(filters.has(name)));
      renderFeed();
    });
    area.append(button);
  }
}

function renderMessage(message, members) {
  const row = element('article', 'message');
  const meta = element('header', 'message-meta');
  meta.append(element('strong', '', message.sender));
  if (Object.hasOwn(members, message.sender)) meta.append(element('span', 'engine', engineLabel(members[message.sender].engine)));
  meta.append(element('span', 'sequence', '#' + message.seq), clock(message.timestamp, true));
  if (message.done) meta.append(element('span', 'done', '[done]'));

  const body = element('p', 'message-text');
  const text = message.done ? message.text.replace(/^\s*\[done\]\s*/i, '') : message.text;
  let cursor = 0;
  for (const match of text.matchAll(/(?<![\w@])@(?:#)?[a-z0-9][a-z0-9_-]{0,31}(?![\w-])/gi)) {
    body.append(text.slice(cursor, match.index), element('span', 'chip mention', match[0]));
    cursor = match.index + match[0].length;
  }
  body.append(text.slice(cursor));
  row.append(meta, body);
  return row;
}

function matchesFilters(message, query) {
  if (query && !(message.sender + ' #' + message.seq + ' ' + message.text).toLowerCase().includes(query)) return false;
  const pickedMembers = [...filters].filter(filter => !filter.startsWith('@#'));
  const pickedChannels = [...filters].filter(filter => filter.startsWith('@#'));
  return (!pickedMembers.length || pickedMembers.some(filter => {
    const member = filter.slice(1);
    return member === message.sender || message.recipients?.includes(member);
  })) && (!pickedChannels.length || pickedChannels.some(filter => message.channels?.includes(filter.slice(2))));
}

function renderFeed() {
  const swarm = snapshot?.swarm;
  const messages = snapshot?.messages || [];
  const query = $('search').value.trim().toLowerCase();
  const rows = messages.filter(message => matchesFilters(message, query));
  const scrollTop = feed.scrollTop;
  let divider = false;
  feed.replaceChildren();
  for (const message of rows) {
    if (!divider && message.seq > readSeq) {
      feed.append(element('div', 'unread', 'New'));
      divider = true;
    }
    feed.append(renderMessage(message, swarm.members));
  }
  if (!rows.length) {
    let text = snapshot ? 'No swarm is open. Run /bswarm in Antigravity to start one.' : 'Connecting to the Swarm Board…';
    if (bridge.standalone) text = 'Open this board from Antigravity with /bswarm to view a live swarm.';
    else if (swarm) text = messages.length ? 'No messages match these filters.' : 'The board has no messages yet.';
    feed.append(element('p', 'empty', text));
  }
  const unread = messages.filter(message => message.seq > readSeq).length;
  $('read-new').hidden = !unread;
  $('read-new').textContent = unread + ' new';
  if (boardView === 'board-tab' && following) feed.scrollTop = feed.scrollHeight;
  else feed.scrollTop = scrollTop;
}

function memberCard(member) {
  const isCoordinator = member.name === 'coordinator';
  const card = element(isCoordinator ? 'div' : 'button', 'member-card');
  if (!isCoordinator) {
    card.type = 'button';
    card.dataset.member = member.name;
    card.addEventListener('click', () => openWorker(member.name));
  }
  const row = element('span', 'member-identity');
  const status = element('span', 'status', member.status);
  status.dataset.status = member.status;
  row.append(element('strong', '', isCoordinator ? 'Coordinator' : member.name),
    element('span', 'engine', engineLabel(member.engine)), status);
  if (member.model) row.append(element('code', '', member.model));
  const lastSeq = Math.max(member.lastReadSeq || 0, member.lastPostSeq || 0);
  row.append(element('span', 'sequence', '#' + lastSeq));
  card.append(row);
  if (!isCoordinator) {
    const lastPost = snapshot.messages.findLast(message => message.sender === member.name);
    const activity = member.error || (lastPost && lastPost.seq >= lastSeq ? lastPost.text : '');
    const text = activity || (member.lastActivity
      ? [member.lastStepCount + ' steps', clock(member.lastActivity, true).textContent].join(' · ')
      : member.brief || 'No activity yet');
    const preview = element('span', 'activity ' + (member.error ? 'error-text' : 'muted'), text.replace(/\s+/g, ' '));
    preview.title = text;
    card.append(preview);
  }
  return card;
}

function renderMembers() {
  const roster = $('member-list');
  const focused = document.activeElement?.dataset.member;
  const { coordinator, ...workers } = snapshot?.swarm?.members || {};
  roster.replaceChildren();
  if (!coordinator) {
    roster.append(element('p', 'empty', 'No swarm members to show.'));
    return;
  }
  roster.append(memberCard(coordinator));
  for (const [label, states] of [['Active', ['working', 'error']], ['Standing by', ['waiting']], ['Retired', ['killed']]]) {
    const section = element('details', 'member-section');
    const members = Object.values(workers).filter(member => states.includes(member.status));
    const summary = element('summary', '', label);
    summary.append(element('span', 'section-count', members.length));
    section.open = openGroups.has(label);
    section.addEventListener('toggle', () => {
      if (section.open) openGroups.add(label);
      else openGroups.delete(label);
    });
    section.append(summary);
    for (const member of members) section.append(memberCard(member));
    if (!members.length) section.append(element('p', 'muted group-empty', 'No workers'));
    roster.append(section);
  }
  [...roster.querySelectorAll('[data-member]')].find(card => card.dataset.member === focused)?.focus({ preventScroll: true });
}

function applySnapshot(data) {
  if (data.etag && data.etag === snapshot?.etag) return;
  const changedSwarm = data.swarm?.swarmId !== snapshot?.swarm?.swarmId;
  snapshot = data;
  if (changedSwarm) {
    readSeq = data.swarm?.lastSeq || 0;
    filters.clear();
    $('search').value = '';
    $('post-text').value = '';
    feed.scrollTop = 0;
    if (drawer.open) closeWorker();
    if (rawDialog.open) rawDialog.close();
  }
  renderHeader();
  renderFilters();
  renderFeed();
  renderMembers();
  graph.update(data.graph, data.swarm?.lastSeq || 0, changedSwarm);
  if (rawDialog.open) renderRaw();
  if (worker) updateWorkerActions();
}

async function refresh() {
  clearTimeout(poll);
  if (!connected || !visible()) return;
  if (polling) {
    refreshAgain = true;
    return;
  }
  polling = true;
  const selection = selectedSwarm;
  try {
    const args = {};
    if (selection) args.swarm_id = selection;
    if (snapshot?.etag && (!selection || snapshot.swarm?.swarmId === selection)) args.etag = snapshot.etag;
    const data = await bridge.callTool('ui_snapshot', args);
    if (!connected || !visible() || selection !== selectedSwarm) return;
    applySnapshot(data);
    setConnection(data.swarm?.closed ? 'Closed' : data.swarm ? 'Live' : 'Ready', data.swarm?.closed ? 'killed' : 'working');
    showMessage('notice');
    if (worker) loadWorker(worker);
  } catch (error) {
    if (connected && selection === selectedSwarm) {
      setConnection('Retrying', 'error');
      showMessage('notice', error.message, true);
    }
  } finally {
    polling = false;
    if (connected && visible()) {
      const working = !snapshot?.swarm?.closed && Object.values(snapshot?.swarm?.members || {})
        .some(member => member.name !== 'coordinator' && member.status === 'working');
      if (refreshAgain) {
        refreshAgain = false;
        refresh();
      } else {
        poll = setTimeout(refresh, working ? 1500 : 5000);
      }
    }
  }
}

function renderRaw() {
  $('raw-members').textContent = JSON.stringify(snapshot?.swarm || null, null, 2);
  $('raw-board').textContent = (snapshot?.messages || []).map(message => JSON.stringify(message)).join('\n');
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const field = element('textarea');
    field.value = text;
    field.readOnly = true;
    field.style.position = 'fixed';
    field.style.opacity = '0';
    const focus = document.activeElement;
    (drawer.open ? drawer : rawDialog).append(field);
    field.select();
    try {
      if (!document.execCommand('copy')) throw new Error('Select and copy the text manually.');
    } finally {
      field.remove();
      focus?.focus();
    }
  }
}

function localArchive(data) {
  const swarm = data.swarm;
  const members = Object.values(swarm.members).map(member => '- ' + member.name + ' (' + member.engine + ', ' + member.status + ')');
  const messages = data.messages.map(message => '### #' + message.seq + ' ' + message.sender + ' · ' + message.timestamp + '\n\n' + message.text);
  return ['# ' + (swarm.title || swarm.swarmId), '## Roster\n\n' + members.join('\n'),
    '## Board transcript', ...messages].join('\n\n') + '\n';
}

async function exportArchive() {
  const data = snapshot;
  if (!data?.swarm || archiveBusy) return;
  archiveBusy = true;
  $('export').disabled = true;
  showMessage('export-status', 'Preparing archive…');
  try {
    let markdown;
    if (connected) {
      try {
        const result = await bridge.callTool('bswarm_manage', { swarm_id: data.swarm.swarmId, action: 'export' });
        markdown = result.markdown;
      } catch {
        // Some hosts restrict tool calls to app-only tools.
      }
    }
    if (!rawDialog.open || snapshot?.swarm?.swarmId !== data.swarm.swarmId) return;
    archive = markdown || localArchive(data);
    $('archive-text').value = archive;
    $('archive-text').hidden = $('copy-archive').hidden = false;
    const link = element('a');
    const url = URL.createObjectURL(new Blob([archive], { type: 'text/markdown' }));
    link.href = url;
    link.download = data.swarm.swarmId + '.md';
    rawDialog.append(link);
    try {
      link.click();
      showMessage('export-status', 'Archive ready. Copy Markdown if downloads are disabled by the host.');
    } finally {
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 0);
    }
  } finally {
    archiveBusy = false;
    $('export').disabled = !snapshot?.swarm;
  }
}

const selectWorkerTab = bindTabs('stream-tab', id => {
  if (id !== 'actions-tab') confirmKill(false);
});

function openWorker(name) {
  const swarm = snapshot?.swarm;
  if (!swarm || name === 'coordinator' || !Object.hasOwn(swarm.members, name) || drawer.open) return;
  worker = { id: swarm.swarmId, name };
  $('worker-title').textContent = name;
  $('direct-text').value = '';
  $('raw-stream').checked = false;
  $('reset-session').checked = false;
  confirmKill(false);
  selectWorkerTab('stream-tab');
  for (const id of ['stream-panel', 'diff-panel', 'actions-panel']) $(id).scrollTop = 0;
  renderWorker(swarm.members[name]);
  drawer.showModal();
  showMessage('worker-notice', 'Loading worker detail…');
  if (visible()) loadWorker(worker);
}

function closeWorker() {
  worker = undefined;
  if (drawer.open) drawer.close();
}

function setStreamMode() {
  $('steps').hidden = $('raw-stream').checked;
  $('worker-logs').hidden = !$('raw-stream').checked;
}

function renderStep(step) {
  const type = String(step.type || 'event').replaceAll('_', ' ');
  let detail = step.text || step.command || step.summary || step.content || step.message;
  if (step.name) detail = [step.name, step.input].filter(Boolean);
  if (Array.isArray(step.changes)) detail = step.changes.map(change => [change?.kind, change?.path].filter(Boolean).join(' ')).join('\n');
  const row = element('li');
  row.append(element('strong', '', type));
  if (detail) row.append(element('div', 'step-body', typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2)));
  return row;
}

function setWorkerFields(member) {
  if (!worker) return;
  const engine = $('engine-select');
  const providers = new Map((snapshot?.providers || [])
    .filter(provider => provider.available).map(provider => [provider.id, provider.name || engineLabel(provider.id)]));
  if (!providers.has(member.engine)) providers.set(member.engine, engineLabel(member.engine));
  const signature = JSON.stringify([...providers]);
  if (signature !== worker.providers) {
    const choice = engine.value;
    engine.replaceChildren();
    for (const [id, name] of providers) {
      const option = element('option', '', name);
      option.value = id;
      engine.append(option);
    }
    engine.value = providers.has(choice) ? choice : member.engine;
    worker.providers = signature;
  }
  if (worker.engine !== member.engine || worker.model !== member.model) {
    engine.value = member.engine;
    $('model-input').value = member.model || '';
    if (worker.engine !== undefined) $('reset-session').checked = false;
    worker.engine = member.engine;
    worker.model = member.model;
  }
}

function renderWorker(member, data = {}) {
  const meta = $('worker-meta');
  const status = element('span', 'status', member.status);
  status.dataset.status = member.status;
  meta.className = 'member-identity';
  meta.replaceChildren(element('span', 'engine', engineLabel(member.engine)), status);
  if (member.model) meta.append(element('code', '', member.model));
  showMessage('worker-workspace', [member.branch, member.workspace].filter(Boolean).join(' · '));
  $('takeover').hidden = !data.takeoverCommand;
  $('resume-command').textContent = data.takeoverCommand || '';
  showMessage('worker-error', member.status === 'error' ? member.error || data.summary?.error || 'The worker reported an error.' : '');

  const steps = (data.summary?.steps || []).slice(-120).map(renderStep);
  $('steps').replaceChildren(...steps);
  if (!steps.length) $('steps').append(element('li', 'muted', 'No structured steps yet.'));
  $('worker-logs').textContent = (data.logs || []).map(log => JSON.stringify(log)).join('\n') || 'No log lines yet.';
  $('native-transcript').hidden = member.engine !== 'antigravity';
  $('transcript').textContent = (data.nativeTranscript || []).map(entry =>
    typeof entry?.text === 'string' ? entry.text : JSON.stringify(entry)).join('\n') || 'No native transcript available yet.';
  setStreamMode();

  const diff = data.diff;
  const files = diff?.changedFiles || [];
  $('changed-files').replaceChildren(...files.map(file => element('li', '', file)));
  if (!files.length) $('changed-files').append(element('li', 'muted', diff?.error ? 'File list unavailable' : 'No changed files'));
  const diffCode = $('diff-code');
  diffCode.replaceChildren();
  diffCode.hidden = !diff?.diff;
  if (diff?.diff) {
    const fragment = document.createDocumentFragment();
    for (const line of diff.diff.split('\n')) {
      const style = { '+': 'diff-added', '-': 'diff-removed', '@': 'diff-hunk' }[line[0]];
      fragment.append(element('span', style, line), '\n');
    }
    diffCode.append(fragment);
  }
  showMessage('diff-note', diff?.error || (diff?.truncated ? 'This diff was truncated by the server.' : ''));

  const history = $('direct-history');
  history.replaceChildren();
  for (const record of data.directMessages || []) {
    const entry = element('article', 'private-entry');
    entry.append(clock(record.timestamp), element('p', '', record.request),
      element('p', record.error ? 'error-text' : 'muted', record.reply || 'No reply'));
    history.append(entry);
  }
  if (!history.childElementCount) history.append(element('p', 'muted', 'No private replies yet.'));
  updateWorkerActions();
}

function updateWorkerActions() {
  const swarm = snapshot?.swarm;
  if (!worker || swarm?.swarmId !== worker.id) return;
  const member = worker.detail?.member || swarm.members[worker.name];
  if (!member) return;
  const immutable = !connected || swarm.closed || member.status === 'killed' || swarm.members[worker.name]?.status === 'killed';
  const directUnavailable = immutable || member.engine === 'antigravity';
  setWorkerFields(member);
  const busy = immutable || Boolean(worker.busy);
  $('direct-text').disabled = directUnavailable;
  $('direct-send').disabled = directUnavailable || busy;
  $('direct-hint').textContent = member.engine === 'antigravity'
    ? 'Private follow-ups are available for external workers.'
    : 'Sent directly to the worker.';
  for (const id of ['engine-select', 'model-input', 'reset-session', 'switch-worker', 'retry', 'kill']) $(id).disabled = busy;
  if (immutable) confirmKill(false);
}

async function loadWorker(target, again = false) {
  if (!connected || !visible()) return;
  if (target.loading) {
    if (again) target.reload = true;
    return;
  }
  target.loading = true;
  try {
    const data = await bridge.callTool('ui_worker_detail', {
      swarm_id: target.id, name: target.name, log_limit: 120, include_diff: true,
    });
    if (worker !== target || !drawer.open || !connected || !visible()) return;
    const signature = JSON.stringify(data);
    if (signature !== target.signature) {
      target.signature = signature;
      target.detail = data;
      renderWorker(data.member, data);
    }
    if ($('worker-notice').textContent === 'Loading worker detail…' || target.loadFailed) showMessage('worker-notice');
    target.loadFailed = false;
  } catch (error) {
    if (worker === target && connected) {
      target.loadFailed = true;
      showMessage('worker-notice', error.message, true);
    }
  } finally {
    target.loading = false;
    if (target.reload && worker === target) {
      target.reload = false;
      loadWorker(target);
    }
  }
}

async function workerMutation(tool, args, success, completed) {
  const target = worker;
  if (!target || target.busy) return;
  target.busy = true;
  updateWorkerActions();
  showMessage('worker-notice', 'Sending…');
  try {
    const result = await bridge.callTool(tool, { swarm_id: target.id, name: target.name, ...args });
    if (tool === 'ui_direct_message' && !result.queued) throw new Error('The worker could not accept the private message.');
    if (worker === target) {
      completed?.();
      target.loadFailed = false;
      showMessage('worker-notice', success);
      loadWorker(target, true);
    }
    refresh();
  } catch (error) {
    if (worker === target) {
      target.loadFailed = false;
      showMessage('worker-notice', error.message, true);
    }
  } finally {
    target.busy = false;
    if (worker === target) updateWorkerActions();
  }
}

function confirmKill(confirm) {
  $('kill').textContent = confirm ? 'Confirm Kill Worker' : 'Kill Worker';
  $('kill-cancel').hidden = !confirm;
}

async function postCoordinator(event) {
  event.preventDefault();
  const swarm = snapshot?.swarm;
  const field = $('post-text');
  const draft = field.value;
  if (!swarm || !draft.trim() || pendingPosts.has(swarm.swarmId)) return;
  pendingPosts.add(swarm.swarmId);
  $('post-send').disabled = true;
  try {
    await bridge.callTool('ui_post_coordinator', { swarm_id: swarm.swarmId, text: draft.trim() });
    if (snapshot?.swarm?.swarmId === swarm.swarmId && field.value === draft) field.value = '';
    refresh();
  } catch (error) {
    if (snapshot?.swarm?.swarmId === swarm.swarmId) showMessage('notice', error.message, true);
  } finally {
    pendingPosts.delete(swarm.swarmId);
    renderHeader();
  }
}

bindTabs('board-tab', id => {
  boardView = id;
  graph.setActive(id === 'graph-tab' && visible() && connected);
  if (id === 'board-tab') renderFeed();
});

$('search').addEventListener('input', renderFeed);
$('follow').addEventListener('click', () => {
  following = !following;
  $('follow').setAttribute('aria-pressed', String(following));
  if (following) readSeq = snapshot?.swarm?.lastSeq || 0;
  renderFeed();
});
$('read-new').addEventListener('click', () => {
  readSeq = snapshot?.swarm?.lastSeq || 0;
  renderFeed();
  feed.scrollTop = feed.scrollHeight;
  feed.focus({ preventScroll: true });
});
$('refresh').addEventListener('click', refresh);
$('swarm-select').addEventListener('change', event => {
  selectedSwarm = event.target.value;
  refresh();
});
$('post-form').addEventListener('submit', postCoordinator);
$('raw-open').addEventListener('click', () => {
  renderRaw();
  archive = undefined;
  $('archive-text').value = '';
  $('archive-text').hidden = $('copy-archive').hidden = true;
  showMessage('export-status');
  rawDialog.showModal();
});
$('raw-close').addEventListener('click', () => rawDialog.close());
$('export').addEventListener('click', () => exportArchive().catch(error => showMessage('export-status', error.message, true)));
$('copy-archive').addEventListener('click', async () => {
  try {
    await copyText(archive);
    showMessage('export-status', 'Markdown copied.');
  } catch (error) {
    $('archive-text').select();
    showMessage('export-status', error.message, true);
  }
});
drawer.addEventListener('close', () => { if (!drawer.open) worker = undefined; });
$('worker-close').addEventListener('click', closeWorker);
$('copy-command').addEventListener('click', async () => {
  const target = worker;
  try {
    await copyText($('resume-command').textContent);
    if (worker === target) showMessage('worker-notice', 'Resume command copied.');
  } catch (error) {
    if (worker === target) showMessage('worker-notice', error.message, true);
  }
});
$('raw-stream').addEventListener('change', setStreamMode);
$('direct-form').addEventListener('submit', event => {
  event.preventDefault();
  const field = $('direct-text');
  const draft = field.value;
  if (!draft.trim() || $('direct-send').disabled) return;
  workerMutation('ui_direct_message', { text: draft.trim() }, 'Private follow-up queued.', () => {
    if (field.value === draft) field.value = '';
  });
});
$('switch-form').addEventListener('submit', event => {
  event.preventDefault();
  const engine = $('engine-select').value;
  if (!engine || $('switch-worker').disabled) return;
  workerMutation('ui_worker_action', {
    action: 'switch', engine, model: $('model-input').value.trim(), reset_session: $('reset-session').checked,
  }, 'Worker settings updated.', () => { $('reset-session').checked = false; });
});
$('engine-select').addEventListener('change', event => {
  $('model-input').value = event.target.value === worker?.engine ? worker.model || '' : '';
});
$('retry').addEventListener('click', () => {
  confirmKill(false);
  workerMutation('ui_worker_action', { action: 'retry' }, 'Retry requested.');
});
$('kill-cancel').addEventListener('click', () => {
  confirmKill(false);
  $('kill').focus();
});
$('kill').addEventListener('click', () => {
  if ($('kill-cancel').hidden) {
    confirmKill(true);
    return;
  }
  confirmKill(false);
  workerMutation('ui_worker_action', { action: 'kill' }, 'Worker killed.');
});
document.addEventListener('visibilitychange', () => {
  clearTimeout(poll);
  graph.setActive(visible() && boardView === 'graph-tab' && connected);
  if (visible()) refresh();
});

async function start() {
  try {
    connected = await bridge.connect();
    renderHeader();
    if (connected) {
      graph.setActive(visible() && boardView === 'graph-tab');
      if (initialResult) acceptInitialResult(initialResult);
      else refresh();
    } else {
      setConnection('Standalone', 'killed');
      renderFeed();
      renderMembers();
      graph.setActive(boardView === 'graph-tab');
    }
  } catch (error) {
    setConnection('Disconnected', 'error');
    showMessage('notice', error.message, true);
    showMessage('board-feed', 'The Swarm Board is unavailable.');
    renderMembers();
  }
}

start();
