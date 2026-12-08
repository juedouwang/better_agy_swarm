(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));
  const sprite = window.BetterSwarmCreatures.render;
  const graphModule = window.BetterSwarmGraph;
  const engineLabel = engine => ({ codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity', dsh: 'DeepSeek Harness', opencode: 'OpenCode', pi: 'Pi' })[engine] || engine || 'Worker';
  const statusLabels = { working: 'Working', waiting: 'Waiting', error: 'Error', killed: 'Killed' };
  const status = value => `<span class="worker-status ${Object.hasOwn(statusLabels, value) ? value : ''}"><i class="status-dot"></i>${esc(statusLabels[value] || value || 'Unknown')}</span>`;
  const short = (value, length = 70) => {
    const text = String(value || '').replace(/^\s*\[done\]\s*/i, '').replace(/\s+/g, ' ').trim();
    return text.length <= length ? text : `${text.slice(0, length - 1)}…`;
  };
  const state = { tab: 'hive', hiveMode: 'living', selected: '', snap: null, posts: new Map(), providers: [], pair: null, member: '', raw: 'members', rawFiles: null };
  const getSwarm = () => state.snap?.swarm;
  const getMember = name => getSwarm()?.members?.[name];
  const htmlCache = new WeakMap();
  function setHTML(element, html) {
    if (htmlCache.get(element) === html) return;
    htmlCache.set(element, html);
    element.innerHTML = html;
  }

  // Match the host palette when it provides a background, otherwise follow the OS scheme.
  function syncTheme() {
    const root = document.documentElement;
    if (!getComputedStyle(document.body).getPropertyValue('--background').trim()) {
      delete root.dataset.theme;
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d');
    context.fillStyle = getComputedStyle(document.body).backgroundColor;
    context.fillRect(0, 0, 1, 1);
    const [r, g, b] = context.getImageData(0, 0, 1, 1).data;
    root.dataset.theme = (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128 ? 'dark' : 'light';
  }
  syncTheme();
  const themeObserver = new MutationObserver(syncTheme);
  themeObserver.observe(document.documentElement, { attributeFilter: ['style', 'class'] });
  themeObserver.observe(document.body, { attributeFilter: ['style', 'class'] });

  const hostConversation = () => window.sidecar?.conversationId || '';
  function scoped(fields = {}) {
    const swarmId = getSwarm()?.swarmId || state.selected;
    const conversationId = hostConversation();
    return { ...(swarmId ? { swarmId } : {}), ...(conversationId ? { conversationId } : {}), ...fields };
  }
  const query = (url, params) => `${url}?${new URLSearchParams(params)}`;
  async function request(url, method = 'GET', payload) {
    const init = payload ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : { method };
    const response = await (window.sidecar?.fetch ? window.sidecar.fetch(url, init) : fetch(url, init));
    const result = await response.json();
    if (!response.ok) throw new Error(result?.error || `HTTP ${response.status}`);
    return result;
  }

  let toastTimer;
  function toast(message) {
    const element = $('toast');
    element.textContent = message;
    element.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { element.hidden = true; }, 3000);
  }
  async function submit(event, action) {
    event.preventDefault();
    const button = event.submitter || event.target.querySelector('[type="submit"]');
    if (button?.disabled) return;
    if (button) button.disabled = true;
    try { await action(); }
    catch (error) { toast(error.message); }
    finally { if (button) button.disabled = false; }
  }
  function ask(title, message, label) {
    const dialog = $('confirm');
    if (dialog.open) return Promise.resolve(false);
    $('confirm-title').textContent = title;
    $('confirm-text').textContent = message;
    $('confirm-action').textContent = label;
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }));
  }
  async function copy(text) {
    if (!text) return;
    try { await navigator.clipboard.writeText(text); toast('Copied to clipboard.'); }
    catch { toast('Clipboard is unavailable. Select and copy the text.'); }
  }
  function bindTabs(selector, key, panelPrefix, onSelect) {
    const tabs = [...document.querySelectorAll(selector)];
    for (const [index, button] of tabs.entries()) {
      button.addEventListener('click', () => onSelect(button.dataset[key]));
      button.addEventListener('keydown', event => {
        const next = { ArrowLeft: (index + tabs.length - 1) % tabs.length, ArrowRight: (index + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[event.key];
        if (next === undefined) return;
        event.preventDefault();
        onSelect(tabs[next].dataset[key]);
        tabs[next].focus();
      });
    }
    return selected => {
      for (const button of tabs) {
        const value = button.dataset[key];
        button.setAttribute('aria-selected', String(value === selected));
        button.tabIndex = value === selected ? 0 : -1;
        const panel = $(panelPrefix + value);
        panel.hidden = value !== selected || (panel.hasAttribute('data-needs-swarm') && !getSwarm());
      }
    };
  }

  function fillOptions(select, options, preferred, placeholder = 'No enabled variants') {
    setHTML(select, options.length ? options.map(item => `<option value="${esc(item.value)}" ${item.disabled ? 'disabled' : ''}>${esc(item.label)}</option>`).join('') : `<option value="">${esc(placeholder)}</option>`);
    const match = options.find(item => item.value === preferred);
    select.value = match?.value || options.find(item => !item.disabled)?.value || '';
  }
  function dispatchProviders() {
    const merged = new Map(state.providers.map(provider => [provider.id, provider]));
    for (const provider of state.snap?.providers || []) merged.set(provider.id, provider);
    return [...merged.values()];
  }
  function fillEngines(element, preferred, includeNative = false) {
    const options = dispatchProviders().filter(provider => (includeNative || !provider.native) && (provider.enabled || provider.id === preferred)).map(provider => ({ value: provider.id,
      label: engineLabel(provider.id) + (provider.available ? '' : ' (Missing CLI)'), disabled: !provider.available || !provider.enabled }));
    fillOptions(element, options, preferred, 'No engines available');
  }
  function fillVariants(element, engine, preferred) {
    const provider = dispatchProviders().find(item => item.id === engine && item.enabled && item.available);
    fillOptions(element, (provider?.variants || []).filter(item => item.enabled).map(item => ({ value: item.id, label: item.id })), preferred);
  }
  function updateAddForm() {
    fillEngines($('add-engine'), $('add-engine').value || 'codex');
    fillVariants($('add-variant'), $('add-engine').value, $('add-variant').value);
    $('add-form').querySelector('[type="submit"]').disabled = !$('add-variant').value;
  }
  async function getProviders() {
    const data = await request('/api/providers');
    state.providers = data.providers || [];
    if (state.tab === 'agents') agents.update(state.providers);
    if (getSwarm()) { updateAddForm(); inspector.updateChoices(); }
    return state.providers;
  }

  const clock = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  function timeLabel(value) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '' : clock.format(date);
  }
  function renderHeader() {
    const swarm = getSwarm();
    const options = (state.snap?.swarms || []).map(item => ({ value: item.swarmId, label: `${item.title || item.swarmId}${item.closed ? ' (Closed)' : ''}` }));
    const select = $('swarm-select');
    fillOptions(select, options, swarm?.swarmId, 'No swarm selected');
    if (!swarm && options.length) select.value = '';
    select.hidden = !options.length;
    $('swarm-label').hidden = options.length > 0;
    if (swarm) $('swarm-title').textContent = swarm.title || swarm.swarmId;
  }

  const stage = $('living-stage');
  const flightLines = $('flight-lines');
  const svgNS = 'http://www.w3.org/2000/svg';
  function svg(tag, attributes, text) {
    const element = document.createElementNS(svgNS, tag);
    for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
    if (text !== undefined) element.textContent = text;
    return element;
  }
  function recentLinks() {
    const links = new Map();
    for (const post of (state.snap?.messages || []).slice(-24).reverse()) {
      for (const recipient of post.recipients || []) {
        if (post.sender === recipient) continue;
        const key = [post.sender, recipient].sort().join(':');
        if (!links.has(key)) links.set(key, { post, recipient });
        if (links.size >= 6) return [...links.values()];
      }
    }
    return [...links.values()];
  }
  function drawFlights() {
    if (stage.hidden || !stage.clientWidth) return;
    const links = recentLinks();
    const bounds = stage.getBoundingClientRect();
    const positions = new Map([...stage.querySelectorAll('[data-flight-anchor]')].map(card => [card.dataset.flightAnchor, card.getBoundingClientRect()]));
    flightLines.setAttribute('viewBox', `0 0 ${bounds.width} ${bounds.height}`);
    flightLines.replaceChildren();
    links.forEach(({ post, recipient }, index) => {
      const a = positions.get(post.sender);
      const b = positions.get(recipient);
      if (!a || !b) return;
      const ax = a.left + a.width / 2 - bounds.left;
      const bx = b.left + b.width / 2 - bounds.left;
      const ac = a.top + a.height / 2;
      const bc = b.top + b.height / 2;
      const row = Math.abs(ac - bc) < 24;
      const ay = (row || ac > bc ? a.top : a.bottom) - bounds.top;
      const by = (row || bc > ac ? b.top : b.bottom) - bounds.top;
      const curve = row ? Math.min(34, Math.abs(bx - ax) * 0.15) : 10 + index * 4;
      const cx = (ax + bx) / 2 + (row ? 0 : Math.min(50, Math.abs(by - ay) * 0.32) * (index % 2 ? 1 : -1));
      const cy = (ay + by) / 2 - curve;
      const x = (ax + bx + 2 * cx) / 4;
      const y = (ay + by + 2 * cy) / 4;
      const label = `#${post.seq} ${post.sender} → ${recipient}: ${short(post.text, 100)}`;
      const recent = Date.now() - Date.parse(post.timestamp) < 16000;
      const group = svg('g', { class: `flight${recent ? ' recent' : ''}`, role: 'button', tabindex: 0, 'aria-label': label });
      group.append(svg('title', {}, label));
      const d = `M${ax},${ay} Q${cx},${cy} ${bx},${by}`;
      group.append(svg('path', { class: 'flight-trail', d }), svg('path', { class: 'flight-target', d }));
      group.append(svg('circle', { class: 'flight-pip', cx: x, cy: y, r: 3 }));
      if (index === 0) {
        group.append(svg('rect', { class: 'flight-badge', x: x - 15, y: y - 8, width: 30, height: 16, rx: 6 }), svg('text', { x, y: y + 3.5, 'text-anchor': 'middle' }, `#${post.seq}`));
      }
      group.addEventListener('click', () => openPair(post.sender, recipient, post.seq));
      group.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); openPair(post.sender, recipient, post.seq); }
      });
      flightLines.append(group);
    });
  }
  const stageObserver = new ResizeObserver(drawFlights);
  stageObserver.observe(stage);
  let lastFlightKey = '';

  function renderHive() {
    const swarm = getSwarm();
    const overview = state.snap.overview;
    const workers = Object.values(swarm.members).filter(member => member.name !== 'coordinator' && member.status !== 'killed');
    const queen = getMember('coordinator');
    const roster = `${workers.length} ${workers.length === 1 ? 'worker' : 'workers'}`;
    setHTML($('hive-counts'), (swarm.closed ? '<span class="tag">Closed</span>' : '') + [
      ['working', 'Working', overview?.counts?.active], ['waiting', 'Waiting', overview?.counts?.waiting], ['error', 'Errors', overview?.counts?.error],
    ].map(([kind, label, count]) => `<span class="count-cell ${kind}"><i class="status-dot"></i><strong>${count || 0}</strong> ${label}</span>`).join(''));
    const alerts = overview?.attention || [];
    $('attention').hidden = !alerts.length;
    setHTML($('attention'), alerts.map(alert => {
      const permission = /permission|approval|required by sandbox|not allowed|access denied/i.test(alert.title);
      return `<button type="button" class="notice error" data-worker="${esc(alert.member)}"><span class="tag negative">${permission ? 'Permission' : alert.kind === 'quota' ? 'Quota' : 'Error'}</span><span>${esc(alert.title)}</span><span aria-hidden="true">↗</span></button>`;
    }).join(''));
    const lastHandoff = recentLinks()[0];
    setHTML($('hive-exchange'), lastHandoff ? `<button class="text-button exchange" type="button" data-pair-from="${esc(lastHandoff.post.sender)}" data-pair-to="${esc(lastHandoff.recipient)}" data-seq="${lastHandoff.post.seq}" title="${esc(short(lastHandoff.post.text, 160))}"><span>${esc(lastHandoff.post.sender)} → ${esc(lastHandoff.recipient)}</span><b>#${lastHandoff.post.seq}</b></button>` : esc(roster));
    setHTML($('queen-row'), queen ? `<button type="button" class="hive-queen" data-flight-anchor="coordinator" data-member-filter="coordinator"><span class="queen-tile">${sprite({ ...queen, status: 'waiting', queen: true })}</span><span><strong>Coordinator</strong><small>Antigravity</small></span></button>` : '');
    const workerHtml = workers.map(member => `<div class="hive-worker"><div class="activity-slot">${member.status === 'working' && member.activity ? `<span class="activity" title="${esc(member.activity)}">${esc(short(member.activity, 46))}</span>` : ''}</div>
      <button type="button" class="hive-card ${esc(member.status)}" data-worker="${esc(member.name)}" data-flight-anchor="${esc(member.name)}" aria-label="Inspect ${esc(member.name)}"><span class="worker-art">${sprite(member)}</span><span class="worker-caption"><strong>${esc(member.name)}</strong><small>${esc(member.variant || engineLabel(member.engine))}</small></span>${status(member.status)}</button></div>`).join('');
    setHTML($('hive-workers'), workerHtml || '<p class="muted stage-empty">Add workers from Members to start a handoff.</p>');
    const flightKey = `${swarm.swarmId}:${state.snap.head}:${workerHtml}`;
    if (flightKey !== lastFlightKey) { lastFlightKey = flightKey; drawFlights(); }
    setHTML($('milestones'), (overview?.milestones || []).slice(-3).reverse().map(item => `<article class="milestone surface"><span class="tag positive">Done</span><button type="button" class="text-button seq" data-jump="${item.seq}">#${item.seq}</button><p>${esc(item.text)}</p><small class="muted">${esc(item.sender)} · ${esc(timeLabel(item.timestamp))}</small></article>`).join('') || '<p class="muted">Deliveries marked [done] appear here.</p>');
  }

  function matchPair(post) {
    if (!state.pair) return true;
    const [a, b] = state.pair;
    return (post.sender === a && post.recipients?.includes(b)) || (post.sender === b && post.recipients?.includes(a));
  }
  function bodyLinks(text) {
    return String(text || '').split(/(#\d+|@[a-z0-9_-]+)/gi).map(value => {
      if (/^#\d+$/.test(value)) {
        const target = state.posts.get(Number(value.slice(1)));
        if (target) return `<button type="button" class="reference" data-jump="${target.seq}" data-preview="${esc(`${target.sender}: ${short(target.text, 150)}`)}" aria-label="Jump to post ${target.seq}: ${esc(short(target.text, 90))}">${esc(value)}</button>`;
      }
      if (value.startsWith('@')) return `<span class="mention">${esc(value)}</span>`;
      return esc(value);
    }).join('');
  }
  function renderBoard() {
    const swarm = getSwarm();
    const allPosts = state.snap.messages;
    const phrase = $('f-search').value.trim().toLowerCase();
    const channel = $('f-channel').value;
    const channels = new Set(Object.keys(swarm.channels || {}));
    for (const post of allPosts) for (const name of post.channels || []) channels.add(name);
    fillOptions($('f-channel'), [{ value: '', label: 'All channels' }, ...[...channels].sort().map(name => ({ value: name, label: `#${name}` }))], channel);
    const memberFilters = [{ name: '', label: 'Everyone' }, ...Object.values(swarm.members).map(member => ({ name: member.name, label: `@${member.name}` }))];
    setHTML($('member-chips'), memberFilters.map(({ name, label }) => `<button type="button" class="chip" data-member-filter="${esc(name)}" aria-pressed="${state.member === name}">${esc(label)}</button>`).join(''));
    $('pair-filter').hidden = !state.pair;
    $('pair-label').textContent = state.pair ? `${state.pair[0]} ↔ ${state.pair[1]}` : '';
    $('composer').hidden = swarm.closed;
    $('post-note').textContent = 'Posts are visible to the whole swarm.';
    const posts = allPosts.filter(post => matchPair(post)
      && (!channel || post.channels?.includes(channel))
      && (!state.member || post.sender === state.member || post.recipients?.includes(state.member))
      && (!phrase || `#${post.seq} @${post.sender} ${(post.recipients || []).map(name => `@${name}`).join(' ')} ${post.text}`.toLowerCase().includes(phrase)));
    $('post-count').textContent = `${posts.length}${posts.length !== allPosts.length ? ` of ${allPosts.length}` : ''} ${allPosts.length === 1 ? 'post' : 'posts'}`;
    $('jump-latest').disabled = !posts.length;
    setHTML($('message-list'), posts.map(post => {
      const member = getMember(post.sender);
      const worker = post.sender !== 'coordinator' && !!member;
      const isAlert = /^(?:\[error\]\s*)?(?:worker error|permission denied|approval required|error:)\b/i.test(post.text || '');
      const recipients = post.recipients?.length ? post.recipients.map(name => `@${name}`).join(', ') : 'Board';
      const when = timeLabel(post.timestamp);
      const files = member?.changedFileCount;
      const channels = post.channels || [];
      return `<article id="post-${post.seq}" tabindex="-1" class="post surface${post.done ? ' delivery' : ''}${isAlert ? ' alerted' : ''}">
        <div class="post-head"><span class="sprite-tile">${sprite({ ...member, status: 'waiting', queen: !worker })}</span><div class="handoff"><div class="handoff-names">${worker ? `<button type="button" class="text-button author" data-worker="${esc(member.name)}">${esc(post.sender)}</button>` : `<strong>${esc(post.sender)}</strong>`}<span class="handoff-arrow" aria-hidden="true">→</span><span class="recipient">${esc(recipients)}</span></div>${member?.variant ? `<span class="tag mono">${esc(member.variant)}</span>` : ''}${channels.map(name => `<span class="tag">#${esc(name)}</span>`).join('')}</div><div class="post-stamp"><button type="button" class="text-button seq" data-jump="${post.seq}">#${post.seq}</button><time datetime="${esc(post.timestamp)}">${esc(when)}</time></div></div>
        <div class="post-body">${bodyLinks(post.done ? post.text.replace(/^\s*\[done\]\s*/i, '') : post.text)}</div>
        ${post.done ? `<div class="delivery-foot"><span class="tag positive">Delivered</span><span class="muted">${files == null ? '' : `${files} changed ${files === 1 ? 'file' : 'files'}`}</span>${worker ? `<button type="button" data-worker="${esc(member.name)}" data-worker-view="diff">View Diff</button>` : ''}</div>` : ''}</article>`;
    }).join('') || '<p class="empty-feed surface">No posts match this view.</p>');
  }
  function clearBoardFilters() {
    $('f-search').value = '';
    $('f-channel').value = '';
    state.member = '';
    state.pair = null;
  }
  function jumpToSeq(seq) {
    if (!state.posts.has(seq)) return;
    if (state.tab !== 'board') selectTab('board');
    if (!$(`post-${seq}`)) { clearBoardFilters(); renderBoard(); }
    const target = $(`post-${seq}`);
    if (!target) return;
    document.querySelector('.post.highlight')?.classList.remove('highlight');
    target.classList.add('highlight');
    target.scrollIntoView({ block: 'center', behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth' });
    target.focus({ preventScroll: true });
  }
  function openPair(from, to, seq) {
    clearBoardFilters();
    state.pair = [from, to];
    selectTab('board');
    if (seq) jumpToSeq(seq);
  }

  function renderMembers() {
    const swarm = getSwarm();
    const all = Object.values(swarm.members).filter(member => member.name !== 'coordinator');
    const groups = ['working', 'waiting', 'error', 'killed'];
    $('member-count').textContent = `${all.length} ${all.length === 1 ? 'worker' : 'workers'} · ${swarm.closed ? 'Closed' : 'Active'}`;
    $('close-swarm').disabled = swarm.closed;
    $('add-worker').hidden = swarm.closed;
    updateAddForm();
    setHTML($('member-groups'), groups.map(kind => {
      if (kind === 'killed' && !$('m-show-killed').checked) return '';
      const items = all.filter(member => member.status === kind);
      if (!items.length) return '';
      return `<section class="member-group"><h2>${statusLabels[kind]} <span class="muted">${items.length}</span></h2><div class="surface member-list">${items.map(member => {
        const tokens = Number(member.usage?.input_tokens || 0) + Number(member.usage?.output_tokens || 0);
        return `<button class="member-row" type="button" data-worker="${esc(member.name)}"><span class="sprite-tile">${sprite(member)}</span><span class="member-info"><strong>${esc(member.name)} <span class="tag mono">${esc(member.variant || engineLabel(member.engine))}</span></strong><small>${esc(member.branch || member.mode || 'Workspace')}${member.activity ? ` · ${esc(member.activity)}` : ''}</small></span><span class="member-stats">${member.stepCount || 0} steps · ${member.posts || 0} posts · ${tokens.toLocaleString()} tokens</span><span aria-hidden="true">↗</span></button>`;
      }).join('')}</div></section>`;
    }).join('') || '<p class="empty-feed surface">No workers match this view.</p>');
  }

  let rawGeneration = 0;
  function renderRaw() {
    $('raw-content').textContent = state.rawFiles?.[state.raw] || (state.rawFiles ? 'File is empty.' : 'Loading raw file…');
    document.querySelectorAll('[data-raw]').forEach(button => button.setAttribute('aria-pressed', String(button.dataset.raw === state.raw)));
  }
  async function loadRaw() {
    if (!getSwarm() || document.hidden) return;
    const token = ++rawGeneration;
    try {
      const data = await request(query('/api/swarm/raw', scoped()));
      if (token !== rawGeneration) return;
      state.rawFiles = data.raw;
      if (state.tab === 'raw') renderRaw();
    } catch (error) { if (token === rawGeneration && state.tab === 'raw') toast(error.message); }
  }

  const context = { $, esc, sprite, engineLabel, status, request, query, scoped, toast, submit, ask, copy, bindTabs, fillEngines, fillVariants, getMember, getSwarm, getProviders, onChange: () => poll({ force: true }) };
  const inspector = window.BetterSwarmInspector.createInspector(context);
  const agents = window.BetterSwarmAgents.createAgents(context);
  const graph = graphModule.createGraphController({ svgElNode: $('mention-graph'), captionEl: $('replay-caption'), onOpenWorker: name => inspector.open(name), onPair: openPair });
  const setTab = bindTabs('[data-tab]', 'tab', 'view-', selectTab);
  function selectTab(tab) {
    state.tab = tab;
    renderActiveView();
    if (tab === 'agents') {
      agents.update(state.providers);
      void getProviders().catch(error => toast(error.message));
    }
    if (tab === 'raw') void loadRaw();
  }
  function renderActiveView() {
    setTab(state.tab);
    const hasSwarm = Boolean(getSwarm());
    $('swarm-empty').hidden = hasSwarm || state.tab === 'agents';
    $('empty-title').textContent = state.snap ? 'No active swarm' : 'Connecting to Better Swarm';
    $('empty-hint').textContent = state.snap ? 'Run /bswarm in your Coordinator conversation to create one.' : 'Loading your workspace…';
    const showGraph = hasSwarm && state.tab === 'hive' && state.hiveMode === 'graph';
    graph.setVisible(showGraph);
    if (!hasSwarm) return;
    if (state.tab === 'hive') {
      stage.hidden = showGraph;
      $('graph-panel').hidden = !showGraph;
      $('gview-hive').setAttribute('aria-pressed', String(!showGraph));
      $('gview-mentions').setAttribute('aria-pressed', String(showGraph));
      renderHive();
      if (showGraph) graph.update(state.snap);
    }
    if (state.tab === 'board') renderBoard();
    if (state.tab === 'members') renderMembers();
    if (state.tab === 'raw') renderRaw();
  }

  let pollTimer;
  let pollGeneration = 0;
  let polling = false;
  function connection(label, mode) {
    $('connection-text').textContent = label;
    $('connection').dataset.mode = mode;
  }
  function clearSelection() {
    inspector.close({ restoreFocus: false });
    state.posts.clear();
    state.rawFiles = null;
    rawGeneration++;
    graph.reset();
    clearBoardFilters();
    $('post-text').value = '';
  }
  async function poll({ force = false, full = false } = {}) {
    clearTimeout(pollTimer);
    if (document.hidden || (polling && !force)) return;
    const token = ++pollGeneration;
    polling = true;
    const prior = state.snap;
    const conversationId = hostConversation();
    const params = { omitRaw: '1', ...(state.selected ? { swarmId: state.selected } : {}), ...(conversationId ? { conversationId } : {}) };
    const sameContext = prior && conversationId === (prior.conversationId || '');
    const since = !full && sameContext && prior.swarm && state.posts.size ? prior.head : 0;
    const valid = () => token === pollGeneration && !document.hidden;
    try {
      let next = await request(query('/api/swarm', { ...params, ...(since ? { since_seq: since } : {}), ...(!full && sameContext && prior.etag ? { etag: prior.etag } : {}) }));
      if (!valid()) return;
      if (!next.unchanged) {
        const sameSwarm = next.swarm?.swarmId === prior?.swarm?.swarmId;
        // The conversation binding may change while the board is open, or an on-disk archive may be restored.
        if (next.delta && (!sameSwarm || next.head < since || next.totalMessages < state.posts.size)) {
          next = await request(query('/api/swarm', params));
          if (!valid()) return;
        }
        if (next.swarm?.swarmId !== prior?.swarm?.swarmId) clearSelection();
        if (!next.delta) state.posts.clear();
        for (const post of next.messages || []) state.posts.set(post.seq, post);
        next.messages = [...state.posts.values()].sort((a, b) => a.seq - b.seq);
        state.snap = next;
        renderHeader();
        renderActiveView();
        inspector.render();
        if (state.tab === 'raw') void loadRaw();
      }
      connection('Live', 'live');
      void inspector.refresh();
    } catch (error) {
      if (!valid()) return;
      connection('Disconnected', 'error');
      if (!getSwarm()) { $('empty-title').textContent = 'Board unavailable'; $('empty-hint').textContent = error.message; }
    } finally {
      if (token === pollGeneration) {
        polling = false;
        if (!document.hidden) pollTimer = setTimeout(poll, 2400);
      }
    }
  }

  document.addEventListener('visibilitychange', () => {
    clearTimeout(pollTimer);
    if (document.hidden) {
      pollGeneration++;
      polling = false;
      graph.pause();
      connection('Paused', 'paused');
      return;
    }
    void poll({ force: true });
    if (state.tab === 'raw') void loadRaw();
  });
  $('swarm-select').addEventListener('change', event => {
    state.selected = event.target.value;
    state.snap = null;
    clearSelection();
    renderActiveView();
    void poll({ force: true, full: true });
  });
  for (const [id, mode] of [['gview-hive', 'living'], ['gview-mentions', 'graph']]) {
    $(id).addEventListener('click', () => { state.hiveMode = mode; renderActiveView(); });
  }
  $('main').addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    if (button.dataset.goto) selectTab(button.dataset.goto);
    if (button.dataset.worker) inspector.open(button.dataset.worker, button.dataset.workerView || 'stream');
    if (button.dataset.pairFrom) openPair(button.dataset.pairFrom, button.dataset.pairTo, Number(button.dataset.seq));
    if (button.dataset.jump) jumpToSeq(Number(button.dataset.jump));
    if (button.hasAttribute('data-member-filter')) {
      state.member = button.dataset.memberFilter;
      selectTab('board');
    }
    if (button.dataset.raw) { state.raw = button.dataset.raw; renderRaw(); }
  });
  $('f-search').addEventListener('input', renderBoard);
  $('f-channel').addEventListener('change', renderBoard);
  $('pair-clear').addEventListener('click', () => { state.pair = null; renderBoard(); });
  $('jump-latest').addEventListener('click', () => {
    const post = $('message-list').lastElementChild;
    if (post?.matches('.post')) jumpToSeq(Number(post.id.slice(5)));
  });
  $('composer').addEventListener('submit', event => submit(event, async () => {
    const input = $('post-text');
    const text = input.value.trim();
    if (!text) return;
    const post = await request('/api/post', 'POST', scoped({ text }));
    if (input.value.trim() === text) input.value = '';
    await poll({ force: true });
    jumpToSeq(post.seq);
  }));
  $('add-engine').addEventListener('change', updateAddForm);
  $('m-show-killed').addEventListener('change', renderMembers);
  $('add-form').addEventListener('submit', event => submit(event, async () => {
    const data = Object.fromEntries(new FormData(event.target));
    await request('/api/worker/add', 'POST', scoped(data));
    event.target.reset();
    $('add-worker').open = false;
    await poll({ force: true });
    toast(`Added ${data.name}.`);
  }));
  $('close-swarm').addEventListener('click', async () => {
    const swarm = getSwarm();
    if (!swarm || !await ask('Close Swarm?', 'Stop the workers and archive the board. You can still read and export it.', 'Close Swarm')) return;
    try {
      await request('/api/worker/action', 'POST', scoped({ action: 'close', swarmId: swarm.swarmId }));
      await poll({ force: true });
      toast('Swarm closed.');
    } catch (error) { toast(error.message); }
  });
  $('raw-copy').addEventListener('click', () => void copy(state.rawFiles?.[state.raw]));
  $('raw-export').addEventListener('click', async () => {
    const id = getSwarm()?.swarmId;
    if (!id) return;
    try {
      const data = await request('/api/worker/action', 'POST', scoped({ action: 'export' }));
      const url = URL.createObjectURL(new Blob([data.markdown], { type: 'text/markdown;charset=utf-8' }));
      const link = document.createElement('a');
      link.href = url;
      link.download = `${id}.md`;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (error) { toast(error.message); }
  });

  $('empty-queen').innerHTML = sprite({ queen: true });
  renderActiveView();
  void poll();
})();
