/* SPDX-License-Identifier: MIT — Better Swarm External Agents panel. */
(() => {
'use strict';
const CASTES = { codex: 'White Bee', claude: 'Amber Bee', antigravity: 'Purple Bee', dsh: 'Blue Whale', opencode: 'Obsidian Bee', pi: 'Sage Bee' };
const ORDER = Object.keys(CASTES);
const ACCENTS = '#9bb9ed #f4ba8d #b5a0ef #7acbd1 #ddb4d8 #6fc274'.split(' ');
const COLORS = '#b2cf86 #7acbd1 #f4ba8d #d58363 #a78bfa #4b9cdd #262934'.split(' ');
const LEVELS = 'none minimal low medium high xhigh max ultra'.split(' ');
const ID_A = 'required maxlength="64" pattern="[a-z0-9][a-z0-9_.\\-]*"';
const SW = 'width:18px;height:18px;min-height:0;padding:0;border-radius:50%;background:';
let cached = [];
const hex = (v, fb) => (/^#[0-9a-f]{6}$/i.test(v || '') ? v : fb);
const pl = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const rk = id => ORDER.indexOf(id) + 1 || 99;
const sort = l => [...l].sort((a, b) => rk(a.id) - rk(b.id) || String(a.id).localeCompare(String(b.id)));
const pick = l => (l.find(e => e.id === 'codex' && e.available && e.enabled) || l.find(e => e.available && e.enabled) || l.find(e => e.id === 'codex') || l[0])?.id || '';
const caste = e => CASTES[e.id] || (e.visual?.creature === 'whale' ? 'Custom Whale' : 'Custom Bee');
const argsOf = v => { try { const p = JSON.parse(v?.trim() || '[]'); if (Array.isArray(p) && p.every(x => typeof x === 'string')) return p; } catch {} throw new Error('Args must be a JSON string array.'); };

function createAgents(c) {
  const { $, esc, sprite, request: req, toast, getProviders: reload } = c;
  const [fam, det, ed] = ['agent-families', 'agent-detail', 'agent-editor'].map($), cache = new WeakMap();
  const put = c.setHTML || ((el, h) => { if (el && cache.get(el) !== h) { cache.set(el, h); el.innerHTML = h; } });
  const on = (el, ev, fn) => el.addEventListener(ev, fn);
  let list = [], sel = '', init = false;
  const cur = () => list.find(p => p.id === sel), vsOf = e => e?.variants || [];
  const cl = h => `<div class="cluster">${h}</div>`;
  const tile = (visual, size = 'md', id = '') => `<span class="sprite-tile"${id ? ` id="${id}"` : ''}>${sprite({ visual, size })}</span>`;
  const dot = (col, id = '') => `<span class="accent-dot"${id ? ` id="${id}"` : ''} style="background:${col}"></span>`;
  const sw = (a, l) => `<label class="switch"><input type="checkbox" role="switch" ${a}><span class="switch-track" aria-hidden="true"></span><span>${l}</span></label>`;
  const pill = (h, t = '') => (h ? `<span class="variant-pill mono"${t ? ` title="${esc(t)}"` : ''}>${h}</span>` : '');
  const btn = (t, a = '', k = '') => `<button type="button"${k ? ` class="${k}"` : ''}${a ? ` ${a}` : ''}>${t}</button>`;
  const close = () => { ed.hidden = true; put(ed, ''); }, vReq = (m, b) => req('/api/providers/variant', m, b), done = async m => { close(); await reload(); toast(m); };
  const fields = rows => rows.map(([l, n, v, a]) => `<label>${l}${Array.isArray(a) ? `<select name="${n}">${a.map(([k, t]) => `<option value="${esc(k)}"${v === k ? ' selected' : ''}>${esc(t)}</option>`).join('')}</select>` : `<input name="${n}" value="${esc(v || '')}" ${a || 'maxlength="160"'}>`}</label>`).join('');

  function card(e, v) {
    const ac = hex(v.accent, '#9bb9ed'), args = v.extraArgs || [], src = v.source || 'builtin', vid = esc(v.id), en = v.enabled;
    const pills = pill(v.model ? `model: ${esc(v.model)}` : 'CLI default') + pill(v.profile && `profile: ${esc(v.profile)}`) + pill(v.reasoningEffort && `effort: ${esc(v.reasoningEffort)}`) + pill(args.length && pl(args.length, 'arg'), args.join(' '));
    const act = (a, t, k = '') => btn(t, `data-variant="${a}" data-id="${vid}"`, `ghost-btn${k}`);
    return `<article class="variant surface${en ? '' : ' disabled'}"><div class="variant-head">${tile({ ...e.visual, accent: ac })}<div><h3>${dot(ac)}<span class="mono">${vid}</span></h3>${v.label ? `<span class="muted">${esc(v.label)}</span>` : ''}</div><span class="tag${src === 'custom' ? ' positive' : ''}">${esc(src)}</span></div><div class="variant-meta">${pills}</div><div class="variant-actions">${sw(`data-enable="${vid}" aria-label="Enable ${vid}" ${en ? 'checked' : ''}`, en ? 'Active' : 'Off')}${cl(act('edit', 'Edit') + act('duplicate', 'Duplicate') + (src === 'custom' ? act('delete', 'Delete', ' danger') : ''))}</div></article>`;
  }
  function render() {
    put(fam, sort(list).map(e => {
      const vs = vsOf(e), [st, k] = !e.enabled ? ['Disabled', ''] : e.native ? ['Native', ' positive'] : e.available ? ['On PATH', ' positive'] : ['Missing CLI', ''];
      return btn(`${tile(e.visual)}<span><strong>${esc(c.engineLabel(e.id))}</strong><small class="muted">${pl(vs.length, 'variant')} · ${vs.filter(v => v.enabled).length} active</small></span><span class="tag${k}">${st}</span>`, `data-family="${esc(e.id)}" aria-pressed="${sel === e.id}" aria-controls="agent-detail"`, 'surface family');
    }).join('') + btn('<b aria-hidden="true">+</b><span><strong>Add Custom CLI</strong><small class="muted">Custom CLI</small></span>', 'data-custom', 'surface family family-add'));
    const eng = cur(); det.hidden = !eng; if (!eng) return put(det, '');
    const vs = vsOf(eng);
    put(det, `<div class="agent-shelf-head">${cl(`${tile(eng.visual, 'sm')}<div><h2>${esc(c.engineLabel(eng.id))} · ${esc(caste(eng))} variants</h2><p class="muted mono">${esc(eng.bin || 'Host')} · ${vs.filter(v => v.enabled).length}/${vs.length} active</p></div>`)}${btn('+ New Variant', 'data-variant="new"', 'primary')}</div><div class="variants">${vs.map(v => card(eng, v)).join('') || '<p class="muted">No variants yet.</p>'}</div>`);
  }
  function editForm(eng, act, v = {}) {
    const cus = !eng, edit = act === 'edit', cdx = eng?.id === 'codex', pal = cus ? COLORS : ACCENTS, col0 = cus ? COLORS[0] : hex(v.accent, ACCENTS[vsOf(eng).length % ACCENTS.length]);
    const id0 = cus ? '' : edit ? (v.id || '') : act === 'duplicate' ? `${v.id}-copy` : '', idL = id0 || (cus ? 'my-cli' : `${eng.id}-variant`), colN = cus ? 'color' : 'accent', fId = cus ? 'custom-form' : 'variant-form';
    const title = cus ? 'Add Custom CLI' : edit ? 'Edit Variant' : act === 'duplicate' ? 'Duplicate Variant' : 'New Variant';
    const rows = cus
      ? [['Engine ID','id','',`${ID_A} placeholder="my-cli"`],['Executable','bin','','required'],['Creature','creature','bee',[['bee','Bee'],['whale','Whale']]],['Prompt','promptMode','stdin',[['stdin','Stdin'],['arg','Argument']]],['Output','outputFormat','text',[['text','Plain text'],['ndjson','JSON lines']]]]
      : [['Variant ID','id',id0,`${ID_A}${edit ? ' readonly' : ''}`],['Label','label',v.label],['Model','model',v.model,'maxlength="160" placeholder="CLI default"'],...(cdx ? [['Profile','profile',v.profile],['Effort','reasoningEffort',v.reasoningEffort || '',[['','CLI default'],...LEVELS.map(l => [l, l])]]] : [])];
    const visOf = (col, f) => (cus ? { creature: f?.elements.creature?.value === 'whale' ? 'whale' : 'bee', color: col } : { ...eng.visual, accent: col });
    const sws = pal.map(col => btn('', `data-swatch="${col}" title="${col}" style="${SW}${col}"`)).join('');
    const foot = cus ? '<p class="muted">Use <code>{{prompt}}</code> for arg input.</p>' : sw(`name="enabled" ${v.enabled !== false ? 'checked' : ''}`, 'Enabled');
    put(ed, `<form id="${fId}" class="surface editor agent-form"><div class="agent-shelf-head">${cl(`${tile(visOf(col0), 'lg', 'ed-sprite')}<div><h2>${title}</h2><p class="muted mono"><span id="ed-id">${esc(idL)}</span> · ${dot(col0, 'ed-dot')} <span id="ed-hex">${col0}</span></p></div>`)}${btn('×', 'data-cancel aria-label="Close"', 'icon-button')}</div><div class="form-grid">${fields(rows)}<div style="display:grid;gap:4px"><label for="ed-col">${cus ? 'Body color' : 'Accent'}</label>${cl(`<input id="ed-col" type="color" name="${colN}" value="${col0}" style="width:34px;padding:2px">${sws}`)}</div></div><label>${cus ? 'Arguments' : 'Extra arguments'} (JSON)<textarea name="${cus ? 'args' : 'extraArgs'}" rows="2" spellcheck="false">${esc(cus ? '[]' : JSON.stringify(v.extraArgs || []))}</textarea></label>${foot}<div class="form-foot">${btn('Cancel', 'data-cancel', 'ghost-btn')}<button type="submit" class="primary">${cus ? 'Save CLI' : 'Save Variant'}</button></div></form>`);
    ed.hidden = false; ed.querySelector('input:not([readonly]),select,textarea')?.focus(); ed.scrollIntoView({ block: 'nearest' });
    const f = $(fId), colEl = f.elements[colN], idEl = f.elements.id;
    const sync = () => {
      const col = hex(colEl.value, col0), lc = col.toLowerCase();
      $('ed-sprite').innerHTML = sprite({ visual: visOf(col, f), size: 'lg' }); $('ed-dot').style.background = col; $('ed-hex').textContent = col; $('ed-id').textContent = idEl?.value.trim() || idL;
      for (const b of f.querySelectorAll('[data-swatch]')) { const h = b.dataset.swatch === lc; b.setAttribute('aria-pressed', String(h)); b.style.boxShadow = h ? '0 0 0 2px var(--sw-primary)' : ''; }
    };
    sync(); on(f, 'input', sync); on(f, 'change', sync);
    on(f, 'click', ev => { const b = ev.target.closest('[data-swatch]'); if (b) { colEl.value = b.dataset.swatch; sync(); } });
    on(f, 'submit', ev => c.submit(ev, async () => {
      const d = new FormData(ev.target), g = k => d.get(k).trim(), id = g('id');
      if (cus) { await req('/api/providers/custom', 'POST', { provider: { id, bin: g('bin'), promptMode: d.get('promptMode'), outputFormat: d.get('outputFormat'), args: argsOf(d.get('args')), visual: { creature: d.get('creature') === 'whale' ? 'whale' : 'bee', color: hex(d.get('color'), col0) } } }); sel = id; init = true; }
      else await vReq('POST', { engine: eng.id, variant: { id, label: g('label'), model: g('model') || null, extraArgs: argsOf(d.get('extraArgs')), accent: hex(d.get('accent'), col0), enabled: d.has('enabled'), ...(cdx ? { profile: g('profile') || null, reasoningEffort: d.get('reasoningEffort') || null } : {}) } });
      await done(`Saved ${id}`);
    }));
  }
  on($('refresh-agents'), 'click', () => void reload().catch(e => toast(e.message)));
  on(fam, 'click', ev => { const b = ev.target.closest('button'); if (!b) return; if (b.hasAttribute('data-custom')) return editForm(null); sel = sel === b.dataset.family ? '' : b.dataset.family; init = true; close(); render(); [...fam.children].find(x => x.dataset.family === b.dataset.family)?.focus({ preventScroll: true }); });
  on(ed, 'click', ev => { if (ev.target.closest('[data-cancel]')) close(); });
  on(ed, 'keydown', ev => { if (ev.key === 'Escape') { ev.preventDefault(); close(); } });
  on(det, 'click', async ev => {
    const b = ev.target.closest('[data-variant]'), e = b && cur(), v = vsOf(e).find(i => i.id === b.dataset.id); if (!e) return;
    if (b.dataset.variant !== 'delete') return editForm(e, b.dataset.variant, v);
    if (!v || !await c.ask('Delete variant?', `Remove override for ${v.id}?`, 'Delete')) return;
    try { await vReq('DELETE', { engine: e.id, id: v.id }); await done(`Removed ${v.id}`); } catch (err) { toast(err.message); }
  });
  on(det, 'change', async ev => {
    const el = ev.target.closest('[data-enable]'), e = el && cur(), v = vsOf(e).find(i => i.id === el.dataset.enable); if (!v) return;
    el.disabled = true;
    try { await vReq('POST', { engine: e.id, variant: { id: v.id, enabled: el.checked } }); await reload(); toast(`${el.checked ? 'Enabled' : 'Disabled'} ${v.id}`); } catch (err) { el.checked = v.enabled; toast(err.message); } finally { el.disabled = false; }
  });
  return { update(v) { list = Array.isArray(v) ? v : []; cached = list; if (!init && list.length) { init = true; sel = pick(sort(list)); } else if (sel && !cur()) { sel = ''; close(); } render(); } };
}
window.BetterSwarmAgents = { createAgents, getCachedProviders: () => cached };
})();
