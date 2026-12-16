/* SPDX-License-Identifier: MIT */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const params = new URLSearchParams(location.search);
  const conversation = params.get('conversationId') || window.sidecar?.conversationId || '';
  const selectedSwarm = params.get('swarmId') || '';
  const rawAllowed = () => Boolean(snap?.rawTab || /^(1|true)$/.test(params.get('raw')));
  const PAGE = 80;
  const themeRoot = document.documentElement;
  const themeButton = $('theme');
  const themes = [
    ['obsidian', 'dark', '烟熏黑曜石'],
    ['warm', 'dark', '暖调炭黑'],
    ['crystal', 'light', '日光水晶'],
  ];
  const themeKey = 'bswarm.board.theme';
  const hostThemeVars = [
    '--background', '--content', '--card', '--card-border', '--border', '--secondary',
    '--secondary-foreground', '--muted', '--muted-foreground', '--foreground', '--primary',
    '--primary-foreground', '--link', '--error', '--warning', '--success', '--ag-cs-tonal-0',
    '--ag-cs-tonal-1', '--ag-cs-tonal-2', '--ag-cs-tonal-3', '--ag-cs-tonal-4', '--font-sans',
  ];
  const hostClearVars = [
    ...hostThemeVars, '--shell', '--body-background', '--sidebar', '--sidebar-muted',
    '--sidebar-secondary', '--placeholder', '--accent', '--scrim',
  ];
  let savedThemeId = '';
  try { savedThemeId = localStorage.getItem(themeKey) || ''; } catch {}
  let localTheme = Math.max(0, themes.findIndex(([id]) => id === savedThemeId));
  const reqTheme = themes.findIndex(([id]) => id === params.get('theme'));
  if (reqTheme >= 0) localTheme = reqTheme;
  let userPinnedTheme = reqTheme >= 0 || themes.some(([id]) => id === savedThemeId);
  function clearHostInlineVars() {
    for (const key of hostClearVars) themeRoot.style.removeProperty(key);
  }
  function clearPreloadBodyStyles() {
    if (!document.body) return;
    document.body.style.removeProperty('background');
    document.body.style.removeProperty('color');
    document.body.style.removeProperty('font-family');
  }
  clearPreloadBodyStyles();
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', clearPreloadBodyStyles, { once: true });
  function showTheme(palette, mode, label, vars) {
    clearHostInlineVars();
    clearPreloadBodyStyles();
    if (vars) {
      for (const key of hostThemeVars) {
        const raw = Object.hasOwn(vars, key) ? vars[key] : null;
        const value = typeof raw === 'string' && raw.length <= 512 ? raw.trim() : '';
        const valid = key === '--font-sans'
          ? value && !/[();{}\\]/.test(value) && CSS.supports('font-family', value)
          : value && !/[;{}\\]/.test(value) && !/\b(?:var|env|attr)\s*\(/i.test(value) && CSS.supports('color', value);
        if (valid) themeRoot.style.setProperty(key, value);
      }
    }
    themeRoot.dataset.palette = palette;
    themeRoot.dataset.theme = mode;
    themeButton.title = `主题：${label} · 点击切换`;
    themeButton.setAttribute('aria-label', themeButton.title);
  }
  showTheme(...themes[localTheme]);
  themeButton.onclick = () => {
    localTheme = (localTheme + 1) % themes.length;
    userPinnedTheme = true;
    showTheme(...themes[localTheme]);
    try { localStorage.setItem(themeKey, themes[localTheme][0]); } catch {}
  };
  window.addEventListener('message', ev => {
    if (ev.data?.type !== 'theme-change') return;
    if (window.parent === window || ev.source !== window.parent) {
      if (userPinnedTheme) { clearHostInlineVars(); clearPreloadBodyStyles(); }
      return;
    }
    const { theme, themeType, cssVariables } = ev.data.payload || {};
    if (themeType !== 'light' && themeType !== 'dark') return;
    if (!cssVariables || typeof cssVariables !== 'object' || Array.isArray(cssVariables)) return;
    const isWarm = themeType === 'dark' && /warm/i.test(String(theme || ''));
    const hostIdx = themeType === 'light' ? 2 : (isWarm ? 1 : 0);
    if (userPinnedTheme) {
      // sidecar_sdk/preload.js applies host vars on every theme-change; strip them when user pinned a local theme.
      clearHostInlineVars();
      clearPreloadBodyStyles();
      return;
    }
    localTheme = hostIdx;
    showTheme(isWarm ? 'warm' : 'host', themeType, themes[hostIdx][2], cssVariables);
  });
  const reqTab = params.get('tab');
  const normalizedTab = reqTab === 'hive' ? 'graph' : reqTab;
  const initTab = ['overview', 'feed', 'members', 'graph', 'divisions'].includes(normalizedTab) ? normalizedTab : 'overview';
  let snap = null, tab = initTab, hiveLinkMode = 'all', feedLang = 'translated', replay = null;
  let activeConvId = '', activeChannelByConv = Object.create(null);
  let convMenuOpen = false, feedSearch = '', feedMemberFilter = '', composerOpen = false;
  let providers = [], offset = 0, polling = null, paging = null, rawVersion = 0;
  let pollTimer = null, fastUntil = Date.now() + 12000;
  let initialError = '', preparingReplay = false, replayTicket = 0, translatorBusy = false;
  let hiveFocus = { mode: 'swarm' };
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
      divisions.update(undefined, providers);
      if (tab === 'divisions') void divisions.load();
      inspector.updateChoices();
    } catch (err) { toast(err.message); }
    return providers;
  }
  const host = {
    $, esc, request, query, scoped, toast, ask, getMember, engineLabel, refreshProviders,
    getSnap: () => snap, getProviders: () => providers, getEngineHealth: () => snap?.engineHealth || {},
    canOpenConversation: () => typeof window.sidecar?.openConversation === 'function',
    openConversation: id => run(() => window.sidecar.openConversation(id)),
    openWorker: (name, view) => inspector.open(name, view),
    chooseTab: next => chooseTab(next),
    jumpSeq: seq => jumpSeq(seq),
    copy: text => run(async () => { await navigator.clipboard.writeText(text); toast('已复制'); }),
    forcePoll: () => { bumpFastPoll(); return poll(true); },
  };
  const agents = window.BetterSwarmAgents.createAgents(host);
  const divisions = window.BetterSwarmAgents.createDivisions(host);
  const inspector = window.BetterSwarmInspector.createInspector(host);
  const acceptPending = new Set();
  const confirmDispatchPending = new Set();
  function isMemberWritable(m) {
    if (!snap || snap.closed || !m || m.killed) return false;
    if (snap.member && snap.member !== 'coordinator') return false;
    if (snap.conversationId && m.sessionOwner && m.sessionOwner !== snap.conversationId) return false;
    return true;
  }
  function isConversationReadOnly(conv, ch) {
    if (!snap || snap.closed) return true;
    if (snap.member && snap.member !== 'coordinator') return true;
    return Boolean(conv?.readOnly || ch?.archived);
  }
  function readOnlyLabel(conv, ch) {
    if (snap?.closed || conv?.kind === 'history' || conv?.kind === 'legacy' || ch?.archived) return '历史归档 · 只读';
    return '只读围观';
  }
  function bumpFastPoll() {
    fastUntil = Math.max(fastUntil, Date.now() + 12000);
  }
  function nextPollDelay() {
    const trBusy = Boolean(snap?.translator?.enabled && (snap.translator.running || (!snap.closed && !snap.translator.error && snap.translator.pendingCount > 0)));
    const jobsBusy = Boolean(snap?.jobs?.some(j => j.status === 'running' || j.status === 'queued'));
    if (!swarmId() || snap?.closed) return trBusy ? 1200 : 8000;
    if (snap?.members?.some(m => m.status === 'working') || jobsBusy || trBusy || Date.now() < fastUntil) return 1200;
    return 3000;
  }
  function schedulePoll() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    if (document.hidden) return;
    pollTimer = setTimeout(() => {
      pollTimer = null;
      if (!document.hidden) void poll();
    }, nextPollDelay());
  }
  function accept(name, opts = {}) {
    const member = getMember(name);
    const taskId = opts.taskId || member?.currentTaskId || '';
    const taskObj = taskId ? snap?.tasks?.[taskId] : null;
    const effState = taskObj?.state || member?.taskState;
    const isStale = Boolean(taskObj?.upstreamStale || member?.upstreamStale);
    if (!member || !isMemberWritable(member) || isStale || !['review', 'blocked'].includes(effState) || acceptPending.has(name)) return;
    acceptPending.add(name);
    const payload = { action: 'task', name, task_state: 'done' };
    if (snap?.tasks && taskId) payload.taskId = taskId;
    return run(async () => {
      try {
        await request('/api/worker/action', 'POST', scoped(payload));
        toast(`已验收 @${name}`);
        bumpFastPoll();
        await poll(true);
      } finally { acceptPending.delete(name); }
    });
  }
  function confirmDispatch(name, opts = {}) {
    const member = getMember(name);
    if (!member || !isMemberWritable(member) || confirmDispatchPending.has(name)) return;
    const taskId = opts.taskId || member.currentTaskId || '';
    const taskRec = taskId ? snap?.tasks?.[taskId] : null;
    const rawLease = opts.leaseVersion !== undefined && opts.leaseVersion !== ''
      ? Number(opts.leaseVersion)
      : (taskRec?.leaseVersion ?? member.leaseVersion);
    const requestId = `ui-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    const payload = { action: 'confirm_dispatch', name, requestId };
    if (taskId) payload.taskId = taskId;
    if (Number.isInteger(rawLease)) payload.leaseVersion = rawLease;
    confirmDispatchPending.add(name);
    return run(async () => {
      try {
        await request('/api/worker/action', 'POST', scoped(payload));
        toast(`已确认派发 @${name}`);
        bumpFastPoll();
        await poll(true);
      } finally { confirmDispatchPending.delete(name); }
    });
  }
  const taskLabels = { queued: '排队中', active: '进行中', review: '待验收', done: '已验收', blocked: '已阻塞', failed: '已失败', cancelled: '已取消' };
  const procLabels = { working: '工作中', waiting: '等待中', parked: '已休眠', idle: '空闲', error: '运行异常', killed: '已终止' };
  const capLabels = { readonly: '只读', workspace: '工作区读写', full: '完全放行' };
  const taskTagCls = { done: 'ok', active: 'info', review: 'warn', blocked: 'warn', failed: 'bad', queued: 'muted', cancelled: 'muted' };
  const engineShort = { antigravity: 'AGY', codex: 'CX', claude: 'CL', opencode: 'OC', pi: 'PI', dsh: 'DSH' };
  const CH_RGBS = [
    'var(--sw-session-amber-rgb)',
    'var(--sw-session-teal-rgb)',
    'var(--sw-session-violet-rgb)',
    'var(--sw-session-coral-rgb)',
  ];
  const expandedMsgs = new Set();
  const expandedCheckpoints = new Set();
  const origToggleSeqs = new Set();
  const feedClk = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const shortClk = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit' });
  function fmtFeedTime(raw) {
    const d = raw ? new Date(raw) : null;
    return d && !Number.isNaN(d.getTime()) ? feedClk.format(d) : String(raw || '');
  }
  function fmtShortTime(raw) {
    if (!raw) return '';
    const s = String(raw);
    if (/^\d{2}:\d{2}(:\d{2})?$/.test(s)) return s.slice(0, 5);
    const d = new Date(s);
    return !Number.isNaN(d.getTime()) ? shortClk.format(d) : s.slice(0, 5);
  }
  function memberLink(name) {
    return getMember(name) && name !== 'coordinator' ? `<button type="button" class="member-link" data-worker="${esc(name)}">@${esc(name)}</button>` : `<strong>@${esc(name)}</strong>`;
  }
  function formatFeedBody(rawText) {
    const pres = [], codes = [], rawCodes = [], links = [];
    let src = String(rawText || '').replace(/\x00/g, '').replace(/\r\n/g, '\n');
    src = src.replace(/```[^\n]*\n([\s\S]*?)```/g, (_, body) => {
      const idx = pres.push(`<pre class="msg-pre"><code>${esc(body.replace(/\n$/, ''))}</code></pre>`) - 1;
      return `\x00PRE${idx}\x00`;
    });
    src = src.replace(/`([^`\n]+)`/g, (_, code) => {
      const idx = codes.push(`<code class="msg-code">${esc(code)}</code>`) - 1;
      rawCodes[idx] = code;
      return `\x00CODE${idx}\x00`;
    });
    src = src.replace(/\[([^\]\n]+)\]\(\s*<?([^)\s>]+)>?\s*\)/g, (_, label, url) => {
      const rawUrl = url.replace(/\x00CODE(\d+)\x00/g, (__, i) => rawCodes[Number(i)] ?? '');
      const safeHref = /^https?:\/\/\S+$/i.test(rawUrl) ? esc(rawUrl) : '';
      const rendered = safeHref
        ? `<a class="msg-ext-link" href="${safeHref}" target="_blank" rel="noopener noreferrer" title="${safeHref}">${esc(label)}</a>`
        : `<span class="msg-ref-link" title="${esc(rawUrl)}">${esc(label)}</span>`;
      const idx = links.push(rendered) - 1;
      return `\x00LINK${idx}\x00`;
    });
    let safe = esc(src);
    safe = safe.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
    safe = safe.replace(/(^|[\s(（，、：；。>]|&quot;|&#39;)@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})/g, (full, pre, name) => {
      const found = getMember(name) || getMember(name.toLowerCase());
      const canon = found?.name || (name.toLowerCase() === 'coordinator' ? 'coordinator' : '');
      if (found && canon !== 'coordinator') return `${pre}<button type="button" class="mention-pill" data-worker="${esc(canon)}">@${esc(canon)}</button>`;
      if (canon) return `${pre}<span class="mention-pill">@${esc(canon)}</span>`;
      return full;
    });
    safe = safe.replace(/(^|[\s(（])#(\d{1,5})\b/g, '$1<button type="button" class="seq-pill" data-jump="$2">#$2</button>');

    const blocks = [];
    let listTag = '', listItems = [];
    const flushList = () => {
      if (listTag) {
        blocks.push(`<${listTag}>${listItems.join('')}</${listTag}>`);
        listTag = '';
        listItems = [];
      }
    };
    for (const line of safe.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) { flushList(); continue; }
      if (/^\x00PRE\d+\x00$/.test(trimmed)) { flushList(); blocks.push(trimmed); continue; }
      const ulMatch = trimmed.match(/^[-*]\s+([\s\S]+)$/);
      if (ulMatch) {
        if (listTag && listTag !== 'ul') flushList();
        listTag = 'ul';
        listItems.push(`<li>${ulMatch[1]}</li>`);
        continue;
      }
      const olMatch = trimmed.match(/^\d+\.\s+([\s\S]+)$/);
      if (olMatch) {
        if (listTag && listTag !== 'ol') flushList();
        listTag = 'ol';
        listItems.push(`<li>${olMatch[1]}</li>`);
        continue;
      }
      flushList();
      blocks.push(`<p>${trimmed}</p>`);
    }
    flushList();

    let html = blocks.join('') || `<p>${safe}</p>`;
    html = html.replace(/\x00LINK(\d+)\x00/g, (_, i) => links[Number(i)] || '');
    html = html.replace(/\x00CODE(\d+)\x00/g, (_, i) => codes[Number(i)] || '');
    html = html.replace(/\x00PRE(\d+)\x00/g, (_, i) => pres[Number(i)] || '');
    return html;
  }
  const deptShort = { idea: '点子', builder: '力工', inspector: '督察' };
  function renderMembers() {
    $('member-list').innerHTML = snap.members.map(m => {
      const isCoord = m.name === 'coordinator' || m.role === 'coordinator';
      const src = window.SwarmHive.beeSrc(m.name, m.status);
      const tileBg = window.SwarmHive.tileBgForEngine?.(m.engine, isCoord ? '#f5bd38' : (m.variantAccent || m.visual?.color)) || '';
      const statusText = isCoord
        ? (procLabels[m.status] || '等待中')
        : (taskLabels[m.taskState] || procLabels[m.status] || m.status || '排队中');
      const cls = isCoord
        ? (m.status === 'working' ? 'info' : 'ok')
        : (taskTagCls[m.taskState] || (m.status === 'error' ? 'bad' : 'muted'));
      const deptKey = m.department && deptShort[m.department] ? m.department : '';
      const deptPill = deptKey ? `<span class="hv-dept-tag is-${esc(deptKey)}">${esc(deptShort[deptKey])}</span>` : '';
      const slotPill = !isCoord && m.slotLabel ? `<span class="bs-slot-badge">${esc(m.slotLabel)}</span>` : '';
      const leadPill = !isCoord && m.leadChannel ? `<span class="mb-role-pill is-lead">工头</span>` : '';
      const stalePill = !isCoord && m.upstreamStale ? `<span class="bs-tag warn">上游已返工</span>` : '';
      const manualPill = !isCoord && m.dispatchStatus === 'ready_manual' ? `<span class="bs-tag info">待确认派发</span>` : '';
      const isLiveMember = !m.killed && !['done', 'cancelled'].includes(m.taskState);
      const foreignOwner = !isCoord && isLiveMember && Boolean(snap?.conversationId && m.sessionOwner && m.sessionOwner !== snap.conversationId);
      const roPill = foreignOwner ? `<span class="bs-tag muted">只读围观</span>` : '';
      const extraBadges = `${leadPill}${stalePill}${manualPill}${roPill}`;
      const engLbl = engineLabel(m.engine);
      const modelOrVar = m.variant || m.model || '';
      const redundantEng = Boolean(modelOrVar && engLbl && modelOrVar.toLowerCase().startsWith(engLbl.toLowerCase()));
      const metaParts = isCoord
        ? ['协调者', engLbl]
        : [redundantEng ? modelOrVar : engLbl, (!redundantEng && modelOrVar) ? modelOrVar : '', capLabels[m.capability]].filter(Boolean);
      const metaText = metaParts.length ? metaParts.join(' · ') : String(m.role || '');
      const metaHtml = `<span class="member-meta" title="${esc(metaText)}">${esc(metaText)}</span>`;
      const note = m.boundaryNote || m.errorSummary || m.taskNote || '';
      const writable = isMemberWritable(m);
      const canConfirmDispatch = writable && !isCoord && m.dispatchStatus === 'ready_manual';
      const canAccept = writable && !isCoord && !m.upstreamStale && ['review', 'blocked'].includes(m.taskState);
      const callsignHtml = !isCoord && m.callsign && m.callsign.toLowerCase() !== m.name.toLowerCase()
        ? `<strong>${esc(m.callsign)}</strong>`
        : '';
      const nameTitle = callsignHtml ? `${m.callsign} @${m.name}` : `@${m.name}`;
      const actionsHtml = (canConfirmDispatch || canAccept)
        ? `<div class="member-actions">
            ${canConfirmDispatch ? `<button type="button" class="bs-primary-btn sm" data-confirm-dispatch="${esc(m.name)}"${m.currentTaskId ? ` data-task-id="${esc(m.currentTaskId)}"` : ''}${Number.isInteger(m.leaseVersion) ? ` data-lease-version="${m.leaseVersion}"` : ''}>确认派发</button>` : ''}
            ${canAccept ? `<button type="button" class="ov-accept-btn" data-accept="${esc(m.name)}"${m.currentTaskId ? ` data-task-id="${esc(m.currentTaskId)}"` : ''}>验收</button>` : ''}
          </div>`
        : '';
      return `<article class="member-card${m.killed || m.taskState === 'cancelled' ? ' is-killed' : ''}"${!isCoord ? ` data-worker="${esc(m.name)}"` : ''}>
        <span class="bs-bee-tile sz-md"${tileBg ? ` style="${esc(tileBg)}"` : ''} aria-hidden="true"><img alt="" width="33" height="27" src="${esc(src)}"></span>
        <div class="member-main">
          <div class="member-top"><span class="member-name-wrap" title="${esc(nameTitle)}">${callsignHtml}${memberLink(m.name)}</span><span class="bs-tag ${cls} member-status-pill">${esc(statusText)}</span></div>
          ${extraBadges ? `<div class="member-badges">${extraBadges}</div>` : ''}
          <div class="member-sub">${deptPill}${slotPill}${metaHtml}</div>
          ${note ? `<div class="member-note" title="${esc(note)}">${esc(note)}</div>` : ''}
        </div>
        ${actionsHtml}
        ${!isCoord ? '<span class="member-chevron" aria-hidden="true">›</span>' : ''}
      </article>`;
    }).join('') || '<p class="bs-muted">暂无成员。</p>';
  }
  function channelRgb(ch, idx = 0) {
    if (ch?.rgb) return ch.rgb;
    if (ch?.id === 'main' || ch?.name === 'main' || ch?.kind === 'main') return CH_RGBS[0];
    if (ch?.kind === 'lead') return CH_RGBS[1];
    if (ch?.kind === 'huddle') return CH_RGBS[2];
    return CH_RGBS[(idx % (CH_RGBS.length - 1)) + 1];
  }
  function channelLabel(ch) {
    if (!ch) return '主群';
    if (ch.short) return ch.short;
    if (ch.id === 'main' || ch.name === 'main') return '主群';
    return ch.name || ch.id;
  }
  function msgSessionId(m, fallbackConvId) {
    if (m && typeof m.sessionId === 'string' && m.sessionId) return m.sessionId;
    return fallbackConvId || 'legacy-main';
  }
  function getConversations() {
    if (!snap) return { list: [], isFallback: false };
    if (Array.isArray(snap.conversations) && snap.conversations.length) {
      const list = snap.conversations.map(c => {
        const rawChs = Array.isArray(c.channels) && c.channels.length
          ? c.channels
          : [{ id: 'main', name: '主群', kind: 'main', archived: Boolean(c.readOnly), rgb: CH_RGBS[0], members: [], messageCount: c.messageCount || 0 }];
        const channels = rawChs.map((ch, idx) => ({
          ...ch,
          id: ch.id || ch.name || 'main',
          name: ch.name || ch.id || 'main',
          rgb: channelRgb(ch, idx),
          members: Array.isArray(ch.members) ? ch.members : [],
        }));
        return { ...c, label: c.label || c.title || c.id, channels };
      });
      return { list, isFallback: false };
    }
    const convId = snap.conversationId || 'main';
    const allMsgs = snap.messages || [];
    const decMap = new Map();
    for (const d of snap.decisions || []) {
      if (d?.huddle) decMap.set(d.huddle, d);
    }
    const chMap = new Map();
    const ensureCh = (id, patch = {}) => {
      const key = id || 'main';
      const cur = chMap.get(key) || {
        id: key,
        name: key === 'main' ? '主群' : key,
        kind: key === 'main' ? 'main' : 'channel',
        archived: Boolean(snap.closed),
        rgb: '',
        members: [],
        messageCount: 0,
      };
      const merged = { ...cur, ...patch, id: key };
      if (!merged.members || !merged.members.length) merged.members = cur.members || [];
      chMap.set(key, merged);
      return merged;
    };
    ensureCh('main', { kind: 'main', rgb: CH_RGBS[0], members: (snap.members || []).map(m => m.name) });
    for (const s of snap.sessions || []) {
      if (!s?.id) continue;
      ensureCh(s.id, {
        name: s.label || s.short || s.id,
        kind: s.id === 'main' ? 'main' : 'huddle',
        rgb: s.rgb || '',
        topic: s.topic || '',
        roundCount: s.roundCount || 0,
        maxRounds: s.maxRounds ?? null,
        pausedByRoundCap: Boolean(s.pausedByRoundCap),
      });
    }
    for (const ch of snap.channels || []) {
      if (!ch?.name) continue;
      ensureCh(ch.name, {
        name: ch.name === 'main' ? '主群' : ch.name,
        kind: ch.kind || (ch.name === 'main' ? 'main' : (ch.name.startsWith('huddle') ? 'huddle' : 'channel')),
        archived: Boolean(ch.archived || snap.closed),
        topic: ch.topic || '',
        members: Array.isArray(ch.members) ? ch.members : [],
        decision: decMap.get(ch.name) || null,
      });
    }
    for (const m of allMsgs) {
      const chId = m.channel || 'main';
      const ch = ensureCh(chId);
      ch.messageCount = (ch.messageCount || 0) + 1;
      const sdr = m.agent || m.sender;
      if (sdr && !m.control && !ch.members.includes(sdr)) ch.members.push(sdr);
    }
    const channels = [...chMap.values()].map((ch, idx) => ({
      ...ch,
      rgb: channelRgb(ch, idx),
      decision: ch.decision || decMap.get(ch.id) || null,
    }));
    const lastMsg = allMsgs.length ? allMsgs[allMsgs.length - 1] : null;
    const hasErr = allMsgs.some(m => !m.control && m.taskState === 'failed');
    const hasWarn = allMsgs.some(m => !m.control && (m.taskState === 'review' || m.taskState === 'blocked'));
    return {
      list: [{
        id: convId,
        label: snap.title || '当前会话',
        kind: snap.closed ? 'history' : 'current',
        active: !snap.closed,
        readOnly: Boolean(snap.closed || (snap.member && snap.member !== 'coordinator')),
        isCurrent: true,
        messageCount: allMsgs.length,
        lastTime: lastMsg?.time || lastMsg?.timestamp || '',
        alert: hasErr ? 'error' : (hasWarn ? 'warn' : null),
        channels,
      }],
      isFallback: true,
    };
  }
  function syncActiveSelection() {
    const { list, isFallback } = getConversations();
    if (!list.length) {
      activeConvId = '';
      return { list, conv: null, channel: null, isFallback, fallbackConvId: 'legacy-main' };
    }
    let conv = list.find(c => c.id === activeConvId);
    if (!conv) {
      conv = list.find(c => c.isCurrent)
        || list.find(c => c.kind === 'current')
        || list.find(c => c.active && (c.messageCount || 0) > 0)
        || list.find(c => (c.messageCount || 0) > 0)
        || list[0];
      activeConvId = conv.id;
    }
    const channels = conv.channels || [];
    let ch = channels.find(c => c.id === activeChannelByConv[conv.id]);
    if (!ch) {
      ch = channels.find(c => c.id === 'main') || channels[0] || null;
      if (ch) activeChannelByConv[conv.id] = ch.id;
    }
    return { list, conv, channel: ch, isFallback, fallbackConvId: isFallback ? conv.id : 'legacy-main' };
  }
  function convGroupOf(conv) {
    return (conv.kind === 'current' || conv.kind === 'peer') ? 'active' : 'history';
  }
  function convDotCls(conv) {
    if (conv.kind === 'history' || conv.kind === 'legacy' || !conv.active) return 'mb-conv-dot is-archived';
    if (conv.kind === 'peer' && !conv.isPrimary) return 'mb-conv-dot is-guest';
    return 'mb-conv-dot';
  }
  function convBadgeInfo(conv) {
    if (conv.kind === 'current') return ['当前会话', 'ok'];
    if (conv.kind === 'peer' && conv.isPrimary) return ['主会话', 'ok'];
    if (conv.kind === 'peer') return ['并发窗口', 'info'];
    if (conv.kind === 'legacy') return ['历史归档', 'muted'];
    if (conv.kind === 'history') return ['历史会话', 'muted'];
    return conv.active ? ['当前会话', 'ok'] : ['历史归档', 'muted'];
  }
  function channelAlertOf(ch, msgs) {
    if (Array.isArray(ch?.dag)) {
      if (ch.dag.some(n => n.state === 'failed')) return 'error';
      if (ch.dag.some(n => n.upstreamStale || n.state === 'review' || n.state === 'blocked' || n.dispatchStatus === 'ready_manual')) return 'warn';
    }
    if (msgs.some(m => !m.control && m.taskState === 'failed')) return 'error';
    if (msgs.some(m => !m.control && (m.taskState === 'review' || m.taskState === 'blocked'))) return 'warn';
    return null;
  }
  function scopedFeedMessages(convId, chId, fallbackConvId) {
    const allMsgs = snap?.messages || [];
    return allMsgs.filter(m => msgSessionId(m, fallbackConvId) === convId && (m.channel || 'main') === chId);
  }
  function resizeComposer() {
    const ta = $('compose-text');
    if (!ta) return;
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(120, Math.max(24, ta.scrollHeight))}px`;
  }
  function renderComposerBar(curConv, curCh, isReadOnly) {
    const comp = $('composer');
    const show = Boolean(swarmId()) && tab === 'feed' && !isReadOnly && composerOpen && Boolean(curCh);
    if (comp) comp.hidden = !show;
    const toggleBtn = $('mb-compose-toggle');
    if (toggleBtn) {
      toggleBtn.hidden = !swarmId() || isReadOnly;
      toggleBtn.setAttribute('aria-pressed', String(show));
    }
    if (!show) return;
    const chName = channelLabel(curCh);
    const chMembers = (curCh.members || []).filter(n => n && n !== 'coordinator');
    const fallbackMembers = chMembers.length ? chMembers : (snap?.members || []).filter(m => m.name !== 'coordinator' && !m.killed).map(m => m.name);
    const quickAts = fallbackMembers.slice(0, 4).map(n =>
      `<button type="button" class="mb-quick-at" data-insert-at="${esc(n)}">@${esc(n)}</button>`
    ).join('');
    if ($('mb-composer-ats')) {
      $('mb-composer-ats').innerHTML = `<span>发往 <strong>#${esc(chName)}</strong></span>${quickAts}`;
    }
    const ta = $('compose-text');
    if (ta) ta.placeholder = `发往 #${chName}（Ctrl+Enter 发送）`;
  }
  function renderFeedHeaderAndPins(curConv, curCh, isReadOnly, trState, trEnabled, trRunning) {
    const titleWrap = $('mb-head-title-wrap');
    if (titleWrap && curConv && curCh) {
      const chName = channelLabel(curCh);
      const titleText = curConv.channels.length > 1 ? `# ${chName}` : curConv.label;
      const memberNames = (curCh.members || []).filter(n => getMember(n));
      const avatars = memberNames.slice(0, 7).map(name => {
        const m = getMember(name);
        const src = window.SwarmHive.beeSrc(m.name, m.status);
        const filtered = feedMemberFilter === name;
        return `<button type="button" class="mb-avatar-btn${filtered ? ' is-filtered' : ''}" data-filter-member="${esc(name)}" title="@${esc(name)}"><img alt="" src="${esc(src)}"></button>`;
      }).join('');
      const stTag = curCh.statusText
        ? `<span class="bs-tag ${isReadOnly ? 'muted' : (curCh.kind === 'lead' ? 'info' : 'ok')}">${esc(curCh.statusText)}</span>`
        : '';
      titleWrap.innerHTML = `<span class="mb-head-title" style="--sp-rgb:${curCh.rgb}"><span class="mb-ch-dot${isReadOnly ? ' is-muted' : ''}"></span>${esc(titleText)}</span>${avatars ? `<div class="mb-avatar-stack">${avatars}</div>` : ''}${stTag}`;
    }
    const roBadge = $('mb-readonly-badge');
    if (roBadge) {
      roBadge.hidden = !isReadOnly;
      roBadge.textContent = isReadOnly ? readOnlyLabel(curConv, curCh) : '';
    }
    const searchClr = $('mb-search-clr');
    if (searchClr) searchClr.hidden = !feedSearch;
    const modeGroup = $('feed-view-mode');
    if (modeGroup) {
      modeGroup.hidden = !trEnabled;
      for (const btn of modeGroup.querySelectorAll('[data-feed-lang]')) {
        btn.setAttribute('aria-pressed', String(btn.dataset.feedLang === feedLang));
      }
    }
    const pill = $('feed-listener-toggle');
    if (pill) {
      pill.disabled = translatorBusy;
      pill.setAttribute('aria-checked', String(trEnabled));
      pill.classList.toggle('is-active', trEnabled);
      pill.classList.toggle('is-running', trRunning);
      pill.classList.toggle('has-error', Boolean(trEnabled && trState.error));
      const lbl = pill.querySelector('.feed-listener-label');
      if (lbl) {
        lbl.textContent = !trEnabled
          ? '🎧 监听蜂'
          : trState.error
            ? '🎧 异常'
            : trRunning
              ? '🎧 翻译中…'
              : '🎧 监听蜂';
      }
      pill.title = trEnabled && trState.error ? String(trState.error) : (trEnabled ? '关闭监听蜂' : '启动监听蜂');
    }

    const pinSlot = $('mb-pin-slot');
    if (!pinSlot || !curCh) return;
    const pins = [];
    if (curCh.decision) {
      const decSummary = typeof curCh.decision === 'string' ? curCh.decision : String(curCh.decision.summary || '');
      const decId = typeof curCh.decision === 'object' && curCh.decision.id ? String(curCh.decision.id) : '';
      if (decSummary) {
        const decKey = `pin-dec:${curConv?.id || ''}:${curCh.id}`;
        const decLong = decSummary.length > 260 || decSummary.split(/\r?\n/).length > 4;
        const decOpen = expandedMsgs.has(decKey);
        pins.push(`<section class="mb-pin mb-pin-decision" style="--sp-rgb:${curCh.rgb}">
          <div class="mb-pin-head"><span class="mb-pin-head-l">📌 置顶决议</span>${decId ? `<span class="bs-tag mono">#${esc(decId)}</span>` : ''}</div>
          <div class="mb-pin-body${decLong && !decOpen ? ' is-clamped' : ''}">${formatFeedBody(decSummary)}</div>
          ${decLong ? `<button type="button" class="msg-more" data-toggle-pin="${esc(decKey)}">${decOpen ? '收起 ▴' : '展开决议 ▾'}</button>` : ''}
        </section>`);
      }
    }
    if (Array.isArray(curCh.dag) && curCh.dag.length) {
      const nodes = curCh.dag.map((n, idx) => {
        const cls = n.upstreamStale
          ? 'stale'
          : n.dispatchStatus === 'ready_manual'
            ? 'review'
            : (n.state || 'queued');
        const stLbl = n.upstreamStale
          ? '上游已返工'
          : n.dispatchStatus === 'ready_manual'
            ? '待确认'
            : n.state === 'done'
              ? '✓'
              : (taskLabels[n.state] || n.state || '排队中');
        const arrow = idx > 0 ? '<span class="mb-dag-arrow" aria-hidden="true">→</span>' : '';
        return `${arrow}<button type="button" class="mb-dag-node is-${esc(cls)}" data-worker="${esc(n.name)}">${esc(n.name)} ${esc(stLbl)}</button>`;
      }).join('');
      pins.push(`<section class="mb-pin mb-pin-dag" style="--sp-rgb:${curCh.rgb}">
        <div class="mb-pin-head"><span class="mb-pin-head-l">⛓ 任务依赖</span><span class="bs-tag muted">${curCh.dag.length} 节点</span></div>
        <div class="mb-dag-chain">${nodes}</div>
      </section>`);
    }
    if (pins.length) {
      pinSlot.innerHTML = `<div class="mb-pin-stack">${pins.join('')}</div>`;
      pinSlot.hidden = false;
    } else {
      pinSlot.innerHTML = '';
      pinSlot.hidden = true;
    }
  }
  function renderFeedRailAndPickers(list, curConv, curCh, fallbackConvId) {
    const rail = $('mb-rail');
    const picker = $('mb-conv-picker');
    const subchStrip = $('mb-subch-strip');
    const allMsgs = snap?.messages || [];
    const convCount = conv => {
      if (Number.isFinite(conv.messageCount)) return conv.messageCount;
      return allMsgs.filter(m => msgSessionId(m, fallbackConvId) === conv.id).length;
    };
    const chCount = (convId, ch) => {
      if (Number.isFinite(ch.messageCount)) return ch.messageCount;
      return scopedFeedMessages(convId, ch.id, fallbackConvId).length;
    };
    if (rail) {
      const groups = [
        { key: 'active', title: '当前与活跃' },
        { key: 'history', title: '历史归档' },
      ];
      rail.innerHTML = groups.map(g => {
        const convs = list.filter(c => convGroupOf(c) === g.key);
        if (!convs.length) return '';
        return `<div class="mb-rail-group">
          <div class="mb-rail-title"><span>${esc(g.title)}</span><span>${convs.length}</span></div>
          ${convs.map(conv => {
            const active = conv.id === curConv.id;
            const archived = convGroupOf(conv) === 'history' || !conv.active;
            const [badgeTxt] = convBadgeInfo(conv);
            const cnt = convCount(conv);
            const alertDot = conv.alert === 'error'
              ? '<span class="mb-alert-dot is-err"></span>'
              : conv.alert === 'warn' ? '<span class="mb-alert-dot"></span>' : '';
            const subHtml = active && conv.channels.length > 1
              ? `<div class="mb-subch-list">${conv.channels.map(ch => {
                  const cActive = ch.id === curCh?.id;
                  const cMsgs = scopedFeedMessages(conv.id, ch.id, fallbackConvId);
                  const cAlertKind = channelAlertOf(ch, cMsgs);
                  const cAlert = cAlertKind === 'error'
                    ? '<span class="mb-alert-dot is-err"></span>'
                    : cAlertKind === 'warn' ? '<span class="mb-alert-dot"></span>' : '';
                  return `<button type="button" class="mb-subch-item${cActive ? ' is-active' : ''}" data-pick-ch="${esc(ch.id)}" style="--sp-rgb:${ch.rgb}">
                    <span class="mb-ch-dot${ch.archived ? ' is-muted' : ''}"></span>
                    <span class="mb-subch-name"># ${esc(channelLabel(ch))}</span>
                    ${cAlert}<span class="mb-cnt">${chCount(conv.id, ch)}</span>
                  </button>`;
                }).join('')}</div>`
              : '';
            return `<button type="button" class="mb-conv-item${active ? ' is-active' : ''}${archived ? ' is-archived' : ''}" data-pick-conv="${esc(conv.id)}">
              <span class="${convDotCls(conv)}"></span>
              <span class="mb-conv-main">
                <span class="mb-conv-top"><span class="mb-conv-name">${esc(conv.label)}</span><span class="mb-conv-time">${esc(fmtShortTime(conv.lastTime))}</span></span>
                <span class="mb-conv-sub"><span>${esc(badgeTxt)}</span><span>·</span><span>${cnt} 条</span>${alertDot}</span>
              </span>
            </button>${subHtml}`;
          }).join('')}
        </div>`;
      }).join('');
    }
    if (picker && curConv) {
      const [curBadge, curBadgeCls] = convBadgeInfo(curConv);
      const curCnt = convCount(curConv);
      const renderMenuItem = conv => {
        const active = conv.id === curConv.id;
        const archived = convGroupOf(conv) === 'history' || !conv.active;
        const [bTxt] = convBadgeInfo(conv);
        const cnt = convCount(conv);
        const alertDot = conv.alert === 'error'
          ? '<span class="mb-alert-dot is-err"></span>'
          : conv.alert === 'warn' ? '<span class="mb-alert-dot"></span>' : '';
        return `<button type="button" class="mb-conv-item${active ? ' is-active' : ''}${archived ? ' is-archived' : ''}" data-pick-conv="${esc(conv.id)}">
          <span class="${convDotCls(conv)}"></span>
          <span class="mb-conv-main">
            <span class="mb-conv-top"><span class="mb-conv-name">${esc(conv.label)}</span><span class="mb-conv-time">${esc(fmtShortTime(conv.lastTime))}</span></span>
            <span class="mb-conv-sub"><span>${esc(bTxt)}</span><span>·</span><span>${cnt} 条</span>${conv.channels.length > 1 ? `<span>· ${conv.channels.length} 频道</span>` : ''}${alertDot}</span>
          </span>
        </button>`;
      };
      const activeList = list.filter(c => convGroupOf(c) === 'active');
      const histList = list.filter(c => convGroupOf(c) === 'history');
      const menuHtml = convMenuOpen
        ? `<div class="mb-conv-menu" role="listbox">
            ${activeList.length && histList.length ? '<div class="mb-rail-title"><span>当前与活跃</span></div>' : ''}
            ${activeList.map(renderMenuItem).join('')}
            ${histList.length ? `<div class="mb-rail-title"><span>历史归档</span></div>${histList.map(renderMenuItem).join('')}` : ''}
          </div>`
        : '';
      picker.innerHTML = `<button type="button" id="mb-conv-trigger" class="mb-conv-trigger" aria-expanded="${convMenuOpen}">
        <span class="${convDotCls(curConv)}"></span>
        <span class="mb-conv-trigger-title">${esc(curConv.label)}</span>
        <span class="bs-tag ${curBadgeCls}">${esc(curBadge)}</span>
        <span class="mb-cnt">${curCnt}</span>
        <span class="mb-conv-trigger-chev">${convMenuOpen ? '▴' : '▾'}</span>
      </button>${menuHtml}`;
    }
    if (subchStrip && curConv) {
      if (curConv.channels.length >= 2) {
        subchStrip.hidden = false;
        subchStrip.innerHTML = curConv.channels.map(ch => {
          const active = ch.id === curCh?.id;
          const cMsgs = scopedFeedMessages(curConv.id, ch.id, fallbackConvId);
          const cAlertKind = channelAlertOf(ch, cMsgs);
          const cAlert = cAlertKind === 'error'
            ? '<span class="mb-alert-dot is-err"></span>'
            : cAlertKind === 'warn' ? '<span class="mb-alert-dot"></span>' : '';
          return `<button type="button" class="hv-s-pill${active ? ' is-active' : ''}${ch.archived ? ' is-archived' : ''}" data-pick-ch="${esc(ch.id)}" style="--sp-rgb:${ch.rgb}">
            <span class="hv-s-dot"></span><span>${esc(channelLabel(ch))}</span>${cAlert}<span class="mb-cnt">${chCount(curConv.id, ch)}</span>
          </button>`;
        }).join('');
      } else {
        subchStrip.hidden = true;
        subchStrip.innerHTML = '';
      }
    }
  }
  function renderFeedStream(curConv, curCh, fallbackConvId, isReadOnly, trState, trEnabled, trRunning) {
    const filterNote = $('mb-filter-note');
    const listEl = $('messages');
    if (!curConv || !curCh) {
      if (filterNote) filterNote.hidden = true;
      listEl.innerHTML = '<li class="empty">还没有消息。</li>';
      return;
    }
    let visible = scopedFeedMessages(curConv.id, curCh.id, fallbackConvId);
    const totalInChannel = visible.length;
    if (feedMemberFilter) {
      visible = visible.filter(m => {
        const sdr = m.agent || m.sender || '';
        return sdr === feedMemberFilter
          || (Array.isArray(m.mentions) && m.mentions.includes(feedMemberFilter))
          || (Array.isArray(m.recipients) && m.recipients.includes(feedMemberFilter))
          || String(m.text || '').includes('@' + feedMemberFilter);
      });
    }
    const q = feedSearch.trim().toLowerCase();
    if (q) {
      visible = visible.filter(m => {
        const sdr = String(m.agent || m.sender || '');
        const mem = getMember(sdr);
        return String(m.text || '').toLowerCase().includes(q)
          || String(m.translation?.text || '').toLowerCase().includes(q)
          || sdr.toLowerCase().includes(q)
          || String(mem?.callsign || '').toLowerCase().includes(q);
      });
    }
    if (filterNote) {
      if (feedMemberFilter || q) {
        const parts = [];
        if (feedMemberFilter) parts.push(`@${feedMemberFilter}`);
        if (q) parts.push(`“${feedSearch.trim()}”`);
        filterNote.innerHTML = `<span>当前筛选：${esc(parts.join(' · '))}（${visible.length} 条）</span><button type="button" class="link-btn" id="mb-clear-filters">清除筛选</button>`;
        filterNote.hidden = false;
      } else {
        filterNote.hidden = true;
      }
    }
    if (!visible.length) {
      listEl.innerHTML = totalInChannel
        ? '<li class="empty">当前筛选下暂无匹配消息。<button type="button" class="link-btn" id="mb-clear-filters">清除筛选</button></li>'
        : '<li class="empty">当前频道暂无消息。</li>';
      return;
    }
    listEl.innerHTML = visible.map(m => {
      const seq = Number(m.seq);
      const sender = m.agent || m.sender || 'coordinator';
      const isCoord = sender === 'coordinator';
      const mem = getMember(sender);
      const rawTime = m.time || m.timestamp || '';
      const origBody = String(m.text || '');

      if (m.control) {
        const ctrlText = origBody || String(m.control.summary || m.control.message || m.control.type || m.control.kind || '系统事件');
        const ctrlKind = String(m.control.type || m.control.kind || '');
        const pillCls = /unlock|dispatch|grant/i.test(ctrlKind) ? ' is-unlock' : /warn|circuit|cap|pause|revoke/i.test(ctrlKind) ? ' is-sentinel' : '';
        return `<li id="msg-${seq}" class="mb-event"><span class="mb-event-pill${pillCls}">${esc(ctrlText)}</span></li>`;
      }

      const hasTr = Boolean(m.translation && m.translation.text);
      const wantTr = trEnabled && (feedLang === 'translated' ? !origToggleSeqs.has(seq) : origToggleSeqs.has(seq));
      const showTr = wantTr && hasTr;
      const rawBody = showTr ? String(m.translation.text) : origBody;

      if (m.isCheckpoint === true) {
        const open = expandedCheckpoints.has(seq);
        const who = isCoord ? '协调者' : (mem?.callsign || sender);
        return `<li id="msg-${seq}" class="mb-ckpt${open ? ' is-open' : ''}" data-toggle-ckpt="${seq}">
          <span class="mb-ckpt-dot"></span>
          <span class="mb-ckpt-who">${esc(who)}</span>
          <span class="mb-ckpt-text">${esc(rawBody)}</span>
          <span class="mb-ckpt-time" title="${esc(rawTime)}">${esc(fmtFeedTime(rawTime))}</span>
        </li>`;
      }

      const src = window.SwarmHive.beeSrc(sender, mem?.status || 'waiting');
      const tileBg = window.SwarmHive.tileBgForEngine?.(mem?.engine || (isCoord ? 'antigravity' : ''), isCoord ? '#f5bd38' : (mem?.variantAccent || mem?.visual?.color)) || '';
      const callsign = isCoord ? '协调者' : (mem?.callsign || sender);
      const senderBtn = !isCoord && mem
        ? `<button type="button" class="mb-sender" data-worker="${esc(sender)}">${esc(callsign)}</button>`
        : `<span class="mb-sender">${esc(callsign)}</span>`;
      const handleHtml = `<span class="mb-handle">@${esc(sender)}</span>`;
      const rolePill = isCoord
        ? '<span class="mb-role-pill is-queen">协调者</span>'
        : mem?.leadChannel ? '<span class="mb-role-pill is-lead">工头</span>' : '';
      const engCode = !isCoord ? (engineShort[mem?.engine] || '') : '';
      const engPill = engCode ? `<span class="mb-eng-pill">${esc(engCode)}</span>` : '';
      const langCtrl = trEnabled
        ? (hasTr
          ? `<button type="button" class="msg-lang-btn" data-toggle-orig="${seq}">${showTr ? '看原文' : '看译文'}</button>`
          : (trState.error ? `<span class="bs-tag warn" title="${esc(trState.error)}">译文待重试</span>` : (trRunning ? '<span class="msg-translating">翻译中…</span>' : '')))
        : '';

      const lineCount = rawBody.split(/\r?\n/).length;
      const isLong = rawBody.length > 320 || lineCount > 6;
      const isOpen = expandedMsgs.has(seq);
      const bodyHtml = formatFeedBody(rawBody);
      const expandBtn = isLong ? `<button type="button" class="msg-more" data-toggle-msg="${seq}">${isOpen ? '收起 ▴' : `展开全文 (${lineCount} 行) ▾`}</button>` : '';

      const taskObj = (m.taskId && snap?.tasks?.[m.taskId]) || (mem?.currentTaskId && snap?.tasks?.[mem.currentTaskId]) || null;
      const ev = m.evidence || mem?.evidence || null;
      const evPillsHtml = (isErrCard) => {
        if (!ev) return '';
        return [
          ev.files ? `<span class="mb-ev">${esc(ev.files)}</span>` : '',
          ev.test ? `<span class="mb-ev ${isErrCard ? 'bad' : 'ok'}">${esc(ev.test)}</span>` : '',
          ev.path ? `<button type="button" class="mb-ev diff" data-worker="${esc(sender)}" data-inspect-tab="diff" title="${esc(ev.path)}">${esc(ev.path)}</button>` : '',
        ].join('');
      };

      const isDelivery = m.taskState === 'review' || m.taskState === 'done' || m.done === true;
      const isIssue = m.taskState === 'failed' || m.taskState === 'blocked';
      const writable = !isReadOnly && isMemberWritable(mem);

      let contentHtml = '';
      if (isDelivery) {
        const resolvedDone = m.taskState === 'done'
          || (m.taskId ? taskObj?.state === 'done' : mem?.taskState === 'done');
        const upstreamStale = Boolean(taskObj?.upstreamStale || mem?.upstreamStale);
        const dispatchStatus = taskObj?.dispatchStatus || mem?.dispatchStatus || '';
        const leaseVer = taskObj?.leaseVersion ?? mem?.leaseVersion;
        const resolvedTaskId = m.taskId || taskObj?.taskId || mem?.currentTaskId || '';
        const l1Badge = resolvedDone ? '<span class="bs-tag ok">已验收</span>' : '<span class="bs-tag warn">待验收</span>';
        const staleBadge = upstreamStale ? '<span class="bs-tag warn">上游已返工</span>' : '';
        const actionBtns = [];
        if (!isCoord && mem) {
          actionBtns.push(`<button type="button" class="ghost-btn sm" data-worker="${esc(sender)}" data-inspect-tab="diff">看变更</button>`);
        }
        if (writable && !isCoord && !resolvedDone && !upstreamStale && (mem?.taskState === 'review' || m.taskState === 'review' || m.done)) {
          actionBtns.push(`<button type="button" class="bs-primary-btn sm" data-accept="${esc(sender)}"${resolvedTaskId ? ` data-task-id="${esc(resolvedTaskId)}"` : ''}>验收</button>`);
        } else if (writable && !isCoord && dispatchStatus === 'ready_manual') {
          actionBtns.push(`<button type="button" class="bs-primary-btn sm" data-confirm-dispatch="${esc(sender)}"${resolvedTaskId ? ` data-task-id="${esc(resolvedTaskId)}"` : ''}${Number.isInteger(leaseVer) ? ` data-lease-version="${leaseVer}"` : ''}>确认派发</button>`);
        }
        contentHtml = `<div class="mb-card is-delivery ${resolvedDone ? 'is-done' : 'is-review'}">
          <div class="mb-card-body mb-msg-body${showTr ? ' is-translated' : ''}${isLong && !isOpen ? ' is-clamped' : ''}">${bodyHtml}</div>
          ${expandBtn ? `<div style="padding:0 11px 6px">${expandBtn}</div>` : ''}
          <div class="mb-card-foot">
            <div class="mb-ev-pills">${l1Badge}${staleBadge}${evPillsHtml(false)}</div>
            ${actionBtns.length ? `<div class="mb-card-actions">${actionBtns.join('')}</div>` : ''}
          </div>
        </div>`;
      } else if (isIssue) {
        const isFailed = m.taskState === 'failed';
        const stage = m.failedStage || (isFailed ? mem?.failedStage : '') || '';
        const blockedOn = !isFailed ? (m.blockedOn || mem?.blockedOn || '') : '';
        const l1Badge = isFailed ? '<span class="bs-tag bad">已失败</span>' : '<span class="bs-tag warn">已阻塞</span>';
        const stageBadge = stage ? `<span class="bs-tag bad mono">${esc(stage)}</span>` : '';
        const blockBadge = blockedOn ? `<span class="bs-tag warn">等待 @${esc(blockedOn)}</span>` : '';
        const detailBtn = !isCoord && mem ? `<button type="button" class="ghost-btn sm" data-worker="${esc(sender)}">查看详情</button>` : '';
        contentHtml = `<div class="mb-card ${isFailed ? 'is-error' : 'is-blocked'}">
          <div class="mb-card-body mb-msg-body${showTr ? ' is-translated' : ''}${isLong && !isOpen ? ' is-clamped' : ''}">${bodyHtml}</div>
          ${expandBtn ? `<div style="padding:0 11px 6px">${expandBtn}</div>` : ''}
          <div class="mb-card-foot">
            <div class="mb-ev-pills">${l1Badge}${stageBadge}${blockBadge}${evPillsHtml(isFailed)}</div>
            ${detailBtn ? `<div class="mb-card-actions">${detailBtn}</div>` : ''}
          </div>
        </div>`;
      } else {
        contentHtml = `<div class="mb-msg-body${showTr ? ' is-translated' : ''}${isLong && !isOpen ? ' is-clamped' : ''}">${bodyHtml}</div>${expandBtn}`;
      }

      return `<li id="msg-${seq}" class="mb-msg">
        <div class="mb-msg-gutter">
          <span class="bs-bee-tile sz-sm"${tileBg ? ` style="${esc(tileBg)}"` : ''} aria-hidden="true"><img alt="" width="22" height="18" src="${esc(src)}"></span>
        </div>
        <div class="mb-msg-main">
          <header class="mb-msg-head">
            ${senderBtn}
            ${handleHtml}
            ${rolePill}${engPill}${langCtrl}
            <span class="seq">#${seq}</span>
            <time class="mb-msg-time" title="${esc(rawTime)}">${esc(fmtFeedTime(rawTime))}</time>
          </header>
          ${contentHtml}
        </div>
      </li>`;
    }).join('');
  }
  function renderFeed() {
    $('older').hidden = !offset;
    if ($('feed-older-wrap')) $('feed-older-wrap').hidden = !offset;
    const trState = snap.translator || { enabled: false, running: false, pendingCount: 0, translatedCount: 0, error: null };
    const trEnabled = Boolean(trState.enabled);
    const trRunning = Boolean(trEnabled && (trState.running || (!snap.closed && trState.pendingCount > 0 && !trState.error)));
    const { list, conv, channel, fallbackConvId } = syncActiveSelection();
    const isReadOnly = isConversationReadOnly(conv, channel);
    if (isReadOnly) composerOpen = false;
    renderFeedRailAndPickers(list, conv, channel, fallbackConvId);
    renderFeedHeaderAndPins(conv, channel, isReadOnly, trState, trEnabled, trRunning);
    renderFeedStream(conv, channel, fallbackConvId, isReadOnly, trState, trEnabled, trRunning);
    renderComposerBar(conv, channel, isReadOnly);
    if ($('cnt-feed') && conv) {
      const cnt = Number.isFinite(conv.messageCount)
        ? conv.messageCount
        : (snap.messages || []).filter(m => msgSessionId(m, fallbackConvId) === conv.id).length;
      $('cnt-feed').textContent = String(cnt);
    }
  }
  function jumpSeq(seq) {
    const origin = swarmId();
    const focusTarget = target => {
      if (!target) return;
      const { list, isFallback, fallbackConvId } = syncActiveSelection();
      const targetConv = msgSessionId(target, fallbackConvId);
      if (list.some(c => c.id === targetConv)) {
        activeConvId = targetConv;
        activeChannelByConv[targetConv] = target.channel || 'main';
      }
      if (feedSearch || feedMemberFilter) {
        feedSearch = '';
        feedMemberFilter = '';
        if ($('mb-search-input')) $('mb-search-input').value = '';
      }
    };
    focusTarget((snap?.messages || []).find(m => Number(m.seq) === seq));
    chooseTab('feed');
    return run(async () => {
      while (origin === swarmId() && offset && Number(snap.messages[0]?.seq) > seq) await previousPage();
      if (origin === swarmId()) {
        focusTarget((snap?.messages || []).find(m => Number(m.seq) === seq));
        renderFeed();
        $(`msg-${seq}`)?.scrollIntoView({ block: 'center' });
      }
    });
  }
  function visualOptions() {
    return { selected: inspector.activeWorker || '', onSelectMember: name => inspector.open(name), onOpenWorker: name => inspector.open(name), onAccept: accept, onJumpSeq: jumpSeq };
  }
  function normalizeHiveFocus() {
    if (!snap || !hiveFocus || hiveFocus.mode === 'swarm') return { mode: 'swarm' };
    if (hiveFocus.mode === 'member') return getMember(hiveFocus.name) ? hiveFocus : { mode: 'swarm' };
    if (hiveFocus.mode === 'pair') return getMember(hiveFocus.a) && getMember(hiveFocus.b) ? hiveFocus : { mode: 'swarm' };
    return { mode: 'swarm' };
  }
  function hiveOptions() {
    hiveFocus = normalizeHiveFocus();
    return {
      focus: hiveFocus,
      linkMode: hiveLinkMode,
      seq: replay,
      messagesOffset: offset,
      onFocusChange: next => {
        hiveFocus = next && typeof next === 'object' ? next : { mode: 'swarm' };
        renderGraph();
      },
      onOpenWorker: name => {
        if (name && name !== 'coordinator') inspector.open(name);
      },
      onAccept: accept,
      onJumpSeq: jumpSeq,
    };
  }
  function renderGraph() {
    $('hive-links-all').setAttribute('aria-pressed', String(hiveLinkMode === 'all'));
    $('hive-links-peer').setAttribute('aria-pressed', String(hiveLinkMode === 'peer'));
    if ($('hive-links-issues')) $('hive-links-issues').setAttribute('aria-pressed', String(hiveLinkMode === 'issues'));
    const counts = window.SwarmHive.edgeCounts?.(snap, { seq: replay }) || { peerCount: 0, issueCount: 0 };
    if ($('cnt-hive-peer')) $('cnt-hive-peer').textContent = String(counts.peerCount);
    if ($('cnt-hive-issues')) $('cnt-hive-issues').textContent = String(counts.issueCount);
    $('replay').max = snap.head || 0;
    $('replay').value = replay ?? snap.head ?? 0;
    $('position').value = preparingReplay ? '正在补齐历史…' : replay === null ? '实时' : `#${replay}`;
    $('resume-live').hidden = replay === null && !preparingReplay;
    window.SwarmHive.map(snap, $('hive-view'), hiveOptions());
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
    const globalTab = tab === 'divisions' && Boolean(snap);
    $('nav-raw').hidden = !rawAllowed();
    if (tab === 'raw' && !rawAllowed()) tab = 'overview';
    $('loading').hidden = Boolean(snap || initialError);
    $('empty').hidden = active || globalTab || !$('loading').hidden;
    $('empty-title').textContent = initialError ? '面板加载失败' : '暂无 Swarm';
    $('empty-note').textContent = initialError || '当前会话还没有协作记录。';
    $('title').textContent = snap?.title || (active ? 'Swarm 协作面板' : '协作面板');
    $('closed').hidden = !snap?.closed;
    $('add').disabled = !active || snap.closed;
    $('export').disabled = !active;
    if (!active || snap.closed || tab !== 'feed') $('composer').hidden = true;
    if ($('cnt-feed')) {
      const sel = active ? syncActiveSelection() : null;
      const nFeed = active
        ? (sel?.conv && Number.isFinite(sel.conv.messageCount) ? sel.conv.messageCount : (snap.totalMessages ?? snap.messages?.length ?? 0))
        : 0;
      $('cnt-feed').hidden = !active;
      $('cnt-feed').textContent = active ? String(nFeed) : '';
    }
    if ($('cnt-members')) {
      const nMem = active ? (snap.members?.length ?? 0) : 0;
      $('cnt-members').hidden = !active;
      $('cnt-members').textContent = active ? String(nMem) : '';
    }
    for (const btn of $('tabs').querySelectorAll('[data-tab]')) {
      const selected = btn.dataset.tab === tab;
      btn.setAttribute('aria-selected', String(selected));
      btn.tabIndex = selected ? 0 : -1;
      $(`tab-${btn.dataset.tab}`).hidden = !selected || !(active || globalTab);
    }
    if (tab === 'divisions') divisions.open();
    if (!active) return;
    window.SwarmHive.setMemberMeta?.(snap.members);
    if (tab === 'overview') window.SwarmHive.update(snap, $('overview-view'), { ...visualOptions(), view: 'overview' });
    if (tab === 'feed') renderFeed();
    if (tab === 'members') renderMembers();
    if (tab === 'graph') renderGraph();
    if (tab === 'raw') void renderRaw();
  }
  function chooseTab(next) {
    tab = next === 'agents' ? 'divisions' : next;
    render();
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
      if (next.delta && (next.activeSwarmId || '') !== swarmId()) next = await request(query('/api/swarm', base));
      const same = (next.activeSwarmId || '') === swarmId();
      if (!same) {
        inspector.close({ restoreFocus: false });
        $('add-dialog').close();
        $('composer').reset();
        if ($('compose-text')) $('compose-text').style.height = '';
        $('raw-content').replaceChildren();
        expandedMsgs.clear();
        expandedCheckpoints.clear();
        origToggleSeqs.clear();
        activeConvId = '';
        activeChannelByConv = Object.create(null);
        convMenuOpen = false;
        feedSearch = '';
        feedMemberFilter = '';
        composerOpen = false;
        if ($('mb-search-input')) $('mb-search-input').value = '';
        ++replayTicket;
        preparingReplay = false;
        replay = null;
        hiveFocus = { mode: 'swarm' };
      }
      if (next.delta && same) next.messages = merge(snap.messages, next.messages || []);
      else {
        const nextOffset = next.messagesOffset || 0;
        const overlapping = same && nextOffset > offset && next.rosterKey === snap?.rosterKey &&
          snap?.messages.some(m => m.seq === next.messages[0]?.seq);
        if (overlapping) next.messages = merge(snap.messages.filter(m => m.seq < next.messages[0].seq), next.messages);
        else { offset = nextOffset; if (offset) replay = null; }
      }
      if (next.translator?.enabled && Array.isArray(next.translations) && next.translations.length && Array.isArray(next.messages)) {
        const trMap = new Map(next.translations.map(t => [Number(t.seq), t]));
        next.messages = next.messages.map(m => {
          const tr = trMap.get(Number(m.seq));
          return tr ? { ...m, translation: { text: tr.text, mood: tr.mood, to: tr.to, translatedAt: tr.translatedAt } } : m;
        });
      }
      snap = next;
      providers = snap.providers || [];
      agents.update(providers);
      divisions.update(snap.divisions, providers);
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
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    polling = sync(full).catch(err => {
      $('live').textContent = '连接中断';
      $('live').dataset.state = 'offline';
      if (!snap) { initialError = err.message; render(); }
      else if (full) toast(err.message);
    }).finally(() => {
      polling = null;
      if (!document.hidden) schedulePoll();
    });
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
      if (tab === 'graph') renderGraph();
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
  if ($('mb-search-input')) {
    $('mb-search-input').addEventListener('input', ev => {
      feedSearch = ev.target.value;
      if ($('mb-search-clr')) $('mb-search-clr').hidden = !feedSearch;
      if (swarmId() && tab === 'feed') {
        const { conv, channel, fallbackConvId } = syncActiveSelection();
        const trState = snap.translator || { enabled: false, running: false, pendingCount: 0, translatedCount: 0, error: null };
        const trEnabled = Boolean(trState.enabled);
        const trRunning = Boolean(trEnabled && (trState.running || (!snap.closed && trState.pendingCount > 0 && !trState.error)));
        renderFeedStream(conv, channel, fallbackConvId, isConversationReadOnly(conv, channel), trState, trEnabled, trRunning);
      }
    });
  }
  if ($('mb-search-clr')) {
    $('mb-search-clr').onclick = () => {
      feedSearch = '';
      if ($('mb-search-input')) $('mb-search-input').value = '';
      if (swarmId()) renderFeed();
    };
  }
  if ($('mb-compose-toggle')) {
    $('mb-compose-toggle').onclick = () => {
      if (!swarmId()) return;
      const { conv, channel } = syncActiveSelection();
      if (isConversationReadOnly(conv, channel)) return;
      composerOpen = !composerOpen;
      renderComposerBar(conv, channel, false);
      if (composerOpen) {
        resizeComposer();
        $('compose-text')?.focus();
      }
    };
  }
  if ($('mb-compose-close')) {
    $('mb-compose-close').onclick = () => {
      composerOpen = false;
      if (swarmId()) {
        const { conv, channel } = syncActiveSelection();
        renderComposerBar(conv, channel, isConversationReadOnly(conv, channel));
      }
    };
  }
  document.addEventListener('click', ev => {
    if (convMenuOpen && ev.target?.isConnected && !ev.target.closest('#mb-conv-picker')) {
      convMenuOpen = false;
      if (swarmId() && tab === 'feed') renderFeed();
    }
  });
  $('board').addEventListener('click', ev => {
    if (ev.target.closest('#mb-conv-trigger')) {
      ev.stopPropagation();
      convMenuOpen = !convMenuOpen;
      if (swarmId()) renderFeed();
      return;
    }
    const pickConv = ev.target.closest('[data-pick-conv]');
    if (pickConv) {
      ev.stopPropagation();
      activeConvId = pickConv.dataset.pickConv;
      convMenuOpen = false;
      feedMemberFilter = '';
      feedSearch = '';
      composerOpen = false;
      if ($('mb-search-input')) $('mb-search-input').value = '';
      if (swarmId()) renderFeed();
      return;
    }
    const pickCh = ev.target.closest('[data-pick-ch]');
    if (pickCh) {
      if (activeConvId) activeChannelByConv[activeConvId] = pickCh.dataset.pickCh;
      feedMemberFilter = '';
      composerOpen = false;
      if (swarmId()) renderFeed();
      return;
    }
    const ckpt = ev.target.closest('[data-toggle-ckpt]');
    if (ckpt) {
      const s = Number(ckpt.dataset.toggleCkpt);
      if (expandedCheckpoints.has(s)) expandedCheckpoints.delete(s); else expandedCheckpoints.add(s);
      if (swarmId()) renderFeed();
      return;
    }
    const pinBtn = ev.target.closest('[data-toggle-pin]');
    if (pinBtn) {
      const k = pinBtn.dataset.togglePin;
      if (expandedMsgs.has(k)) expandedMsgs.delete(k); else expandedMsgs.add(k);
      if (swarmId()) renderFeed();
      return;
    }
    const filterMem = ev.target.closest('[data-filter-member]');
    if (filterMem) {
      const name = filterMem.dataset.filterMember;
      feedMemberFilter = feedMemberFilter === name ? '' : name;
      if (swarmId()) renderFeed();
      return;
    }
    if (ev.target.id === 'mb-clear-filters') {
      feedMemberFilter = '';
      feedSearch = '';
      if ($('mb-search-input')) $('mb-search-input').value = '';
      if (swarmId()) renderFeed();
      return;
    }
    const insertAt = ev.target.closest('[data-insert-at]');
    if (insertAt) {
      const ta = $('compose-text');
      if (ta) {
        const tag = `@${insertAt.dataset.insertAt} `;
        ta.value = ta.value ? `${ta.value.trimEnd()} ${tag}` : tag;
        resizeComposer();
        ta.focus();
      }
      return;
    }
    const btn = ev.target.closest('[data-worker], [data-accept], [data-confirm-dispatch], [data-jump], [data-toggle-msg], [data-feed-lang], [data-toggle-orig]');
    if (!btn) return;
    if (btn.dataset.feedLang) {
      feedLang = btn.dataset.feedLang === 'original' ? 'original' : 'translated';
      origToggleSeqs.clear();
      renderFeed();
      return;
    }
    if (btn.dataset.toggleOrig) {
      const s = Number(btn.dataset.toggleOrig);
      if (origToggleSeqs.has(s)) origToggleSeqs.delete(s); else origToggleSeqs.add(s);
      renderFeed();
      return;
    }
    if (btn.dataset.toggleMsg) {
      const s = Number(btn.dataset.toggleMsg);
      if (expandedMsgs.has(s)) expandedMsgs.delete(s); else expandedMsgs.add(s);
      renderFeed();
      return;
    }
    if (btn.dataset.jump) { jumpSeq(Number(btn.dataset.jump)); return; }
    if (btn.dataset.confirmDispatch) {
      confirmDispatch(btn.dataset.confirmDispatch, { taskId: btn.dataset.taskId, leaseVersion: btn.dataset.leaseVersion });
      return;
    }
    if (btn.dataset.accept) {
      accept(btn.dataset.accept, { taskId: btn.dataset.taskId });
      return;
    }
    if (btn.dataset.worker) inspector.open(btn.dataset.worker, btn.dataset.inspectTab || 'stream');
  });
  $('board').addEventListener('dblclick', ev => {
    const filterMem = ev.target.closest('[data-filter-member]');
    if (filterMem && filterMem.dataset.filterMember && filterMem.dataset.filterMember !== 'coordinator') {
      inspector.open(filterMem.dataset.filterMember);
    }
  });
  if ($('feed-listener-toggle')) {
    $('feed-listener-toggle').onclick = () => {
      if (translatorBusy) return;
      const currentlyEnabled = Boolean(snap?.translator?.enabled);
      run(async () => {
        if (!currentlyEnabled) {
          const ok = await ask(
            '开启监听蜂？',
            '开启后将自动翻译消息板内容，可随时关闭或单条切换原文。',
            '启动',
          );
          if (!ok) return;
        }
        translatorBusy = true;
        renderFeed();
        try {
          await request('/api/translator', 'POST', scoped({ enabled: !currentlyEnabled }));
          if (!currentlyEnabled) {
            feedLang = 'translated';
            origToggleSeqs.clear();
            toast('已开启监听蜂');
          } else {
            origToggleSeqs.clear();
            toast('已关闭监听蜂');
          }
          bumpFastPoll();
          await poll(true);
        } finally {
          translatorBusy = false;
          if (swarmId()) renderFeed();
        }
      });
    };
  }
  $('hive-links-all').onclick = () => { hiveLinkMode = 'all'; renderGraph(); };
  $('hive-links-peer').onclick = () => { hiveLinkMode = 'peer'; renderGraph(); };
  if ($('hive-links-issues')) $('hive-links-issues').onclick = () => { hiveLinkMode = 'issues'; renderGraph(); };
  $('hive-view')?.addEventListener('dblclick', ev => {
    const bee = ev.target?.closest?.('.hv-bee');
    const name = bee?.dataset?.n;
    if (!name || name === 'coordinator') return;
    hiveFocus = { mode: 'member', name };
    renderGraph();
    inspector.open(name);
  });
  function scrubToSeq(seq) {
    return run(async () => {
      const target = Math.max(0, Math.min(Number(snap?.head) || 0, Number(seq) || 0));
      const ticket = ++replayTicket, id = swarmId();
      preparingReplay = true;
      $('position').value = '正在补齐历史…';
      $('resume-live').hidden = false;
      try {
        while (offset && ticket === replayTicket && id === swarmId()) await previousPage();
        if (ticket === replayTicket && id === swarmId()) replay = target;
      } finally {
        if (ticket === replayTicket) { preparingReplay = false; if (tab === 'graph' && swarmId()) renderGraph(); }
      }
    });
  }
  $('replay').oninput = () => scrubToSeq(Number($('replay').value));
  $('resume-live').onclick = () => { ++replayTicket; preparingReplay = false; replay = null; renderGraph(); };
  $('refresh').onclick = () => { bumpFastPoll(); void poll(true); };
  $('composer').onsubmit = ev => {
    ev.preventDefault();
    const input = $('compose-text'), btn = $('composer').querySelector('button[type="submit"]'), text = input.value.trim();
    const { conv, channel } = syncActiveSelection();
    if (!text || btn.disabled || isConversationReadOnly(conv, channel)) return;
    const chId = channel?.id || 'main';
    const postBody = chId && chId !== 'main' ? { text, channel: chId } : { text };
    btn.disabled = true;
    run(async () => {
      try {
        await request('/api/post', 'POST', scoped(postBody));
        if (input.value.trim() === text) {
          input.value = '';
          input.style.height = '';
        }
        toast(chId !== 'main' ? `已发送至 #${channelLabel(channel)}` : '消息已发送');
        bumpFastPoll();
        await poll();
      } finally { btn.disabled = false; }
    });
  };
  $('compose-text').addEventListener('input', resizeComposer);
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
    $('add-note').textContent = choices.length ? '' : '暂无可用蜂种，请先检查 CLI 安装或授权状态。';
  }
  function resetEngineOptions() {
    const options = providers.filter(p => p.enabled !== false && (p.native || p.available));
    fields.engine.replaceChildren(...options.map(p => new Option(engineLabel(p.id), p.id)));
    return options;
  }
  function syncAddDepartmentLock({ refreshSlots = true } = {}) {
    const submit = form.querySelector('[type="submit"]');
    const note = $('add-note');
    const slotSelect = $('add-slot');
    const deptVal = fields.department.value;
    const list = snap?.divisions || [];
    const d = list.find(item => item.id === deptVal);
    const slots = d?.slots || [];
    const visible = slots.length > 0;
    if (refreshSlots) {
      const previous = slotSelect.dataset.department === deptVal ? slotSelect.value : '';
      slotSelect.replaceChildren(new Option('自动按任务内容匹配', ''), ...slots.map(slot =>
        new Option(`${slot.label || slot.id}${slot.isDefault ? ' · 默认' : ''}`, slot.id)));
      slotSelect.value = slots.some(slot => slot.id === previous) ? previous : '';
      slotSelect.dataset.department = deptVal;
      $('add-slot-wrap').hidden = !visible;
      slotSelect.disabled = !visible;
    }
    const unlockedPrev = !fields.engine.disabled ? fields.engine.value : '';
    const engineOptions = resetEngineOptions();
    if (unlockedPrev && engineOptions.some(p => p.id === unlockedPrev)) fields.engine.value = unlockedPrev;
    fields.engine.disabled = false;
    fields.variant.disabled = false;
    if (!deptVal && list.some(item => item.slots?.length || item.effectiveMode !== 'queen')) {
      fields.engine.disabled = true;
      fields.variant.replaceChildren(new Option('请先选择部门', ''));
      fields.variant.disabled = true;
      submit.disabled = true;
      note.textContent = '🔒 已配置部门分工，请先选择部门。';
      return;
    }
    const selected = slots.find(slot => slot.id === slotSelect.value);
    const resolved = visible ? selected : d?.resolved;
    const mode = visible ? (selected?.ready === false ? 'unavailable' : 'assigned') : d?.effectiveMode;
    if (visible || mode === 'assigned' || mode === 'unavailable') {
      const engineId = resolved?.engine || '';
      if (!engineId && visible) {
        fields.engine.replaceChildren(new Option('按蜂位自动选择', ''));
      } else if (engineId && !engineOptions.some(p => p.id === engineId)) {
        fields.engine.replaceChildren(new Option(engineLabel(engineId), engineId));
      } else {
        fields.engine.value = engineId;
      }
      const modelLabel = resolved?.modelLabel || resolved?.variantLabel || resolved?.model || resolved?.variant;
      fields.variant.replaceChildren(new Option(
        modelLabel || (visible ? '按蜂位自动选择' : '默认'),
        resolved?.variant || ''));
      fields.engine.disabled = true;
      fields.variant.disabled = true;
      submit.disabled = mode === 'unavailable' || (visible && !selected && slots.every(slot => slot.ready === false));
      note.textContent = submit.disabled ? '⚠ 所选蜂位或部门当前不可用，请到「分工」调整。' :
        visible && !selected ? '将按任务说明匹配蜂位，未命中时使用部门默认蜂位。' :
        `🔒 使用「分工」指定的 ${engineLabel(resolved?.engine)} · ${fields.variant.options[0].text}。`;
      return;
    }
    if (fields.engine.selectedIndex === -1 && fields.engine.options.length) fields.engine.selectedIndex = 0;
    variants();
  }
  fields.engine.onchange = variants;
  fields.department.onchange = () => syncAddDepartmentLock();
  $('add-slot').onchange = () => syncAddDepartmentLock({ refreshSlots: false });
  $('add').onclick = () => {
    form.reset();
    resetEngineOptions();
    syncAddDepartmentLock();
    $('add-dialog').showModal();
  };
  $('add-cancel').onclick = () => $('add-dialog').close();
  form.onsubmit = ev => {
    ev.preventDefault();
    const submit = form.querySelector('[type="submit"]');
    if (submit.disabled) return;
    const payload = Object.fromEntries(new FormData(form));
    if (!payload.role_slot) delete payload.role_slot;
    submit.disabled = true;
    run(async () => {
      try {
        await request('/api/worker/add', 'POST', scoped(payload));
        $('add-dialog').close(); toast(`已添加 @${payload.name}`);
        bumpFastPoll();
        await poll(true);
      } catch (err) {
        if ($('add-dialog').open) $('add-note').textContent = `⚠ ${err.message}`;
        else throw err;
      } finally {
        submit.disabled = false;
        if ($('add-dialog').open) {
          const prevErr = $('add-note').textContent;
          syncAddDepartmentLock({ refreshSlots: false });
          if (prevErr.startsWith('⚠ ') && !submit.disabled) $('add-note').textContent = prevErr;
        }
      }
    });
  };
  void poll();
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
    } else {
      bumpFastPoll();
      void poll();
    }
  });
})();
