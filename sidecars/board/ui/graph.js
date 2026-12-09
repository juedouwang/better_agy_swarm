/* SPDX-License-Identifier: MIT — Better Swarm interactive Mention Graph & Replay. */
(() => {
  'use strict';
  const NS = 'http://www.w3.org/2000/svg';
  const $g = id => document.getElementById(id);
  const LABELS = { antigravity: 'AGY', claude: 'Claude', codex: 'Codex', dsh: 'DSH', opencode: 'OpenCode', pi: 'Pi' };
  const engineLabel = e => LABELS[e] || e || 'worker';
  const trim = (v, n) => { const s = String(v || ''); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
  function el(tag, attrs = {}, text) {
  const node = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (text !== undefined) node.textContent = text;
  return node;
  }
  function edgePt(b, tx, ty, pad = 2) {
  const dx = tx - b.x, dy = ty - b.y;
  if (!dx && !dy) return { x: b.x, y: b.y };
  const t = Math.min(dx ? (b.w / 2 + pad) / Math.abs(dx) : Infinity, dy ? (b.h / 2 + pad) / Math.abs(dy) : Infinity);
  return { x: b.x + dx * t, y: b.y + dy * t };
  }
  function createGraphController({ svgElNode, captionEl, onOpenWorker, onPair }) {
  let snap = null, visible = false, hideInactive = false, expandAll = false, speed = 1;
  let live = true, replayIndex = 0, playing = false, playTimer = null;
  const posts = () => snap?.messages || [];
  const stop = () => { playing = false; if (playTimer) { clearTimeout(playTimer); playTimer = null; } };
  const step = d => { stop(); live = false; replayIndex = Math.max(0, Math.min(posts().length, replayIndex + d)); render(); };
  const toStart = () => { stop(); live = false; replayIndex = 0; render(); };
  const toLive = () => { stop(); live = true; replayIndex = posts().length; render(); };
  const togglePlay = () => {
   if (playing) { stop(); render(); return; }
   const total = posts().length;
   if (!total) return;
   if (live || replayIndex >= total) replayIndex = 0;
   live = false; playing = true; render();
   playTimer = setTimeout(tick, Math.max(120, Math.round(900 / speed)));
  };
  function state() {
   const members = Object.values(snap?.swarm?.members || {});
   const all = posts(), total = all.length;
   if (live) replayIndex = total;
   replayIndex = Math.max(0, Math.min(replayIndex, total));
   const slice = all.slice(0, replayIndex);
   const cur = replayIndex > 0 ? slice[slice.length - 1] : null;
   const active = new Set(['coordinator']), edges = new Map();
   for (const m of slice) {
    active.add(m.sender);
    const isAll = /@all\b/i.test(m.text || '');
    for (const to of m.recipients || []) {
     if (to === m.sender) continue;
     active.add(to);
     if (isAll && !expandAll) continue;
     const k = `${m.sender}>${to}`;
     const e = edges.get(k) || { from: m.sender, to, direct: 0, viaAll: 0 };
     if (isAll) e.viaAll++; else e.direct++;
     edges.set(k, e);
    }
   }
   const vis = members.filter(m => !hideInactive || (cur && (m.name === cur.sender || (cur.recipients || []).includes(m.name))) || (m.status !== 'killed' && active.has(m.name)));
   return { members: vis, slice, total, cur, active, edges: [...edges.values()] };
  }
  function clickable(node, fn) {
   node.addEventListener('click', fn);
   node.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fn(); } });
  }
  function draw(ctx) {
   const w = Math.max(300, Math.round(svgElNode.clientWidth || 560));
   const coord = ctx.members.find(m => m.name === 'coordinator');
   const workers = ctx.members.filter(m => m.name !== 'coordinator');
   const nodes = [...(coord ? [coord] : []), ...workers];
   const pos = new Map(), compact = w < 440, nw = compact ? 118 : 144, nh = 38;
   let h = 112;
   if (nodes.length <= 1) {
    if (nodes[0]) pos.set(nodes[0].name, { x: w / 2, y: 56, w: nw, h: nh });
   } else {
    const rx = Math.max(42, Math.min(220, w / 2 - nw / 2 - 12));
    const ry = Math.max(68, Math.min(148, 52 + workers.length * 14));
    const cx = w / 2, topY = 28;
    if (coord) pos.set(coord.name, { x: cx, y: topY, w: nw, h: nh });
    if (coord && workers.length <= 3) {
     workers.forEach((m, i) => {
      const a = workers.length === 1 ? Math.PI / 2 : Math.PI * 0.16 + (Math.PI * 0.68 * i) / (workers.length - 1);
      pos.set(m.name, { x: cx + rx * Math.cos(a), y: topY + 26 + ry * Math.sin(a), w: nw, h: nh });
     });
    } else {
     const off = coord ? Math.PI / Math.max(2, workers.length) : 0;
     const cy = coord ? topY + ry + 52 : ry + 32;
     workers.forEach((m, i) => {
      const a = -Math.PI / 2 + off + (2 * Math.PI * i) / Math.max(1, workers.length);
      pos.set(m.name, { x: cx + rx * Math.cos(a), y: cy + ry * Math.sin(a), w: nw, h: nh });
     });
    }
    let maxY = 0;
    for (const p of pos.values()) maxY = Math.max(maxY, p.y + p.h / 2);
    h = Math.max(180, Math.round(maxY + 22));
   }
   svgElNode.setAttribute('viewBox', `0 0 ${w} ${h}`);
   svgElNode.style.height = `${h}px`;
   svgElNode.replaceChildren();
   const defs = el('defs');
   for (const [id, cls] of [['bswarm-arrow', 'arrowhead'], ['bswarm-arrow-hot', 'arrowhead-hot']]) {
    const mk = el('marker', { id, viewBox: '0 0 8 8', refX: 7, refY: 4, markerWidth: 6.5, markerHeight: 6.5, markerUnits: 'userSpaceOnUse', orient: 'auto' });
    mk.append(el('path', { d: 'M0 1L7.5 4 0 7z', class: cls }));
    defs.append(mk);
   }
   svgElNode.append(defs);
   const pairs = new Set(ctx.edges.map(e => `${e.from}>${e.to}`));
   for (const e of ctx.edges) {
    const a = pos.get(e.from), b = pos.get(e.to);
    if (!a || !b) continue;
    const dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1;
    const bend = pairs.has(`${e.to}>${e.from}`) ? 28 : 18;
    const mx = (a.x + b.x) / 2 + (-dy / d) * bend, my = (a.y + b.y) / 2 + (dx / d) * bend;
    const s = edgePt(a, mx, my, 2), t = edgePt(b, mx, my, 4);
    const cur = ctx.cur && ctx.cur.sender === e.from && (ctx.cur.recipients || []).includes(e.to);
    const tot = e.direct + e.viaAll;
    const path = el('path', {
     d: `M${s.x.toFixed(1)},${s.y.toFixed(1)} Q${mx.toFixed(1)},${my.toFixed(1)} ${t.x.toFixed(1)},${t.y.toFixed(1)}`,
     class: ['edge', e.direct === 0 ? 'via-all' : '', cur ? 'cur' : ''].filter(Boolean).join(' '),
     'stroke-width': Math.min(3.6, 1.2 + Math.log2(Math.max(1, tot)) * 0.85),
     'marker-end': cur ? 'url(#bswarm-arrow-hot)' : 'url(#bswarm-arrow)',
     tabindex: 0, role: 'button', 'aria-label': `${e.from} to ${e.to}, ${tot} handoffs`,
    });
    const last = ctx.slice.findLast(p => p.sender === e.from && p.recipients?.includes(e.to));
    clickable(path, () => onPair(e.from, e.to, last?.seq));
    svgElNode.append(path);
    const lx = (s.x + 2 * mx + t.x) / 4, ly = (s.y + 2 * my + t.y) / 4, txt = String(tot), pw = Math.max(18, txt.length * 6.5 + 8);
    svgElNode.append(el('rect', { x: lx - pw / 2, y: ly - 7.5, width: pw, height: 15, rx: 7.5, class: 'count-pill' }), el('text', { x: lx, y: ly + 3.2, class: 'count', 'text-anchor': 'middle' }, txt));
   }
   const maxC = compact ? 13 : 17;
   for (const m of nodes) {
    const p = pos.get(m.name);
    if (!p) continue;
    const hot = ctx.cur && (m.name === ctx.cur.sender || (ctx.cur.recipients || []).includes(m.name));
    const g = el('g', {
     class: ['node', hot ? 'hot' : '', m.status === 'killed' ? 'killed' : '', !ctx.active.has(m.name) ? 'inactive' : ''].filter(Boolean).join(' '),
     transform: `translate(${(p.x - p.w / 2).toFixed(1)},${(p.y - p.h / 2).toFixed(1)})`,
    });
    const dot = m.status === 'working' ? 'var(--sw-success)' : m.status === 'error' ? 'var(--sw-error)' : m.status === 'waiting' ? 'var(--sw-warning)' : 'var(--sw-fg-faint)';
    g.append(
     el('rect', { width: p.w, height: p.h, rx: 9, class: 'node-box' }),
     el('circle', { cx: 12, cy: p.h / 2, r: 3.5, fill: dot }),
     el('text', { x: 22, y: 15.5, class: 'node-name' }, trim(m.name, maxC)),
     el('text', { x: 22, y: 28.5, class: 'node-sub' }, trim(m.variant || engineLabel(m.engine), maxC + 2)),
    );
    if (m.name !== 'coordinator') {
     g.setAttribute('tabindex', '0'); g.setAttribute('role', 'button'); g.setAttribute('aria-label', `Inspect ${m.name}`);
     clickable(g, () => onOpenWorker(m.name));
    }
    svgElNode.append(g);
   }
  }
  function render() {
   if (!visible || !snap?.swarm) return;
   const ctx = state();
   draw(ctx);
   captionEl.hidden = !ctx.cur || live;
   if (!captionEl.hidden) captionEl.textContent = `#${ctx.cur.seq} · ${ctx.cur.sender} — ${ctx.cur.text}`;
   const sl = $g('replay-slider'), lb = $g('replay-label'), pb = $g('replay-play'), lv = $g('replay-live');
   if (sl) { sl.max = String(ctx.total); sl.value = String(replayIndex); }
   if (lb) lb.textContent = live ? `Live · ${ctx.total} ${ctx.total === 1 ? 'post' : 'posts'}` : `Replay ${replayIndex} / ${ctx.total}${ctx.cur ? ` (#${ctx.cur.seq} ${ctx.cur.sender})` : ''}`;
   if (pb) { pb.setAttribute('aria-label', playing ? 'Pause replay' : 'Play replay'); pb.textContent = playing ? '⏸' : '▶'; }
   if (lv) lv.setAttribute('aria-pressed', String(live));
  }
  function tick() {
   if (!playing) return;
   if (replayIndex >= posts().length) { stop(); live = true; render(); return; }
   replayIndex++; render();
   playTimer = setTimeout(tick, Math.max(120, Math.round(900 / speed)));
  }
  document.addEventListener('keydown', e => {
   if (!visible || !snap?.swarm || e.ctrlKey || e.metaKey || e.altKey) return;
   if (document.body.classList.contains('drawer-open') || $g('confirm')?.open) return;
   const t = e.target instanceof Element ? e.target : null;
   if (t && (t.matches('input,textarea,select') || t.isContentEditable)) return;
   if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
   else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
   else if (e.key === 'Home') { e.preventDefault(); toStart(); }
   else if (e.key === 'End') { e.preventDefault(); toLive(); }
   else if (e.key === ' ' && !t?.closest('button,a,[role="button"],[role="tab"]')) { e.preventDefault(); togglePlay(); }
  });
  $g('g-hide-inactive')?.addEventListener('change', e => { hideInactive = e.target.checked; render(); });
  $g('g-all')?.addEventListener('change', e => { expandAll = e.target.checked; render(); });
  $g('replay-speed')?.addEventListener('change', e => { speed = Number(e.target.value) || 1; });
  $g('replay-slider')?.addEventListener('input', e => { stop(); live = false; replayIndex = Number(e.target.value) || 0; render(); });
  $g('replay-start')?.addEventListener('click', toStart);
  $g('replay-back')?.addEventListener('click', () => step(-1));
  $g('replay-fwd')?.addEventListener('click', () => step(1));
  $g('replay-live')?.addEventListener('click', toLive);
  $g('replay-play')?.addEventListener('click', togglePlay);
  let w = 0;
  new ResizeObserver(([e]) => { const n = Math.round(e.contentRect.width); if (n && n !== w) { w = n; render(); } }).observe(svgElNode);
  return { update(s) { snap = s; render(); }, setVisible(v) { visible = v; if (!v) stop(); }, pause: stop, reset() { stop(); live = true; replayIndex = 0; snap = null; } };
  }
  window.BetterSwarmGraph = { createGraphController, engineLabel };
})();
