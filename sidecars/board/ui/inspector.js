/* SPDX-License-Identifier: MIT — Better Swarm Worker Inspector panel. */
(() => {
'use strict';
const LBL = { command_execution: 'Run', file_change: 'Edit', mcp_tool_call: 'MCP', tool_result: 'Result', agent_message: 'Reply', text: 'Reply', reasoning: 'Think' };
const clk = new Intl.DateTimeFormat(void 0, { hour: 'numeric', minute: '2-digit' });
const hex = (v, fb = '') => (/^#[0-9a-f]{6}$/i.test(v || '') ? v : fb), pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const fTime = v => { const d = v && new Date(v); return d && !Number.isNaN(d.getTime()) ? clk.format(d) : ''; };
const fDur = ms => (typeof ms === 'number' && ms >= 0 ? (ms < 1e3 ? `${Math.round(ms)}ms` : `${(ms / 1e3).toFixed(ms < 1e4 ? 1 : 0)}s`) : '');
const fTok = n => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const norm = v => String(v || '').trim().replace(/^"(.*)"$/, '$1').replace(/^[ab]\//, '').replace(/\\/g, '/');
const txt = v => (typeof v === 'string' ? v : Array.isArray(v) && v.some(p => typeof p?.text === 'string') ? v.map(p => p?.text || '').filter(Boolean).join('\n') : JSON.stringify(v, null, 2));
const bodyOf = (i, t) => {
  const j = a => a.filter(x => x != null && x !== '').map(txt).join('\n') || txt(i);
  if (t === 'command_execution') return j([i.command || i.cmd, i.aggregated_output ?? i.output]);
  if (t === 'file_change') return j([i.file || i.path, ...(i.changes || []).map(x => `${x.kind || 'edit'} ${x.path || ''}`)]);
  if (t === 'mcp_tool_call') return j([i.tool || i.name, i.arguments ?? i.input]);
  const u = t === 'tool_use' && typeof i.input === 'object' && i.input;
  return txt((u && Object.keys(u).length <= 2 && (u.command || u.file_path || u.path || u.pattern)) || u || i.command || i.file || i.path || i.text || i.content || i.input || i.name || i);
};

function createInspector(c) {
  const { $, esc, sprite, status, request: req, scoped, toast, getMember } = c;
  const doc = document, nar = matchMedia('(max-width:899px)'), red = matchMedia('(prefers-reduced-motion:reduce)');
  const [el, bg, clBtn, eSel, vSel, kSel, sForm, erEl, dEl, sEl, hEl, dForm, dTxt] = 'inspector inspector-backdrop inspector-close switch-engine switch-variant stream-kind switch-form inspector-error diff-content stream-content direct-history direct-form direct-text'.split(' ').map($);
  const swBtn = sForm.querySelector('[type="submit"]'), cache = new WeakMap(), exp = new Set();
  const put = c.setHTML || ((n, h) => { if (n && cache.get(n) !== h) { cache.set(n, h); n.innerHTML = h; } });
  const on = (t, ev, fn) => (typeof t === 'string' ? $(t) : t).addEventListener(ev, fn);
  const qa = (n, s) => [...n.querySelectorAll(s)], pM = t => `<p class="muted">${t}</p>`;
  const cl = h => `<div class="cluster">${h}</div>`, ol = h => `<ol class="steps">${h}</ol>`;
  const tag = (t, cls = '') => (t ? `<span class="tag${cls}">${esc(t)}</span>` : '');
  const mm = (t, r, tg = 'span') => (t ? `<${tg} class="muted mono"${r ? ' style="margin-left:auto"' : ''}>${esc(t)}</${tg}>` : '');
  const dot = col => (col ? `<span class="accent-dot" style="background:${col}"></span>` : '');
  const tile = (visual, size, st) => `<span class="sprite-tile">${sprite(st ? { visual, status: st, size } : { visual, size })}</span>`;
  const prev = doc.createElement('div'); prev.className = 'cluster'; prev.setAttribute('aria-live', 'polite');
  const swAnchor = swBtn?.closest('.form-foot') || (swBtn?.parentNode === sForm ? swBtn : null);
  swAnchor && swAnchor.parentNode === sForm ? sForm.insertBefore(prev, swAnchor) : sForm.append(prev);

  let name = '', tab = 'stream', detail = null, logged = false, opener, gen = 0, busy = false, dirty = false, provs = [], loadP = false;
  const listP = () => { const s = window.BetterSwarmAgents?.getCachedProviders?.(); return s?.length ? s : provs; };
  const provOf = id => listP().find(p => p.id === id);
  const visOf = (eng, vId, ex) => { const p = provOf(eng), sp = p?.variants?.find(v => v.id === vId); return { ...(eng === 'dsh' ? { creature: 'whale' } : {}), ...p?.visual, ...ex, accent: hex(ex?.accent || sp?.accent, '#9bb9ed') }; };
  const cur = () => { const s = getMember(name), r = detail?.member; return !s ? (r || null) : r ? { ...r, ...s, sessionId: r.sessionId ?? s.sessionId } : s; };
  const ensureP = () => { if (!listP().length && !loadP) { loadP = true; void req('/api/providers').then(d => { provs = d.providers || []; if (name) render(); }).catch(() => {}).finally(() => { loadP = false; }); } };
  const navFn = () => window.sidecar?.ui?.toggleConversation;

  function layout() {
    const mod = Boolean(name) && nar.matches;
    $('workspace').classList.toggle('inspecting', Boolean(name));
    bg.hidden = !mod; $('main').inert = mod;
    const hd = doc.querySelector('.shell-head'); if (hd) hd.inert = mod;
    doc.body.classList.toggle('drawer-open', mod);
    el.setAttribute('role', mod ? 'dialog' : 'complementary');
    mod ? el.setAttribute('aria-modal', 'true') : el.removeAttribute('aria-modal');
    if (mod && !el.contains(doc.activeElement)) clBtn.focus();
  }

  function stepCard(badge, cls, meta, body, key, err) {
    const s = String(body || ''), lg = s.length > 400, f = exp.has(key);
    return `<li class="step-item${err ? ' error' : ''}"><div class="step-head">${tag(badge, cls)}${meta}</div><pre class="step-body">${esc(lg && !f ? `${s.slice(0, 380).trimEnd()}…` : s)}</pre>${lg ? `<button type="button" class="text-button" data-step-toggle="${esc(key)}">${f ? 'Show less' : `Show full (${s.length.toLocaleString()} chars)`}</button>` : ''}</li>`;
  }
  function rStream() {
    if (!detail) return;
    const k = kSel.value;
    if (k !== 'steps' && !logged) return put(sEl, pM('Loading…'));
    if (k === 'jsonl') { const l = detail.logs || []; return put(sEl, l.length ? `<pre class="code-block">${esc(l.map(x => JSON.stringify(x)).join('\n'))}</pre>` : pM('No logs yet.')); }
    if (k === 'native') { const rows = detail.nativeTranscript || []; return put(sEl, rows.length ? ol(rows.map((r, i) => stepCard(r.role || r.type || 'Transcript', '', mm(fTime(r.timestamp || r.time), 1), txt(r.content ?? r.text ?? r.message ?? r), `n-${i}`)).join('')) : pM('No transcript yet.')); }
    const steps = (detail.summary?.steps || []).slice(-80);
    put(sEl, steps.length ? ol(steps.map((s, i) => {
      const info = s?.item && typeof s.item === 'object' ? s.item : (s || {}), t = info.type || s?.type || 'step';
      const code = info.exit_code ?? info.exitCode ?? s?.exit_code ?? s?.exitCode, dur = fDur(info.duration_ms ?? info.durationMs ?? s?.duration_ms ?? s?.durationMs);
      const err = Boolean(info.is_error || /failed|error/.test(info.status || '') || (typeof code === 'number' && code > 0));
      const ok = !err && (info.status === 'completed' || s?.event === 'item.completed' || code === 0), st = info.status || (s?.event === 'item.started' ? 'running' : '');
      return stepCard(t === 'tool_use' ? (info.name || 'Tool') : (LBL[t] || t), err ? ' negative' : ok ? ' positive' : '', mm(st) + tag(typeof code === 'number' && `exit ${code}`, ` mono${code > 0 ? ' negative' : ''}`) + mm(dur, 1), bodyOf(info, t), `step-${i}`, err);
    }).join('')) : pM('No tool steps yet.'));
  }
  function rDiff(diff) {
    if (!diff || diff.error) return `<p class="notice error">${esc(diff?.error || 'Diff unavailable.')}</p>`;
    const files = diff.changedFiles || []; if (!files.length && !diff.diff) return pM('Working tree clean.');
    let adds = 0, dels = 0; const seen = new Set();
    const lines = diff.diff ? diff.diff.split('\n').map(l => {
      const gm = l.match(/^diff --git .+? "?b\/(.+?)"?$/), p3 = l.startsWith('+++ ');
      const k = gm || p3 || /^(?:--- |index |new |del)/.test(l) ? 'file' : l.startsWith('@@') ? 'hunk' : l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : '';
      if (k === 'add') adds++; else if (k === 'del') dels++;
      let anc = '';
      if (gm || p3) { const p = norm(gm ? gm[1] : l.slice(4)); if (p && p !== '/dev/null' && !seen.has(p)) { seen.add(p); anc = p; } }
      return `<div class="diff-line${k ? ` ${k}` : ''}"${anc ? ` data-diff-anchor="${esc(anc)}"` : ''}>${esc(l)}</div>`;
    }).join('') : '';
    return cl(`<span class="eyebrow">${pl(files.length, 'changed file')}</span>${tag(adds && `+${adds}`, ' positive mono')}${tag(dels && `-${dels}`, ' negative mono')}${tag(diff.truncated && 'Truncated')}`)
      + (files.length ? `<ul class="changed-files">${files.map(f => `<li><button type="button" class="ghost-btn mono" data-diff-file="${esc(norm(f))}">${esc(f)}</button></li>`).join('')}</ul>` : '')
      + (diff.truncated ? pM('Truncated — open worktree for full diff.') : '') + (lines ? `<div class="diff-view">${lines}</div>` : pM('No text diff.'));
  }
  function rDirect(m) {
    const items = detail?.directMessages || [], agy = m.engine === 'antigravity';
    if (!logged || !items.length) return put(hEl, agy ? '' : pM(logged ? 'Off-board private chat. Ctrl+Enter sends.' : 'Loading…'));
    put(hEl, items.map(it => `<article class="direct-entry">${cl(`<strong>You → ${esc(name)}</strong>${mm(fTime(it.timestamp || it.time), 1)}`)}<p>${esc(it.request || '')}</p><strong>${esc(name)} → You</strong><p${it.error ? ' style="color:var(--sw-error)"' : ''}>${esc(it.reply || it.error || 'Waiting…')}</p></article>`).join(''));
  }
  function rPrev() {
    const eng = eSel.value, vId = vSel.value; if (!eng) return put(prev, '');
    const m = cur(), sp = provOf(eng)?.variants?.find(v => v.id === vId), vis = visOf(eng, vId);
    const same = Boolean(m && m.engine === eng && (!vId || m.variant === vId));
    const meta = [sp?.model && `model: ${sp.model}`, sp?.profile && `profile: ${sp.profile}`, sp?.reasoningEffort && `effort: ${sp.reasoningEffort}`].filter(Boolean).join(' · ') || (sp ? 'CLI default' : c.engineLabel(eng));
    put(prev, `${tile(vis, 'sm')}<div>${cl(`${dot(hex(vis.accent, '#9bb9ed'))}<strong class="mono">${esc(vId || c.engineLabel(eng))}</strong>${tag(same && 'Current')}`)}${mm(meta, 0, 'small')}</div>`);
  }
  function updateChoices() {
    const m = cur(); if (!m) return;
    c.fillEngines(eSel, dirty ? eSel.value : m.engine, true); c.fillVariants(vSel, eSel.value, dirty ? vSel.value : m.variant);
    if (swBtn) swBtn.disabled = !vSel.value; rPrev();
  }
  const setVis = (id, v) => { $(id).hidden = !v; };
  function render() {
    const m = cur(); if (!m) return;
    $('inspector-title').textContent = m.name;
    const vis = visOf(m.engine, m.variant, m.visual), st = m.stepCount || detail?.summary?.steps?.length || 0, u = m.usage || detail?.summary?.usage, tok = Number(u?.input_tokens || 0) + Number(u?.output_tokens || 0);
    const stats = [m.branch || m.mode || 'Workspace', pl(m.turnCount || 0, 'turn'), st && pl(st, 'step'), tok > 0 && `${fTok(tok)} tok`].filter(Boolean).join(' · ');
    put($('inspector-member'), `${tile(vis, 'md', m.status)}<div>${cl(`${status(m.status)}<span class="tag mono">${dot(hex(vis.accent))}${esc(m.variant || c.engineLabel(m.engine))}</span>`)}${mm(stats, 0, 'small')}</div>`);
    erEl.hidden = !m.error; erEl.textContent = m.error || ''; updateChoices();
    const on_ = m.status !== 'killed' && !c.getSwarm()?.closed, nat = Boolean(m.conversationId && navFn());
    setVis('worker-controls', on_ || nat); dForm.hidden = m.engine === 'antigravity' || !on_;
    sForm.hidden = $('worker-retry').hidden = $('worker-kill').hidden = !on_; setVis('worker-native', nat);
    if (!detail) return;
    const cmd = detail.takeoverCommand; setVis('takeover', cmd);
    $('takeover-shell').textContent = `${cmd?.startsWith('Set-Location ') ? 'PowerShell' : 'POSIX shell'} · ${m.workspace || ''}`;
    $('takeover-command').textContent = cmd || '';
    if (tab === 'stream') rStream(); else if (tab === 'diff') put(dEl, rDiff(detail.diff)); else rDirect(m);
  }
  async function refresh({ force = false } = {}) {
    if (!name || doc.hidden || (busy && !force)) return;
    const tok = ++gen, diff = tab === 'diff'; busy = true;
    try {
      const d = await req(c.query('/api/worker', scoped({ name, include_diff: diff ? '1' : '0', log_limit: diff ? '0' : '100' })));
      if (tok !== gen) return;
      if (diff && logged && detail) for (const k of ['logs', 'directMessages', 'nativeTranscript']) d[k] = detail[k];
      else if (!diff) { logged = true; if (detail?.diff) d.diff = detail.diff; }
      if (JSON.stringify(detail) !== JSON.stringify(d)) { detail = d; render(); }
    } catch (e) { if (tok === gen) { erEl.textContent = e.message; erEl.hidden = false; } }
    finally { if (tok === gen) busy = false; }
  }
  const resetState = () => { exp.clear(); detail = null; logged = false; };
  const selectTab = next => { tab = next; setTab(next); if (next === 'diff' && !detail?.diff) put(dEl, pM('Loading…')); else if (detail) render(); if (name) void refresh({ force: true }); };
  function open(worker, view = 'stream') {
    if (!worker || worker === 'coordinator' || !getMember(worker)) return;
    if (!name || !el.contains(doc.activeElement)) opener = doc.activeElement;
    if (name !== worker) { dForm.reset(); sForm.reset(); resetState(); dirty = false; put(dEl, ''); put(sEl, pM('Loading…')); put(hEl, ''); $('takeover').hidden = true; kSel.value = getMember(worker).engine === 'antigravity' ? 'native' : 'steps'; }
    name = worker; el.hidden = false; ensureP(); layout(); selectTab(view); render(); clBtn.focus({ preventScroll: true });
  }
  function close({ restoreFocus = true } = {}) {
    if (!name) return;
    gen++; busy = false; name = ''; resetState(); el.hidden = true; layout();
    if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true });
  }
  async function act(a, worker = name, payload = {}) { if (!worker) return; const res = await req('/api/worker/action', 'POST', scoped({ name: worker, action: a, ...payload })); await c.onChange(); await refresh({ force: true }); return res; }
  const setTab = c.bindTabs('[data-inspect]', 'inspect', 'inspect-', selectTab);
  bg.tabIndex = -1;
  on(nar, 'change', layout); on(bg, 'click', close); on(clBtn, 'click', close);
  on('worker-refresh', 'click', () => void refresh({ force: true })); on(kSel, 'change', rStream);
  on('takeover-copy', 'click', () => void c.copy(detail?.takeoverCommand));
  on(sEl, 'click', ev => { const b = ev.target.closest('[data-step-toggle]'); if (!b) return; const k = b.dataset.stepToggle; exp.has(k) ? exp.delete(k) : exp.add(k); rStream(); });
  on(dEl, 'click', ev => {
    const b = ev.target.closest('[data-diff-file]'); if (!b) return;
    const t = b.dataset.diffFile, a = qa(dEl, '[data-diff-anchor]'), da = x => x.dataset.diffAnchor;
    const m = a.find(x => da(x) === t) || a.find(x => da(x).endsWith(`/${t}`) || t.endsWith(`/${da(x)}`));
    if (!m) return toast(`No hunk for ${t}`);
    m.scrollIntoView({ block: 'start', behavior: red.matches ? 'auto' : 'smooth' });
    m.style.background = 'color-mix(in srgb,var(--sw-primary) 22%,transparent)'; setTimeout(() => { m.style.background = ''; }, 900);
  });
  on(eSel, 'change', () => { dirty = true; updateChoices(); }); on(vSel, 'change', () => { dirty = true; rPrev(); });
  on(dTxt, 'keydown', ev => { if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') { ev.preventDefault(); dForm.requestSubmit(); } });
  on(el, 'keydown', ev => {
    if (ev.key === 'Escape' && !$('confirm').open) { ev.preventDefault(); close(); }
    if (ev.key !== 'Tab' || !nar.matches) return;
    const ks = qa(el, 'button,select,textarea,input').filter(x => !x.disabled && x.tabIndex >= 0 && x.getClientRects().length);
    const edge = ev.shiftKey ? ks[0] : ks.at(-1);
    if (doc.activeElement === edge) { ev.preventDefault(); (ev.shiftKey ? ks.at(-1) : ks[0])?.focus(); }
  });
  on(dForm, 'submit', ev => c.submit(ev, async () => { const text = dTxt.value.trim(); if (!text) return; const res = await req('/api/direct', 'POST', scoped({ name, text })); if (!res.queued) throw new Error(`Direct unavailable: ${res.reason || 'inactive'}`); dTxt.value = ''; toast('Direct queued.'); await refresh({ force: true }); }));
  on(sForm, 'submit', ev => c.submit(ev, async () => { if (!vSel.value) return; dirty = false; await act('switch', name, { engine: eSel.value, variant: vSel.value, resetSession: $('reset-session').checked }); $('reset-session').checked = false; toast('Variant updated.'); }));
  on('worker-retry', 'click', async ev => { const b = ev.currentTarget; b.disabled = true; try { await act('retry'); toast('Retry sent.'); } catch (e) { toast(e.message); } finally { b.disabled = false; } });
  on('worker-native', 'click', () => { const id = cur()?.conversationId; if (id) navFn()?.(id); });
  on('worker-kill', 'click', async () => { const w = name; if (!await c.ask(`Kill ${w}?`, 'Stop worker and remove worktree?', 'Kill') || w !== name) return; try { await act('kill', w); toast(`Stopped ${w}.`); } catch (e) { toast(e.message); } });
  return { open, close, refresh, render, updateChoices };
}
window.BetterSwarmInspector = { createInspector };
})();
