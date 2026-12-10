/* SPDX-License-Identifier: MIT */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const conversation = params.get('conversationId') || window.sidecar?.conversationId || '';
  const selectedSwarm = params.get('swarmId') || '';
  const rawAllowed = () => Boolean(snap?.rawTab || /^(1|true)$/.test(params.get('raw')));
  const PAGE = 80;
  let snap = null, tab = 'overview', graphMode = 'hive', replay = null;
  let providers = [], offset = 0, polling = null, paging = null, rawVersion = 0;
  let initialError = '', preparingReplay = false;
  const swarmId = () => snap?.activeSwarmId || snap?.id || snap?.swarm || '';
  const getMember = name => snap?.members.find(member => member.name === name);
  const engineLabel = id => providers.find(p => p.id === id)?.label || id || '—';
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  function scoped(fields = {}) {
    return { ...(conversation && { conversationId: conversation }), ...(swarmId() && { swarmId: swarmId() }), ...fields };
  }
  function query(path, fields = {}) {
    const qs = new URLSearchParams();
    for (const [key, value] of Object.entries(fields)) if (value != null && value !== '') qs.set(key, value);
    return qs.size ? `${path}?${qs}` : path;
  }
  async function request(path, method = 'GET', data) {
    const init = { method };
    if (data !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(data);
    }
    const res = await (window.sidecar?.fetch ? window.sidecar.fetch(path, init) : fetch(path, init));
    const result = await res.json();
    if (!res.ok) throw new Error(result?.error || `请求失败 (${res.status})`);
    return result;
  }
  function toast(text) {
    const note = document.createElement('div');
    note.textContent = text;
    $('toasts').append(note);
    setTimeout(() => note.remove(), 4400);
  }
  async function run(action) {
    try { await action(); } catch (err) { toast(err.message); }
  }
  function ask(title, message, ok = '确认') {
    const dialog = $('confirm');
    if (dialog.open) return Promise.resolve(false);
    $('confirm-title').textContent = title;
    $('confirm-message').textContent = message;
    $('confirm-ok').textContent = ok;
    dialog.returnValue = '';
    dialog.showModal();
    return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'ok'), { once: true }));
  }
  async function refreshProviders() {
    try {
      providers = (await request('/api/providers')).providers || [];
      agents.update(providers);
      inspector.updateChoices();
    } catch (err) { toast(err.message); }
    return providers;
  }
  const host = {
    $, esc, request, query, scoped, toast, ask, getMember, engineLabel, refreshProviders,
    getSnap: () => snap, getProviders: () => providers, getEngineHealth: () => snap?.engineHealth || {},
    canOpenConversation: () => typeof window.sidecar?.openConversation === 'function',
    openConversation: id => run(() => window.sidecar.openConversation(id)),
    copy: text => run(async () => { await navigator.clipboard.writeText(text); toast('已复制'); }),
    forcePoll: () => poll(true),
  };
  const agents = window.BetterSwarmAgents.createAgents(host);
  const inspector = window.BetterSwarmInspector.createInspector(host);
  const acceptPending = new Set();
  function accept(name) {
    const member = getMember(name);
    if (!member || snap.closed || member.killed || !['review', 'blocked'].includes(member.taskState) || acceptPending.has(name)) return;
    acceptPending.add(name);
    return run(async () => {
      try {
        await request('/api/worker/action', 'POST', scoped({ action: 'task', name, task_state: 'done' }));
        toast(`已验收 @${name}`);
        await poll(true);
      } finally { acceptPending.delete(name); }
    });
  }
  const taskLabels = { queued: '排队中', active: '进行中', review: '待审查', done: '已完成', blocked: '已阻塞', failed: '已失败', cancelled: '已取消' };
  function memberLink(name) {
    return getMember(name) && name !== 'coordinator' ? `<button class="member-link" data-worker="${esc(name)}">@${esc(name)}</button>` : `<strong>@${esc(name)}</strong>`;
  }
  function renderMembers() {
    $('member-list').innerHTML = snap.members.map(m => {
      const src = window.SwarmHive.beeSrc(m.name, m.status);
      const canAccept = !snap.closed && !m.killed && m.name !== 'coordinator' && ['review', 'blocked'].includes(m.taskState);
      return `<article class="member-card"${m.name !== 'coordinator' ? ` data-worker="${esc(m.name)}"` : ''}><img alt="" width="44" height="36" src="${esc(src)}"><div>${memberLink(m.name)}<p>${esc(engineLabel(m.engine))} · ${esc(m.variant || m.role)}</p></div><span class="badge">${esc(taskLabels[m.taskState] || m.status)}</span>${canAccept ? `<button data-accept="${esc(m.name)}">验收完成</button>` : ''}</article>`;
    }).join('') || '<p>暂无成员。</p>';
  }
  function renderFeed() {
    $('older').hidden = !offset;
    $('messages').innerHTML = snap.messages.map(m => `<li id="msg-${Number(m.seq)}"><header><span class="seq">#${Number(m.seq)}</span>${memberLink(m.agent || m.sender)}<small>${esc(m.channel || 'main')}</small><time>${esc(m.time || m.timestamp)}</time></header><p>${esc(m.text || (m.control ? '系统事件' : ''))}</p></li>`).join('') || '<li>还没有消息。</li>';
  }
  function jumpSeq(seq) {
    const origin = swarmId();
    chooseTab('feed');
    return run(async () => {
      while (origin === swarmId() && offset && Number(snap.messages[0]?.seq) > seq) await previousPage();
      if (origin === swarmId()) $(`msg-${seq}`)?.scrollIntoView({ block: 'center' });
    });
  }
  function visualOptions() {
    return { selected: inspector.activeWorker || '', onSelectMember: name => inspector.open(name), onOpenWorker: name => inspector.open(name), onAccept: accept, onJumpSeq: jumpSeq };
  }
  function renderGraph() {
    const hive = graphMode === 'hive';
    $('hive-mode').setAttribute('aria-pressed', String(hive));
    $('mention-mode').setAttribute('aria-pressed', String(!hive));
    $('hive-view').hidden = !hive;
    $('mention-view').hidden = hive;
    $('replay').max = snap.head || 0;
    $('replay').value = replay ?? snap.head ?? 0;
    $('position').value = preparingReplay ? '正在补齐历史…' : replay === null ? '实时' : `#${replay}`;
    const opts = { ...visualOptions(), seq: replay };
    if (hive) window.SwarmHive.map(snap, $('hive-view'), opts);
    else window.SwarmHive.graph(snap, $('mention-view'), opts);
  }
  async function renderRaw() {
    const version = ++rawVersion;
    try {
      const { raw } = await request(query('/api/swarm/raw', scoped()));
      if (version !== rawVersion || tab !== 'raw') return;
      $('raw-content').innerHTML = Object.entries(raw || {}).map(([key, value]) => `<details><summary>${esc(key)}</summary><pre>${esc(typeof value === 'string' ? value : JSON.stringify(value, null, 2))}</pre></details>`).join('');
    } catch (err) { if (version === rawVersion) $('raw-content').textContent = err.message; }
  }
  function render() {
    const active = Boolean(swarmId());
    const globalAgents = tab === 'agents' && Boolean(snap);
    $('nav-raw').hidden = !rawAllowed();
    if (tab === 'raw' && !rawAllowed()) tab = 'overview';
    $('loading').hidden = Boolean(snap || initialError);
    $('empty').hidden = active || globalAgents || !$('loading').hidden;
    $('empty-title').textContent = initialError ? '面板加载失败' : '暂无 Swarm';
    $('empty-note').textContent = initialError || '当前会话还没有协作记录。';
    $('title').textContent = snap?.title || (active ? 'Swarm 协作面板' : '协作面板');
    $('closed').hidden = !snap?.closed;
    $('add').disabled = !active || snap.closed;
    $('export').disabled = !active;
    $('composer').hidden = !active || snap.closed || snap.member !== 'coordinator';
    for (const btn of $('tabs').querySelectorAll('[data-tab]')) {
      const selected = btn.dataset.tab === tab;
      btn.setAttribute('aria-selected', String(selected));
      btn.tabIndex = selected ? 0 : -1;
      $(`tab-${btn.dataset.tab}`).hidden = !selected || !(active || globalAgents);
    }
    if (!active) return;
    window.SwarmHive.setMemberMeta?.(snap.members);
    if (tab === 'overview') window.SwarmHive.update(snap, $('overview-view'), { ...visualOptions(), view: 'overview' });
    if (tab === 'feed') renderFeed();
    if (tab === 'members') renderMembers();
    if (tab === 'graph') renderGraph();
    if (tab === 'raw') void renderRaw();
  }
  function chooseTab(next) {
    tab = next;
    render();
    if (next === 'agents') agents.open();
  }
  function merge(messages, extra) {
    const bySeq = new Map(messages.map(m => [m.seq, m]));
    for (const m of extra) bySeq.set(m.seq, m);
    return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
  }
  async function sync(full) {
    const base = { conversationId: conversation, swarmId: selectedSwarm, omitRaw: '1', tail: PAGE };
    const cursor = !full && snap ? { etag: snap.etag, since_seq: snap.head, known: snap.totalMessages, rosterKey: snap.rosterKey } : {};
    let next = await request(query('/api/swarm', { ...base, ...cursor }));
    if (!next.unchanged) {
      if (next.delta && next.activeSwarmId !== swarmId()) next = await request(query('/api/swarm', base));
      const same = next.activeSwarmId === swarmId();
      if (!same) {
        inspector.close({ restoreFocus: false });
        $('add-dialog').close();
        $('composer').reset();
        $('raw-content').replaceChildren();
        replay = null;
      }
      if (next.delta && same) next.messages = merge(snap.messages, next.messages || []);
      else {
        const nextOffset = next.messagesOffset || 0;
        const overlapping = same && nextOffset > offset && next.rosterKey === snap?.rosterKey &&
          snap?.messages.some(m => m.seq === next.messages[0]?.seq);
        if (overlapping) next.messages = merge(snap.messages.filter(m => m.seq < next.messages[0].seq), next.messages);
        else { offset = nextOffset; if (offset) replay = null; }
      }
      snap = next;
      providers = snap.providers || [];
      agents.update(providers);
      initialError = '';
      render();
      if (inspector.activeWorker && !getMember(inspector.activeWorker)) inspector.close();
    }
    if (inspector.activeWorker) { inspector.render(); await inspector.refresh({ changed: !next.unchanged }); }
    $('live').textContent = '已同步';
    $('live').dataset.state = 'online';
  }
  async function poll(full = false) {
    if (polling) {
      await polling;
      if (!full) return;
      if (polling) return polling;
    }
    polling = sync(full).catch(err => {
      $('live').textContent = '连接中断';
      $('live').dataset.state = 'offline';
      if (!snap) { initialError = err.message; render(); }
      else if (full) toast(err.message);
    }).finally(() => { polling = null; });
    return polling;
  }
  async function previousPage() {
    if (paging) return paging;
    const before = offset, id = swarmId(), roster = snap.rosterKey, beforeSeq = snap.messages[0]?.seq;
    if (!before || beforeSeq == null) return;
    $('older').disabled = true;
    paging = (async () => {
      const page = await request(query('/api/swarm/messages', scoped({ before, beforeSeq, rosterKey: roster, limit: PAGE })));
      if (swarmId() !== id || offset !== before || snap.messages[0]?.seq !== beforeSeq) return;
      if (page.stale || snap.rosterKey !== roster) { await poll(true); throw new Error('消息记录已更新，请重试。'); }
      if (!Number.isInteger(page.offset) || page.offset >= before) throw new Error('未取得更早的消息。');
      snap.messages = merge(snap.messages, page.messages);
      offset = page.offset;
      if (tab === 'feed') renderFeed();
    })().finally(() => { paging = null; $('older').disabled = false; });
    return paging;
  }
  $('older').onclick = () => run(previousPage);
  $('tabs').onclick = ev => { const btn = ev.target.closest('[data-tab]'); if (btn) chooseTab(btn.dataset.tab); };
  $('tabs').onkeydown = ev => {
    const buttons = [...$('tabs').querySelectorAll('button:not([hidden])')];
    const i = buttons.indexOf(ev.target);
    const index = { ArrowRight: i + 1, ArrowLeft: i - 1, Home: 0, End: buttons.length - 1 }[ev.key];
    if (index == null) return;
    ev.preventDefault();
    const btn = buttons[(index + buttons.length) % buttons.length];
    chooseTab(btn.dataset.tab); btn.focus();
  };
  $('board').addEventListener('click', ev => {
    const btn = ev.target.closest('[data-worker], [data-accept]');
    if (btn?.dataset.worker) inspector.open(btn.dataset.worker);
    if (btn?.dataset.accept) accept(btn.dataset.accept);
  });
  $('hive-mode').onclick = () => { graphMode = 'hive'; renderGraph(); };
  $('mention-mode').onclick = () => { graphMode = 'mention'; renderGraph(); };
  let replayTicket = 0;
  $('replay').oninput = () => run(async () => {
    const seq = Number($('replay').value), ticket = ++replayTicket, id = swarmId();
    preparingReplay = true;
    $('position').value = '正在补齐历史…';
    try {
      while (offset && ticket === replayTicket && id === swarmId()) await previousPage();
      if (ticket === replayTicket && id === swarmId()) replay = seq;
    } finally {
      if (ticket === replayTicket) { preparingReplay = false; if (tab === 'graph' && swarmId()) renderGraph(); }
    }
  });
  $('resume-live').onclick = () => { ++replayTicket; preparingReplay = false; replay = null; renderGraph(); };
  $('refresh').onclick = () => poll(true);
  $('composer').onsubmit = ev => {
    ev.preventDefault();
    const input = $('compose-text'), btn = $('composer').querySelector('button'), text = input.value.trim();
    if (!text || btn.disabled) return;
    btn.disabled = true;
    run(async () => {
      try {
        await request('/api/post', 'POST', scoped({ text }));
        if (input.value.trim() === text) input.value = '';
        toast('消息已发送'); await poll();
      } finally { btn.disabled = false; }
    });
  };
  $('compose-text').onkeydown = ev => {
    if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); $('composer').requestSubmit(); }
  };
  $('export').onclick = () => run(async () => {
    const filename = `swarm-${swarmId()}.md`;
    const { markdown } = await request('/api/worker/action', 'POST', scoped({ action: 'export' }));
    const url = URL.createObjectURL(new Blob([markdown], { type: 'text/markdown;charset=utf-8' }));
    const link = document.createElement('a'); link.href = url; link.download = filename;
    document.body.append(link); link.click(); link.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000);
  });
  const form = $('add-form'), fields = form.elements;
  function variants() {
    const provider = providers.find(p => p.id === fields.engine.value);
    const choices = (provider?.variants || []).filter(v => v.enabled !== false);
    fields.variant.replaceChildren(...choices.map(v => new Option(v.label || v.id, v.id)));
    form.querySelector('[type="submit"]').disabled = !choices.length;
    $('add-note').textContent = choices.length ? '' : '暂无可用品系，请先检查蜂种配置。';
  }
  fields.engine.onchange = variants;
  $('add').onclick = () => {
    form.reset();
    const options = providers.filter(p => p.enabled !== false && (p.native || p.available));
    fields.engine.replaceChildren(...options.map(p => new Option(engineLabel(p.id), p.id)));
    variants(); $('add-dialog').showModal();
  };
  $('add-cancel').onclick = () => $('add-dialog').close();
  form.onsubmit = ev => {
    ev.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    if (submit.disabled) return;
    const payload = Object.fromEntries(new FormData(form));
    submit.disabled = true;
    run(async () => {
      try {
        await request('/api/worker/add', 'POST', scoped(payload));
        $('add-dialog').close(); toast(`已添加 @${payload.name}`); await poll(true);
      } finally { submit.disabled = false; }
    });
  };
  void poll();
  setInterval(() => { if (!document.hidden) void poll(); }, 3500);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) void poll(); });
})();
