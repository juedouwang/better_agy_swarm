/* SPDX-License-Identifier: MIT */
(() => {
  'use strict';

  const ENGINE_ORDER = ['codex', 'claude', 'antigravity', 'opencode', 'dsh', 'pi'];
  const ENGINE_META = {
    codex: { name: 'Codex' },
    claude: { name: 'Claude' },
    antigravity: { name: 'Antigravity' },
    opencode: { name: 'OpenCode' },
    dsh: { name: 'DSH' },
    pi: { name: 'Pi' },
  };
  const ACCENTS = ['#6ba3f7', '#e69d5c', '#a98df0', '#60b8cc', '#8b96e8', '#7ac078'];
  const DEFAULT_CODEX_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'];
  const DEFAULT_CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  const DEFAULT_AGY_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  const NATIVE_AGY_TIERS = new Set(['inherit', 'pro', 'flash', 'flash_lite']);
  const CAP_LABEL = { readonly: '只读', workspace: '工作区读写', full: '完全放行' };
  const SOURCE_LABEL = { builtin: '内置', discovered: '自动发现', detected: '自动发现', custom: '自定义' };
  const CHEVRON_SVG = '<svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4 6l4 4 4-4" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>';

  let cachedProviders = [];
  let cachedCatalog = {};

  const safeHex = (v, fb) => (/^#[0-9a-f]{6}$/i.test(String(v || '').trim()) ? String(v).trim() : fb);
  const rankOf = (id) => {
    const i = ENGINE_ORDER.indexOf(id);
    return i >= 0 ? i : 99;
  };
  const sortEngines = (list) => [...list].sort((a, b) => rankOf(a.id) - rankOf(b.id) || String(a.id).localeCompare(String(b.id)));

  function normalizeCatalog(payload) {
    if (!payload || typeof payload !== 'object') return {};
    if (payload.engines && typeof payload.engines === 'object') return payload.engines;
    return payload;
  }

  function beeTileHtml(engineId, colorHex, size = 'md', idAttr = '', state = 'landed') {
    const hive = window.SwarmHive;
    const bg = hive?.tileBgForEngine ? hive.tileBgForEngine(engineId, colorHex) : 'background:var(--sw-fill)';
    const src = hive?.beeSrcForEngine ? hive.beeSrcForEngine(engineId, colorHex, state) : '';
    const [w, h] = size === 'lg' ? [44, 36] : size === 'sm' ? [22, 18] : [33, 27];
    return `<span class="bs-bee-tile sz-${size}"${idAttr ? ` id="${idAttr}"` : ''} style="${bg}" aria-hidden="true">${src ? `<img src="${src}" width="${w}" height="${h}" alt="">` : ''}</span>`;
  }

  function createAgents() {
    return {
      update(list) {
        if (Array.isArray(list)) cachedProviders = list;
      },
      loadCatalog: async () => ({ ok: true, catalog: cachedCatalog }),
      open() {},
    };
  }

  function createDivisions(host) {
    const { $, esc, request, scoped, toast, ask } = host;
    const gridEl = $('bs-divisions-grid');
    const resetBtn = $('bs-reset-divisions');
    const refreshBtn = $('bs-refresh-divisions');
    if (!gridEl) return { update() {}, load: async () => {}, open() {} };

    let divisions = [];
    let providers = [];
    let catalog = {};
    let openDept = '';
    let slotDraft = null;
    let engineFilter = '';
    let savingDept = '';
    let catalogLoaded = false;
    let catalogLoading = false;
    let catalogVersion = 0;
    let stripScrollLeft = 0;
    let lastRenderSig = '';
    let docListenerBound = false;

    const engineLabel = (id) => ENGINE_META[id]?.name || providers.find((p) => p.id === id)?.label || id || 'CLI';
    const capLabel = (c) => CAP_LABEL[c] || c || '默认';

    function closeShelf() {
      if (!openDept) return;
      openDept = '';
      slotDraft = null;
      engineFilter = '';
      stripScrollLeft = 0;
      render();
    }

    function ensureDocListener() {
      if (docListenerBound) return;
      docListenerBound = true;
      document.addEventListener('click', (ev) => {
        if (!openDept || ev.target?.isConnected === false) return;
        if (ev.target?.closest?.('dialog, .bs-div-shelf, [data-div-toggle], [data-div-reset], [data-div-remove], #bs-refresh-divisions, #bs-reset-divisions')) return;
        closeShelf();
      });
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && openDept && !$('confirm')?.open && !$('add-dialog')?.open) {
          ev.preventDefault();
          closeShelf();
        }
      });
    }

    function syncSlotDraft() {
      if (!openDept || !slotDraft?.slot?.id) return;
      const dept = divisions.find((d) => d.id === openDept);
      const updated = dept?.slots?.find((s) => s.id === slotDraft.slot.id) || null;
      if (!updated) {
        openDept = '';
        slotDraft = null;
        engineFilter = '';
        stripScrollLeft = 0;
        return;
      }
      if (Boolean(updated.isDefault) !== Boolean(slotDraft.slot.isDefault)) {
        slotDraft.isDefault = Boolean(updated.isDefault);
      }
      slotDraft.slot = updated;
    }

    async function load() {
      try {
        const res = await request(host.query('/api/divisions', scoped()));
        if (Array.isArray(res?.divisions)) {
          divisions = res.divisions;
          syncSlotDraft();
          render();
        }
      } catch (err) {
        toast(`加载分工配置失败：${err.message}`);
      }
    }

    async function loadCatalog({ refresh = false } = {}) {
      if (catalogLoading && !refresh) return;
      catalogLoading = true;
      if (openDept) render();
      if (refreshBtn) {
        refreshBtn.disabled = true;
        refreshBtn.textContent = '↻ 刷新中…';
      }
      try {
        const res = await request(refresh ? '/api/providers/models?refresh=1' : '/api/providers/models');
        catalog = normalizeCatalog(res);
        cachedCatalog = catalog;
        catalogLoaded = true;
        catalogVersion += 1;
        if (openDept) render();
      } catch (err) {
        if (refresh) toast(`刷新模型目录失败：${err.message}`);
      } finally {
        catalogLoading = false;
        if (refreshBtn) {
          refreshBtn.disabled = false;
          refreshBtn.textContent = '↻ 刷新可用模型';
        }
        if (openDept) render();
      }
    }

    function effortsFor(engId, modelId) {
      if (!engId) return [];
      if (engId === 'antigravity' && (!modelId || NATIVE_AGY_TIERS.has(modelId))) return [];
      const models = Array.isArray(catalog[engId]?.models) ? catalog[engId].models : [];
      const hit = modelId ? models.find((m) => m.id === modelId) : null;
      if (Array.isArray(hit?.supportedEfforts) && hit.supportedEfforts.length) return hit.supportedEfforts;
      if (engId === 'codex') return DEFAULT_CODEX_EFFORTS;
      if (engId === 'claude') return DEFAULT_CLAUDE_EFFORTS;
      if (engId === 'antigravity' && modelId && !NATIVE_AGY_TIERS.has(modelId)) return DEFAULT_AGY_EFFORTS;
      return [];
    }

    function isStrainSelected(dept, item) {
      const a = dept.assignment;
      if (!a || a.engine !== item.engine) return false;
      if (item.variant) {
        return a.variant === item.variant && (!a.profile || !item.profile || a.profile === item.profile);
      }
      if (!item.model && !item.profile) return false;
      return !a.variant
        && (item.model ? a.model === item.model : !a.model)
        && (item.profile ? a.profile === item.profile : !a.profile);
    }

    function collectStrains(dept) {
      const ready = sortEngines(providers).filter((p) => p.enabled !== false && (p.native || p.available));
      const allItems = [];
      const engineCounts = [];

      for (const eng of ready) {
        const engItems = [];
        const seenModels = new Set();
        const cat = catalog[eng.id] || {};
        const catModels = Array.isArray(cat.models) ? cat.models : [];
        const modelMap = new Map(catModels.map((m) => [m.id, m]));
        const color = eng.visual?.color;

        for (const v of (eng.variants || []).filter((x) => x.enabled !== false)) {
          if (v.model) seenModels.add(`${v.model}::${v.profile || ''}`);
          const mInfo = v.model ? modelMap.get(v.model) : null;
          const isNativeTier = eng.id === 'antigravity' && NATIVE_AGY_TIERS.has(v.model);
          const title = v.label || v.model || v.id;
          const subtitle = [
            v.model || 'CLI 默认',
            v.reasoningEffort || mInfo?.defaultEffort,
            v.profile ? `profile:${v.profile}` : '',
          ].filter(Boolean).join(' · ');
          const item = {
            engine: eng.id,
            engineName: engineLabel(eng.id),
            color,
            accent: safeHex(v.accent || eng.visual?.accent, ACCENTS[0]),
            variant: v.id,
            model: v.model || '',
            profile: v.profile || '',
            effort: v.reasoningEffort || '',
            title,
            subtitle,
            badge: isNativeTier ? 'Host 原生' : (SOURCE_LABEL[v.source] || ''),
            badgeTone: isNativeTier ? 'info' : '',
          };
          item.selected = isStrainSelected(dept, item);
          engItems.push(item);
        }

        for (const m of catModels) {
          if (!m?.id || m.hidden || seenModels.has(`${m.id}::`)) continue;
          seenModels.add(`${m.id}::`);
          const isNativeTier = eng.id === 'antigravity' && NATIVE_AGY_TIERS.has(m.id);
          const title = m.label || m.id;
          const eff = !isNativeTier ? (m.defaultEffort || '') : '';
          const item = {
            engine: eng.id,
            engineName: engineLabel(eng.id),
            color,
            accent: safeHex(eng.visual?.accent, ACCENTS[0]),
            variant: '',
            model: m.id,
            profile: '',
            effort: eff,
            title,
            subtitle: [m.id !== title ? m.id : '', eff, m.group || 'CLI /model'].filter(Boolean).join(' · '),
            badge: m.group || 'CLI /model',
            badgeTone: '',
          };
          item.selected = isStrainSelected(dept, item);
          engItems.push(item);
        }

        for (const prof of Array.isArray(cat.profiles) ? cat.profiles : []) {
          const pName = prof?.name || prof?.id;
          if (!pName || engItems.some((it) => it.profile === pName)) continue;
          const pModel = prof.model || '';
          const item = {
            engine: eng.id,
            engineName: engineLabel(eng.id),
            color,
            accent: safeHex(eng.visual?.accent, ACCENTS[0]),
            variant: '',
            model: pModel,
            profile: pName,
            effort: prof.reasoningEffort || '',
            title: `Profile · ${pName}`,
            subtitle: [pModel || 'Profile', prof.reasoningEffort].filter(Boolean).join(' · '),
            badge: 'Profile',
            badgeTone: '',
          };
          item.selected = isStrainSelected(dept, item);
          engItems.push(item);
        }

        if (engItems.length) {
          engineCounts.push({ id: eng.id, name: engineLabel(eng.id), count: engItems.length });
          allItems.push(...engItems);
        }
      }

      const filtered = engineFilter ? allItems.filter((it) => it.engine === engineFilter) : allItems;
      return { items: filtered, totalCount: allItems.length, engineCounts };
    }

    function renderSlotFields(d) {
      const { slot, slotLabel, keywords } = slotDraft;
      const presets = (d.presets || []).map(p => `<button type="button" class="bs-shelf-pill" data-slot-preset="${esc(p.id)}">${esc(p.label)}</button>`).join('');
      return `<div class="bs-slot-fields">
        ${presets ? `<div class="bs-slot-presets" role="group" aria-label="常用专长">${presets}</div>` : ''}
        <label>专长名称 <input data-slot-field="slotLabel" value="${esc(slotLabel)}" maxlength="120" placeholder="如：前端界面" required></label>
        <label>匹配关键词 <input data-slot-field="keywords" value="${esc(keywords)}" placeholder="如：前端，UI，CSS"></label>
        ${slot ? `<small class="bs-muted">当前品系 · ${esc(slot.modelLabel || slot.model || slot.variant || engineLabel(slot.engine))}</small>` : ''}
      </div>`;
    }

    function renderSlotControls() {
      const { slot, strain, reasoningEffort, isDefault } = slotDraft;
      const picked = strain || slot;
      const efforts = effortsFor(picked?.engine, picked?.model);
      const options = [...new Set([...efforts, reasoningEffort].filter(Boolean))];
      return `<div class="bs-slot-controls">
        <label class="bs-slot-effort">思考强度 <div class="bs-select"><select data-slot-field="reasoningEffort"${options.length ? '' : ' disabled'}>
          <option value="">模型默认</option>${options.map(ef => `<option value="${esc(ef)}"${reasoningEffort === ef ? ' selected' : ''}>${esc(ef)}</option>`).join('')}
        </select></div></label>
        <label class="bs-slot-default"><input type="checkbox" role="switch" data-slot-field="isDefault"${isDefault ? ' checked' : ''}>设为部门默认</label>
        <button type="button" class="bs-primary-btn sm" data-slot-save${savingDept || !picked ? ' disabled' : ''}>${savingDept ? '正在保存…' : '保存蜂位'}</button>
      </div>`;
    }

    function renderShelf(d, slotIdx = 0) {
      const source = slotDraft ? { assignment: slotDraft.strain || slotDraft.slot } : d;
      const { items, totalCount, engineCounts } = collectStrains(source);
      const isDefault = !d.assignment;
      const filterPills = [
        `<button type="button" class="bs-shelf-pill${engineFilter === '' ? ' is-active' : ''}" data-eng-filter="" aria-pressed="${engineFilter === ''}">全部 <span>${totalCount}</span></button>`,
        ...engineCounts.map((e) => `<button type="button" class="bs-shelf-pill${engineFilter === e.id ? ' is-active' : ''}" data-eng-filter="${esc(e.id)}" aria-pressed="${engineFilter === e.id}">${esc(e.name)} <span>${e.count}</span></button>`),
      ].join('');

      const defaultCard = `<button type="button" class="bs-strain-card is-default${isDefault ? ' is-selected' : ''}" data-div-pick="${esc(d.id)}" data-eng="" data-var="" data-model="" data-profile="" data-effort="" data-label="">
        <div class="bs-strain-top">
          ${beeTileHtml('queen', '#f5bd38', 'sm', '', 'landed')}
          <span class="bs-strain-eng">默认策略</span>
          ${isDefault ? '<span class="bs-check">✓</span>' : ''}
        </div>
        <strong class="bs-strain-name">👑 蜂王自动分工</strong>
        <span class="bs-strain-sub">不锁定蜂种 · 由蜂王动态指派</span>
      </button>`;

      const strainCards = items.map((s) => `<button type="button" class="bs-strain-card${s.selected ? ' is-selected' : ''}"
          data-div-pick="${esc(d.id)}"
          aria-pressed="${s.selected}"${savingDept ? ' disabled' : ''}
          data-eng="${esc(s.engine)}"
          data-var="${esc(s.variant)}"
          data-model="${esc(s.model)}"
          data-profile="${esc(s.profile)}"
          data-effort="${esc(s.effort)}"
          data-label="${esc(s.title)}"
          style="--strain-accent:${esc(s.accent)}"
          title="${esc(`${s.engineName} · ${s.title}${s.subtitle ? ' (' + s.subtitle + ')' : ''}`)}">
          <div class="bs-strain-top">
            ${beeTileHtml(s.engine, s.color, 'sm')}
            <span class="bs-strain-eng">${esc(s.engineName)}</span>
            ${s.badge ? `<span class="bs-tag ${esc(s.badgeTone)}">${esc(s.badge)}</span>` : ''}
            ${s.selected ? '<span class="bs-check">✓</span>' : ''}
          </div>
          <strong class="bs-strain-name">${esc(s.title)}</strong>
          <span class="bs-strain-sub mono">${esc(s.subtitle || 'CLI 默认')}</span>
        </button>`).join('');

      let effortHtml = '';
      if (!slotDraft && d.effectiveMode === 'assigned' && d.resolved) {
        const res = d.resolved;
        const efforts = effortsFor(res.engine, res.model);
        if (efforts.length) {
          const curEff = res.reasoningEffort || '';
          const effButtons = [
            `<button type="button" class="bs-effort-pill${curEff === '' ? ' is-active' : ''}" data-div-effort="" aria-pressed="${curEff === ''}">默认</button>`,
            ...efforts.map((ef) => `<button type="button" class="bs-effort-pill mono${curEff === ef ? ' is-active' : ''}" data-div-effort="${esc(ef)}" aria-pressed="${curEff === ef}">${esc(ef)}</button>`),
          ].join('');
          effortHtml = `<div class="bs-shelf-effort">
            <span class="bs-shelf-effort-lbl">思考强度 (Effort)</span>
            <div class="bs-shelf-effort-pills">${effButtons}</div>
          </div>`;
        }
      }

      const lockDesc = slotDraft
        ? '按任务关键词匹配蜂位，未命中时使用部门默认蜂位。'
        : '选定后将锁定该部门，并按所选蜂种与品系执行。';

      return `<div class="bs-div-shelf" data-div-shelf="${esc(d.id)}" data-shelf-slot="${slotIdx}" style="--div-accent:${safeHex(d.accent, ACCENTS[0])}">
        <div class="bs-shelf-head">
          <div class="bs-shelf-title">
            <strong>${esc(d.icon || '')} ${esc(d.name)} · ${slotDraft ? (slotDraft.slot ? '编辑蜂位' : '新增专长蜂位') : '选择品系'}</strong>
            <span class="bs-muted">${esc(lockDesc)}${catalogLoading && !catalogLoaded ? '（正在同步 CLI /model…）' : ''}</span>
          </div>
          <button type="button" class="icon-btn" data-shelf-close="1" aria-label="收起品系选择器" title="收起">✕</button>
        </div>
        ${slotDraft ? renderSlotFields(d) : ''}
        <div class="bs-shelf-filters" role="group" aria-label="按蜂种筛选">${filterPills}</div>
        <div class="bs-div-strip-wrap">
          <button type="button" class="bs-strip-nav prev" data-strip-scroll="-1" aria-label="向左滚动">‹</button>
          <div class="bs-div-strip" data-dept="${esc(d.id)}" data-filter="${esc(engineFilter)}" role="group" aria-label="${esc(d.name)}可用品系">${slotDraft ? '' : defaultCard}${strainCards || '<div class="bs-combo-empty">该蜂种暂无可用模型，请点击上方「刷新可用模型」。</div>'}</div>
          <button type="button" class="bs-strip-nav next" data-strip-scroll="1" aria-label="向右滚动">›</button>
        </div>
        ${slotDraft ? renderSlotControls() : effortHtml}
      </div>`;
    }

    function renderSlots(d) {
      const isNew = openDept === d.id && slotDraft && !slotDraft.slot;
      return `<div class="bs-slot-list">
        ${d.slots.map(slot => {
          const current = openDept === d.id && slotDraft?.slot?.id === slot.id;
          const modelLabel = slot.modelLabel || slot.model || slot.variant || 'CLI 默认';
          return `<div class="bs-slot-row">
            <button type="button" class="bs-slot-open" data-div-toggle="${esc(d.id)}" data-slot-edit="${esc(slot.id)}" aria-expanded="${current}"${savingDept ? ' disabled' : ''}>
              ${beeTileHtml(slot.engine, slot.visual?.color, 'sm', '', slot.ready === false ? 'error' : 'landed')}
              <span class="bs-slot-text">
                <span class="bs-slot-name">${esc(slot.label || slot.id)}${slot.isDefault ? ' <span class="bs-slot-star" title="部门默认" aria-label="部门默认">★</span>' : ''}${slot.ready === false ? ' <span class="bs-tag bad">不可用</span>' : ''}</span>
                <span class="bs-slot-model" title="${esc(modelLabel)}">${esc(engineLabel(slot.engine))} · ${esc(modelLabel)}</span>
                ${slot.keywords?.length ? `<span class="bs-slot-keywords">${slot.keywords.map(k => `<span>${esc(k)}</span>`).join('')}</span>` : ''}
              </span>
            </button>
            <button type="button" class="icon-btn bs-slot-remove" data-div-remove="${esc(d.id)}" data-slot-id="${esc(slot.id)}" aria-label="${esc(`移除蜂位 ${slot.label || slot.id}`)}" title="移除蜂位"${savingDept ? ' disabled' : ''}>×</button>
          </div>`;
        }).join('') || '<p class="bs-muted">由蜂王按任务自动调度</p>'}
        <button type="button" class="ghost-btn bs-slot-add" data-div-toggle="${esc(d.id)}" data-slot-new aria-expanded="${Boolean(isNew)}"${savingDept ? ' disabled' : ''}>+ 新增专长蜂位</button>
      </div>`;
    }

    function renderCard(d, slotIdx = 0) {
      const res = d.resolved || null;
      const isAssigned = d.effectiveMode === 'assigned';
      const supportsSlots = Array.isArray(d.slots);
      const isQueen = d.effectiveMode === 'queen';
      const isUnavail = d.effectiveMode === 'unavailable';
      const isOpen = openDept === d.id;
      const isBusy = Boolean(savingDept);

      const tileHtml = isAssigned
        ? beeTileHtml(res?.engine || d.slots?.[0]?.engine, res?.visual?.color || d.slots?.[0]?.visual?.color, 'lg', '', 'landed')
        : isQueen
          ? beeTileHtml('queen', '#f5bd38', 'lg', '', 'landed')
          : beeTileHtml(res?.engine || 'codex', res?.visual?.color, 'lg', '', 'error');

      const statusBadge = supportsSlots && d.slots.length
        ? `<span class="bs-tag ${isUnavail ? 'bad' : 'ok'}">${d.slots.length} 个蜂位</span>`
        : isAssigned
        ? '<span class="bs-tag ok">🔒 已锁定指派</span>'
        : isQueen
          ? '<span class="bs-tag info">👑 蜂王自动分工</span>'
          : '<span class="bs-tag bad">指派不可用</span>';

      const triggerTitle = isAssigned && res
        ? `${engineLabel(res.engine)} · ${res.variantLabel || res.model || res.variant || '默认'}`
        : isUnavail
          ? `${engineLabel(res?.engine || d.assignment?.engine)} · ${res?.variantLabel || d.assignment?.variant || d.assignment?.model || '未知'}（不可用）`
          : '默认（交由蜂王按任务自动指派）';

      const triggerSub = isAssigned && res
        ? [res.model || 'CLI 默认', res.profile ? `profile:${res.profile}` : '', res.reasoningEffort].filter(Boolean).join(' · ')
        : '';

      const guardTags = [
        `<span class="bs-pill bs-cap-${esc(d.recommendedCapability || 'workspace')}">默认权限: ${esc(capLabel(d.recommendedCapability))}</span>`,
        d.id === 'builder' ? '<span class="bs-pill">Worktree 隔离施工</span>' : '',
      ].filter(Boolean).join('');

      let footStatusHtml = '';
      let footActionHtml = '';
      if (supportsSlots && d.slots.length) {
        footStatusHtml = isUnavail ? '当前无可用蜂位' : '已启用专长分工';
        footActionHtml = `<button type="button" class="ghost-btn sm" data-div-reset="${esc(d.id)}"${isBusy ? ' disabled' : ''}>解除锁定</button>`;
      } else if (isAssigned && res) {
        footStatusHtml = `🔒 已锁定 · ${esc(engineLabel(res.engine))} / ${esc(res.model || res.variantLabel || '默认')}`;
        footActionHtml = `<button type="button" class="ghost-btn sm" data-div-reset="${esc(d.id)}"${isBusy ? ' disabled' : ''}>解除锁定</button>`;
      } else if (isUnavail) {
        footStatusHtml = '当前指派不可用 · 请重选或恢复默认';
        footActionHtml = `<button type="button" class="ghost-btn sm" data-div-reset="${esc(d.id)}"${isBusy ? ' disabled' : ''}>恢复默认</button>`;
      } else {
        footStatusHtml = '当前策略：蜂王按任务动态调度';
        footActionHtml = `<button type="button" class="ghost-btn sm" data-div-toggle="${esc(d.id)}">${isOpen ? '收起列表 ▴' : '选择品系 ▾'}</button>`;
      }

      const trigFull = triggerSub ? `${triggerTitle} (${triggerSub})` : triggerTitle;
      return `<article class="bs-div-card${isAssigned ? ' is-assigned' : ''}${isOpen ? ' is-open' : ''}" data-div-id="${esc(d.id)}" data-div-slot="${slotIdx}" style="--div-accent:${safeHex(d.accent, ACCENTS[0])}">
        <div class="bs-div-head">
          ${tileHtml}
          <div class="bs-div-title">
            <div class="bs-div-name-row">
              <h3>${esc(d.icon || '')} ${esc(d.name)}</h3>
              <span class="bs-div-dept">${esc(d.dept)}</span>
              ${statusBadge}
            </div>
            <p class="bs-div-desc" title="${esc(d.summary)}">${esc(d.summary)}</p>
          </div>
        </div>

        <div class="bs-div-meta">
          <div class="bs-div-pills">${guardTags}</div>
          ${d.fitHint ? `<p class="bs-div-fit">${esc(d.fitHint)}</p>` : ''}
        </div>

        ${supportsSlots ? renderSlots(d) : `<div class="bs-div-picker${isOpen ? ' is-open' : ''}">
          <button type="button" class="bs-div-trigger" data-div-toggle="${esc(d.id)}" title="${esc(trigFull)}" aria-expanded="${isOpen}"${isBusy ? ' disabled' : ''}>
            <span class="bs-div-trig-left">
              ${isAssigned ? `<span class="bs-vdot" style="background:${esc(safeHex(res.accent, ACCENTS[0]))}"></span>` : ''}
              <span class="bs-div-trig-main">${esc(triggerTitle)}</span>
              ${triggerSub ? `<span class="bs-div-trig-sub mono">${esc(triggerSub)}</span>` : ''}
            </span>
            <span class="bs-div-caret" aria-hidden="true">${isBusy ? '…' : CHEVRON_SVG}</span>
          </button>
        </div>`}

        ${!supportsSlots || d.slots.length ? `<div class="bs-div-foot">
          <span class="bs-div-foot-status" title="${esc(footStatusHtml.replace(/<[^>]+>/g, ''))}">${footStatusHtml}</span>
          ${footActionHtml}
        </div>` : ''}
      </article>`;
    }

    function syncStripNav(strip) {
      if (!strip) return;
      const wrap = strip.closest?.('.bs-div-strip-wrap') || strip.parentElement;
      const prevBtn = wrap?.querySelector?.('[data-strip-scroll="-1"]');
      const nextBtn = wrap?.querySelector?.('[data-strip-scroll="1"]');
      const maxScroll = Math.max(0, (strip.scrollWidth || 0) - (strip.clientWidth || 0));
      const scrollable = maxScroll > 2;
      if (prevBtn) {
        prevBtn.hidden = !scrollable;
        prevBtn.disabled = !scrollable || (strip.scrollLeft || 0) <= 1;
      }
      if (nextBtn) {
        nextBtn.hidden = !scrollable;
        nextBtn.disabled = !scrollable || (strip.scrollLeft || 0) >= maxScroll - 2;
      }
    }

    function render({ force = false } = {}) {
      const list = divisions.length ? divisions : [];
      if (!list.length) {
        lastRenderSig = '';
        gridEl.innerHTML = '<p class="bs-muted">正在加载分工编制…</p>';
        return;
      }
      const snap = host.getSnap?.() || null;
      const sig = JSON.stringify({
        divisions,
        providers: providers.map((p) => [p.id, p.enabled, p.available, p.variants]),
        catalogVersion,
        catalogLoading,
        openDept,
        slotEdit: slotDraft ? slotDraft.slot?.id ?? null : false,
        strain: slotDraft?.strain,
        reasoningEffort: slotDraft?.reasoningEffort ?? '',
        engineFilter,
        savingDept,
        activeSwarmId: snap?.activeSwarmId || '',
        closed: Boolean(snap?.closed),
      });
      if (!force && sig === lastRenderSig) return;
      lastRenderSig = sig;

      const focused = document.activeElement;
      const retainedField = focused?.dataset?.slotField;
      const selection = retainedField && focused.type === 'text' ? [focused.selectionStart, focused.selectionEnd] : null;

      const prevStrip = gridEl.querySelector('.bs-div-strip');
      if (prevStrip?.dataset?.dept === openDept && prevStrip.dataset.filter === engineFilter) stripScrollLeft = prevStrip.scrollLeft;

      const rows = [list];
      gridEl.innerHTML = rows.map((row) => {
        const activeIdx = row.findIndex((d) => d.id === openDept);
        return `<div class="bs-div-row-group">
          <div class="bs-div-row">${row.map((d, idx) => renderCard(d, idx)).join('')}</div>
          ${activeIdx >= 0 ? renderShelf(row[activeIdx], activeIdx) : ''}
        </div>`;
      }).join('');

      if (slotDraft && ['slotLabel', 'keywords', 'isDefault', 'reasoningEffort'].includes(retainedField)) {
        const nextField = gridEl.querySelector(`[data-slot-field="${retainedField}"]`);
        nextField?.focus?.({ preventScroll: true });
        if (selection) nextField?.setSelectionRange?.(...selection);
      }
      const nextStrip = gridEl.querySelector('.bs-div-strip');
      if (nextStrip) {
        if (stripScrollLeft > 0) nextStrip.scrollLeft = stripScrollLeft;
        else {
          const sel = nextStrip.querySelector('.bs-strain-card.is-selected:not(.is-default)');
          if (sel && sel.offsetLeft > nextStrip.clientWidth - 160) {
            nextStrip.scrollLeft = Math.max(0, sel.offsetLeft - 64);
          }
        }
        nextStrip.addEventListener?.('scroll', () => {
          stripScrollLeft = nextStrip.scrollLeft;
          syncStripNav(nextStrip);
        }, { passive: true });
        syncStripNav(nextStrip);
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(() => syncStripNav(nextStrip));
        }
      }
    }

    async function saveDivision(dept, fields, success, closeDraft = null) {
      if (savingDept) return;
      savingDept = dept;
      render();
      try {
        const res = await request('/api/divisions', 'POST', scoped({ department: dept, ...fields }));
        if (Array.isArray(res?.divisions)) {
          divisions = res.divisions;
          syncSlotDraft();
        }
        if (closeDraft?.()) closeShelf();
        toast(success);
        await host.forcePoll();
      } catch (err) {
        toast(err.message);
      } finally {
        savingDept = '';
        render();
      }
    }

    function slotPayload(draft) {
      const slotLabel = draft.slotLabel.trim();
      if (!slotLabel) {
        gridEl.querySelector('[data-slot-field="slotLabel"]')?.focus?.();
        toast('请输入专长名称');
        return null;
      }
      const slots = divisions.find(d => d.id === openDept)?.slots || [];
      const presetId = draft.presetId && !slots.some(slot => slot.id === draft.presetId) ? draft.presetId : '';
      const uniqueId = () => Array.from(globalThis.crypto.getRandomValues(new Uint32Array(3)), part => part.toString(36)).join('-');
      const slotId = draft.slot?.id || presetId || `slot-${uniqueId()}`;
      const fields = {
        slotId, slotLabel, isDefault: draft.isDefault,
        keywords: [...new Set(draft.keywords.split(/[,，]/).map(k => k.trim()).filter(Boolean))],
      };
      const strain = draft.strain || draft.slot;
      if (draft.strain || draft.reasoningEffort !== (draft.slot?.reasoningEffort || '')) {
        Object.assign(fields, {
          engine: strain.engine, variant: strain.variant || '', model: strain.model || '',
          profile: strain.profile || '', reasoningEffort: draft.reasoningEffort,
          label: draft.strain?.label || draft.slot?.modelLabel || '',
        });
      }
      return fields;
    }

    function assignDepartment(dept, { engine = '', variant = '', model = '', profile = '', reasoningEffort = '', label = '', keepOpen = false } = {}) {
      const opened = openDept === dept;
      const success = engine
        ? `已锁定指派：${engineLabel(engine)} · ${label || model || variant || '默认'}`
        : '已恢复该部门默认分工策略';
      return saveDivision(dept, { engine, variant, model, profile, reasoningEffort, label }, success,
        () => opened && openDept === dept && !keepOpen);
    }

    gridEl.addEventListener('wheel', (ev) => {
      const strip = ev.target?.closest?.('.bs-div-strip');
      if (!strip || strip.scrollWidth <= strip.clientWidth) return;
      if (Math.abs(ev.deltaY) >= Math.abs(ev.deltaX) && ev.deltaY !== 0) {
        ev.preventDefault();
        const delta = ev.deltaMode === 1 ? ev.deltaY * 36 : ev.deltaY;
        strip.scrollLeft += delta;
        stripScrollLeft = strip.scrollLeft;
      }
    }, { passive: false });

    function updateSlotDraft(ev) {
      const field = ev.target.dataset?.slotField;
      if (!slotDraft || !field) return;
      if (field === 'isDefault') slotDraft.isDefault = ev.target.checked;
      else if (['slotLabel', 'keywords', 'reasoningEffort'].includes(field)) slotDraft[field] = ev.target.value;
    }
    gridEl.addEventListener('input', updateSlotDraft);
    gridEl.addEventListener('change', updateSlotDraft);

    gridEl.addEventListener('click', async (ev) => {
      const remove = ev.target.closest('[data-div-remove]');
      if (remove) {
        const { divRemove, slotId } = remove.dataset;
        const draft = openDept === divRemove && slotDraft?.slot?.id === slotId ? slotDraft : null;
        await saveDivision(divRemove, { slotId, removeSlot: true }, '已移除专长蜂位', () => draft && slotDraft === draft);
        return;
      }
      const presetBtn = ev.target.closest('[data-slot-preset]');
      if (presetBtn && slotDraft) {
        const department = divisions.find(d => d.id === openDept);
        const preset = department?.presets?.find(p => p.id === presetBtn.dataset.slotPreset);
        if (preset) {
          slotDraft.slotLabel = preset.label;
          slotDraft.keywords = (preset.keywords || []).join(', ');
          slotDraft.presetId = preset.id;
          gridEl.querySelector('[data-slot-field="slotLabel"]').value = slotDraft.slotLabel;
          gridEl.querySelector('[data-slot-field="keywords"]').value = slotDraft.keywords;
        }
        return;
      }
      if (ev.target.closest('[data-slot-save]') && slotDraft) {
        const draft = slotDraft;
        const fields = slotPayload(draft);
        if (fields) await saveDivision(openDept, fields, '已保存专长蜂位', () => slotDraft === draft);
        return;
      }
      const closeBtn = ev.target.closest('[data-shelf-close]');
      if (closeBtn) {
        closeShelf();
        return;
      }
      const filterBtn = ev.target.closest('[data-eng-filter]');
      if (filterBtn) {
        engineFilter = filterBtn.dataset.engFilter || '';
        stripScrollLeft = 0;
        render();
        return;
      }
      const navBtn = ev.target.closest('[data-strip-scroll]');
      if (navBtn) {
        const strip = gridEl.querySelector('.bs-div-strip');
        if (strip) {
          const dir = Number(navBtn.dataset.stripScroll) || 1;
          strip.scrollBy({ left: dir * Math.max(200, Math.round(strip.clientWidth * 0.72)), behavior: 'smooth' });
        }
        return;
      }
      const toggleBtn = ev.target.closest('[data-div-toggle]');
      if (toggleBtn) {
        ensureDocListener();
        const { divToggle: dept, slotEdit, slotNew } = toggleBtn.dataset;
        const isSlotEditor = slotNew !== undefined || Boolean(slotEdit);
        const slot = slotEdit ? divisions.find(d => d.id === dept)?.slots?.find(s => s.id === slotEdit) : null;
        if (slotEdit && !slot) return;
        const sameEditor = isSlotEditor ? slotDraft && slotDraft.slot?.id === slot?.id : !slotDraft;
        if (openDept === dept && sameEditor) {
          closeShelf();
        } else {
          const slots = divisions.find(d => d.id === dept)?.slots;
          openDept = dept;
          slotDraft = isSlotEditor ? {
            slot, slotLabel: slot?.label || '', keywords: (slot?.keywords || []).join(', '),
            reasoningEffort: slot?.reasoningEffort || '', isDefault: slot?.isDefault ?? !slots?.length,
          } : null;
          engineFilter = '';
          stripScrollLeft = 0;
          if (!catalogLoaded && !catalogLoading) void loadCatalog();
          render();
          if (typeof requestAnimationFrame === 'function') {
            requestAnimationFrame(() => {
              const shelf = gridEl.querySelector?.('.bs-div-shelf');
              if (shelf && shelf.getBoundingClientRect().top > window.innerHeight - 120) {
                shelf.scrollIntoView?.({ block: 'nearest', behavior: 'smooth' });
              }
            });
          }
        }
        return;
      }
      const pickBtn = ev.target.closest('[data-div-pick]');
      if (pickBtn) {
        const strain = {
          engine: pickBtn.dataset.eng || '',
          variant: pickBtn.dataset.var || '',
          model: pickBtn.dataset.model || '',
          profile: pickBtn.dataset.profile || '',
          reasoningEffort: pickBtn.dataset.effort || '',
          label: pickBtn.dataset.label || '',
        };
        if (slotDraft) {
          slotDraft.strain = strain;
          slotDraft.reasoningEffort = strain.reasoningEffort;
          render();
        } else {
          await assignDepartment(pickBtn.dataset.divPick, strain);
        }
        return;
      }
      const effBtn = ev.target.closest('[data-div-effort]');
      if (effBtn && openDept) {
        const current = divisions.find((d) => d.id === openDept);
        if (current?.resolved?.engine) {
          await assignDepartment(openDept, {
            engine: current.resolved.engine,
            variant: current.assignment?.variant || '',
            model: current.resolved.model || '',
            profile: current.resolved.profile || '',
            reasoningEffort: effBtn.dataset.divEffort || '',
            label: current.assignment?.label || current.resolved.variantLabel || '',
            keepOpen: true,
          });
        }
        return;
      }
      const resetDeptBtn = ev.target.closest('[data-div-reset]');
      if (resetDeptBtn) {
        await assignDepartment(resetDeptBtn.dataset.divReset, {});
      }
    });

    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        void Promise.all([host.refreshProviders?.(), loadCatalog({ refresh: true }), load()]);
      });
    }

    if (resetBtn) {
      resetBtn.addEventListener('click', async () => {
        if (savingDept) return;
        const ok = await ask('恢复默认分工？', '三大部门将全部解除锁定并交由蜂王按任务自动调度。', '确认恢复');
        if (!ok || savingDept) return;
        closeShelf();
        savingDept = 'all';
        render();
        try {
          const res = await request('/api/divisions', 'POST', scoped({ reset: true }));
          if (Array.isArray(res?.divisions)) divisions = res.divisions;
          toast('已恢复默认分工编制');
          await host.forcePoll();
        } catch (err) {
          toast(err.message);
        } finally {
          savingDept = '';
          render();
        }
      });
    }

    function update(divList, provList) {
      if (Array.isArray(divList)) {
        divisions = divList;
        syncSlotDraft();
      }
      if (Array.isArray(provList)) {
        providers = provList;
        cachedProviders = provList;
      }
      render();
    }

    return {
      update,
      load,
      loadCatalog,
      open() {
        if (!divisions.length) void load();
        if (!catalogLoaded && !catalogLoading) void loadCatalog();
        render();
      },
    };
  }

  window.BetterSwarmAgents = {
    createAgents,
    createDivisions,
    getCachedProviders: () => cachedProviders,
    getCachedCatalog: () => cachedCatalog,
  };
})();
