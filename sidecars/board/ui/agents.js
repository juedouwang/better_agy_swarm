/* Better Swarm — Agents & Model Catalog UI (native-matched, offline). */
(() => {
  'use strict';

  const ENGINE_ORDER = ['codex', 'claude', 'antigravity', 'opencode', 'dsh', 'pi'];
  const ENGINE_META = {
    codex: { name: 'Codex', desc: 'OpenAI Codex CLI · 代码工程主力' },
    claude: { name: 'Claude', desc: 'Claude Code CLI · 深度推理与审查' },
    antigravity: { name: 'Antigravity', desc: '原生 Subagent + agy CLI 多模型协作' },
    opencode: { name: 'OpenCode', desc: 'OpenCode CLI · 多模型网关' },
    dsh: { name: 'DSH', desc: 'DeepSeek Harness · 轻量终端执行' },
    pi: { name: 'Pi', desc: 'Pi CLI · 灵活扩展执行器' },
  };
  const ACCENTS = ['#6ba3f7', '#e69d5c', '#a98df0', '#60b8cc', '#8b96e8', '#7ac078'];
  const COLORS = ['#6ba3f7', '#e69d5c', '#a98df0', '#60b8cc', '#7ac078', '#d97373', '#495266'];
  const DEFAULT_CODEX_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh'];
  const DEFAULT_CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
  const DEFAULT_AGY_EFFORTS = ['none', 'low', 'medium', 'high', 'xhigh', 'max'];
  const NATIVE_AGY_TIERS = new Set(['inherit', 'pro', 'flash', 'flash_lite']);
  const CAP_OPTIONS = [
    ['', '跟随工作区默认'],
    ['readonly', '只读 (Readonly)'],
    ['workspace', '工作区读写 (Workspace)'],
    ['full', '完全放行 (Full)'],
  ];
  const CAP_LABEL = { readonly: '只读', workspace: '工作区读写', full: '完全放行' };
  const SOURCE_LABEL = { builtin: '内置', discovered: '自动发现', detected: '自动发现', custom: '自定义' };

  let cachedProviders = [];
  let cachedCatalog = {};

  const safeHex = (v, fb) => (/^#[0-9a-f]{6}$/i.test(String(v || '').trim()) ? String(v).trim() : fb);
  const rankOf = (id) => {
    const i = ENGINE_ORDER.indexOf(id);
    return i >= 0 ? i : 99;
  };
  const sortEngines = (list) => [...list].sort((a, b) => rankOf(a.id) - rankOf(b.id) || String(a.id).localeCompare(String(b.id)));
  const pickInitial = (list) => (
    list.find((e) => e.id === 'codex' && e.available && e.enabled) ||
    list.find((e) => e.available && e.enabled) ||
    list.find((e) => e.id === 'codex') ||
    list[0]
  )?.id || '';

  function slugifyPart(s) {
    return String(s || '')
      .toLowerCase()
      .replace(/^[^/]+\//, '')
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .replace(/-{2,}/g, '-');
  }

  function autoVariantId(engineId, modelId, effort, existingIds) {
    const parts = [slugifyPart(engineId) || 'worker'];
    const m = slugifyPart(modelId);
    if (m) parts.push(m);
    const ef = slugifyPart(effort);
    if (ef) parts.push(ef);
    let base = parts.join('-').replace(/^[^a-z0-9]+/, 'w').slice(0, 58);
    if (!base) base = `${engineId}-custom`;
    if (!existingIds.has(base)) return base;
    for (let i = 2; i <= 99; i++) {
      const cand = `${base.slice(0, 60 - String(i).length)}-${i}`;
      if (!existingIds.has(cand)) return cand;
    }
    return base;
  }

  function autoVariantLabel(engineName, modelObj, modelId, effort) {
    const name = modelObj?.label || modelId || 'CLI 默认';
    return effort ? `${name} · ${effort}` : (modelId ? name : `${engineName} 默认`);
  }

  function parseExtraArgs(raw) {
    const trimmed = String(raw || '').trim();
    if (!trimmed) return [];
    let parsed;
    try { parsed = JSON.parse(trimmed); } catch { throw new Error('高级参数必须是合法的 JSON 字符串数组，例如 ["--flag", "val"]'); }
    if (!Array.isArray(parsed) || !parsed.every((x) => typeof x === 'string')) {
      throw new Error('高级参数必须是字符串数组，例如 ["--flag"]');
    }
    return parsed;
  }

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

  function createAgents(host) {
    const { $, esc, request, toast, ask } = host;
    const famEl = $('bs-agent-families');
    const detEl = $('bs-agent-detail');
    const edEl = $('bs-agent-editor');
    const refreshBtn = $('bs-refresh-agents');
    if (!famEl || !detEl || !edEl) return { update() {}, loadCatalog: async () => {} };

    let providers = [];
    let catalog = {};
    let selectedId = '';
    let initialized = false;
    let catalogLoaded = false;
    let catalogLoading = false;
    const loadedEngines = new Set();
    let closeComboListener = null;

    const currentEngine = () => providers.find((p) => p.id === selectedId) || null;
    const engineLabel = (id) => ENGINE_META[id]?.name || id || '自定义 CLI';
    const engineDesc = (id, eng) => ENGINE_META[id]?.desc || (eng?.bin ? `自定义可执行文件 · ${eng.bin}` : '自定义 CLI 引擎');
    const engineCatalog = (id) => catalog[id] || { models: [], profiles: [], capabilities: ['readonly', 'workspace', 'full'] };

    function cleanupComboListener() {
      if (closeComboListener) {
        document.removeEventListener('mousedown', closeComboListener);
        closeComboListener = null;
      }
    }

    function closeEditor() {
      cleanupComboListener();
      edEl.classList.add('hidden');
      edEl.innerHTML = '';
    }

    async function loadCatalog({ refresh = false, engine } = {}) {
      const targetEngine = engine !== undefined ? engine : (selectedId || '');
      if (!refresh && targetEngine && loadedEngines.has(targetEngine)) return { ok: true, catalog };
      if (catalogLoading && !refresh) return { ok: true, catalog };
      catalogLoading = true;
      if (refreshBtn) {
        refreshBtn.disabled = true;
        refreshBtn.dataset.loading = '1';
      }
      let ok = false;
      try {
        const qs = new URLSearchParams();
        if (targetEngine) qs.set('engine', targetEngine);
        if (refresh) qs.set('refresh', '1');
        const url = qs.toString() ? `/api/providers/models?${qs}` : '/api/providers/models';
        const res = await request(url);
        const normalized = normalizeCatalog(res);
        catalog = targetEngine ? { ...catalog, ...normalized } : normalized;
        cachedCatalog = catalog;
        catalogLoaded = true;
        if (targetEngine) loadedEngines.add(targetEngine);
        else Object.keys(catalog).forEach((k) => loadedEngines.add(k));
        ok = true;
      } catch (err) {
        if (refresh) toast(`刷新模型目录失败：${err.message}`);
      } finally {
        catalogLoading = false;
        if (refreshBtn) {
          refreshBtn.disabled = false;
          delete refreshBtn.dataset.loading;
        }
      }
      return { ok, catalog };
    }

    async function reloadAll({ refresh = false } = {}) {
      const [provRes, catRes] = await Promise.all([
        host.refreshProviders(),
        loadCatalog({ refresh, engine: selectedId || '' }),
      ]);
      if (Array.isArray(provRes)) update(provRes);
      else render();
      return Boolean(catRes?.ok);
    }

    function statusTag(eng, health) {
      if (!eng.enabled) return ['已停用', 'muted'];
      if (health?.status === 'unhealthy') return ['额度异常', 'bad'];
      if (health?.status === 'degraded') return ['连续异常', 'bad'];
      if (health?.status === 'advisory') return ['权限受阻', 'warn'];
      if (eng.native) return ['原生内置', 'ok'];
      if (eng.available) return ['已就绪', 'ok'];
      return ['未安装 CLI', 'warn'];
    }

    function variantCardHtml(eng, v) {
      const ac = safeHex(v.accent, ACCENTS[0]);
      const src = v.source || 'builtin';
      const args = Array.isArray(v.extraArgs) ? v.extraArgs : [];
      const pills = [
        `<span class="bs-pill mono">${v.model ? esc(v.model) : 'CLI 默认'}</span>`,
        v.profile ? `<span class="bs-pill mono">Profile: ${esc(v.profile)}</span>` : '',
        v.reasoningEffort ? `<span class="bs-pill mono">Effort: ${esc(v.reasoningEffort)}</span>` : '',
        v.capability ? `<span class="bs-pill bs-cap-${esc(v.capability)}">权限: ${esc(CAP_LABEL[v.capability] || v.capability)}</span>` : '',
        args.length ? `<span class="bs-pill mono" title="${esc(args.join(' '))}">${args.length} 项高级参数</span>` : '',
      ].filter(Boolean).join('');

      const vid = esc(v.id);
      return `<article class="bs-vcard${v.enabled ? '' : ' is-off'}">
        <div class="bs-vcard-head">
          <span class="bs-vdot" style="background:${ac}" aria-hidden="true"></span>
          <div class="bs-vcard-title">
            <strong class="mono">${vid}</strong>
            ${v.label ? `<span class="bs-vlabel">${esc(v.label)}</span>` : ''}
          </div>
          <span class="bs-tag ${src === 'custom' ? 'ok' : ''}">${esc(SOURCE_LABEL[src] || src)}</span>
        </div>
        <div class="bs-vcard-pills">${pills}</div>
        <div class="bs-vcard-foot">
          <label class="switch">
            <input type="checkbox" role="switch" data-v-enable="${vid}" aria-label="启用 ${vid}"${v.enabled ? ' checked' : ''}>
            <span class="switch-track" aria-hidden="true"></span>
            <span>${v.enabled ? '已启用' : '已停用'}</span>
          </label>
          <div class="bs-btn-row">
            <button type="button" class="ghost-btn sm" data-v-act="edit" data-v-id="${vid}">编辑</button>
            <button type="button" class="ghost-btn sm" data-v-act="duplicate" data-v-id="${vid}">复制</button>
            ${src === 'custom' ? `<button type="button" class="ghost-btn sm danger" data-v-act="delete" data-v-id="${vid}">删除</button>` : ''}
          </div>
        </div>
      </article>`;
    }

    function render() {
      const sorted = sortEngines(providers);
      const healthMap = host.getEngineHealth?.() || {};
      famEl.innerHTML = sorted.map((e) => {
        const vs = e.variants || [];
        const activeN = vs.filter((v) => v.enabled).length;
        const h = healthMap[e.id] || null;
        const [stLabel, stCls] = statusTag(e, h);
        const on = selectedId === e.id;
        return `<div class="bs-ecard${on ? ' on' : ''}${e.enabled ? '' : ' is-off'}"${h?.summary ? ` title="${esc(h.summary)}"` : ''}>
          <button type="button" class="bs-ecard-pick" data-engine-id="${esc(e.id)}" aria-pressed="${on}">
            ${beeTileHtml(e.id, e.visual?.color, 'md')}
            <span class="bs-ecard-body">
              <span class="bs-ecard-top">
                <strong>${esc(engineLabel(e.id))}</strong>
                <span class="bs-tag ${stCls}">${esc(stLabel)}</span>
              </span>
              <small class="bs-ecard-sub">${e.enabled ? `${vs.length} 个品系 · ${activeN} 已启用` : `已停用 · 原有 ${activeN}/${vs.length} 保留`}</small>
            </span>
          </button>
          <label class="switch bs-ecard-sw" title="${e.enabled ? `一键关闭 ${esc(engineLabel(e.id))}` : `一键启用 ${esc(engineLabel(e.id))}`}">
            <input type="checkbox" role="switch" data-eng-enable="${esc(e.id)}" aria-label="开关 ${esc(engineLabel(e.id))} 蜂种"${e.enabled ? ' checked' : ''}>
            <span class="switch-track" aria-hidden="true"></span>
          </label>
        </div>`;
      }).join('') + `<button type="button" class="bs-ecard bs-ecard-add" data-add-custom="1">
        <span class="bs-bee-tile sz-md bs-plus-tile" aria-hidden="true">+</span>
        <span class="bs-ecard-body">
          <span class="bs-ecard-top"><strong>自定义 CLI</strong></span>
          <small class="bs-ecard-sub">接入其他命令行工具</small>
        </span>
      </button>`;

      const eng = currentEngine();
      if (!eng) {
        detEl.classList.add('hidden');
        detEl.innerHTML = '';
        return;
      }
      detEl.classList.remove('hidden');
      const vs = eng.variants || [];
      const activeN = vs.filter((v) => v.enabled).length;
      const cat = engineCatalog(eng.id);
      const discoveredModels = Array.isArray(cat.models) ? cat.models : [];
      const modelCount = discoveredModels.length;
      const subParts = [
        eng.native ? (eng.bin ? `原生 + ${eng.bin} CLI` : 'Host 原生内置') : (eng.bin || eng.id),
        `${activeN}/${vs.length} 品系已启用`,
        catalogLoading && !catalogLoaded ? '正在同步 CLI /model…' : (modelCount ? `已识别 ${modelCount} 个 /model 模型` : ''),
      ].filter(Boolean).join(' · ');
      const engHealth = healthMap[eng.id] || null;
      const healthBanner = engHealth
        ? `<div class="bs-err-top" style="margin-bottom:10px;padding:8px 10px;border-radius:var(--r-md);background:color-mix(in srgb, var(--sw-${engHealth.status === 'advisory' ? 'warning' : 'error'}) 12%, transparent)">
            <span class="bs-tag ${engHealth.status === 'advisory' ? 'warn' : 'bad'}">${esc(engHealth.label)}</span>
            <span class="bs-err-msg">${esc(engHealth.summary || '建议切换备用引擎或修复后手动重试')}</span>
          </div>`
        : '';
      const previewList = discoveredModels.slice(0, 16);
      const overflowCount = Math.max(0, discoveredModels.length - previewList.length);
      const catalogStrip = discoveredModels.length
        ? `<div class="bs-cat-strip">
            <div class="bs-cat-head">
              <span>本机 CLI <code>/model</code> 已识别（点击即可预填新建品系）</span>
              <span class="bs-muted mono">${discoveredModels.length} 项</span>
            </div>
            <div class="bs-cat-chips">
              ${previewList.map((m) => {
                const effs = Array.isArray(m.supportedEfforts) ? m.supportedEfforts : [];
                const effHint = effs.length > 1 ? ` · ${effs[0]}–${effs[effs.length - 1]}` : '';
                const text = m.label || m.id;
                const tip = m.description ? `${m.id} — ${m.description}` : m.id;
                return `<button type="button" class="bs-cat-chip" data-pick-model="${esc(m.id)}" title="${esc(tip)}"><span>${esc(text)}</span>${effHint ? `<small class="mono">${esc(effHint)}</small>` : ''}</button>`;
              }).join('')}
              ${overflowCount ? `<button type="button" class="bs-cat-chip bs-cat-more" data-v-act="new">查看全部 ${discoveredModels.length} 个…</button>` : ''}
            </div>
          </div>`
        : '';

      const disabledBanner = !eng.enabled
        ? `<div class="bs-err-top" style="margin-bottom:10px;padding:8px 10px;border-radius:var(--r-md);background:var(--sw-fill)">
            <span class="bs-tag muted">蜂种已关闭</span>
            <span class="bs-err-msg">调度时将跳过 ${esc(engineLabel(eng.id))} 下所有配置，原有开关状态已保留，随时可一键重新开启。</span>
          </div>`
        : '';

      detEl.innerHTML = `<div class="bs-shelf-head">
        <div class="bs-shelf-title">
          ${beeTileHtml(eng.id, eng.visual?.color, 'sm')}
          <div>
            <h2>${esc(engineLabel(eng.id))}</h2>
            <p class="bs-muted">${esc(engineDesc(eng.id, eng))} · <span class="mono">${esc(subParts)}</span></p>
          </div>
        </div>
        <div class="bs-shelf-actions">
          <label class="switch bs-shelf-sw">
            <input type="checkbox" role="switch" data-eng-enable="${esc(eng.id)}" aria-label="启用 ${esc(engineLabel(eng.id))} 蜂种"${eng.enabled ? ' checked' : ''}>
            <span class="switch-track" aria-hidden="true"></span>
            <span>${eng.enabled ? '蜂种已启用' : '蜂种已关闭'}</span>
          </label>
          <button type="button" class="bs-primary-btn" data-v-act="new">+ 新建品系</button>
        </div>
      </div>
      ${disabledBanner}
      ${healthBanner}
      ${catalogStrip}
      <div class="bs-vgrid${eng.enabled ? '' : ' is-off'}">${vs.map((v) => variantCardHtml(eng, v)).join('') || '<p class="bs-muted">暂无品系，点击右上角「+ 新建品系」或点选上方已识别模型创建。</p>'}</div>`;
    }

    function openVariantEditor(eng, mode, initial = {}) {
      cleanupComboListener();
      const isEdit = mode === 'edit';
      const isDup = mode === 'duplicate';
      const isCodex = eng.id === 'codex';
      const vs = eng.variants || [];
      const existingIds = new Set(vs.map((x) => x.id));
      const cat = engineCatalog(eng.id);
      const catalogModels = Array.isArray(cat.models) ? cat.models : [];
      const catalogProfiles = Array.isArray(cat.profiles) ? cat.profiles : [];
      const supportsEffortEngine = isCodex
        || eng.id === 'claude'
        || eng.id === 'antigravity'
        || catalogModels.some((m) => Array.isArray(m.supportedEfforts) && m.supportedEfforts.length > 0);
      const color0 = safeHex(initial.accent, ACCENTS[vs.length % ACCENTS.length]);

      let curModel = initial.model || '';
      let curEffort = initial.reasoningEffort || '';
      let curProfile = initial.profile || '';
      let curCap = initial.capability || '';
      let idTouched = isEdit;
      let labelTouched = isEdit && Boolean(initial.label);

      const id0 = isEdit
        ? (initial.id || '')
        : isDup
          ? autoVariantId(eng.id, `${initial.id || 'copy'}-copy`, '', existingIds)
          : autoVariantId(eng.id, curModel, curEffort, existingIds);
      const label0 = isEdit
        ? (initial.label || '')
        : isDup
          ? `${initial.label || initial.id || ''} (副本)`.trim()
          : '';
      const heading = isEdit ? `编辑品系 · ${eng.id}` : isDup ? `复制品系 · ${eng.id}` : `新建 ${engineLabel(eng.id)} 品系`;
      const hasExtraArgs = Array.isArray(initial.extraArgs) && initial.extraArgs.length > 0;

      const profileOpts = (() => {
        const opts = [['', '无 / 跟随默认配置']];
        const seen = new Set(['']);
        for (const p of catalogProfiles) {
          if (!p?.id || seen.has(p.id)) continue;
          seen.add(p.id);
          const hint = [p.model, p.reasoningEffort].filter(Boolean).join(' · ');
          opts.push([p.id, hint ? `${p.id} (${hint})` : p.id]);
        }
        if (curProfile && !seen.has(curProfile)) opts.push([curProfile, `${curProfile} (当前)`]);
        return opts;
      })();

      const swatches = ACCENTS.map((hex) =>
        `<button type="button" class="bs-swatch" data-swatch="${hex}" title="${hex}" style="background:${hex}" aria-pressed="${hex.toLowerCase() === color0.toLowerCase()}"></button>`
      ).join('');

      edEl.innerHTML = `<form id="bs-variant-form" class="bs-editor" autocomplete="off">
        <div class="bs-editor-head">
          <div class="bs-shelf-title">
            ${beeTileHtml(eng.id, eng.visual?.color, 'md')}
            <div>
              <h3>${esc(heading)}</h3>
              <p class="bs-muted mono"><span id="bs-ed-id-prev">${esc(id0 || `${eng.id}-variant`)}</span> · <span id="bs-ed-dot" class="bs-vdot" style="background:${color0}"></span> <span id="bs-ed-hex">${color0}</span></p>
            </div>
          </div>
          <button type="button" class="icon-btn" data-ed-close="1" aria-label="关闭" title="关闭">✕</button>
        </div>

        <div class="bs-form-grid">
          <div class="bs-field bs-span-2">
            <label for="bs-model-input">模型 (Model) <span class="bs-field-hint">点击输入框即可弹出 /model 列表点选，也支持键入筛选或自定义</span></label>
            <div class="bs-combo" id="bs-model-combo">
              <div class="bs-combo-ctrl">
                <svg class="icon bs-combo-icon" width="14" height="14" viewBox="0 0 16 16" aria-hidden="true"><circle cx="7" cy="7" r="4.25"/><path d="m10.25 10.25 3.25 3.25"/></svg>
                <input id="bs-model-input" name="model" type="text" value="${esc(curModel)}" placeholder="CLI 默认（点击展开可用模型列表…）" role="combobox" aria-expanded="false" aria-autocomplete="list" aria-controls="bs-model-menu">
                <button type="button" class="bs-combo-clear${curModel ? '' : ' hidden'}" id="bs-model-clear" title="恢复 CLI 默认" aria-label="清除模型">✕</button>
                <button type="button" class="bs-combo-caret" id="bs-model-toggle" tabindex="-1" aria-label="展开模型列表">▾</button>
              </div>
              <div id="bs-model-menu" class="bs-combo-menu hidden" role="listbox" aria-label="可用模型列表"></div>
            </div>
          </div>

          ${supportsEffortEngine ? `<div class="bs-field" id="bs-ed-effort-field">
            <label for="bs-ed-effort">推理强度 (Effort)</label>
            <span class="bs-select"><select id="bs-ed-effort" name="reasoningEffort"></select></span>
          </div>` : ''}
          ${isCodex ? `<div class="bs-field">
            <label for="bs-ed-profile">Codex Profile</label>
            <span class="bs-select"><select id="bs-ed-profile" name="profile">${profileOpts.map(([val, text]) => `<option value="${esc(val)}"${val === curProfile ? ' selected' : ''}>${esc(text)}</option>`).join('')}</select></span>
          </div>` : ''}

          <div class="bs-field">
            <label for="bs-ed-cap">权限档位 (Capability)</label>
            <span class="bs-select"><select id="bs-ed-cap" name="capability">${CAP_OPTIONS.map(([val, text]) => `<option value="${esc(val)}"${val === curCap ? ' selected' : ''}>${esc(text)}</option>`).join('')}</select></span>
          </div>

          <div class="bs-field">
            <label for="bs-ed-id">品系 ID ${isEdit ? '<span class="bs-field-hint">编辑时不可改</span>' : '<span class="bs-field-hint">点选模型后自动生成</span>'}</label>
            <input id="bs-ed-id" name="id" required maxlength="64" pattern="[a-z0-9][a-z0-9_.\\-]*" value="${esc(id0)}" placeholder="${esc(eng.id)}-variant"${isEdit ? ' readonly' : ''}>
          </div>

          <div class="bs-field">
            <label for="bs-ed-label">显示名称 (Label)</label>
            <input id="bs-ed-label" name="label" maxlength="120" value="${esc(label0)}" placeholder="可选，自动按模型生成">
          </div>

          <div class="bs-field">
            <label for="bs-ed-accent">标识色 (Accent)</label>
            <div class="bs-swatch-row">
              <input id="bs-ed-accent" name="accent" type="color" value="${color0}">
              ${swatches}
            </div>
          </div>
        </div>

        <details class="bs-adv"${hasExtraArgs ? ' open' : ''}>
          <summary>高级参数（可选 · Extra CLI Args）</summary>
          <div class="bs-adv-body">
            <label for="bs-ed-args">额外命令行参数（JSON 字符串数组）</label>
            <textarea id="bs-ed-args" name="extraArgs" rows="2" spellcheck="false" class="mono">${esc(JSON.stringify(initial.extraArgs || []))}</textarea>
          </div>
        </details>

        <div class="bs-editor-foot">
          <label class="switch">
            <input type="checkbox" role="switch" name="enabled"${initial.enabled !== false ? ' checked' : ''}>
            <span class="switch-track" aria-hidden="true"></span>
            <span>保存后立即启用</span>
          </label>
          <div class="bs-btn-row">
            <button type="button" class="ghost-btn" data-ed-close="1">取消</button>
            <button type="submit" class="bs-primary-btn">保存品系</button>
          </div>
        </div>
      </form>`;

      edEl.classList.remove('hidden');
      edEl.scrollIntoView({ block: 'nearest' });

      const form = $('bs-variant-form');
      const combo = $('bs-model-combo');
      const modelInput = $('bs-model-input');
      const modelMenu = $('bs-model-menu');
      const modelClear = $('bs-model-clear');
      const modelToggle = $('bs-model-toggle');
      const effortField = $('bs-ed-effort-field');
      const effortSel = $('bs-ed-effort');
      const idInput = $('bs-ed-id');
      const labelInput = $('bs-ed-label');
      const accentInput = $('bs-ed-accent');

      let menuOpen = false;
      let activeIdx = -1;
      let flatItems = [];
      let filterText = '';

      function findModelMeta(id) {
        return catalogModels.find((m) => m.id === id) || null;
      }

      function resolveEffortLevels(meta) {
        if (meta && Array.isArray(meta.supportedEfforts)) return meta.supportedEfforts;
        if (isCodex) return DEFAULT_CODEX_EFFORTS;
        if (eng.id === 'claude') return DEFAULT_CLAUDE_EFFORTS;
        if (eng.id === 'antigravity' && curModel && !NATIVE_AGY_TIERS.has(curModel)) return DEFAULT_AGY_EFFORTS;
        return [];
      }

      function syncEffortOptions(preserveCurrent = true) {
        if (!supportsEffortEngine || !effortSel) return;
        const meta = findModelMeta(curModel);
        const levels = resolveEffortLevels(meta);
        if (!levels.length) {
          if (effortField) effortField.classList.add('hidden');
          curEffort = '';
          effortSel.innerHTML = '<option value="">默认</option>';
          effortSel.value = '';
          return;
        }
        if (effortField) effortField.classList.remove('hidden');
        const defLevel = meta?.defaultEffort || '';
        const prev = preserveCurrent ? (effortSel.value || curEffort) : '';
        const nextVal = levels.includes(prev) ? prev : '';
        curEffort = nextVal;
        effortSel.innerHTML = `<option value="">默认${defLevel ? ` (${esc(defLevel)})` : ''}</option>` +
          levels.map((lvl) => `<option value="${esc(lvl)}"${lvl === nextVal ? ' selected' : ''}>${esc(lvl)}${lvl === defLevel ? ' · 默认' : ''}</option>`).join('');
        effortSel.value = nextVal;
      }

      function syncAutoMeta() {
        const meta = findModelMeta(curModel);
        if (!isEdit && !idTouched) {
          idInput.value = autoVariantId(eng.id, curModel, curEffort, existingIds);
        }
        if (!labelTouched && (curModel || curEffort)) {
          labelInput.value = autoVariantLabel(engineLabel(eng.id), meta, curModel, curEffort);
        }
        $('bs-ed-id-prev').textContent = idInput.value.trim() || `${eng.id}-variant`;
        modelClear.classList.toggle('hidden', !curModel);
      }

      function syncAccent() {
        const col = safeHex(accentInput.value, color0);
        $('bs-ed-dot').style.background = col;
        $('bs-ed-hex').textContent = col;
        for (const sw of form.querySelectorAll('[data-swatch]')) {
          sw.setAttribute('aria-pressed', String(sw.dataset.swatch.toLowerCase() === col.toLowerCase()));
        }
      }

      function renderComboMenu(queryStr) {
        const q = String(queryStr || '').trim().toLowerCase();
        const items = [];
        let html = '';

        // Default row
        if (!q || 'cli 默认 default'.includes(q)) {
          const idx = items.length;
          items.push({ value: '', meta: null });
          const sel = !curModel;
          html += `<button type="button" class="bs-combo-opt${sel ? ' is-selected' : ''}" role="option" data-opt-idx="${idx}" aria-selected="${sel}">
            <span class="bs-combo-main"><strong>CLI 默认（跟随本地配置）</strong><small>不显式传 --model，使用本机默认设置</small></span>
            <span class="bs-combo-right">${sel ? '<span class="bs-check">✓</span>' : ''}</span>
          </button>`;
        }

        const matched = catalogModels.filter((m) => {
          if (!q) return true;
          const hay = `${m.id} ${m.label || ''} ${m.description || ''} ${m.group || ''}`.toLowerCase();
          return hay.includes(q);
        });

        const groups = new Map();
        for (const m of matched) {
          const g = m.group || engineLabel(eng.id);
          if (!groups.has(g)) groups.set(g, []);
          groups.get(g).push(m);
        }
        const showGroupHeaders = groups.size > 1 || (groups.size === 1 && catalogModels.length > 0);

        for (const [grp, list] of groups.entries()) {
          if (showGroupHeaders) html += `<div class="bs-combo-group">${esc(grp)}</div>`;
          for (const m of list) {
            const idx = items.length;
            items.push({ value: m.id, meta: m });
            const sel = curModel === m.id;
            const effs = Array.isArray(m.supportedEfforts) ? m.supportedEfforts : [];
            const effRange = effs.length > 1 ? `${effs[0]}–${effs[effs.length - 1]}` : (effs[0] || '');
            const effBadge = effRange ? `<span class="bs-combo-badge mono">${esc(effRange)}</span>` : '';
            const hasDistinctLabel = m.label && m.label !== m.id;
            const titleHtml = hasDistinctLabel
              ? `<strong>${esc(m.label)}</strong><span class="bs-muted mono" style="font-weight:400;margin-left:6px;font-size:11px">${esc(m.id)}</span>`
              : `<strong class="mono">${esc(m.id)}</strong>`;
            html += `<button type="button" class="bs-combo-opt${sel ? ' is-selected' : ''}" role="option" data-opt-idx="${idx}" aria-selected="${sel}">
              <span class="bs-combo-main">
                <span>${titleHtml}</span>
                ${m.description ? `<small>${esc(m.description)}</small>` : ''}
              </span>
              <span class="bs-combo-right">${effBadge}${sel ? '<span class="bs-check">✓</span>' : ''}</span>
            </button>`;
          }
        }

        const rawTyped = String(queryStr || '').trim();
        const exactExists = !rawTyped || catalogModels.some((m) => m.id === rawTyped);
        if (rawTyped && !exactExists) {
          const idx = items.length;
          items.push({ value: rawTyped, meta: null });
          html += `<button type="button" class="bs-combo-opt bs-combo-custom" role="option" data-opt-idx="${idx}" aria-selected="false">
            <span class="bs-combo-main"><strong>使用自定义模型: "${esc(rawTyped)}"</strong><small>直接保存该模型标识</small></span>
            <span class="bs-combo-right"><span class="bs-combo-badge">自定义</span></span>
          </button>`;
        }

        if (!items.length) {
          html = '<div class="bs-combo-empty">未发现预置模型，可直接输入自定义模型 ID 后按 Enter。</div>';
        }

        flatItems = items;
        activeIdx = Math.max(0, items.findIndex((it) => it.value === curModel));
        if (activeIdx >= items.length) activeIdx = 0;
        modelMenu.innerHTML = html;
        highlightOption();
      }

      function highlightOption() {
        const opts = modelMenu.querySelectorAll('[data-opt-idx]');
        opts.forEach((btn, i) => {
          const on = i === activeIdx;
          btn.classList.toggle('is-active', on);
          if (on) btn.scrollIntoView({ block: 'nearest' });
        });
      }

      function openMenu(useQuery = false) {
        menuOpen = true;
        filterText = useQuery ? modelInput.value : '';
        renderComboMenu(filterText);
        modelMenu.classList.remove('hidden');
        modelInput.setAttribute('aria-expanded', 'true');
      }

      function closeMenu() {
        if (!menuOpen) return;
        menuOpen = false;
        modelMenu.classList.add('hidden');
        modelInput.setAttribute('aria-expanded', 'false');
        // Commit typed value if user typed a custom model without clicking
        const typed = modelInput.value.trim();
        if (typed !== curModel) {
          curModel = typed;
          syncEffortOptions(true);
          syncAutoMeta();
        }
      }

      function pickOption(idx) {
        const chosen = flatItems[idx];
        if (!chosen) return;
        curModel = chosen.value;
        modelInput.value = curModel;
        syncEffortOptions(true);
        syncAutoMeta();
        menuOpen = false;
        modelMenu.classList.add('hidden');
        modelInput.setAttribute('aria-expanded', 'false');
      }

      // Clicking ANYWHERE on the combobox control opens the full model list immediately!
      combo.querySelector('.bs-combo-ctrl').addEventListener('mousedown', (ev) => {
        if (ev.target.closest('#bs-model-clear')) return;
        if (ev.target.closest('#bs-model-toggle')) {
          ev.preventDefault();
          if (menuOpen) closeMenu();
          else { modelInput.focus(); openMenu(false); }
          return;
        }
        if (document.activeElement !== modelInput) {
          // Let input receive focus and open immediately with full list
          setTimeout(() => openMenu(false), 0);
        } else if (!menuOpen) {
          openMenu(false);
        }
      });

      modelInput.addEventListener('focus', () => {
        if (!menuOpen) openMenu(false);
      });

      modelInput.addEventListener('input', () => {
        curModel = modelInput.value.trim();
        modelClear.classList.toggle('hidden', !curModel);
        openMenu(true);
        syncEffortOptions(true);
        syncAutoMeta();
      });

      modelInput.addEventListener('keydown', (ev) => {
        if (ev.key === 'ArrowDown') {
          ev.preventDefault();
          if (!menuOpen) openMenu(false);
          else if (flatItems.length) { activeIdx = (activeIdx + 1) % flatItems.length; highlightOption(); }
        } else if (ev.key === 'ArrowUp') {
          ev.preventDefault();
          if (!menuOpen) openMenu(false);
          else if (flatItems.length) { activeIdx = (activeIdx - 1 + flatItems.length) % flatItems.length; highlightOption(); }
        } else if (ev.key === 'Enter' && menuOpen) {
          ev.preventDefault();
          if (flatItems[activeIdx]) pickOption(activeIdx);
          else closeMenu();
        } else if (ev.key === 'Escape' && menuOpen) {
          ev.preventDefault();
          ev.stopPropagation();
          closeMenu();
        }
      });

      modelMenu.addEventListener('mousedown', (ev) => {
        const opt = ev.target.closest('[data-opt-idx]');
        if (!opt) return;
        ev.preventDefault();
        pickOption(Number(opt.dataset.optIdx));
      });

      modelClear.addEventListener('click', (ev) => {
        ev.stopPropagation();
        curModel = '';
        modelInput.value = '';
        syncEffortOptions(true);
        syncAutoMeta();
        openMenu(false);
        modelInput.focus();
      });

      closeComboListener = (ev) => {
        if (menuOpen && !combo.contains(ev.target)) closeMenu();
      };
      document.addEventListener('mousedown', closeComboListener);

      if (effortSel) {
        effortSel.addEventListener('change', () => {
          curEffort = effortSel.value;
          syncAutoMeta();
        });
      }

      idInput.addEventListener('input', () => {
        idTouched = true;
        $('bs-ed-id-prev').textContent = idInput.value.trim() || `${eng.id}-variant`;
      });
      labelInput.addEventListener('input', () => { labelTouched = true; });
      accentInput.addEventListener('input', syncAccent);
      form.addEventListener('click', (ev) => {
        const sw = ev.target.closest('[data-swatch]');
        if (sw) { accentInput.value = sw.dataset.swatch; syncAccent(); }
      });

      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const btn = form.querySelector('[type="submit"]');
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          const fd = new FormData(form);
          const id = String(fd.get('id') || '').trim();
          const model = String(fd.get('model') || '').trim() || null;
          const capability = String(fd.get('capability') || '').trim() || null;
          const extraArgs = parseExtraArgs(fd.get('extraArgs'));
          const effortVal = (effortField && !effortField.classList.contains('hidden'))
            ? (String(fd.get('reasoningEffort') || '').trim() || null)
            : null;
          const variant = {
            id,
            label: String(fd.get('label') || '').trim(),
            model,
            capability,
            extraArgs,
            accent: safeHex(fd.get('accent'), color0),
            enabled: fd.has('enabled'),
            ...(supportsEffortEngine ? { reasoningEffort: effortVal } : {}),
            ...(isCodex ? { profile: String(fd.get('profile') || '').trim() || null } : {}),
          };
          await request('/api/providers/variant', 'POST', { engine: eng.id, variant });
          closeEditor();
          await reloadAll();
          toast(`已保存品系：${id}`);
        } catch (err) {
          toast(err.message);
        } finally {
          btn.disabled = false;
        }
      });

      syncEffortOptions(true);
      syncAutoMeta();
      syncAccent();
    }

    function openCustomCliEditor() {
      cleanupComboListener();
      const color0 = COLORS[0];
      const swatches = COLORS.map((hex) =>
        `<button type="button" class="bs-swatch" data-swatch="${hex}" title="${hex}" style="background:${hex}" aria-pressed="${hex === color0}"></button>`
      ).join('');

      edEl.innerHTML = `<form id="bs-custom-form" class="bs-editor" autocomplete="off">
        <div class="bs-editor-head">
          <div class="bs-shelf-title">
            ${beeTileHtml('custom', color0, 'md', 'bs-cus-bee')}
            <div>
              <h3>添加自定义 CLI 引擎</h3>
              <p class="bs-muted">接入任意支持命令行调用的 AI Coding CLI</p>
            </div>
          </div>
          <button type="button" class="icon-btn" data-ed-close="1" aria-label="关闭">✕</button>
        </div>
        <div class="bs-form-grid">
          <div class="bs-field">
            <label for="bs-cus-id">引擎 ID</label>
            <input id="bs-cus-id" name="id" required maxlength="64" pattern="[a-z0-9][a-z0-9_.\\-]*" placeholder="my-cli">
          </div>
          <div class="bs-field">
            <label for="bs-cus-bin">可执行文件名 / 路径</label>
            <input id="bs-cus-bin" name="bin" required maxlength="160" placeholder="my-cli">
          </div>
          <div class="bs-field">
            <label for="bs-cus-pm">Prompt 传入方式</label>
            <span class="bs-select"><select id="bs-cus-pm" name="promptMode"><option value="stdin">标准输入 (Stdin)</option><option value="arg">命令行参数 ({{prompt}})</option></select></span>
          </div>
          <div class="bs-field">
            <label for="bs-cus-of">输出格式</label>
            <span class="bs-select"><select id="bs-cus-of" name="outputFormat"><option value="text">纯文本 (Plain text)</option><option value="ndjson">JSON 行流 (NDJSON)</option></select></span>
          </div>
          <div class="bs-field bs-span-2">
            <label for="bs-cus-col">蜜蜂主色</label>
            <div class="bs-swatch-row"><input id="bs-cus-col" name="color" type="color" value="${color0}">${swatches}</div>
          </div>
        </div>
        <details class="bs-adv">
          <summary>高级参数（可选 · CLI Args）</summary>
          <div class="bs-adv-body">
            <label for="bs-cus-args">固定参数（JSON 数组，arg 模式可用 <code>{{prompt}}</code> 占位）</label>
            <textarea id="bs-cus-args" name="args" rows="2" spellcheck="false" class="mono">[]</textarea>
          </div>
        </details>
        <div class="bs-editor-foot">
          <span class="bs-muted">保存后即可为该蜂种新建品系</span>
          <div class="bs-btn-row">
            <button type="button" class="ghost-btn" data-ed-close="1">取消</button>
            <button type="submit" class="bs-primary-btn">保存自定义 CLI</button>
          </div>
        </div>
      </form>`;

      edEl.classList.remove('hidden');
      edEl.scrollIntoView({ block: 'nearest' });

      const form = $('bs-custom-form');
      const colInput = $('bs-cus-col');
      const syncPreview = () => {
        const col = safeHex(colInput.value, color0);
        const tile = $('bs-cus-bee');
        if (tile) tile.outerHTML = beeTileHtml('custom', col, 'md', 'bs-cus-bee');
        for (const sw of form.querySelectorAll('[data-swatch]')) {
          sw.setAttribute('aria-pressed', String(sw.dataset.swatch.toLowerCase() === col.toLowerCase()));
        }
      };
      colInput.addEventListener('input', syncPreview);
      form.addEventListener('click', (ev) => {
        const sw = ev.target.closest('[data-swatch]');
        if (sw) { colInput.value = sw.dataset.swatch; syncPreview(); }
      });
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault();
        const btn = form.querySelector('[type="submit"]');
        if (btn.disabled) return;
        btn.disabled = true;
        try {
          const fd = new FormData(form);
          const id = String(fd.get('id') || '').trim();
          const provider = {
            id,
            bin: String(fd.get('bin') || '').trim(),
            promptMode: String(fd.get('promptMode') || 'stdin'),
            outputFormat: String(fd.get('outputFormat') || 'text'),
            args: parseExtraArgs(fd.get('args')),
            visual: { creature: 'bee', color: safeHex(fd.get('color'), color0) },
          };
          await request('/api/providers/custom', 'POST', { provider });
          selectedId = id;
          initialized = true;
          closeEditor();
          await reloadAll();
          toast(`已添加自定义 CLI：${id}`);
        } catch (err) {
          toast(err.message);
        } finally {
          btn.disabled = false;
        }
      });
    }

    if (refreshBtn) {
      refreshBtn.addEventListener('click', () => {
        void reloadAll({ refresh: true }).then((ok) => { if (ok) toast('已刷新模型目录'); });
      });
    }

    async function toggleEngineEnabled(engId, enabled, sw) {
      const target = providers.find((p) => p.id === engId);
      if (!target) return;
      sw.disabled = true;
      try {
        await request('/api/providers/toggle', 'POST', { engine: engId, enabled });
        await reloadAll();
        toast(`${enabled ? '已启用' : '已关闭'}整个蜂种：${engineLabel(engId)}`);
      } catch (err) {
        sw.checked = target.enabled;
        toast(err.message);
      } finally {
        sw.disabled = false;
      }
    }

    famEl.addEventListener('change', (ev) => {
      const sw = ev.target.closest('[data-eng-enable]');
      if (!sw) return;
      void toggleEngineEnabled(sw.dataset.engEnable, sw.checked, sw);
    });

    famEl.addEventListener('click', (ev) => {
      if (ev.target.closest('.bs-ecard-sw')) return;
      const btn = ev.target.closest('button');
      if (!btn) return;
      if (btn.dataset.addCustom) {
        openCustomCliEditor();
        return;
      }
      const id = btn.dataset.engineId;
      if (!id) return;
      selectedId = selectedId === id ? '' : id;
      initialized = true;
      closeEditor();
      render();
      if (selectedId && !loadedEngines.has(selectedId)) {
        void loadCatalog({ engine: selectedId }).then(() => render());
      }
    });

    detEl.addEventListener('click', async (ev) => {
      const pickBtn = ev.target.closest('[data-pick-model]');
      if (pickBtn) {
        const eng = currentEngine();
        if (!eng) return;
        if (!catalogLoaded) await loadCatalog();
        const cat = engineCatalog(eng.id);
        const meta = (cat.models || []).find((m) => m.id === pickBtn.dataset.pickModel);
        openVariantEditor(eng, 'new', {
          model: pickBtn.dataset.pickModel,
          reasoningEffort: meta?.defaultEffort || '',
        });
        return;
      }
      const btn = ev.target.closest('[data-v-act]');
      if (!btn) return;
      const eng = currentEngine();
      if (!eng) return;
      const act = btn.dataset.vAct;
      const vid = btn.dataset.vId;
      const v = (eng.variants || []).find((x) => x.id === vid);
      if (act === 'delete') {
        if (!v) return;
        const ok = await ask('删除品系？', `确认移除自定义品系「${v.id}」吗？`, '删除');
        if (!ok) return;
        try {
          await request(host.query('/api/providers/variant', { engine: eng.id, id: v.id }), 'DELETE');
          closeEditor();
          await reloadAll();
          toast(`已删除品系：${v.id}`);
        } catch (err) {
          toast(err.message);
        }
        return;
      }
      if (!loadedEngines.has(eng.id)) await loadCatalog({ engine: eng.id });
      openVariantEditor(eng, act, v || {});
    });

    detEl.addEventListener('change', async (ev) => {
      const engSw = ev.target.closest('[data-eng-enable]');
      if (engSw) {
        await toggleEngineEnabled(engSw.dataset.engEnable, engSw.checked, engSw);
        return;
      }
      const sw = ev.target.closest('[data-v-enable]');
      if (!sw) return;
      const eng = currentEngine();
      const v = (eng?.variants || []).find((x) => x.id === sw.dataset.vEnable);
      if (!eng || !v) return;
      sw.disabled = true;
      try {
        await request('/api/providers/variant', 'POST', { engine: eng.id, variant: { id: v.id, enabled: sw.checked } });
        await reloadAll();
        toast(`${sw.checked ? '已启用' : '已停用'} ${v.id}`);
      } catch (err) {
        sw.checked = v.enabled;
        toast(err.message);
      } finally {
        sw.disabled = false;
      }
    });

    edEl.addEventListener('click', (ev) => {
      if (ev.target.closest('[data-ed-close]')) closeEditor();
    });
    edEl.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && !ev.defaultPrevented) {
        ev.preventDefault();
        closeEditor();
      }
    });

    function update(list) {
      providers = Array.isArray(list) ? list : [];
      cachedProviders = providers;
      if (!initialized && providers.length) {
        initialized = true;
        selectedId = pickInitial(sortEngines(providers));
      } else if (selectedId && !currentEngine()) {
        selectedId = '';
        closeEditor();
      }
      render();
    }

    return {
      update,
      loadCatalog,
      open() {
        if (!catalogLoaded) void loadCatalog().then(() => render());
        render();
      },
    };
  }

  function isCheapStrain(engId, v) {
    const hay = `${v?.id || ''} ${v?.model || ''} ${v?.label || ''}`.toLowerCase();
    return /flash[_-]?lite|haiku|mini|nano|lite|fast|\blow\b/.test(hay)
      || (engId === 'antigravity' && (v?.model === 'flash' || v?.model === 'flash_lite'));
  }

  function createDivisions(host) {
    const { $, esc, request, scoped, toast, ask } = host;
    const gridEl = $('bs-divisions-grid');
    const resetBtn = $('bs-reset-divisions');
    if (!gridEl) return { update() {}, load: async () => {} };

    let divisions = [];
    let providers = [];
    let openDept = '';
    let savingDept = '';
    let docListenerBound = false;

    const engineLabel = (id) => ENGINE_META[id]?.name || id || 'CLI';
    const capLabel = (c) => CAP_LABEL[c] || c || '默认';

    function closeMenu() {
      if (!openDept) return;
      openDept = '';
      render();
    }

    function ensureDocListener() {
      if (docListenerBound) return;
      docListenerBound = true;
      document.addEventListener('mousedown', (ev) => {
        if (!openDept) return;
        if (!ev.target?.closest?.('.bs-div-picker')) closeMenu();
      });
      document.addEventListener('keydown', (ev) => {
        if (ev.key === 'Escape' && openDept) {
          ev.preventDefault();
          closeMenu();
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

    function renderMenu(d) {
      const sorted = sortEngines(providers).filter((p) => p.enabled !== false && (p.native || p.available));
      const defaultSelected = !d.assignment;
      const defaultOpt = d.id === 'listener'
        ? `<button type="button" class="bs-combo-opt bs-div-opt${defaultSelected ? ' is-selected' : ''}" data-div-pick="${esc(d.id)}" data-eng="" data-var="" role="option" aria-selected="${defaultSelected}">
            <div class="bs-combo-main">
              <strong>⏸ 默认关闭（不启用监听蜂）</strong>
              <small>零额外 Token 消耗 · 随时可在此开启群聊同声传译</small>
            </div>
            <div class="bs-combo-right">${defaultSelected ? '<span class="bs-check">✓</span>' : ''}</div>
          </button>`
        : `<button type="button" class="bs-combo-opt bs-div-opt${defaultSelected ? ' is-selected' : ''}" data-div-pick="${esc(d.id)}" data-eng="" data-var="" role="option" aria-selected="${defaultSelected}">
            <div class="bs-combo-main">
              <strong>👑 默认 · 交由蜂王自动分工</strong>
              <small>发起 Swarm 时由蜂王根据任务复杂度动态挑选最合适的蜂种</small>
            </div>
            <div class="bs-combo-right">${defaultSelected ? '<span class="bs-check">✓</span>' : ''}</div>
          </button>`;

      const groups = sorted.map((eng) => {
        const enabledVars = (eng.variants || []).filter((v) => v.enabled !== false);
        if (!enabledVars.length) return '';
        const items = enabledVars.map((v) => {
          const selected = d.assignment?.engine === eng.id && d.assignment?.variant === v.id;
          const cheapTag = d.id === 'listener' && isCheapStrain(eng.id, v)
            ? '<span class="bs-tag ok">省钱推荐</span>'
            : '';
          const metaParts = [v.model || 'CLI 默认', v.reasoningEffort, v.capability && capLabel(v.capability)].filter(Boolean).join(' · ');
          return `<button type="button" class="bs-combo-opt bs-div-opt${selected ? ' is-selected' : ''}" data-div-pick="${esc(d.id)}" data-eng="${esc(eng.id)}" data-var="${esc(v.id)}" role="option" aria-selected="${selected}">
            <div class="bs-div-opt-left">
              ${beeTileHtml(eng.id, eng.visual?.color, 'sm')}
              <div class="bs-combo-main">
                <strong class="mono">${esc(v.label || v.id)}</strong>
                <small class="mono">${esc(metaParts)}</small>
              </div>
            </div>
            <div class="bs-combo-right">
              ${cheapTag}
              ${selected ? '<span class="bs-check">✓</span>' : ''}
            </div>
          </button>`;
        }).join('');
        return `<div class="bs-combo-group">${esc(engineLabel(eng.id))}${eng.native ? ' · 原生/AGI' : ''}</div>${items}`;
      }).filter(Boolean).join('');

      return `<div class="bs-combo-menu bs-div-menu" role="listbox" aria-label="为${esc(d.name)}选择模型品系">
        ${defaultOpt}
        ${groups || '<div class="bs-combo-empty">暂无已就绪的可用蜂种，请先在「蜂种配置」启用或安装 CLI。</div>'}
      </div>`;
    }

    function render() {
      const list = divisions.length ? divisions : [];
      if (!list.length) {
        gridEl.innerHTML = '<p class="bs-muted">正在加载分工编制…</p>';
        return;
      }
      const snap = host.getSnap?.() || null;
      const listenerCount = snap?.listenerMeta?.count || 0;
      const hasSwarm = Boolean(snap?.activeSwarmId);

      gridEl.innerHTML = list.map((d) => {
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
          ? '<span class="bs-tag ok">已固定指派</span>'
          : isQueen
            ? '<span class="bs-tag info">👑 蜂王自动分工</span>'
            : isOff
              ? '<span class="bs-tag muted">未启用 · 0 消耗</span>'
              : '<span class="bs-tag bad">品系已下线/不可用</span>';

        const triggerTitle = isAssigned
          ? `${engineLabel(res.engine)} · ${res.variantLabel || res.variant || '默认'}`
          : isUnavail
            ? `${engineLabel(res?.engine || d.assignment?.engine)} · ${res?.variantLabel || d.assignment?.variant}（当前不可用，请重选）`
            : isQueen
              ? '默认（交由蜂王按任务自动指派）'
              : '默认关闭（点击选择一个便宜模型启用旁听）';

        const triggerSub = isAssigned
          ? [res.model || 'CLI 默认', res.reasoningEffort].filter(Boolean).join(' · ')
          : '';

        const guardTags = [
          `<span class="bs-pill bs-cap-${esc(d.recommendedCapability || 'workspace')}">默认权限: ${esc(capLabel(d.recommendedCapability))}</span>`,
          d.id === 'builder' ? '<span class="bs-pill">Worktree 隔离施工</span>' : '',
          d.id === 'listener' ? '<span class="bs-pill">静默旁听 · 不占任务进度</span>' : '',
        ].filter(Boolean).join('');

        const listenerFooter = d.id === 'listener' && hasSwarm && (isAssigned || listenerCount > 0)
          ? `<div class="bs-div-livebar">
              <span class="bs-muted">${listenerCount ? `当前 Swarm 已同声传译 <strong>${listenerCount}</strong> 条群聊` : '监听蜂待命中（点右侧立即打开监工群聊）'}</span>
              <div class="bs-btn-row">
                <button type="button" class="bs-primary-btn sm" data-div-open-listener="1">💬 打开监工群聊 ↗</button>
              </div>
            </div>`
          : '';

        return `<article class="bs-div-card${isOff ? ' is-off' : ''}${isAssigned ? ' is-assigned' : ''}" data-div-id="${esc(d.id)}" style="--div-accent:${esc(d.accent || '#8b9cf7')}">
          <div class="bs-div-head">
            ${tileHtml}
            <div class="bs-div-title">
              <div class="bs-div-name-row">
                <h3>${esc(d.icon || '')} ${esc(d.name)}</h3>
                <span class="bs-div-dept">${esc(d.dept)}</span>
                ${statusBadge}
              </div>
              <p class="bs-div-desc">${esc(d.summary)}</p>
            </div>
          </div>

          <div class="bs-div-tags">${guardTags}<span class="bs-div-fit">${esc(d.fitHint || '')}</span></div>

          <div class="bs-div-picker${isOpen ? ' is-open' : ''}">
            <button type="button" class="bs-div-trigger" data-div-toggle="${esc(d.id)}" aria-expanded="${isOpen}"${isBusy ? ' disabled' : ''}>
              <span class="bs-div-trig-left">
                ${isAssigned ? `<span class="bs-vdot" style="background:${esc(safeHex(res.accent, ACCENTS[0]))}"></span>` : ''}
                <span class="bs-div-trig-main">${esc(triggerTitle)}</span>
                ${triggerSub ? `<span class="bs-div-trig-sub mono">${esc(triggerSub)}</span>` : ''}
              </span>
              <span class="bs-div-caret" aria-hidden="true">${isBusy ? '…' : (isOpen ? '▴' : '▾')}</span>
            </button>
            ${isOpen ? renderMenu(d) : ''}
          </div>
          ${listenerFooter}
        </article>`;
      }).join('');
    }

    gridEl.addEventListener('click', async (ev) => {
      const toggleBtn = ev.target.closest('[data-div-toggle]');
      if (toggleBtn) {
        ensureDocListener();
        const dept = toggleBtn.dataset.divToggle;
        openDept = openDept === dept ? '' : dept;
        render();
        return;
      }
      const pickBtn = ev.target.closest('[data-div-pick]');
      if (pickBtn) {
        const dept = pickBtn.dataset.divPick;
        const engine = pickBtn.dataset.eng || '';
        const variant = pickBtn.dataset.var || '';
        openDept = '';
        savingDept = dept;
        render();
        try {
          const res = await request('/api/divisions', 'POST', scoped({
            department: dept,
            engine,
            variant,
          }));
          if (Array.isArray(res?.divisions)) divisions = res.divisions;
          toast(engine ? `已固定指派：${engineLabel(engine)} (${variant || '默认'})` : '已恢复该部门默认分工策略');
          await host.forcePoll();
        } catch (err) {
          toast(err.message);
        } finally {
          savingDept = '';
          render();
        }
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

    if (resetBtn) {
      resetBtn.addEventListener('click', async () => {
        const ok = await ask('恢复默认分工？', '业务部门将交由蜂王自动调度，监听蜂将恢复默认关闭（0 消耗）。', '确认恢复');
        if (!ok) return;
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
      if (Array.isArray(provList)) providers = provList;
      render();
    }

    return {
      update,
      load,
      open() {
        if (!divisions.length) void load();
        else render();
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
