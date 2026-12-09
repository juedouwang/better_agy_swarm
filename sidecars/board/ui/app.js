/* SPDX-License-Identifier: MIT — Better Swarm Aux Pane Board Controller. */
(() => {
  'use strict';
  const doc = document, root = doc.documentElement, $ = id => doc.getElementById(id);
  const on = (el, ev, fn, opt) => el.addEventListener(ev, fn, opt);
  const esc = v => String(v ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const sprite = o => window.BetterSwarmCreatures?.render ? window.BetterSwarmCreatures.render(o) : '';
  const engineLabel = e => ({ codex: 'Codex', claude: 'Claude', antigravity: 'Antigravity', dsh: 'DeepSeek Harness', opencode: 'OpenCode', pi: 'Pi' })[e] || e || 'Worker';
  const statusLabels = { working: 'Working', waiting: 'Waiting', error: 'Error', killed: 'Killed' };
  const status = v => `<span class="worker-status ${Object.hasOwn(statusLabels, v) ? v : ''}"><i class="status-dot"></i>${esc(statusLabels[v] || v || 'Unknown')}</span>`;
  const short = (v, n = 72) => { const t = String(v || '').replace(/^\s*\[done\]\s*/i, '').replace(/\s+/g, ' ').trim(); return t.length <= n ? t : `${t.slice(0, n - 1)}…`; };
  const compactNum = v => { const n = Number(v || 0); return n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n); };
  const safeHex = v => (/^#[0-9a-f]{3,8}$/i.test(String(v || '').trim()) ? String(v).trim() : '');
  const scrollBehavior = () => (matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth');
  const st = { tab: 'hive', hiveMode: 'living', selected: '', loaded: false, snap: null, posts: new Map(), providers: [], pair: null, member: '', channel: '', raw: 'members', rawFiles: null, expanded: new Set(), lastSeq: 0, skipScroll: false };
  const getSwarm = () => st.snap?.swarm;
  const getMember = n => getSwarm()?.members?.[n];
  const htmlCache = new WeakMap();
  const setHTML = (el, html) => { if (el && htmlCache.get(el) !== html) { htmlCache.set(el, html); el.innerHTML = html; } };
  let hostTheme = false;
  function syncTheme() {
  const cs = getComputedStyle;
  if (!cs(doc.body).getPropertyValue('--background').trim() && !cs(root).getPropertyValue('--background').trim()) {
   if (hostTheme) { delete root.dataset.theme; hostTheme = false; }
   return;
  }
  const c = doc.createElement('canvas'); c.width = c.height = 1;
  const ctx = c.getContext?.('2d'); if (!ctx) return;
  ctx.fillStyle = cs(doc.body).backgroundColor; ctx.fillRect(0, 0, 1, 1);
  const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
  root.dataset.theme = (0.2126 * r + 0.7152 * g + 0.0722 * b) < 128 ? 'dark' : 'light';
  hostTheme = true;
  }
  syncTheme();
  const mo = new MutationObserver(syncTheme);
  mo.observe(root, { attributeFilter: ['style', 'class'] });
  mo.observe(doc.body, { attributeFilter: ['style', 'class'] });
  const head = doc.querySelector('.shell-head');
  if (head) new ResizeObserver(() => { const h = Math.round(head.getBoundingClientRect().height); if (h > 0) root.style.setProperty('--head-height', `${h}px`); }).observe(head);
  const hostConv = () => window.sidecar?.conversationId || '';
  const scoped = (f = {}) => { const s = getSwarm()?.swarmId || st.selected, c = hostConv(); return { ...(s ? { swarmId: s } : {}), ...(c ? { conversationId: c } : {}), ...f }; };
  const query = (u, p) => `${u}?${new URLSearchParams(p)}`;
  async function request(url, method = 'GET', payload) {
  const init = payload ? { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) } : { method };
  const res = await (window.sidecar?.fetch ? window.sidecar.fetch(url, init) : fetch(url, init));
  const data = await res.json();
  if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
  return data;
  }
  let toastTimer;
  function toast(msg) {
  const el = $('toast'); el.textContent = msg; el.hidden = false;
  clearTimeout(toastTimer); toastTimer = setTimeout(() => { el.hidden = true; }, 3000);
  }
  async function submit(e, fn) {
  e.preventDefault();
  const btn = e.submitter || e.target.querySelector('[type="submit"]');
  if (btn?.disabled) return;
  if (btn) btn.disabled = true;
  try { await fn(); } catch (err) { toast(err.message); } finally { if (btn) btn.disabled = false; }
  }
  function ask(title, msg, label) {
  const dlg = $('confirm'); if (dlg.open) return Promise.resolve(false);
  $('confirm-title').textContent = title; $('confirm-text').textContent = msg; $('confirm-action').textContent = label;
  dlg.returnValue = ''; dlg.showModal();
  return new Promise(r => on(dlg, 'close', () => r(dlg.returnValue === 'confirm'), { once: true }));
  }
  async function copy(text) {
  if (!text) return;
  try { await navigator.clipboard.writeText(text); toast('Copied to clipboard.'); }
  catch { toast('Clipboard is unavailable. Select and copy the text.'); }
  }
  function bindTabs(sel, key, prefix, onSelect) {
  const tabs = [...doc.querySelectorAll(sel)];
  tabs.forEach((btn, i) => {
   on(btn, 'click', () => onSelect(btn.dataset[key]));
   on(btn, 'keydown', e => {
    const n = { ArrowLeft: (i + tabs.length - 1) % tabs.length, ArrowRight: (i + 1) % tabs.length, Home: 0, End: tabs.length - 1 }[e.key];
    if (n === undefined) return;
    e.preventDefault(); onSelect(tabs[n].dataset[key]); tabs[n].focus();
   });
  });
  return selected => tabs.forEach(btn => {
   const v = btn.dataset[key], p = $(prefix + v);
   btn.setAttribute('aria-selected', String(v === selected)); btn.tabIndex = v === selected ? 0 : -1;
   if (p) p.hidden = v !== selected || (p.hasAttribute('data-needs-swarm') && !getSwarm());
  });
  }
  function fillOptions(sel, opts, pref, empty = 'No enabled variants') {
  setHTML(sel, opts.length ? opts.map(o => `<option value="${esc(o.value)}" ${o.disabled ? 'disabled' : ''}>${esc(o.label)}</option>`).join('') : `<option value="">${esc(empty)}</option>`);
  sel.value = opts.find(o => o.value === pref)?.value || opts.find(o => !o.disabled)?.value || '';
  }
  const allProviders = () => { const m = new Map(st.providers.map(p => [p.id, p])); for (const p of st.snap?.providers || []) m.set(p.id, p); return [...m.values()]; };
  const fillEngines = (el, pref, nat = false) => fillOptions(el, allProviders().filter(p => (nat || !p.native) && (p.enabled || p.id === pref)).map(p => ({ value: p.id, label: engineLabel(p.id) + (p.available ? '' : ' (Missing CLI)'), disabled: !p.available || !p.enabled })), pref, 'No engines available');
  const fillVariants = (el, eng, pref) => fillOptions(el, (allProviders().find(i => i.id === eng && i.enabled && i.available)?.variants || []).filter(v => v.enabled).map(v => ({ value: v.id, label: v.id })), pref);
  function updateAddForm() {
  fillEngines($('add-engine'), $('add-engine').value || 'codex');
  fillVariants($('add-variant'), $('add-engine').value, $('add-variant').value);
  $('add-form').querySelector('[type="submit"]').disabled = !$('add-variant').value;
  }
  async function getProviders() {
  st.providers = (await request('/api/providers')).providers || [];
  if (st.tab === 'agents') agents.update(st.providers);
  if (getSwarm()) { updateAddForm(); inspector.updateChoices(); }
  return st.providers;
  }
const clock=new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'});
const timeLabel=v=>{const d=new Date(v);return Number.isNaN(d.getTime())?'':clock.format(d);};
  function renderHeader() {
  const swarm = getSwarm(), opts = (st.snap?.swarms || []).map(s => ({ value: s.swarmId, label: `${s.title || s.swarmId}${s.closed ? ' (Closed)' : ''}` }));
  const sel = $('swarm-select'), title = $('swarm-title'), multi = opts.length >= 2;
  fillOptions(sel, opts, swarm?.swarmId, 'No swarm selected');
  if (!swarm && opts.length) sel.value = '';
  sel.hidden = !multi; title.hidden = multi;
  title.textContent = swarm ? (swarm.title || swarm.swarmId) : 'Better Swarm';
  $('swarm-closed-tag').hidden = !swarm?.closed;
  const bh = $('tab-badge-hive'), cb = $('tab-count-board'), cm = $('tab-count-members');
  if (!swarm) { setHTML($('swarm-meta'), st.loaded ? 'No active swarm · Configure engines in Agents' : 'Connecting to Better Swarm…'); bh.hidden = cb.hidden = cm.hidden = true; return; }
  const c = st.snap?.overview?.counts || {}, err = c.error || 0, posts = st.snap?.messages?.length || 0;
  const active = Object.values(swarm.members || {}).filter(m => m.name !== 'coordinator' && m.status !== 'killed').length;
  const parts = [`${c.active || 0} working`, `${c.waiting || 0} waiting`, err > 0 ? `<span class="meta-err">${err} ${err === 1 ? 'error' : 'errors'}</span>` : '0 error', `${posts} ${posts === 1 ? 'post' : 'posts'}`];
  if (swarm.closed) parts.push('Closed');
  setHTML($('swarm-meta'), parts.join(' · '));
  bh.textContent = String(err); bh.hidden = err === 0;
  cb.textContent = String(posts); cb.hidden = posts === 0;
  cm.textContent = String(active); cm.hidden = active === 0;
  }
  const stage = $('living-stage'), flightLines = $('flight-lines'), svgNS = 'http://www.w3.org/2000/svg';
  const svg = (tag, attrs, txt) => { const n = doc.createElementNS(svgNS, tag); for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v)); if (txt !== undefined) n.textContent = txt; return n; };
  function recentLinks() {
  const links = new Map();
  for (const post of (st.snap?.messages || []).slice(-24).reverse()) {
   for (const to of post.recipients || []) {
    if (post.sender === to) continue;
    const k = [post.sender, to].sort().join(':');
    if (!links.has(k)) links.set(k, { post, recipient: to });
    if (links.size >= 6) return [...links.values()];
   }
  }
  return [...links.values()];
  }
  let flightRaf = 0;
  const scheduleFlights = () => { if (flightRaf) cancelAnimationFrame(flightRaf); flightRaf = requestAnimationFrame(() => { flightRaf = 0; drawFlights(); }); };
  function drawFlights() {
  if (stage.hidden || !stage.clientWidth) return;
  const b = stage.getBoundingClientRect(); if (!b.width || !b.height) return;
  const pos = new Map([...stage.querySelectorAll('[data-flight-anchor]')].map(c => [c.dataset.flightAnchor, c.getBoundingClientRect()]));
  flightLines.setAttribute('viewBox', `0 0 ${b.width} ${b.height}`);
  flightLines.replaceChildren();
  recentLinks().forEach(({ post, recipient }, idx) => {
   const a = pos.get(post.sender), t = pos.get(recipient); if (!a || !t) return;
   const ax = a.left + a.width / 2 - b.left, bx = t.left + t.width / 2 - b.left, ac = a.top + a.height / 2, bc = t.top + t.height / 2, row = Math.abs(ac - bc) < 26;
   const ay = (row || ac > bc ? a.top : a.bottom) - b.top, by = (row || bc > ac ? t.top : t.bottom) - b.top;
   const lift = row ? Math.min(28, Math.max(14, Math.abs(bx - ax) * 0.14)) : 8 + idx * 3;
   const cx = (ax + bx) / 2 + (row ? 0 : Math.min(44, Math.abs(by - ay) * 0.28) * (idx % 2 ? 1 : -1)), cy = (ay + by) / 2 - lift;
   const x = (ax + bx + 2 * cx) / 4, y = (ay + by + 2 * cy) / 4, label = `#${post.seq} ${post.sender} → ${recipient}: ${short(post.text, 100)}`;
   const g = svg('g', { class: ['flight', idx === 0 ? 'is-latest' : '', Date.now() - Date.parse(post.timestamp) < 20000 ? 'recent' : ''].filter(Boolean).join(' '), role: 'button', tabindex: 0, 'aria-label': label });
   const d = `M${ax.toFixed(1)},${ay.toFixed(1)} Q${cx.toFixed(1)},${cy.toFixed(1)} ${bx.toFixed(1)},${by.toFixed(1)}`;
   g.append(svg('title', {}, label), svg('path', { class: 'flight-trail', d }), svg('path', { class: 'flight-target', d }));
   if (idx === 0) {
    const tag = `#${post.seq}`, pw = Math.max(28, tag.length * 6.5 + 10);
    g.append(svg('rect', { class: 'flight-badge', x: (x - pw / 2).toFixed(1), y: (y - 8).toFixed(1), width: pw, height: 16, rx: 8 }), svg('text', { x: x.toFixed(1), y: (y + 3.2).toFixed(1), 'text-anchor': 'middle' }, tag));
   } else g.append(svg('circle', { class: 'flight-pip', cx: x.toFixed(1), cy: y.toFixed(1), r: 3 }));
   on(g, 'click', () => openPair(post.sender, recipient, post.seq));
   on(g, 'keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openPair(post.sender, recipient, post.seq); } });
   flightLines.append(g);
  });
  }
  new ResizeObserver(scheduleFlights).observe(stage);
  let lastFlightKey = '';
  function renderHive() {
  const swarm = getSwarm(), ov = st.snap.overview, queen = getMember('coordinator'), alerts = ov?.attention || [];
  const workers = Object.values(swarm.members).filter(m => m.name !== 'coordinator' && m.status !== 'killed');
  $('attention').hidden = !alerts.length;
  setHTML($('attention'), alerts.map(a => `<button type="button" class="notice error" data-worker="${esc(a.member)}"><span class="tag negative">${/permission|approval|required by sandbox|not allowed|access denied/i.test(a.title) ? 'Permission' : a.kind === 'quota' ? 'Quota' : 'Error'}</span><span>${esc(a.title)}</span><span aria-hidden="true">↗</span></button>`).join(''));
  const last = recentLinks()[0];
  setHTML($('hive-exchange'), last
   ? `<button class="exchange" type="button" data-pair-from="${esc(last.post.sender)}" data-pair-to="${esc(last.recipient)}" data-seq="${last.post.seq}" title="${esc(short(last.post.text, 160))}"><span>${esc(last.post.sender)} → ${esc(last.recipient)}</span><b>#${last.post.seq}</b></button>`
   : `<span class="mono">${workers.length} ${workers.length === 1 ? 'worker' : 'workers'}</span>`);
  setHTML($('queen-row'), queen
   ? `<button type="button" class="hive-queen" data-flight-anchor="coordinator" data-member-filter="coordinator" title="Filter Board by Coordinator"><span class="worker-art">${sprite({ ...queen, visual: queen.visual, status: 'waiting', queen: true, size: 'md' })}</span><span><strong>Coordinator</strong><small>${esc(queen.variant || 'antigravity')}</small></span></button>`
   : '');
  const html = workers.map(m => {
   const ac = safeHex(m.visual?.accent);
   const act = m.status === 'working' && m.activity ? `<div class="worker-activity" title="${esc(m.activity)}"><span class="shimmer">${esc(short(m.activity, 52))}</span></div>`
    : m.status === 'error' && m.error ? `<div class="worker-activity is-error" title="${esc(m.error)}">${esc(short(m.error, 52))}</div>` : '';
   return `<button type="button" class="hive-card ${esc(m.status)}" data-worker="${esc(m.name)}" data-flight-anchor="${esc(m.name)}" aria-label="Inspect ${esc(m.name)}"><div class="hive-card-main"><span class="worker-art">${sprite({ ...m, visual: m.visual, status: m.status, size: 'md' })}</span><span class="worker-meta"><span class="worker-head"><strong>${esc(m.name)}</strong><i class="status-dot ${esc(m.status)}" aria-hidden="true"></i></span><span class="worker-sub"><span class="variant-chip">${ac ? `<i class="accent-dot" style="background:${ac}" aria-hidden="true"></i>` : ''}${esc(m.variant || engineLabel(m.engine))}</span></span></span></div>${act}</button>`;
  }).join('');
  setHTML($('hive-workers'), html || '<p class="muted stage-empty">Add workers from Members to start a handoff.</p>');
  const fk = `${swarm.swarmId}:${st.snap.head}:${html}`;
  if (fk !== lastFlightKey) { lastFlightKey = fk; scheduleFlights(); }
  const ms = (ov?.milestones || []).slice(-4).reverse();
  setHTML($('milestones'), ms.length
   ? ms.map(i => `<article class="milestone surface"><span class="tag positive">Done</span><p title="${esc(i.text)}">${esc(i.text)}</p><button type="button" class="text-button seq" data-jump="${i.seq}">#${i.seq}</button><span class="milestone-foot">${esc(i.sender)} · ${esc(timeLabel(i.timestamp))}</span></article>`).join('')
   : '<p class="muted">Deliveries marked [done] appear here.</p>');
  }
  const matchPair = p => !st.pair || (p.sender === st.pair[0] && p.recipients?.includes(st.pair[1])) || (p.sender === st.pair[1] && p.recipients?.includes(st.pair[0]));
  function bodyLinks(text) {
  return String(text || '').split(/(`[^`\n]+`|#\d+|@[a-z0-9_-]+)/gi).map(p => {
   if (p.startsWith('`') && p.endsWith('`') && p.length > 2) return `<code class="inline-code">${esc(p.slice(1, -1))}</code>`;
   if (/^#\d+$/.test(p)) {
    const t = st.posts.get(Number(p.slice(1)));
    if (t) return `<button type="button" class="reference" data-jump="${t.seq}" data-preview="${esc(`#${t.seq} ${t.sender}: ${short(t.text, 150)}`)}" aria-label="Jump to post ${t.seq}">${esc(p)}</button>`;
   }
   return p.startsWith('@') ? `<span class="mention">${esc(p)}</span>` : esc(p);
  }).join('');
  }
  const nearBottom = () => root.scrollHeight - (window.scrollY + window.innerHeight) < 96;
  const updateJump = () => { $('jump-latest').hidden = st.tab !== 'board' || !getSwarm() || !$('message-list').firstElementChild?.matches('.post') || nearBottom(); };
  const syncFilterDots = () => { const f = Boolean(st.channel || st.member || st.pair); $('f-active-dot').hidden = !f; $('f-clear').hidden = !f && !$('f-search').value.trim(); };
  const sameWindow = (a, b) => { const x = Date.parse(a), y = Date.parse(b); return Number.isFinite(x) && Number.isFinite(y) && Math.abs(y - x) <= 600000; };
  function renderBoard() {
  const swarm = getSwarm(), all = st.snap.messages, phrase = $('f-search').value.trim().toLowerCase(), wasNear = nearBottom();
  const chans = new Set(Object.keys(swarm.channels || {}));
  for (const p of all) for (const c of p.channels || []) chans.add(c);
  if (st.channel && !chans.has(st.channel)) st.channel = '';
  setHTML($('f-channel'), [{ v: '', l: 'All channels' }, ...[...chans].sort().map(c => ({ v: c, l: `#${c}` }))].map(o => `<button type="button" class="chip" data-channel-filter="${esc(o.v)}" aria-pressed="${st.channel === o.v}">${esc(o.l)}</button>`).join(''));
  setHTML($('member-chips'), [{ n: '', l: 'Everyone' }, ...Object.values(swarm.members).map(m => ({ n: m.name, l: `@${m.name}` }))].map(o => `<button type="button" class="chip" data-member-filter="${esc(o.n)}" aria-pressed="${st.member === o.n}">${esc(o.l)}</button>`).join(''));
  $('pair-filter').hidden = !st.pair; $('pair-label').textContent = st.pair ? `${st.pair[0]} ↔ ${st.pair[1]}` : '';
  $('composer').hidden = swarm.closed; syncFilterDots();
  const posts = all.filter(p => matchPair(p) && (!st.channel || p.channels?.includes(st.channel)) && (!st.member || p.sender === st.member || p.recipients?.includes(st.member)) && (!phrase || `#${p.seq} @${p.sender} ${(p.recipients || []).map(n => `@${n}`).join(' ')} ${p.text}`.toLowerCase().includes(phrase)));
  $('post-count').textContent = posts.length === all.length ? String(all.length) : `${posts.length}/${all.length}`;
  let prev = null;
  setHTML($('message-list'), posts.map(post => {
   const m = getMember(post.sender), worker = post.sender !== 'coordinator' && Boolean(m);
   const alert = /^(?:\[error\]\s*)?(?:worker error|permission denied|approval required|error:)\b/i.test(post.text || '');
   const toCoord = post.sender !== 'coordinator' && Boolean(post.recipients?.includes('coordinator'));
   const rec = post.recipients?.length ? post.recipients.map(n => `@${n}`).join(', ') : 'Board';
   const pRec = prev?.recipients?.length ? prev.recipients.map(n => `@${n}`).join(', ') : 'Board';
   const grouped = Boolean(prev && prev.sender === post.sender && sameWindow(prev.timestamp, post.timestamp));
   const when = timeLabel(post.timestamp), files = m?.changedFileCount;
   const body = post.done ? String(post.text || '').replace(/^\s*\[done\]\s*/i, '') : String(post.text || '');
   const long = body.length > 420 || body.split('\n').length > 7, exp = st.expanded.has(post.seq);
   const cls = ['post', grouped ? 'grouped' : '', alert ? 'alerted' : post.done ? 'delivery' : toCoord ? 'to-coordinator' : ''].filter(Boolean).join(' ');
   const stamp = `<span class="post-stamp"><button type="button" class="text-button seq" data-jump="${post.seq}">#${post.seq}</button><time datetime="${esc(post.timestamp)}">${esc(when)}</time></span>`;
   const hd = grouped
    ? `<div class="post-grouped-bar">${rec !== pRec ? `<span class="recipient">→ ${esc(rec)}</span>` : '<span></span>'}${stamp}</div>`
    : `<div class="post-head"><span class="post-avatar">${sprite({ ...m, visual: m?.visual, status: 'waiting', queen: !worker, size: 'sm' })}</span><div class="post-meta"><div class="handoff-names">${worker ? `<button type="button" class="text-button author" data-worker="${esc(m.name)}">${esc(post.sender)}</button>` : `<strong class="author">${esc(post.sender)}</strong>`}<span class="handoff-arrow" aria-hidden="true">→</span><span class="recipient">${esc(rec)}</span><span class="post-tags">${m?.variant ? `<span class="tag mono">${esc(m.variant)}</span>` : ''}${(post.channels || []).map(c => `<span class="tag">#${esc(c)}</span>`).join('')}</span></div></div>${stamp}</div>`;
   const foot = post.done ? `<div class="delivery-foot"><span class="tag positive">Delivered</span>${files == null ? '' : `<span class="muted">${files} changed ${files === 1 ? 'file' : 'files'}</span>`}${worker ? `<button type="button" class="ghost-btn" data-worker="${esc(m.name)}" data-worker-view="diff">View Diff ↗</button>` : ''}</div>` : '';
   prev = post;
   return `<article id="post-${post.seq}" tabindex="-1" class="${cls}">${hd}<div class="post-body${long && !exp ? ' is-clamped' : ''}">${bodyLinks(body)}</div>${long ? `<button type="button" class="text-button clamp-toggle" data-clamp="${post.seq}">${exp ? 'Show less' : 'Show more'}</button>` : ''}${foot}</article>`;
  }).join('') || '<p class="empty-feed">No posts match this view.</p>');
  const newest = posts.at(-1)?.seq || 0, hasNew = newest > st.lastSeq;
  st.lastSeq = newest;
  if (!st.skipScroll && $('f-autoscroll').checked && hasNew && wasNear) {
   requestAnimationFrame(() => { window.scrollTo({ top: root.scrollHeight, behavior: scrollBehavior() }); updateJump(); });
  } else requestAnimationFrame(updateJump);
  st.skipScroll = false;
  }
  const clearBoardFilters = () => { $('f-search').value = ''; st.channel = ''; st.member = ''; st.pair = null; syncFilterDots(); };
  function jumpToSeq(seq) {
  if (!st.posts.has(seq)) return;
  st.skipScroll = true;
  if (st.tab !== 'board') selectTab('board');
  if (!$(`post-${seq}`)) { clearBoardFilters(); st.skipScroll = true; renderBoard(); }
  const t = $(`post-${seq}`); if (!t) return;
  doc.querySelector('.post.highlight')?.classList.remove('highlight');
  t.classList.add('highlight'); t.scrollIntoView({ block: 'center', behavior: scrollBehavior() }); t.focus({ preventScroll: true });
  requestAnimationFrame(updateJump);
  }
  function openPair(from, to, seq) { clearBoardFilters(); st.pair = [from, to]; st.skipScroll = Boolean(seq); selectTab('board'); if (seq) jumpToSeq(seq); }
  function renderMembers() {
  const swarm = getSwarm(), all = Object.values(swarm.members).filter(m => m.name !== 'coordinator');
  $('member-count').textContent = `${all.length} ${all.length === 1 ? 'worker' : 'workers'} · ${swarm.closed ? 'Closed' : 'Active'}`;
  $('close-swarm').disabled = swarm.closed; $('add-worker').hidden = swarm.closed; updateAddForm();
  setHTML($('member-groups'), ['working', 'waiting', 'error', 'killed'].map(k => {
   if (k === 'killed' && !$('m-show-killed').checked) return '';
   const items = all.filter(m => m.status === k); if (!items.length) return '';
   return `<section class="member-group"><div class="member-group-head"><h2 class="eyebrow">${esc(statusLabels[k])}</h2><span class="tab-count">${items.length}</span></div><div class="member-list">${items.map(m => {
    const tok = Number(m.usage?.input_tokens || 0) + Number(m.usage?.output_tokens || 0), br = esc(m.branch || m.mode || 'workspace');
    const sub = m.status === 'working' && m.activity ? `${br} · <span class="shimmer">${esc(short(m.activity, 56))}</span>`
     : m.status === 'error' && m.error ? `${br} · <span style="color:var(--sw-error)">${esc(short(m.error, 56))}</span>`
     : `${br}${m.activity ? ` · ${esc(short(m.activity, 56))}` : ''}`;
    return `<button class="member-row" type="button" data-worker="${esc(m.name)}"><span class="sprite-tile">${sprite({ ...m, visual: m.visual, status: m.status, size: 'sm' })}</span><span class="member-info"><span class="member-info-top"><strong>${esc(m.name)}</strong><span class="variant-chip">${esc(m.variant || engineLabel(m.engine))}</span></span><small>${sub}</small></span><span class="member-stats">${m.stepCount || 0} steps · ${m.posts || 0} posts · ${compactNum(tok)} tok</span><span class="member-chevron" aria-hidden="true">↗</span></button>`;
   }).join('')}</div></section>`;
  }).join('') || '<p class="empty-feed surface">No workers match this view.</p>');
  }
  let rawGen = 0;
  function renderRaw() {
  $('raw-content').textContent = st.rawFiles?.[st.raw] || (st.rawFiles ? 'File is empty.' : 'Loading raw file…');
  doc.querySelectorAll('[data-raw]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.raw === st.raw)));
  }
  async function loadRaw() {
  if (!getSwarm() || doc.hidden) return;
  const tok = ++rawGen;
  try { const data = await request(query('/api/swarm/raw', scoped())); if (tok === rawGen) { st.rawFiles = data.raw; if (st.tab === 'raw') renderRaw(); } }
  catch (err) { if (tok === rawGen && st.tab === 'raw') toast(err.message); }
  }
  const context = { $, esc, setHTML, sprite, engineLabel, status, request, query, scoped, toast, submit, ask, copy, bindTabs, fillEngines, fillVariants, getMember, getSwarm, getProviders, onChange: () => poll({ force: true }) };
  const inspector = window.BetterSwarmInspector.createInspector(context);
  const agents = window.BetterSwarmAgents.createAgents(context);
  const graph = window.BetterSwarmGraph.createGraphController({ svgElNode: $('mention-graph'), captionEl: $('replay-caption'), onOpenWorker: n => inspector.open(n), onPair: openPair });
  const setTab = bindTabs('[data-tab]', 'tab', 'view-', selectTab);
  function selectTab(tab) {
  st.tab = tab; renderActiveView();
  if (tab === 'agents') { agents.update(st.providers); void getProviders().catch(e => toast(e.message)); }
  if (tab === 'raw') void loadRaw();
  }
  function renderActiveView() {
  setTab(st.tab);
  const has = Boolean(getSwarm()), needs = st.tab !== 'agents';
  $('loading').hidden = st.loaded || !needs;
  $('swarm-empty').hidden = !st.loaded || has || !needs;
  if (st.loaded && !has && st.snap) { $('empty-title').textContent = 'No active swarm'; $('empty-hint').innerHTML = 'Run <code>/bswarm</code> in your Coordinator conversation to create one.'; }
  const showGraph = has && st.tab === 'hive' && st.hiveMode === 'graph';
  graph.setVisible(showGraph);
  if (!has) return;
  if (st.tab === 'hive') {
   stage.hidden = showGraph; $('graph-panel').hidden = !showGraph;
   $('gview-hive').setAttribute('aria-pressed', String(!showGraph)); $('gview-mentions').setAttribute('aria-pressed', String(showGraph));
   renderHive(); if (showGraph) graph.update(st.snap);
  }
  if (st.tab === 'board') renderBoard();
  if (st.tab === 'members') renderMembers();
  if (st.tab === 'raw') renderRaw();
  }
  let pollTimer, pollGen = 0, polling = false;
  const connection = (l, m) => { $('connection-text').textContent = l; $('connection').dataset.mode = m; };
  function clearSelection() {
  inspector.close({ restoreFocus: false });
  st.posts.clear(); st.expanded.clear(); st.lastSeq = 0; st.rawFiles = null; rawGen++;
  graph.reset(); clearBoardFilters(); $('post-text').value = ''; $('post-text').style.height = '';
  }
  async function poll({ force = false, full = false } = {}) {
  clearTimeout(pollTimer); if (doc.hidden || (polling && !force)) return;
  const tok = ++pollGen; polling = true;
  const prior = st.snap, cid = hostConv();
  const params = { omitRaw: '1', ...(st.selected ? { swarmId: st.selected } : {}), ...(cid ? { conversationId: cid } : {}) };
  const sameCtx = prior && cid === (prior.conversationId || ''), since = !full && sameCtx && prior.swarm && st.posts.size ? prior.head : 0;
  const valid = () => tok === pollGen && !doc.hidden;
  try {
   let next = await request(query('/api/swarm', { ...params, ...(since ? { since_seq: since } : {}), ...(!full && sameCtx && prior.etag ? { etag: prior.etag } : {}) }));
   if (!valid()) return;
   st.loaded = true;
   if (!next.unchanged) {
    if (next.delta && (next.swarm?.swarmId !== prior?.swarm?.swarmId || next.head < since || next.totalMessages < st.posts.size)) {
     next = await request(query('/api/swarm', params)); if (!valid()) return;
    }
    if (next.swarm?.swarmId !== prior?.swarm?.swarmId) clearSelection();
    if (!next.delta) st.posts.clear();
    for (const p of next.messages || []) st.posts.set(p.seq, p);
    next.messages = [...st.posts.values()].sort((a, b) => a.seq - b.seq);
    st.snap = next; renderHeader(); renderActiveView(); inspector.render();
    if (st.tab === 'raw') void loadRaw();
   }
   connection('Live', 'live'); void inspector.refresh();
  } catch (err) {
   if (!valid()) return;
   st.loaded = true; connection('Reconnecting', 'error');
   if (!getSwarm()) { $('empty-title').textContent = 'Board unavailable'; $('empty-hint').textContent = err.message; renderHeader(); renderActiveView(); }
  } finally { if (tok === pollGen) { polling = false; if (!doc.hidden) pollTimer = setTimeout(poll, 2400); } }
  }
  const syncMotion = () => window.BetterSwarmCreatures?.setMotionPaused?.(doc.hidden);
  syncMotion();
  on(doc, 'visibilitychange', () => {
  syncMotion(); clearTimeout(pollTimer);
  if (doc.hidden) { pollGen++; polling = false; graph.pause(); connection('Paused', 'paused'); return; }
  void poll({ force: true }); if (st.tab === 'raw') void loadRaw();
  });
  on($('swarm-select'), 'change', e => { st.selected = e.target.value; st.snap = null; st.loaded = false; clearSelection(); renderHeader(); renderActiveView(); void poll({ force: true, full: true }); });
  for (const [id, m] of [['gview-hive', 'living'], ['gview-mentions', 'graph']]) on($(id), 'click', () => { st.hiveMode = m; renderActiveView(); });
  on($('f-toggle'), 'click', () => { const p = $('board-filters-panel'), o = p.hidden; p.hidden = !o; $('f-toggle').setAttribute('aria-expanded', String(o)); });
  on($('f-clear'), 'click', () => { clearBoardFilters(); st.skipScroll = true; renderBoard(); });
  on($('main'), 'click', e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.goto) selectTab(b.dataset.goto);
  if (b.dataset.worker) inspector.open(b.dataset.worker, b.dataset.workerView || 'stream');
  if (b.dataset.pairFrom) openPair(b.dataset.pairFrom, b.dataset.pairTo, Number(b.dataset.seq));
  if (b.dataset.jump) jumpToSeq(Number(b.dataset.jump));
  if (b.hasAttribute('data-channel-filter')) { st.channel = b.dataset.channelFilter; st.skipScroll = true; renderBoard(); }
  if (b.hasAttribute('data-member-filter')) {
   const ext = st.tab !== 'board'; st.member = b.dataset.memberFilter; st.skipScroll = true;
   if (ext && st.member) { $('board-filters-panel').hidden = false; $('f-toggle').setAttribute('aria-expanded', 'true'); }
   selectTab('board');
  }
  if (b.dataset.clamp) { const q = Number(b.dataset.clamp); if (st.expanded.has(q)) st.expanded.delete(q); else st.expanded.add(q); st.skipScroll = true; renderBoard(); }
  if (b.dataset.raw) { st.raw = b.dataset.raw; renderRaw(); }
  });
  on($('f-search'), 'input', () => { st.skipScroll = true; renderBoard(); });
  on($('pair-clear'), 'click', () => { st.pair = null; st.skipScroll = true; renderBoard(); });
  on($('jump-latest'), 'click', () => window.scrollTo({ top: root.scrollHeight, behavior: scrollBehavior() }));
  on(window, 'scroll', updateJump, { passive: true });
  on(window, 'resize', updateJump, { passive: true });
  const postInput = $('post-text');
  on(postInput, 'input', () => { postInput.style.height = 'auto'; postInput.style.height = `${Math.min(120, postInput.scrollHeight)}px`; });
  on(postInput, 'keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') { e.preventDefault(); $('composer').requestSubmit(); } });
  on($('composer'), 'submit', e => submit(e, async () => {
  const text = postInput.value.trim(); if (!text) return;
  const post = await request('/api/post', 'POST', scoped({ text }));
  if (postInput.value.trim() === text) { postInput.value = ''; postInput.style.height = ''; }
  await poll({ force: true }); jumpToSeq(post.seq);
  }));
  on($('add-engine'), 'change', updateAddForm);
  on($('m-show-killed'), 'change', renderMembers);
  on($('add-form'), 'submit', e => submit(e, async () => {
  const data = Object.fromEntries(new FormData(e.target));
  await request('/api/worker/add', 'POST', scoped(data));
  e.target.reset(); $('add-worker').open = false; await poll({ force: true }); toast(`Added ${data.name}.`);
  }));
  on($('close-swarm'), 'click', async () => {
  const s = getSwarm();
  if (!s || !await ask('Close Swarm?', 'Stop the workers and archive the board. You can still read and export it.', 'Close Swarm')) return;
  try { await request('/api/worker/action', 'POST', scoped({ action: 'close', swarmId: s.swarmId })); await poll({ force: true }); toast('Swarm closed.'); }
  catch (err) { toast(err.message); }
  });
  on($('raw-copy'), 'click', () => void copy(st.rawFiles?.[st.raw]));
  on($('raw-export'), 'click', async () => {
  const id = getSwarm()?.swarmId; if (!id) return;
  try {
   const data = await request('/api/worker/action', 'POST', scoped({ action: 'export' }));
   const url = URL.createObjectURL(new Blob([data.markdown], { type: 'text/markdown;charset=utf-8' }));
   const a = doc.createElement('a'); a.href = url; a.download = `${id}.md`; a.click();
   setTimeout(() => URL.revokeObjectURL(url), 1000);
  } catch (err) { toast(err.message); }
  });
  $('empty-queen').innerHTML = sprite({ queen: true, size: 'lg' });
  renderHeader(); renderActiveView(); void poll();
})();
