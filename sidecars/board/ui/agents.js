/* Better Swarm — Divisions & Horizontal Strain Strip UI (native-matched, offline). */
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

  function isCheapStrain(engId, v) {
    const hay = `${v?.id || ''} ${v?.model || ''} ${v?.label || ''}`.toLowerCase();
    return /flash[_-]?lite|haiku|mini|nano|lite|fast|\blow\b/.test(hay)
      || (engId === 'antigravity' && (v?.model === 'flash' || v?.model === 'flash_lite'));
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
    let engineFilter = '';
    let savingDept = '';
    let catalogLoaded = false;
    let catalogLoading = false;
    let stripScrollLeft = 0;
    let docListenerBound = false;

    const engineLabel = (id) => ENGINE_META[id]?.name || providers.find((p) => p.id === id)?.label || id || 'CLI';
    const capLabel = (c) => CAP_LABEL[c] || c || '默认';

    function closeShelf() {
      if (!openDept) return;
      openDept = '';
      engineFilter = '';
      stripScrollLeft = 0;
      render();
    }

    function ensureDocListener() {
      if (docListenerBound) return;
      docListenerBound = true;
      document.addEventListener('mousedown', (ev) => {
        if (!openDept) return;
        if (!ev.target?.closest?.('.bs-div-shelf') && !ev.target?.closest?.('[data-div-toggle]')) closeShelf();
      });
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && openDept) {
          ev.preventDefault();
          closeShelf();
        }
      });
    }

    async function load() {
      try {
        const res = await request(host.query('/api/divisions', scoped()));
        if (Array.isArray(res?.divisions)) {
          divisions = res.divisions;
          render();
        }
      } catch (err) {
        toast(`加载分工配置失败：${err.message}`);
      }
    }

    async function loadCatalog({ refresh = false } = {}) {
      if (catalogLoading && !refresh) return;
      catalogLoading = true;
      if (refreshBtn) {
        refreshBtn.disabled = true;
        refreshBtn.textContent = '↻ 刷新中…';
      }
      try {
        const res = await request(refresh ? '/api/providers/models?refresh=1' : '/api/providers/models');
        catalog = normalizeCatalog(res);
        cachedCatalog = catalog;
        catalogLoaded = true;
        if (openDept) render();
      } catch (err) {
        if (refresh) toast(`刷新模型目录失败：${err.message}`);
      } finally {
        catalogLoading = false;
        if (refreshBtn) {
          refreshBtn.disabled = false;
          refreshBtn.textContent = '↻ 刷新可用模型';
        }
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
      return !a.variant && Boolean(item.model) && a.model === item.model && (!item.profile || a.profile === item.profile);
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
          const cheap = isCheapStrain(eng.id, v);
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
            badge: dept.id === 'listener' && cheap ? '省钱推荐' : (isNativeTier ? 'Host 原生' : (SOURCE_LABEL[v.source] || '')),
            badgeTone: dept.id === 'listener' && cheap ? 'ok' : (isNativeTier ? 'info' : ''),
            cheap,
          };
          item.selected = isStrainSelected(dept, item);
          engItems.push(item);
        }

        for (const m of catModels) {
          if (!m?.id || m.hidden || seenModels.has(`${m.id}::`)) continue;
          seenModels.add(`${m.id}::`);
          const isNativeTier = eng.id === 'antigravity' && NATIVE_AGY_TIERS.has(m.id);
          const title = m.label || m.id;
          const cheap = isCheapStrain(eng.id, { id: m.id, model: m.id, label: title });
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
            badge: dept.id === 'listener' && cheap ? '省钱推荐' : (m.group || 'CLI /model'),
            badgeTone: dept.id === 'listener' && cheap ? 'ok' : '',
            cheap,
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
            cheap: isCheapStrain(eng.id, { id: pName, model: pModel, label: pName }),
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
      if (dept.id === 'listener') {
        filtered.sort((a, b) => Number(b.cheap) - Number(a.cheap) || rankOf(a.engine) - rankOf(b.engine));
      }
      return { items: filtered, totalCount: allItems.length, engineCounts };
    }

    function renderShelf(d) {
      const { items, totalCount, engineCounts } = collectStrains(d);
      const isDefault = !d.assignment;
      const filterPills = [
        `<button type="button" class="bs-shelf-pill${engineFilter === '' ? ' is-active' : ''}" data-eng-filter="" aria-pressed="${engineFilter === ''}">全部 <span>${totalCount}</span></button>`,
        ...engineCounts.map((e) => `<button type="button" class="bs-shelf-pill${engineFilter === e.id ? ' is-active' : ''}" data-eng-filter="${esc(e.id)}" aria-pressed="${engineFilter === e.id}">${esc(e.name)} <span>${e.count}</span></button>`),
      ].join('');

      const defaultCard = d.id === 'listener'
        ? `<button type="button" class="bs-strain-card is-default${isDefault ? ' is-selected' : ''}" data-div-pick="${esc(d.id)}" data-eng="" data-var="" data-model="" data-profile="" data-effort="" data-label="">
            <div class="bs-strain-top">
              ${beeTileHtml('antigravity', '#64748b', 'sm', '', 'parked')}
              <span class="bs-strain-eng">默认策略</span>
              ${isDefault ? '<span class="bs-check">✓</span>' : ''}
            </div>
            <strong class="bs-strain-name">⏸ 默认关闭旁听</strong>
            <span class="bs-strain-sub">零额外消耗 · 随时可开启</span>
          </button>`
        : `<button type="button" class="bs-strain-card is-default${isDefault ? ' is-selected' : ''}" data-div-pick="${esc(d.id)}" data-eng="" data-var="" data-model="" data-profile="" data-effort="" data-label="">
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
      if (d.effectiveMode === 'assigned' && d.resolved) {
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

      const lockDesc = d.id === 'listener'
        ? '选择便宜模型开启同声传译；鼠标滚轮可横向浏览全部蜂种与模型。'
        : '选定后将锁定该部门：蜂王拉起此部门时严格按所选蜂种与品系执行，不支持越权切换。';

      return `<div class="bs-div-shelf" data-div-shelf="${esc(d.id)}" style="--div-accent:${esc(d.accent || '#8b9cf7')}">
        <div class="bs-shelf-head">
          <div class="bs-shelf-title">
            <strong>${esc(d.icon || '')} ${esc(d.name)} · 横向品系选择器</strong>
            <span class="bs-muted">${esc(lockDesc)}${catalogLoading && !catalogLoaded ? '（正在同步 CLI /model…）' : ''}</span>
          </div>
          <button type="button" class="icon-btn" data-shelf-close="1" aria-label="收起品系选择器" title="收起">✕</button>
        </div>
        <div class="bs-shelf-filters" role="group" aria-label="按蜂种筛选">${filterPills}</div>
        <div class="bs-div-strip-wrap">
          <button type="button" class="bs-strip-nav prev" data-strip-scroll="-1" aria-label="向左滚动">‹</button>
          <div class="bs-div-strip" role="listbox" aria-label="${esc(d.name)}可用品系">${defaultCard}${strainCards || '<div class="bs-combo-empty">该蜂种暂无可用模型，请点击上方「刷新可用模型」。</div>'}</div>
          <button type="button" class="bs-strip-nav next" data-strip-scroll="1" aria-label="向右滚动">›</button>
        </div>
        ${effortHtml}
      </div>`;
    }

    function renderCard(d, snap) {
      const listenerCount = snap?.listenerMeta?.count || 0;
      const hasSwarm = Boolean(snap?.activeSwarmId);
      const res = d.resolved || null;
      const isAssigned = d.effectiveMode === 'assigned' && res;
      const isQueen = d.effectiveMode === 'queen';
      const isOff = d.effectiveMode === 'off';
      const isUnavail = d.effectiveMode === 'unavailable';
      const isOpen = openDept === d.id;
      const isBusy = savingDept === d.id;

      const tileHtml = isAssigned
        ? beeTileHtml(res.engine, res.visual?.color, 'lg', '', 'landed')
        : isQueen
          ? beeTileHtml('queen', '#f5bd38', 'lg', '', 'landed')
          : isOff
            ? beeTileHtml('antigravity', '#64748b', 'lg', '', 'parked')
            : beeTileHtml(res?.engine || 'codex', res?.visual?.color, 'lg', '', 'error');

      const statusBadge = isAssigned
        ? (d.id === 'listener' ? '<span class="bs-tag ok">已开启旁听</span>' : '<span class="bs-tag ok">🔒 已锁定指派</span>')
        : isQueen
          ? '<span class="bs-tag info">👑 蜂王自动分工</span>'
          : isOff
            ? '<span class="bs-tag muted">未启用 · 0 消耗</span>'
            : '<span class="bs-tag bad">指派不可用</span>';

      const triggerTitle = isAssigned
        ? `${engineLabel(res.engine)} · ${res.variantLabel || res.model || res.variant || '默认'}`
        : isUnavail
          ? `${engineLabel(res?.engine || d.assignment?.engine)} · ${res?.variantLabel || d.assignment?.variant || d.assignment?.model || '未知'}（不可用）`
          : isQueen
            ? '默认（交由蜂王按任务自动指派）'
            : '默认关闭（点击展开横向品系条选择便宜模型）';

      const triggerSub = isAssigned
        ? [res.model || 'CLI 默认', res.profile ? `profile:${res.profile}` : '', res.reasoningEffort].filter(Boolean).join(' · ')
        : '';

      const guardTags = [
        `<span class="bs-pill bs-cap-${esc(d.recommendedCapability || 'workspace')}">默认权限: ${esc(capLabel(d.recommendedCapability))}</span>`,
        d.id === 'builder' ? '<span class="bs-pill">Worktree 隔离施工</span>' : '',
        d.id === 'listener' ? '<span class="bs-pill">静默旁听 · 不占任务进度</span>' : '',
      ].filter(Boolean).join('');

      let footStatusHtml = '';
      let footActionHtml = '';
      if (d.id === 'listener') {
        if (hasSwarm && (isAssigned || listenerCount > 0)) {
          footStatusHtml = `已同声传译 <strong>${listenerCount}</strong> 条群聊`;
        } else if (isAssigned) {
          footStatusHtml = `已固定 · ${esc(engineLabel(res.engine))} / ${esc(res.model || res.variantLabel || '默认')}`;
        } else if (isUnavail) {
          footStatusHtml = '当前指派不可用 · 请重选或恢复默认';
        } else {
          footStatusHtml = '未启用 · 0 额外消耗';
        }
        if (hasSwarm) {
          footActionHtml = `<button type="button" class="bs-primary-btn sm" data-div-open-listener="1">💬 监工群聊 ↗</button>`;
        } else if (isAssigned || isUnavail) {
          footActionHtml = `<button type="button" class="ghost-btn sm" data-div-reset="${esc(d.id)}"${isBusy ? ' disabled' : ''}>恢复默认</button>`;
        } else {
          footActionHtml = `<button type="button" class="ghost-btn sm" data-div-toggle="${esc(d.id)}">${isOpen ? '收起列表 ▴' : '选择品系 ▾'}</button>`;
        }
      } else if (isAssigned) {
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
      return `<article class="bs-div-card${isOff ? ' is-off' : ''}${isAssigned ? ' is-assigned' : ''}${isOpen ? ' is-open' : ''}" data-div-id="${esc(d.id)}" style="--div-accent:${esc(d.accent || '#8b9cf7')}">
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

        <div class="bs-div-picker${isOpen ? ' is-open' : ''}">
          <button type="button" class="bs-div-trigger" data-div-toggle="${esc(d.id)}" title="${esc(trigFull)}" aria-expanded="${isOpen}"${isBusy ? ' disabled' : ''}>
            <span class="bs-div-trig-left">
              ${isAssigned ? `<span class="bs-vdot" style="background:${esc(safeHex(res.accent, ACCENTS[0]))}"></span>` : ''}
              <span class="bs-div-trig-main">${esc(triggerTitle)}</span>
              ${triggerSub ? `<span class="bs-div-trig-sub mono">${esc(triggerSub)}</span>` : ''}
            </span>
            <span class="bs-div-caret" aria-hidden="true">${isBusy ? '…' : CHEVRON_SVG}</span>
          </button>
        </div>

        <div class="bs-div-foot">
          <span class="bs-div-foot-status" title="${esc(footStatusHtml.replace(/<[^>]+>/g, ''))}">${footStatusHtml}</span>
          ${footActionHtml}
        </div>
      </article>`;
    }

    function render() {
      const list = divisions.length ? divisions : [];
      if (!list.length) {
        gridEl.innerHTML = '<p class="bs-muted">正在加载分工编制…</p>';
        return;
      }
      const prevStrip = gridEl.querySelector('.bs-div-strip');
      if (prevStrip) stripScrollLeft = prevStrip.scrollLeft;

      const snap = host.getSnap?.() || null;
      const rows = [list.slice(0, 2), list.slice(2, 4)].filter((r) => r.length);
      gridEl.innerHTML = rows.map((row) => {
        const activeInRow = row.find((d) => d.id === openDept) || null;
        return `<div class="bs-div-row-group">
          <div class="bs-div-row">${row.map((d) => renderCard(d, snap)).join('')}</div>
          ${activeInRow ? renderShelf(activeInRow) : ''}
        </div>`;
      }).join('');

      const nextStrip = gridEl.querySelector('.bs-div-strip');
      if (nextStrip) {
        if (stripScrollLeft > 0) nextStrip.scrollLeft = stripScrollLeft;
        else {
          const sel = nextStrip.querySelector('.bs-strain-card.is-selected:not(.is-default)');
          if (sel && sel.offsetLeft > nextStrip.clientWidth - 160) {
            nextStrip.scrollLeft = Math.max(0, sel.offsetLeft - 64);
          }
        }
      }
    }

    async function assignDepartment(dept, { engine = '', variant = '', model = '', profile = '', reasoningEffort = '', label = '', keepOpen = false } = {}) {
      if (!keepOpen) openDept = '';
      savingDept = dept;
      render();
      try {
        const res = await request('/api/divisions', 'POST', scoped({
          department: dept,
          engine,
          variant,
          model,
          profile,
          reasoningEffort,
          label,
        }));
        if (Array.isArray(res?.divisions)) divisions = res.divisions;
        toast(engine ? `已锁定指派：${engineLabel(engine)} · ${label || model || variant || '默认'}` : '已恢复该部门默认分工策略');
        await host.forcePoll();
      } catch (err) {
        toast(err.message);
      } finally {
        savingDept = '';
        render();
      }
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

    gridEl.addEventListener('click', async (ev) => {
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
          strip.scrollBy({ left: dir * Math.max(260, strip.clientWidth * 0.65), behavior: 'smooth' });
        }
        return;
      }
      const toggleBtn = ev.target.closest('[data-div-toggle]');
      if (toggleBtn) {
        ensureDocListener();
        const dept = toggleBtn.dataset.divToggle;
        if (openDept === dept) {
          closeShelf();
        } else {
          openDept = dept;
          engineFilter = '';
          stripScrollLeft = 0;
          if (!catalogLoaded && !catalogLoading) void loadCatalog();
          render();
        }
        return;
      }
      const pickBtn = ev.target.closest('[data-div-pick]');
      if (pickBtn) {
        await assignDepartment(pickBtn.dataset.divPick, {
          engine: pickBtn.dataset.eng || '',
          variant: pickBtn.dataset.var || '',
          model: pickBtn.dataset.model || '',
          profile: pickBtn.dataset.profile || '',
          reasoningEffort: pickBtn.dataset.effort || '',
          label: pickBtn.dataset.label || '',
          keepOpen: false,
        });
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
        return;
      }
      const openLisBtn = ev.target.closest('[data-div-open-listener]');
      if (openLisBtn) {
        const snap = host.getSnap?.();
        const existing = host.getMember?.('listener');
        if (existing && (existing.listenerChatCount > 0 || !snap?.closed)) {
          host.openWorker?.('listener');
          return;
        }
        openLisBtn.disabled = true;
        openLisBtn.textContent = '正在生成群聊…';
        try {
          await request('/api/listener/translate', 'POST', scoped({}));
          await host.forcePoll();
          host.openWorker?.('listener');
        } catch (err) {
          toast(err.message);
        } finally {
          render();
        }
      }
    });

    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        void Promise.all([host.refreshProviders?.(), loadCatalog({ refresh: true }), load()]);
      });
    }

    if (resetBtn) {
      resetBtn.addEventListener('click', async () => {
        const ok = await ask('恢复默认分工？', '业务部门将解除锁定并交由蜂王自动调度，监听蜂将恢复默认关闭（0 消耗）。', '确认恢复');
        if (!ok) return;
        openDept = '';
        engineFilter = '';
        stripScrollLeft = 0;
        try {
          const res = await request('/api/divisions', 'POST', scoped({ reset: true }));
          if (Array.isArray(res?.divisions)) divisions = res.divisions;
          toast('已恢复默认分工编制');
          await host.forcePoll();
          render();
        } catch (err) {
          toast(err.message);
        }
      });
    }

    function update(divList, provList) {
      if (Array.isArray(divList)) divisions = divList;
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
