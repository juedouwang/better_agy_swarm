(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const engineLabel = window.BetterSwarmGraph?.engineLabel || (e => e || 'worker');
  const params = new URLSearchParams(location.search);

  const state = {
    swarmId: params.get('swarmId') || '',
    etag: '',
    snap: null,
    messages: [],
    tab: 'overview',
    channel: '',
    hiddenAgents: new Set(),
    expandedSeqs: new Set(),
    follow: true,
    showKilled: false,
    rawKind: 'members',
    rawCache: null,
    drawerWorker: null,
    drawerTab: 'stream',
    drawerDetail: null,
    pollTimer: null,
  };

  function syncThemeScheme() {
    const probe = document.createElement('span');
    probe.style.cssText = 'position:absolute;visibility:hidden;color:var(--background, #f7f7f8)';
    document.documentElement.appendChild(probe);
    const color = getComputedStyle(probe).color;
    probe.remove();
    const nums = (color.match(/[\d.]+/g) || []).map(Number);
    if (nums.length >= 3) {
      const scale = color.startsWith('color(') ? 1 : 255;
      const [r, g, b] = nums.slice(0, 3).map(v => v / scale);
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      const next = lum < 0.5 ? 'dark' : 'light';
      if (document.documentElement.dataset.theme !== next) document.documentElement.dataset.theme = next;
    }
  }
  syncThemeScheme();
  new MutationObserver(syncThemeScheme).observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });

  function apiFetch(url, options = {}) {
    const f = window.sidecar?.fetch ? window.sidecar.fetch.bind(window.sidecar) : fetch;
    return f(url, options);
  }

  async function apiGet(path) {
    const res = await apiFetch(path, { method: 'GET' });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res.json();
  }

  async function apiPost(path, payload) {
    const res = await apiFetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
    return data;
  }

  let toastTimer = null;
  function showToast(text) {
    const el = $('toast');
    el.textContent = text;
    el.classList.remove('hidden');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.add('hidden'), 2400);
  }

  function fmtClock(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  }

  function fmtTokens(usage) {
    if (!usage || typeof usage !== 'object') return '';
    const input = Number(usage.input_tokens || usage.inputTokens || 0);
    const output = Number(usage.output_tokens || usage.outputTokens || 0);
    if (!input && !output) return '';
    return `${input + output} tok`;
  }

  function selectTab(tab) {
    state.tab = tab;
    for (const btn of document.querySelectorAll('#shell > .header .tab[data-tab]')) {
      const active = btn.dataset.tab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
      $(`tab-${btn.dataset.tab}`)?.classList.toggle('active', active);
    }
    if (tab === 'raw') void loadRaw();
    if (tab === 'graph' && graphCtrl) graphCtrl.update({ ...state.snap, messages: state.messages });
  }

  function selectDrawerTab(tab) {
    state.drawerTab = tab;
    for (const btn of document.querySelectorAll('#drawer .tab[data-dtab]')) {
      const active = btn.dataset.dtab === tab;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
      btn.tabIndex = active ? 0 : -1;
      $(`dtab-${btn.dataset.dtab}`)?.classList.toggle('active', active);
    }
  }

  const graphCtrl = window.BetterSwarmGraph?.createGraphController({
    hiveContainer: $('hive'),
    svgElNode: $('graph'),
    captionEl: $('replay-caption'),
    onOpenWorker: name => openDrawer(name),
  });

  function renderHeader() {
    const swarm = state.snap?.swarm;
    const swarms = state.snap?.swarms || [];
    const sel = $('swarm-select');
    sel.innerHTML = swarms.map(s => `<option value="${esc(s.swarmId)}">${esc(s.title || s.swarmId)}${s.closed ? ' (closed)' : ''}</option>`).join('');
    sel.value = swarm?.swarmId || '';
    sel.classList.toggle('hidden', swarms.length < 2);

    $('swarm-title').textContent = swarm?.title || swarm?.swarmId || 'Better Swarm';
    const workers = Object.values(swarm?.members || {}).filter(m => m.name !== 'coordinator');
    const active = workers.filter(m => m.status === 'working').length;
    const waiting = workers.filter(m => m.status === 'waiting').length;
    const error = workers.filter(m => m.status === 'error').length;
    const killed = workers.filter(m => m.status === 'killed').length;
    $('swarm-meta').textContent = `${active} active · ${waiting} waiting · ${error} error${killed ? ` · ${killed} killed` : ''} · ${state.messages.length} posts${swarm?.closed ? ' · closed' : ''}`;

    $('tab-count-feed').textContent = state.messages.length ? String(state.messages.length) : '';
    $('tab-count-members').textContent = workers.length ? String(workers.length) : '';
    const attCount = state.snap?.overview?.attention?.length || 0;
    const badge = $('tab-badge-overview');
    badge.textContent = attCount ? String(attCount) : '';
    badge.classList.toggle('hidden', !attCount);

    const postDisabled = !swarm || Boolean(swarm.closed);
    $('post-text').disabled = postDisabled;
    $('post-send').disabled = postDisabled;
  }

  function renderOverview() {
    const ov = state.snap?.overview;
    if (!ov) return;
    const members = Object.values(state.snap?.swarm?.members || {});
    const workers = members.filter(m => m.name !== 'coordinator');
    $('ov-status').innerHTML = `<span>${esc(ov.counts.active)} active</span><span>·</span><span>${esc(ov.counts.waiting)} waiting</span><span>·</span><span>${esc(ov.counts.error)} error</span><span>·</span><span>${esc(workers.length)} workers</span>`;

    const attEl = $('ov-attention');
    if (ov.attention.length) {
      attEl.classList.remove('hidden');
      attEl.innerHTML = ov.attention.map(a => `<div class="ov-sys error" role="listitem">
        <span>⚠ <strong>${esc(a.member)}</strong> (${esc(engineLabel(a.engine))}): ${esc(a.title)}</span>
        <span class="spacer"></span>
        <button type="button" class="ghost-btn sm" data-open-worker="${esc(a.member)}">Inspect</button>
      </div>`).join('');
      for (const btn of attEl.querySelectorAll('[data-open-worker]')) {
        btn.addEventListener('click', () => openDrawer(btn.dataset.openWorker));
      }
    } else {
      attEl.classList.add('hidden');
      attEl.innerHTML = '';
    }

    $('ov-workstreams').innerHTML = `<h3 class="ov-h">Workstreams</h3>
      <div class="ws-grid">${ov.workstreams.map(ws => {
        const tok = fmtTokens(ws.usage);
        return `<button type="button" class="ws-card" data-ws-worker="${esc(ws.title)}">
          <div class="ws-top">
            <span class="status-dot ${esc(ws.state === 'active' ? 'working' : ws.state === 'failed' ? 'error' : ws.state)}"></span>
            <span class="ws-name">${esc(ws.title)}</span>
            <span class="spacer"></span>
            <span class="engine-badge ${esc(ws.engine)}">${esc(engineLabel(ws.engine))}</span>
          </div>
          <div class="ws-note">${esc(ws.note || 'Standing by')}</div>
          <div class="ws-foot">
            <span>${esc(ws.mode || 'inherit')}</span>
            <span>${ws.steps} steps</span>
            <span>${ws.posts} posts</span>
            ${tok ? `<span>${esc(tok)}</span>` : ''}
          </div>
        </button>`;
      }).join('') || '<div class="muted">No workers added yet.</div>'}</div>`;

    for (const card of $('ov-workstreams').querySelectorAll('[data-ws-worker]')) {
      card.addEventListener('click', () => openDrawer(card.dataset.wsWorker));
    }

    $('ov-milestones').innerHTML = ov.milestones.length
      ? `<h3 class="ov-h">Recent Milestones</h3><div class="milestones">${ov.milestones.slice().reverse().map(m => `<div class="milestone">
          <button type="button" class="ref-btn" data-jump-seq="${m.seq}">#${m.seq}</button>
          <strong>${esc(m.sender)}</strong>
          <span class="spacer">${esc(m.text)}</span>
          <span class="ts">${esc(fmtClock(m.timestamp))}</span>
        </div>`).join('')}</div>`
      : '';
    for (const btn of $('ov-milestones').querySelectorAll('[data-jump-seq]')) {
      btn.addEventListener('click', () => jumpToSeq(Number(btn.dataset.jumpSeq)));
    }
  }

  function renderMessageBody(text) {
    const escaped = esc(text);
    return escaped
      .replace(/(^|[^\w@])(@(?:#)?[a-z0-9][a-z0-9_-]{0,31})/gi, '$1<span class="mention">$2</span>')
      .replace(/(^|[^\w@])#([1-9][0-9]*)\b/g, '$1<button type="button" class="ref-btn" data-jump-seq="$2">#$2</button>');
  }

  function renderFeedFilters() {
    const members = Object.values(state.snap?.swarm?.members || {});
    const fromSel = $('f-agent');
    const toSel = $('f-mention');
    const prevFrom = fromSel.value;
    const prevTo = toSel.value;
    const opts = '<option value="">Anyone</option>' + members.map(m => `<option value="${esc(m.name)}">${esc(m.name)}</option>`).join('');
    fromSel.innerHTML = opts.replace('Anyone', 'From anyone');
    toSel.innerHTML = opts.replace('Anyone', 'To anyone');
    fromSel.value = prevFrom;
    toSel.value = prevTo;

    const channels = Object.values(state.snap?.swarm?.channels || {});
    const chTabs = $('channel-tabs');
    if (channels.length) {
      chTabs.classList.remove('hidden');
      chTabs.innerHTML = [`<button type="button" class="channel-tab ${state.channel === '' ? 'on' : ''}" data-ch="">All</button>`]
        .concat(channels.map(c => `<button type="button" class="channel-tab ${state.channel === c.name ? 'on' : ''}" data-ch="${esc(c.name)}">#${esc(c.name)}${c.archived ? ' (archived)' : ''}</button>`))
        .join('');
      for (const btn of chTabs.querySelectorAll('[data-ch]')) {
        btn.addEventListener('click', () => { state.channel = btn.dataset.ch; renderFeed(); });
      }
    } else {
      chTabs.classList.add('hidden');
    }

    $('agents').innerHTML = members.map(m => {
      const hidden = state.hiddenAgents.has(m.name);
      return `<button type="button" class="chip ${hidden ? 'dim' : ''}" data-chip="${esc(m.name)}">
        <span class="status-dot ${esc(m.status)}"></span>
        <span>${esc(m.name)}</span>
      </button>`;
    }).join('');
    for (const chip of $('agents').querySelectorAll('[data-chip]')) {
      chip.addEventListener('click', () => {
        const name = chip.dataset.chip;
        if (state.hiddenAgents.has(name)) state.hiddenAgents.delete(name);
        else state.hiddenAgents.add(name);
        renderFeed();
      });
    }
  }

  function renderFeed() {
    renderFeedFilters();
    const members = state.snap?.swarm?.members || {};
    const search = $('f-search').value.trim().toLowerCase();
    const from = $('f-agent').value;
    const to = $('f-mention').value;

    const activeFilter = Boolean(search || from || to || state.channel || state.hiddenAgents.size);
    $('f-toggle').classList.toggle('active', activeFilter);

    const filtered = state.messages.filter(m => {
      if (state.hiddenAgents.has(m.sender)) return false;
      if (from && m.sender !== from) return false;
      if (to && !(m.recipients || []).includes(to)) return false;
      if (state.channel && !(m.channels || []).includes(state.channel)) return false;
      if (search && !`${m.sender} #${m.seq} ${m.text}`.toLowerCase().includes(search)) return false;
      return true;
    });

    const feed = $('feed');
    if (!filtered.length) {
      feed.innerHTML = `<div class="empty-card" style="margin:36px auto">
        <div class="empty-title">No matching messages</div>
        <div class="empty-body">${activeFilter ? 'Try clearing your active search or member filters.' : 'Messages posted to the board appear here in real time.'}</div>
      </div>`;
      return;
    }

    const html = [];
    for (let i = 0; i < filtered.length; i++) {
      const m = filtered[i];
      const prev = filtered[i - 1];
      const sameSender = prev && prev.sender === m.sender && (Date.parse(m.timestamp) - Date.parse(prev.timestamp) < 10 * 60 * 1000);
      const toCoord = (m.recipients || []).includes('coordinator');
      const engine = members[m.sender]?.engine;
      const recipients = (m.recipients || []).map(r => `@${r}`).join(' ');
      const long = String(m.text || '').length > 420 || String(m.text || '').split('\n').length > 6;
      const expanded = state.expandedSeqs.has(m.seq);

      html.push(`<article class="msg ${sameSender ? 'grouped' : ''} ${toCoord ? 'to-coord' : ''}" data-seq="${m.seq}">
        ${sameSender ? '' : `<header class="msg-head">
          <span class="msg-who">
            <span class="msg-author">${esc(m.sender)}</span>
            ${engine ? `<span class="engine-badge ${esc(engine)}">${esc(engineLabel(engine))}</span>` : ''}
            ${recipients ? `<span class="msg-to"><svg class="icon arrow" viewBox="0 0 16 16"><path d="M3 8h9.5M9 4.5 12.5 8 9 11.5"/></svg>${esc(recipients)}</span>` : ''}
            ${m.done ? '<span class="done-pill">done</span>' : ''}
          </span>
          <time class="ts" title="#${m.seq} · ${esc(m.timestamp)}">#${m.seq} · ${esc(fmtClock(m.timestamp))}</time>
        </header>`}
        <div class="msg-body ${long && !expanded ? 'clamped' : ''}">${renderMessageBody(m.text)}</div>
        ${long ? `<button type="button" class="msg-more" data-more="${m.seq}">${expanded ? 'Show less' : 'Show more'}</button>` : ''}
      </article>`);
    }
    feed.innerHTML = html.join('');

    for (const btn of feed.querySelectorAll('[data-more]')) {
      btn.addEventListener('click', () => {
        const seq = Number(btn.dataset.more);
        if (state.expandedSeqs.has(seq)) state.expandedSeqs.delete(seq);
        else state.expandedSeqs.add(seq);
        renderFeed();
      });
    }
    for (const btn of feed.querySelectorAll('[data-jump-seq]')) {
      btn.addEventListener('click', () => jumpToSeq(Number(btn.dataset.jumpSeq)));
    }
    if (state.follow && state.tab === 'feed') {
      window.scrollTo({ top: document.documentElement.scrollHeight });
    }
  }

  function jumpToSeq(seq) {
    selectTab('feed');
    const target = $('feed').querySelector(`[data-seq="${seq}"]`);
    if (target) {
      target.classList.add('target');
      target.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => target.classList.remove('target'), 2000);
    }
  }

  function renderMembers() {
    const members = Object.values(state.snap?.swarm?.members || {});
    const order = { working: 0, error: 1, waiting: 2, killed: 3 };
    const sorted = members.slice().sort((a, b) => {
      if (a.name === 'coordinator') return -1;
      if (b.name === 'coordinator') return 1;
      return (order[a.status] ?? 4) - (order[b.status] ?? 4) || a.name.localeCompare(b.name);
    });
    const killedCount = sorted.filter(m => m.status === 'killed').length;
    $('show-killed-wrap').classList.toggle('hidden', killedCount === 0);
    $('show-killed-label').textContent = `Show killed (${killedCount})`;

    const visible = sorted.filter(m => state.showKilled || m.status !== 'killed');
    $('members-summary').textContent = `${visible.length} shown · click any worker to inspect logs, diff, or take over`;

    $('members').innerHTML = visible.map(m => {
      const tok = fmtTokens(m.usage);
      const isActive = m.status === 'working';
      return `<div class="member-row ${m.status === 'killed' ? 'killed' : ''}" data-worker="${esc(m.name)}" role="listitem">
        <span class="status-dot ${esc(m.status)}"></span>
        <div class="member-main">
          <div class="member-top">
            <span class="member-name">${esc(m.name)}</span>
            <span class="engine-badge ${esc(m.engine)}">${esc(engineLabel(m.engine))}</span>
            ${m.model ? `<span class="engine-badge">${esc(m.model)}</span>` : ''}
            ${m.mode && m.mode !== 'inherit' ? `<span class="engine-badge">${esc(m.mode)}</span>` : ''}
          </div>
          <div class="member-meta">${esc(m.status)} · ${m.stepCount || 0} steps · ${m.posts || 0} posts · ${m.unread || 0} unread${tok ? ` · ${esc(tok)}` : ''}</div>
          ${m.activity ? `<div class="member-activity ${isActive ? 'shimmer' : ''}">${esc(m.activity)}</div>` : ''}
          ${m.error ? `<div class="member-activity" style="color:var(--sw-error)">${esc(m.error)}</div>` : ''}
        </div>
        ${m.name !== 'coordinator' ? '<button type="button" class="ghost-btn sm">Inspect →</button>' : ''}
      </div>`;
    }).join('');

    for (const row of $('members').querySelectorAll('.member-row[data-worker]')) {
      row.addEventListener('click', () => {
        const name = row.dataset.worker;
        if (name && name !== 'coordinator') openDrawer(name);
      });
    }
  }

  async function loadRaw() {
    if (!state.snap?.swarm) return;
    try {
      if (state.rawKind === 'archive') {
        const arch = await apiPost('/api/worker/action', { swarmId: state.snap.swarm.swarmId, action: 'export' });
        $('raw-meta').textContent = 'Exported Markdown archive';
        $('raw').textContent = arch.markdown || '';
        return;
      }
      const data = await apiGet(`/api/swarm/raw?swarmId=${encodeURIComponent(state.snap.swarm.swarmId)}`);
      state.rawCache = data.raw || { members: '', board: '' };
      const text = state.rawKind === 'members' ? state.rawCache.members : state.rawCache.board;
      $('raw-meta').textContent = `${state.rawKind === 'members' ? 'members.json' : 'board.jsonl'} · ${text.length} chars`;
      $('raw').textContent = text || '(empty)';
    } catch (err) {
      $('raw').textContent = `Failed to load raw data: ${err.message}`;
    }
  }

  async function openDrawer(name) {
    state.drawerWorker = name;
    $('drawer-backdrop').classList.remove('hidden');
    $('drawer').classList.remove('hidden');
    $('d-kill-confirm').classList.add('hidden');
    $('d-kill-cancel').classList.add('hidden');
    $('d-kill').classList.remove('hidden');
    await refreshDrawer();
  }

  function closeDrawer() {
    state.drawerWorker = null;
    $('drawer-backdrop').classList.add('hidden');
    $('drawer').classList.add('hidden');
  }

  function renderDiff(diff) {
    const changed = $('d-changed');
    const note = $('d-diff-note');
    const view = $('d-diff-view');
    if (!diff || diff.error) {
      changed.innerHTML = '';
      note.textContent = diff?.error || 'Diff unavailable';
      note.classList.remove('hidden');
      view.innerHTML = '';
      return;
    }
    changed.innerHTML = (diff.changedFiles || []).map(f => `<li>${esc(f)}</li>`).join('');
    if (!diff.diff) {
      note.textContent = diff.statusShort || 'Working tree clean.';
      note.classList.remove('hidden');
      view.innerHTML = '';
      return;
    }
    note.classList.add('hidden');
    view.innerHTML = diff.diff.split('\n').map(line => {
      const cls = line.startsWith('+') && !line.startsWith('+++') ? 'add'
        : line.startsWith('-') && !line.startsWith('---') ? 'del'
        : line.startsWith('@@') ? 'hunk' : '';
      return `<div class="diff-line ${cls}">${esc(line)}</div>`;
    }).join('');
  }

  async function refreshDrawer() {
    if (!state.drawerWorker || !state.snap?.swarm) return;
    try {
      const detail = await apiGet(`/api/worker?swarmId=${encodeURIComponent(state.snap.swarm.swarmId)}&name=${encodeURIComponent(state.drawerWorker)}`);
      state.drawerDetail = detail;
      const m = detail.member;
      $('drawer-title').textContent = m.name;
      $('drawer-badges').innerHTML = `<span class="engine-badge ${esc(m.engine)}">${esc(engineLabel(m.engine))}</span>
        <span class="engine-badge">${esc(m.status)}</span>
        ${m.model ? `<span class="engine-badge">${esc(m.model)}</span>` : ''}`;
      $('drawer-meta').textContent = `Workspace: ${m.workspace}${m.branch ? ` (${m.branch})` : ''} · session: ${m.sessionId || 'none'} · turns: ${m.turnCount || 0}`;

      if (detail.takeoverCommand) {
        $('drawer-takeover').classList.remove('hidden');
        $('takeover-cmd').textContent = detail.takeoverCommand;
      } else {
        $('drawer-takeover').classList.add('hidden');
      }

      const errEl = $('drawer-error');
      if (m.error) {
        errEl.classList.remove('hidden');
        errEl.textContent = m.error;
      } else {
        errEl.classList.add('hidden');
      }

      const showRaw = $('d-raw-logs').checked;
      $('d-steps').classList.toggle('hidden', showRaw);
      $('d-raw-pre').classList.toggle('hidden', !showRaw);

      if (showRaw) {
        $('d-raw-pre').textContent = (detail.logs || []).map(l => `[${l.stream}] ${l.raw}`).join('\n') || '(no logs yet)';
      } else {
        const steps = detail.summary?.steps || [];
        $('d-steps').innerHTML = steps.slice(-60).map(st => {
          const err = st.is_error || st.status === 'failed' || st.exit_code > 0;
          const title = st.type || 'step';
          const body = st.command || st.cmd || st.file || st.text || st.name || JSON.stringify(st).slice(0, 240);
          return `<li class="step-item ${err ? 'err' : ''}">
            <div class="step-head">${esc(title)}${st.status ? ` · ${esc(st.status)}` : ''}</div>
            <div class="step-detail">${esc(body)}</div>
          </li>`;
        }).join('') || '<li class="step-item">No tool steps recorded yet.</li>';
      }

      renderDiff(detail.diff);

      $('d-direct-history').innerHTML = (detail.directMessages || []).map(dm => `<div class="direct-entry">
        <div class="q">You → ${esc(m.name)}: ${esc(dm.request)}</div>
        <div>${esc(dm.reply || dm.error || '')}</div>
      </div>`).join('');

      const providers = state.snap?.providers || [];
      $('d-engine').innerHTML = providers.map(p => `<option value="${esc(p.id)}">${esc(p.id)}${p.available ? '' : ' (unavailable)'}</option>`).join('');
      $('d-engine').value = m.engine;
      $('d-model').value = m.model || '';
      $('d-open-conv').classList.toggle('hidden', !(m.conversationId && window.sidecar?.ui?.toggleConversation));
    } catch (err) {
      showToast(`Drawer refresh failed: ${err.message}`);
    }
  }

  async function poll() {
    clearTimeout(state.pollTimer);
    try {
      const since = state.etag ? 0 : 0;
      const q = new URLSearchParams();
      if (state.swarmId) q.set('swarmId', state.swarmId);
      if (state.etag) q.set('etag', state.etag);
      q.set('omitRaw', '1');
      if (since) q.set('since_seq', String(since));

      const data = await apiGet(`/api/swarm?${q.toString()}`);
      $('loading').classList.add('hidden');
      $('live').classList.remove('err', 'stale');
      $('live-label').textContent = 'Live';

      if (!data.swarm) {
        $('shell').classList.add('hidden');
        $('empty').classList.remove('hidden');
        state.etag = '';
        state.snap = null;
        state.messages = [];
      } else {
        $('empty').classList.add('hidden');
        $('shell').classList.remove('hidden');
        if (!data.unchanged) {
          state.etag = data.etag || '';
          state.snap = data;
          state.swarmId = data.swarm.swarmId;
          state.messages = data.messages || [];
          renderHeader();
          renderOverview();
          renderFeed();
          renderMembers();
          if (graphCtrl) graphCtrl.update({ ...state.snap, messages: state.messages });
          if (state.tab === 'raw') void loadRaw();
          if (state.drawerWorker) void refreshDrawer();
        }
      }
    } catch {
      $('live').classList.add('err');
      $('live-label').textContent = 'Reconnecting';
    } finally {
      state.pollTimer = setTimeout(poll, state.snap?.swarm ? 1500 : 2500);
    }
  }

  function bindEvents() {
    for (const btn of document.querySelectorAll('#shell > .header .tab[data-tab]')) {
      btn.addEventListener('click', () => selectTab(btn.dataset.tab));
    }
    for (const btn of document.querySelectorAll('#drawer .tab[data-dtab]')) {
      btn.addEventListener('click', () => selectDrawerTab(btn.dataset.dtab));
    }
    $('swarm-select').addEventListener('change', e => {
      state.swarmId = e.target.value;
      state.etag = '';
      void poll();
    });
    $('f-search').addEventListener('input', renderFeed);
    $('f-agent').addEventListener('change', renderFeed);
    $('f-mention').addEventListener('change', renderFeed);
    $('f-autoscroll').addEventListener('change', e => { state.follow = e.target.checked; });
    $('f-toggle').addEventListener('click', () => {
      const open = $('filters').classList.toggle('hidden') === false;
      $('f-toggle').setAttribute('aria-expanded', String(open));
    });
    $('jump-latest').addEventListener('click', () => {
      state.follow = true;
      $('f-autoscroll').checked = true;
      window.scrollTo({ top: document.documentElement.scrollHeight, behavior: 'smooth' });
    });
    window.addEventListener('scroll', () => {
      const nearBottom = window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 80;
      $('jump-latest').classList.toggle('hidden', state.tab !== 'feed' || nearBottom);
    }, { passive: true });

    $('m-show-killed').addEventListener('change', e => { state.showKilled = e.target.checked; renderMembers(); });

    $('composer').addEventListener('submit', async e => {
      e.preventDefault();
      const text = $('post-text').value.trim();
      if (!text || !state.snap?.swarm) return;
      $('post-send').disabled = true;
      try {
        await apiPost('/api/post', { swarmId: state.snap.swarm.swarmId, text });
        $('post-text').value = '';
        state.etag = '';
        await poll();
      } catch (err) {
        showToast(err.message);
      } finally {
        $('post-send').disabled = false;
      }
    });

    for (const btn of document.querySelectorAll('.raw-btn[data-raw]')) {
      btn.addEventListener('click', () => {
        state.rawKind = btn.dataset.raw;
        for (const b of document.querySelectorAll('.raw-btn[data-raw]')) {
          b.classList.toggle('on', b === btn);
          b.setAttribute('aria-pressed', String(b === btn));
        }
        void loadRaw();
      });
    }
    $('raw-copy').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($('raw').textContent || '');
        showToast('Copied to clipboard');
      } catch {
        showToast('Clipboard unavailable');
      }
    });

    $('drawer-close').addEventListener('click', closeDrawer);
    $('drawer-backdrop').addEventListener('click', closeDrawer);
    $('d-refresh').addEventListener('click', () => void refreshDrawer());
    $('d-raw-logs').addEventListener('change', () => void refreshDrawer());
    $('copy-takeover').addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText($('takeover-cmd').textContent || '');
        showToast('Takeover command copied');
      } catch {
        showToast('Clipboard unavailable');
      }
    });

    $('direct-form').addEventListener('submit', async e => {
      e.preventDefault();
      const text = $('direct-text').value.trim();
      if (!text || !state.drawerWorker || !state.snap?.swarm) return;
      $('direct-send').disabled = true;
      try {
        await apiPost('/api/direct', { swarmId: state.snap.swarm.swarmId, name: state.drawerWorker, text });
        $('direct-text').value = '';
        showToast(`Private follow-up queued for ${state.drawerWorker}`);
        setTimeout(() => void refreshDrawer(), 400);
      } catch (err) {
        showToast(err.message);
      } finally {
        $('direct-send').disabled = false;
      }
    });

    $('switch-form').addEventListener('submit', async e => {
      e.preventDefault();
      if (!state.drawerWorker || !state.snap?.swarm) return;
      try {
        await apiPost('/api/worker/action', {
          swarmId: state.snap.swarm.swarmId,
          name: state.drawerWorker,
          action: 'switch',
          engine: $('d-engine').value,
          model: $('d-model').value.trim(),
          resetSession: $('d-reset-session').checked,
        });
        showToast('Worker engine updated');
        state.etag = '';
        await poll();
      } catch (err) {
        showToast(err.message);
      }
    });

    $('d-retry').addEventListener('click', async () => {
      if (!state.drawerWorker || !state.snap?.swarm) return;
      try {
        await apiPost('/api/worker/action', { swarmId: state.snap.swarm.swarmId, name: state.drawerWorker, action: 'retry' });
        showToast(`Retrying ${state.drawerWorker}`);
        state.etag = '';
        await poll();
      } catch (err) {
        showToast(err.message);
      }
    });

    $('d-open-conv').addEventListener('click', () => {
      const convId = state.drawerDetail?.member?.conversationId;
      if (convId && window.sidecar?.ui?.toggleConversation) window.sidecar.ui.toggleConversation(convId);
    });

    $('d-kill').addEventListener('click', () => {
      $('d-kill').classList.add('hidden');
      $('d-kill-confirm').classList.remove('hidden');
      $('d-kill-cancel').classList.remove('hidden');
    });
    $('d-kill-cancel').addEventListener('click', () => {
      $('d-kill-confirm').classList.add('hidden');
      $('d-kill-cancel').classList.add('hidden');
      $('d-kill').classList.remove('hidden');
    });
    $('d-kill-confirm').addEventListener('click', async () => {
      if (!state.drawerWorker || !state.snap?.swarm) return;
      try {
        await apiPost('/api/worker/action', { swarmId: state.snap.swarm.swarmId, name: state.drawerWorker, action: 'kill' });
        showToast(`Killed ${state.drawerWorker}`);
        closeDrawer();
        state.etag = '';
        await poll();
      } catch (err) {
        showToast(err.message);
      }
    });
  }

  bindEvents();
  void poll();
})();
