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
  let lastHostTheme = null;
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
    if (userPinnedTheme && lastHostTheme && localTheme === themes.length - 1) {
      userPinnedTheme = false;
      showTheme(lastHostTheme.palette, lastHostTheme.themeType, '跟随宿主', lastHostTheme.cssVariables);
      try { localStorage.setItem(themeKey, 'host'); } catch {}
      return;
    }
    localTheme = userPinnedTheme ? (localTheme + 1) % themes.length : 0;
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
    const palette = themeType === 'dark' && /warm/i.test(String(theme || '')) ? 'warm' : 'host';
    lastHostTheme = { palette, themeType, cssVariables };
    if (userPinnedTheme) {
      // sidecar_sdk/preload.js applies host vars on every theme-change; strip them when user pinned a local theme.
      clearHostInlineVars();
      clearPreloadBodyStyles();
      return;
    }
    showTheme(palette, themeType, '跟随宿主', cssVariables);
  });
  const reqTab = params.get('tab');
  const normalizedTab = reqTab === 'hive' ? 'graph' : reqTab;
  const initTab = ['overview', 'feed', 'members', 'graph', 'divisions'].includes(normalizedTab) ? normalizedTab : 'overview';
  let snap = null, tab = initTab, hiveLinkMode = 'all', feedFilter = 'all', feedLang = 'translated', replay = null;
  let providers = [], offset = 0, polling = null, paging = null, rawVersion = 0;
  let pollTimer = null, fastUntil = Date.now() + 12000;
  let initialError = '', preparingReplay = false, replayTicket = 0, translatorBusy = false;
  let hiveFocus = { mode: 'swarm' }, pinCacheKey = '';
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
    openWorker: name => inspector.open(name),
    chooseTab: next => chooseTab(next),
    jumpSeq: seq => jumpSeq(seq),
    copy: text => run(async () => { await navigator.clipboard.writeText(text); toast('已复制'); }),
    forcePoll: () => { bumpFastPoll(); return poll(true); },
  };
  const agents = window.BetterSwarmAgents.createAgents(host);
  const divisions = window.BetterSwarmAgents.createDivisions(host);
  const inspector = window.BetterSwarmInspector.createInspector(host);
  const acceptPending = new Set();
  function bumpFastPoll() {
    fastUntil = Math.max(fastUntil, Date.now() + 12000);
  }
  function nextPollDelay() {
    const trBusy = Boolean(snap?.translator?.enabled && (snap.translator.running || (!snap.closed && !snap.translator.error && snap.translator.pendingCount > 0)));
    if (!swarmId() || snap?.closed) return trBusy ? 1200 : 8000;
    if (snap?.members?.some(m => m.status === 'working') || trBusy || Date.now() < fastUntil) return 1200;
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
  function accept(name) {
    const member = getMember(name);
    if (!member || snap.closed || member.killed || !['review', 'blocked'].includes(member.taskState) || acceptPending.has(name)) return;
    acceptPending.add(name);
    return run(async () => {
      try {
        await request('/api/worker/action', 'POST', scoped({ action: 'task', name, task_state: 'done' }));
        toast(`已验收 @${name}`);
        bumpFastPoll();
        await poll(true);
      } finally { acceptPending.delete(name); }
    });
  }
  const taskLabels = { queued: '排队中', active: '进行中', review: '待审查', done: '已完成', blocked: '已阻塞', failed: '已失败', cancelled: '已取消' };
  const procLabels = { working: '工作中', waiting: '等待中', parked: '已休眠', idle: '空闲', error: '运行异常', killed: '已终止' };
  const capLabels = { readonly: '只读', workspace: '工作区读写', full: '完全放行' };
  const taskTagCls = { done: 'ok', active: 'info', review: 'warn', blocked: 'warn', failed: 'bad', queued: 'muted', cancelled: 'muted' };
  const protoMeta = {
    done: ['已完成', 'ok'],
    review: ['待审查', 'warn'],
    checkpoint: ['阶段进展', 'info'],
    blocked: ['已阻塞', 'warn'],
    failed: ['运行异常', 'bad'],
  };
  const expandedMsgs = new Set();
  const origToggleSeqs = new Set();
  const feedClk = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  function fmtFeedTime(raw) {
    const d = raw ? new Date(raw) : null;
    return d && !Number.isNaN(d.getTime()) ? feedClk.format(d) : String(raw || '');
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
    safe = safe.replace(/\[(done|review|checkpoint|blocked|failed)\]/gi, (_, k) => {
      const meta = protoMeta[k.toLowerCase()];
      return meta ? `<span class="bs-tag ${meta[1]}">${meta[0]}</span>` : _;
    });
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
      const metaParts = isCoord
        ? ['协调者', engineLabel(m.engine)]
        : [engineLabel(m.engine), m.variant, capLabels[m.capability]].filter(Boolean);
      const metaHtml = metaParts.length
        ? metaParts.map(p => `<span class="member-seg">${esc(p)}</span>`).join('<span class="member-sep" aria-hidden="true">·</span>')
        : `<span class="member-seg">${esc(m.role)}</span>`;
      const note = m.errorSummary || m.taskNote || '';
      const canAccept = !snap.closed && !m.killed && !isCoord && ['review', 'blocked'].includes(m.taskState);
      return `<article class="member-card"${!isCoord ? ` data-worker="${esc(m.name)}"` : ''}>
        <span class="bs-bee-tile sz-md"${tileBg ? ` style="${esc(tileBg)}"` : ''} aria-hidden="true"><img alt="" width="33" height="27" src="${esc(src)}"></span>
        <div class="member-main">
          <div class="member-top">${memberLink(m.name)}<span class="bs-tag ${cls}">${esc(statusText)}</span></div>
          <div class="member-sub">${deptPill}${slotPill}${metaHtml}</div>
          ${note ? `<div class="member-note" title="${esc(note)}">${esc(note)}</div>` : ''}
        </div>
        ${canAccept ? `<button type="button" class="ov-accept-btn" data-accept="${esc(m.name)}">验收</button>` : ''}
        ${!isCoord ? '<span class="member-chevron" aria-hidden="true">›</span>' : ''}
      </article>`;
    }).join('') || '<p class="bs-muted">暂无成员。</p>';
  }
  function msgTagKind(m) {
    const sig = m.taskState || (m.done ? 'review' : '');
    if (sig === 'failed' || sig === 'blocked') return 'issues';
    if (sig === 'done' || sig === 'review' || sig === 'checkpoint') return 'milestones';
    const txt = String(m.text || '');
    if (/\[(blocked|failed)\]/i.test(txt)) return 'issues';
    if (/\[(done|review|checkpoint)\]/i.test(txt)) return 'milestones';
    const updates = m.taskUpdates && typeof m.taskUpdates === 'object' ? Object.values(m.taskUpdates) : [];
    for (const u of updates) {
      const st = typeof u === 'string' ? u : u?.state;
      if (st === 'blocked' || st === 'failed') return 'issues';
      if (st === 'done' || st === 'review') return 'milestones';
    }
    return '';
  }
  function matchesFeedFilter(m, filter) {
    return filter === 'all' || msgTagKind(m) === filter;
  }
  function renderFeed() {
    $('older').hidden = !offset;
    if ($('feed-older-wrap')) $('feed-older-wrap').hidden = !offset;
    const allMsgs = snap.messages || [];
    const trState = snap.translator || { enabled: false, running: false, pendingCount: 0, translatedCount: 0, error: null };
    const trEnabled = Boolean(trState.enabled);
    const trRunning = Boolean(trEnabled && (trState.running || (!snap.closed && trState.pendingCount > 0 && !trState.error)));
    const filterBar = $('feed-filter-bar');
    const filterSegs = $('feed-filter-segs');
    if (filterBar) {
      filterBar.hidden = !swarmId();
      if (filterSegs) filterSegs.hidden = !allMsgs.length;
      if (allMsgs.length) {
        let mCount = 0, iCount = 0;
        for (const m of allMsgs) {
          const kind = msgTagKind(m);
          if (kind === 'milestones') mCount++;
          else if (kind === 'issues') iCount++;
        }
        if ($('cnt-feed-all')) $('cnt-feed-all').textContent = String(allMsgs.length);
        if ($('cnt-feed-milestones')) $('cnt-feed-milestones').textContent = String(mCount);
        if ($('cnt-feed-issues')) $('cnt-feed-issues').textContent = String(iCount);
        for (const btn of filterBar.querySelectorAll('[data-feed-filter]')) {
          btn.setAttribute('aria-pressed', String(btn.dataset.feedFilter === feedFilter));
        }
      }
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
            ? '🎧 启动监听蜂'
            : trState.error
              ? '🎧 监听蜂异常'
              : trRunning
                ? '🎧 正在翻译…'
                : '🎧 监听蜂已开启';
        }
        pill.title = !trEnabled
          ? '点击启用内置 Antigravity flash 模型同声传译（默认原版 0 消耗）'
          : (trState.error ? String(trState.error) : '已开启自动翻译 · 再次点击关闭并恢复原版消息板');
      }
    }
    const visible = feedFilter === 'all' ? allMsgs : allMsgs.filter(m => matchesFeedFilter(m, feedFilter));
    $('messages').innerHTML = visible.map(m => {
      const seq = Number(m.seq);
      const sender = m.agent || m.sender || 'coordinator';
      const isCoord = sender === 'coordinator';
      const mem = getMember(sender);
      const src = window.SwarmHive.beeSrc(sender, mem?.status || 'waiting');
      const tileBg = window.SwarmHive.tileBgForEngine?.(mem?.engine || (isCoord ? 'antigravity' : ''), isCoord ? '#f5bd38' : (mem?.variantAccent || mem?.visual?.color)) || '';
      const rawTime = m.time || m.timestamp || '';
      const chTag = m.channel && m.channel !== 'main' ? `<span class="bs-tag">${esc(m.channel)}</span>` : '';
      const origBody = String(m.text || (m.control ? '系统事件' : ''));
      const hasTr = Boolean(m.translation && m.translation.text);
      const wantTr = trEnabled && (feedLang === 'translated' ? !origToggleSeqs.has(seq) : origToggleSeqs.has(seq));
      const showTr = wantTr && hasTr;
      const rawBody = showTr ? String(m.translation.text) : origBody;
      const langCtrl = trEnabled
        ? (hasTr
          ? `<button type="button" class="msg-lang-btn" data-toggle-orig="${seq}">${showTr ? '看原文' : (feedLang === 'translated' ? '返回译文' : '看译文')}</button>`
          : (!m.control ? (trState.error ? `<span class="bs-tag warn" title="${esc(trState.error)}">译文待重试</span>` : (trRunning ? '<span class="msg-translating">翻译中…</span>' : '')) : ''))
        : '';
      const lineCount = rawBody.split(/\r?\n/).length;
      const isLong = rawBody.length > 320 || lineCount > 6;
      const isOpen = expandedMsgs.has(seq);
      return `<li id="msg-${seq}" class="msg-row${isCoord ? ' is-coord' : ''}">
        <div class="msg-gutter">
          <span class="bs-bee-tile sz-sm"${tileBg ? ` style="${esc(tileBg)}"` : ''} aria-hidden="true"><img alt="" width="22" height="18" src="${esc(src)}"></span>
        </div>
        <div class="msg-main">
          <header class="msg-head">
            ${memberLink(sender)}
            <span class="seq">#${seq}</span>
            ${chTag}
            ${langCtrl}
            <time title="${esc(rawTime)}">${esc(fmtFeedTime(rawTime))}</time>
          </header>
          <div class="msg-body${showTr ? ' is-translated' : ''}${isLong && !isOpen ? ' is-clamped' : ''}">${formatFeedBody(rawBody)}</div>
          ${isLong ? `<button type="button" class="msg-more" data-toggle-msg="${seq}">${isOpen ? '收起 ▴' : `展开全文 (${lineCount} 行) ▾`}</button>` : ''}
        </div>
      </li>`;
    }).join('') || (allMsgs.length
      ? '<li class="empty">当前筛选条件下暂无消息。<button type="button" class="link-btn" data-feed-reset="1">显示全部消息</button></li>'
      : '<li class="empty">还没有消息。</li>');
  }
  function jumpSeq(seq) {
    const origin = swarmId();
    const curTarget = (snap?.messages || []).find(m => Number(m.seq) === seq);
    if (feedFilter !== 'all' && curTarget && !matchesFeedFilter(curTarget, feedFilter)) {
      feedFilter = 'all';
    }
    chooseTab('feed');
    return run(async () => {
      while (origin === swarmId() && offset && Number(snap.messages[0]?.seq) > seq) await previousPage();
      if (origin === swarmId()) {
        const afterTarget = (snap?.messages || []).find(m => Number(m.seq) === seq);
        if (feedFilter !== 'all' && (!afterTarget || !matchesFeedFilter(afterTarget, feedFilter))) {
          feedFilter = 'all';
          renderFeed();
        }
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
  function renderReplayPins() {
    const pinsEl = $('replay-pins');
    if (!pinsEl || !snap) return;
    const trackW = pinsEl.clientWidth || 220;
    const key = `${swarmId()}|${snap.head || 0}|${snap.messages?.length || 0}|${snap.taskEvents?.length || 0}|${offset}|${trackW}`;
    if (key === pinCacheKey) return;
    pinCacheKey = key;
    const lm = window.SwarmHive.landmarks?.(snap, { messagesOffset: offset, trackWidth: trackW });
    if (!lm || !lm.head) {
      pinsEl.replaceChildren();
      return;
    }
    const parts = [];
    if (lm.unpagedPct > 0) {
      parts.push(`<span class="tl-unpaged" style="width:${lm.unpagedPct.toFixed(2)}%" title="早期历史消息（前 ${lm.messagesOffset} 条）尚未载入；拖动滑块或点击刻度将自动补齐"></span>`);
    }
    for (const p of lm.pins) {
      parts.push(`<button type="button" class="tl-pin kind-${esc(p.kind)}" data-pin-seq="${p.seq}" style="left:${p.pct.toFixed(2)}%" title="${esc(p.title)}" aria-label="${esc(p.title)}"></button>`);
    }
    pinsEl.innerHTML = parts.join('');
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
    renderReplayPins();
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
    $('composer').hidden = !active || snap.closed || snap.member !== 'coordinator' || tab !== 'feed';
    if ($('cnt-feed')) {
      const nFeed = active ? (snap.totalMessages ?? snap.messages?.length ?? 0) : 0;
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
        $('raw-content').replaceChildren();
        expandedMsgs.clear();
        origToggleSeqs.clear();
        feedFilter = 'all';
        ++replayTicket;
        preparingReplay = false;
        replay = null;
        hiveFocus = { mode: 'swarm' };
        pinCacheKey = '';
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
  $('board').addEventListener('click', ev => {
    const btn = ev.target.closest('[data-worker], [data-accept], [data-jump], [data-toggle-msg], [data-feed-filter], [data-feed-reset], [data-feed-lang], [data-toggle-orig]');
    if (!btn) return;
    if (btn.dataset.feedFilter) {
      feedFilter = btn.dataset.feedFilter;
      renderFeed();
      return;
    }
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
    if (btn.dataset.feedReset) {
      feedFilter = 'all';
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
    if (btn.dataset.worker) inspector.open(btn.dataset.worker);
    if (btn.dataset.accept) accept(btn.dataset.accept);
  });
  if ($('feed-listener-toggle')) {
    $('feed-listener-toggle').onclick = () => {
      if (translatorBusy) return;
      const currentlyEnabled = Boolean(snap?.translator?.enabled);
      run(async () => {
        if (!currentlyEnabled) {
          const ok = await ask(
            '开启监听蜂同声传译？',
            'Better Swarm 将记住此偏好：下次及当前蜂群有新对话时，自动在后台静默调用 Antigravity 内置 flash 模型翻译成人话并直接显示（消耗少量额度）。可随时在右上角一键关闭，或单条切换原文。',
            '启动监听蜂',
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
            toast('已开启监听蜂：后续将自动用内置 flash 模型显示译文');
          } else {
            origToggleSeqs.clear();
            toast('已关闭监听蜂（恢复原版消息板，0 额外消耗）');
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
  $('replay-pins').onclick = ev => {
    const btn = ev.target.closest('[data-pin-seq]');
    if (btn) void scrubToSeq(Number(btn.dataset.pinSeq));
  };
  $('resume-live').onclick = () => { ++replayTicket; preparingReplay = false; replay = null; renderGraph(); };
  window.addEventListener('resize', () => { if (tab === 'graph' && snap) renderReplayPins(); });
  $('refresh').onclick = () => { bumpFastPoll(); void poll(true); };
  $('composer').onsubmit = ev => {
    ev.preventDefault();
    const input = $('compose-text'), btn = $('composer').querySelector('button'), text = input.value.trim();
    if (!text || btn.disabled) return;
    btn.disabled = true;
    run(async () => {
      try {
        await request('/api/post', 'POST', scoped({ text }));
        if (input.value.trim() === text) input.value = '';
        toast('消息已发送');
        bumpFastPoll();
        await poll();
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
