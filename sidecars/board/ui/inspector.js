/* Better Swarm — External Worker Inspector Drawer (native-matched, offline). */
(() => {
  'use strict';

  const STEP_LABEL = {
    command_execution: '命令',
    file_change: '文件编辑',
    mcp_tool_call: 'MCP',
    tool_use: '工具',
    tool_result: '结果',
    agent_message: '回复',
    text: '回复',
    reasoning: '思考',
  };
  const STOP_REASON_META = {
    permission_blocked: ['权限受阻', 'warn'],
    quota_exhausted: ['额度耗尽', 'bad'],
    aborted_loop: ['循环中止', 'bad'],
    timeout: ['执行超时', 'warn'],
    api_error: ['API 错误', 'bad'],
    exited_nonzero: ['非零退出', 'bad'],
    empty_reply: ['无输出退出', 'bad'],
    killed: ['已终止', 'muted'],
    error: ['运行错误', 'bad'],
  };
  const CAP_LABEL = { readonly: '只读', workspace: '工作区读写', full: '完全放行' };
  const STATUS_META = {
    working: ['工作中', 'info'],
    active: ['工作中', 'info'],
    waiting: ['等待中', 'ok'],
    error: ['运行异常', 'bad'],
    killed: ['已停用', 'muted'],
  };
  const TASK_META = {
    queued: ['排队中', 'muted'],
    active: ['进行中', 'info'],
    review: ['待审查', 'warn'],
    done: ['已完成', 'ok'],
    blocked: ['已阻塞', 'warn'],
    failed: ['已失败', 'bad'],
    cancelled: ['已取消', 'muted'],
  };
  const DEPT_BADGE = {
    coordinator: '👑 蜂王',
    idea: '💡 点子蜂',
    builder: '🔨 力工蜂',
    inspector: '⚖️ 督察蜂',
  };

  const clk = new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' });
  const safeHex = (v, fb = '') => (/^#[0-9a-f]{6}$/i.test(String(v || '').trim()) ? String(v).trim() : fb);
  const fmtTime = (v) => { const d = v && new Date(v); return d && !Number.isNaN(d.getTime()) ? clk.format(d) : ''; };
  const fmtDur = (ms) => (typeof ms === 'number' && ms >= 0 ? (ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(ms < 10000 ? 1 : 0)}s`) : '');
  const fmtTok = (n) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
  const normPath = (v) => String(v || '').trim().replace(/^"(.*)"$/, '$1').replace(/^[ab]\//, '').replace(/\\/g, '/');

  function textOf(v) {
    if (v == null) return '';
    if (typeof v === 'string') return v;
    if (Array.isArray(v) && v.some((p) => typeof p?.text === 'string')) {
      return v.map((p) => p?.text || '').filter(Boolean).join('\n');
    }
    try { return JSON.stringify(v, null, 2); } catch { return String(v); }
  }

  function stepPreview(info, type) {
    if (type === 'command_execution') return String(info.command || info.cmd || '').split('\n')[0].slice(0, 80);
    if (type === 'file_change') {
      const f = info.file || info.path || info.changes?.[0]?.path || '';
      return f ? `${f}${info.changes?.length > 1 ? ` (+${info.changes.length - 1})` : ''}` : '文件变更';
    }
    if (type === 'mcp_tool_call') return String(info.tool || info.name || 'MCP 工具');
    if (type === 'tool_use') {
      const inp = info.input && typeof info.input === 'object' ? info.input : null;
      const hint = inp?.command || inp?.file_path || inp?.path || inp?.pattern || inp?.query || inp?.url || '';
      return String(hint || info.name || '').split('\n')[0].slice(0, 80);
    }
    const raw = textOf(info.text ?? info.content ?? info.output ?? info.message ?? '');
    return raw.replace(/\s+/g, ' ').trim().slice(0, 80);
  }

  function stepInputBody(info, type) {
    if (type === 'command_execution') return textOf(info.command || info.cmd || '');
    if (type === 'file_change') {
      const lines = [info.file || info.path, ...(info.changes || []).map((x) => `${x.kind || 'edit'} ${x.path || ''}`)].filter(Boolean);
      return lines.join('\n') || textOf(info);
    }
    if (type === 'mcp_tool_call') return textOf(info.arguments ?? info.input ?? info.tool ?? '');
    if (type === 'tool_use') return textOf(info.input ?? info.arguments ?? '');
    return textOf(info.text ?? info.content ?? info.message ?? info);
  }

  function stepOutputBody(info, type) {
    if (type === 'command_execution') return textOf(info.aggregated_output ?? info.output ?? '');
    if (type === 'mcp_tool_call') return textOf(info.result ?? info.output ?? info.error ?? '');
    if (type === 'tool_result') return textOf(info.content ?? info.output ?? info.text ?? info.result ?? '');
    return '';
  }

  // Pair matching tool_use + tool_result entries cleanly into unified collapsible cards.
  function pairSteps(rawSteps) {
    const cards = [];
    const byUseId = new Map();
    for (let i = 0; i < rawSteps.length; i++) {
      const raw = rawSteps[i];
      const info = raw?.item && typeof raw.item === 'object' ? raw.item : (raw || {});
      const type = info.type || raw?.type || 'step';
      const code = info.exit_code ?? info.exitCode ?? raw?.exit_code ?? raw?.exitCode;
      const dur = info.duration_ms ?? info.durationMs ?? raw?.duration_ms ?? raw?.durationMs;
      const isErr = Boolean(info.is_error || /failed|error/i.test(info.status || '') || (typeof code === 'number' && code > 0));
      const isOk = !isErr && (info.status === 'completed' || raw?.event === 'item.completed' || code === 0);

      if (type === 'tool_result') {
        const useId = info.tool_use_id || raw?.tool_use_id || info.id || '';
        const target = (useId && byUseId.get(useId)) ||
          (cards.length && cards[cards.length - 1].type === 'tool_use' && !cards[cards.length - 1].hasResult ? cards[cards.length - 1] : null);
        if (target) {
          target.output = stepOutputBody(info, type);
          target.hasResult = true;
          if (isErr) { target.isErr = true; target.isOk = false; }
          else if (!target.isErr) target.isOk = true;
          if (target.dur == null && dur != null) target.dur = dur;
          continue;
        }
      }

      const card = {
        key: `s-${info.id || raw?.id || i}-${type}`,
        type,
        badge: type === 'tool_use' ? (info.name || 'Tool') : (STEP_LABEL[type] || type),
        preview: stepPreview(info, type),
        input: stepInputBody(info, type),
        output: stepOutputBody(info, type),
        hasResult: type !== 'tool_use',
        status: info.status || (raw?.event === 'item.started' ? 'running' : ''),
        code: typeof code === 'number' ? code : null,
        dur: typeof dur === 'number' ? dur : null,
        isErr,
        isOk,
        isTool: type === 'tool_use' || type === 'command_execution' || type === 'file_change' || type === 'mcp_tool_call',
      };
      cards.push(card);
      const id = info.id || info.tool_use_id || raw?.id;
      if (type === 'tool_use' && id) byUseId.set(id, card);
    }
    return cards;
  }

  function beeTileHtml(name, engine, colorHex, size = 'md') {
    const hive = window.SwarmHive;
    const src = hive?.beeSrc && name ? hive.beeSrc(name) : (hive?.beeSrcForEngine ? hive.beeSrcForEngine(engine, colorHex) : '');
    const bg = hive?.tileBgForEngine ? hive.tileBgForEngine(engine || name, colorHex) : 'background:var(--sw-fill)';
    const [w, h] = size === 'sm' ? [22, 18] : [33, 27];
    return `<span class="bs-bee-tile sz-${size}" style="${bg}" aria-hidden="true">${src ? `<img src="${src}" width="${w}" height="${h}" alt="">` : ''}</span>`;
  }

  function createInspector(host) {
    const { $, esc, request, query, scoped, toast, ask, copy, getMember, getSnap, engineLabel } = host;
    const narrowMq = matchMedia('(max-width: 899px)');
    const reduceMq = matchMedia('(prefers-reduced-motion: reduce)');

    const el = $('bs-inspector');
    const bg = $('bs-inspector-backdrop');
    const closeBtn = $('bs-inspector-close');
    const refreshBtn = $('bs-worker-refresh');
    const eyebrowEl = el?.querySelector('.bs-ins-eyebrow');
    const titleEl = $('bs-inspector-title');
    const memberEl = $('bs-inspector-member');
    const evidenceEl = $('bs-inspector-evidence');
    const errEl = $('bs-inspector-error');
    const streamToolbar = el?.querySelector('.bs-ins-toolbar');
    const kindSel = $('bs-stream-kind');
    const streamEl = $('bs-stream-content');
    const diffEl = $('bs-diff-content');
    const directForm = $('bs-direct-form');
    const directTxt = $('bs-direct-text');
    const directBtn = directForm?.querySelector('[type="submit"]');
    const directHist = $('bs-direct-history');
    const switchForm = $('bs-switch-form');
    const slotWrap = $('bs-switch-slot-wrap');
    const slotSel = $('bs-switch-slot');
    const engSel = $('bs-switch-engine');
    const varSel = $('bs-switch-variant');
    const capSel = $('bs-switch-cap');
    const resetChk = $('bs-reset-session');
    const switchPrev = $('bs-switch-preview');
    const switchBtn = switchForm?.querySelector('[type="submit"]');
    const controlsWrap = $('bs-worker-controls');
    const readonlyBadge = $('bs-inspector-readonly');
    const confirmDispatchBtn = $('bs-worker-confirm-dispatch');
    const acceptBtn = $('bs-worker-accept');
    const retryBtn = $('bs-worker-retry');
    const nativeBtn = $('bs-worker-native');
    const killBtn = $('bs-worker-kill');
    const takeoverWrap = $('bs-takeover');
    const takeoverShell = $('bs-takeover-shell');
    const takeoverCmd = $('bs-takeover-command');
    const takeoverCopy = $('bs-takeover-copy');

    if (!el) return { open() {}, close() {}, refresh() {}, render() {}, updateChoices() {} };

    const openCards = new Set();
    const expandedBodies = new Set();
    let workerName = '';
    let activeTab = 'stream';
    let detail = null;
    let logsLoaded = false;
    let opener = null;
    let gen = 0;
    let inFlight = false;
    let dirtySwitch = false;
    let switching = false;

    const CAP_RANK = { readonly: 0, workspace: 1, full: 2 };
    const providers = () => host.getProviders() || [];
    const providerOf = (id) => providers().find((p) => p.id === id);
    const divisionFor = (m) => (m?.department ? (getSnap()?.divisions || []).find((d) => d.id === m.department) || null : null);
    const isDeptLocked = (div) => Boolean(div && ((div.slots?.length > 0) || div.effectiveMode !== 'queen'));
    const currentMember = () => {
      const snapM = getMember(workerName);
      const detM = detail?.member;
      if (!snapM) return detM || null;
      return detM ? { ...detM, ...snapM, sessionId: detM.sessionId ?? snapM.sessionId, capability: snapM.capability || detM.capability } : snapM;
    };
    const isSpectatorMember = (m) => {
      const snap = getSnap();
      if (!snap || !m) return false;
      if (snap.member && snap.member !== 'coordinator') return true;
      if (m.killed || ['done', 'cancelled'].includes(m.taskState)) return false;
      if (snap.conversationId && m.sessionOwner && m.sessionOwner !== snap.conversationId) return true;
      return false;
    };

    function syncLayout() {
      const isOpen = Boolean(workerName);
      const isModal = isOpen && narrowMq.matches;
      $('bs-shell')?.classList.toggle('bs-inspecting', isOpen);
      bg.classList.toggle('hidden', !isModal);
      el.classList.toggle('hidden', !isOpen);
      document.body.classList.toggle('bs-drawer-open', isModal);
      const boardEl = $('board');
      if (boardEl) boardEl.inert = isModal;
      el.setAttribute('role', isModal ? 'dialog' : 'complementary');
      if (isModal) el.setAttribute('aria-modal', 'true');
      else el.removeAttribute('aria-modal');
      if (isModal && !el.contains(document.activeElement)) closeBtn.focus();
    }

    function setTab(next) {
      activeTab = next;
      el.querySelectorAll('[data-inspect-tab]').forEach((btn) => {
        const on = btn.dataset.inspectTab === next;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', String(on));
        btn.tabIndex = on ? 0 : -1;
      });
      el.querySelectorAll('[data-inspect-panel]').forEach((panel) => {
        panel.classList.toggle('hidden', panel.dataset.inspectPanel !== next);
      });
      if (next === 'diff' && !detail?.diff) diffEl.innerHTML = '<p class="bs-muted">正在加载代码变更…</p>';
      else if (detail) renderTabBody();
      if (workerName) void refresh({ force: true });
    }

    function effectiveStatus(m) {
      if (!m) return 'waiting';
      if (m.rawStatus === 'error' || Boolean(m.failure) || detail?.member?.status === 'error') return 'error';
      if (m.killed || m.rawStatus === 'killed' || m.status === 'killed') return 'killed';
      return m.rawStatus || m.status || 'waiting';
    }

    function renderErrorNotice(m) {
      const effSt = effectiveStatus(m);
      const stopReason = m.stopReason && m.stopReason !== 'completed' && m.stopReason !== 'killed'
        ? m.stopReason
        : (effSt === 'error' ? 'error' : '');
      const summary = m.errorSummary || m.failure?.text || (typeof m.error === 'string' && m.error.trim() ? m.error.split('\n')[0].slice(0, 180) : '');
      const rawErrVal = detail?.summary?.rawError;
      const rawErrStr = typeof rawErrVal === 'string' ? rawErrVal : (rawErrVal != null ? textOf(rawErrVal) : '');
      const rawDetail = (rawErrStr || m.failure?.detail || (typeof m.error === 'string' ? m.error : '') || (typeof detail?.summary?.error === 'string' ? detail.summary.error : '') || '').trim();
      const hasError = effSt === 'error' || Boolean(m.failure) || Boolean(summary) || Boolean(stopReason);

      if (!hasError) {
        errEl.classList.add('hidden');
        errEl.innerHTML = '';
        return;
      }
      const [badgeText, badgeCls] = STOP_REASON_META[stopReason] || ['运行异常', 'bad'];
      const hasExtra = Boolean(rawDetail && rawDetail !== summary && rawDetail.length > 20);
      errEl.classList.remove('hidden');
      errEl.innerHTML = `<div class="bs-err-top">
        <span class="bs-tag ${badgeCls}">${esc(badgeText)}</span>
        <span class="bs-err-msg">${esc(summary || 'Worker 执行失败，请检查详情或尝试重试。')}</span>
      </div>${hasExtra ? `<details class="bs-err-raw"><summary>查看原始错误详情</summary><pre class="bs-code-pre">${esc(rawDetail)}</pre></details>` : ''}`;
    }

    function bodyBlockHtml(label, content, key) {
      const s = String(content || '').trim();
      if (!s) return '';
      const long = s.length > 480;
      const full = expandedBodies.has(key);
      const shown = long && !full ? `${s.slice(0, 440).trimEnd()}…` : s;
      return `<div class="bs-step-sec">
        ${label ? `<div class="bs-step-lbl">${esc(label)}</div>` : ''}
        <pre class="bs-step-pre">${esc(shown)}</pre>
        ${long ? `<button type="button" class="link-btn bs-step-more" data-body-toggle="${esc(key)}">${full ? '收起' : `展开全文 (${s.length.toLocaleString()} 字符)`}</button>` : ''}
      </div>`;
    }

    function renderStream() {
      const m = currentMember();
      if (streamToolbar) streamToolbar.classList.remove('hidden');
      if (!m || !detail) return;
      const kind = kindSel.value;
      if (kind !== 'steps' && !logsLoaded) {
        streamEl.innerHTML = '<p class="bs-muted">正在加载日志…</p>';
        return;
      }
      if (kind === 'jsonl') {
        const logs = detail.logs || [];
        streamEl.innerHTML = logs.length
          ? `<pre class="bs-code-pre">${esc(logs.map((x) => JSON.stringify(x)).join('\n'))}</pre>`
          : '<p class="bs-muted">暂无原始 JSONL 日志。</p>';
        return;
      }
      if (kind === 'native') {
        const rows = detail.nativeTranscript || [];
        streamEl.innerHTML = rows.length
          ? `<div class="bs-steps">${rows.map((r, i) => {
            const key = `nat-${i}`;
            const body = textOf(r.content ?? r.text ?? r.message ?? r);
            return `<article class="bs-step-card is-plain"><div class="bs-step-head"><span class="bs-tag">${esc(r.role || r.type || 'Transcript')}</span><span class="bs-muted mono">${esc(fmtTime(r.timestamp || r.time))}</span></div>${bodyBlockHtml('', body, key)}</article>`;
          }).join('')}</div>`
          : '<p class="bs-muted">暂无原生对话记录。</p>';
        return;
      }

      const rawSteps = (detail.summary?.steps || []).slice(-100);
      const cards = pairSteps(rawSteps);
      if (!cards.length) {
        streamEl.innerHTML = '<p class="bs-muted">尚无工具调用或执行步骤。</p>';
        return;
      }
      streamEl.innerHTML = `<div class="bs-steps">${cards.map((card, idx) => {
        const cls = card.isErr ? 'bad' : card.isOk ? 'ok' : (card.status === 'running' ? 'info' : '');
        const exitPill = card.code !== null ? `<span class="bs-tag mono ${card.code > 0 ? 'bad' : 'ok'}">exit ${card.code}</span>` : '';
        const durPill = card.dur !== null ? `<span class="bs-muted mono">${esc(fmtDur(card.dur))}</span>` : '';
        const isOpen = openCards.has(card.key) || (idx === cards.length - 1 && card.isErr);
        const bodyHtml = card.isTool
          ? (bodyBlockHtml(card.type === 'command_execution' ? '命令' : '调用参数', card.input, `${card.key}-in`) +
             bodyBlockHtml('执行结果', card.output, `${card.key}-out`))
          : bodyBlockHtml('', card.input || card.output, `${card.key}-body`);
        return `<details class="bs-step-card${card.isErr ? ' is-err' : ''}" data-card-key="${esc(card.key)}"${isOpen ? ' open' : ''}>
          <summary class="bs-step-sum">
            <span class="bs-tag ${cls}">${esc(card.badge)}</span>
            <span class="bs-step-prev mono">${esc(card.preview || card.status || '…')}</span>
            <span class="bs-step-meta">${exitPill}${durPill}</span>
          </summary>
          <div class="bs-step-body">${bodyHtml || '<p class="bs-muted">无详细内容</p>'}</div>
        </details>`;
      }).join('')}</div>`;
    }

    function renderDiff(diff) {
      if (!diff || diff.error) {
        return `<div class="bs-err-box">${esc(diff?.error || '无法读取代码变更（可能不在 Git 仓库内）。')}</div>`;
      }
      const files = diff.changedFiles || [];
      if (!files.length && !diff.diff) return '<p class="bs-muted">当前工作区干净，暂无代码变更。</p>';

      let adds = 0;
      let dels = 0;
      const seen = new Set();
      const linesHtml = diff.diff ? diff.diff.split('\n').map((line) => {
        const gm = line.match(/^diff --git .+? "?b\/(.+?)"?$/);
        const p3 = line.startsWith('+++ ');
        const kind = gm || p3 || /^(?:--- |index |new |del)/.test(line) ? 'file'
          : line.startsWith('@@') ? 'hunk'
            : line[0] === '+' ? 'add'
              : line[0] === '-' ? 'del' : '';
        if (kind === 'add') adds++;
        else if (kind === 'del') dels++;
        let anchor = '';
        if (gm || p3) {
          const p = normPath(gm ? gm[1] : line.slice(4));
          if (p && p !== '/dev/null' && !seen.has(p)) { seen.add(p); anchor = p; }
        }
        return `<div class="bs-diff-line${kind ? ` ${kind}` : ''}"${anchor ? ` data-diff-anchor="${esc(anchor)}"` : ''}>${esc(line)}</div>`;
      }).join('') : '';

      return `<div class="bs-diff-head">
        <span class="bs-muted">${files.length} 个变更文件</span>
        ${adds ? `<span class="bs-tag ok mono">+${adds}</span>` : ''}
        ${dels ? `<span class="bs-tag bad mono">-${dels}</span>` : ''}
        ${diff.truncated ? '<span class="bs-tag warn">已截断</span>' : ''}
      </div>
      ${files.length ? `<div class="bs-file-chips">${files.map((f) => `<button type="button" class="bs-file-chip mono" data-diff-file="${esc(normPath(f))}">${esc(f)}</button>`).join('')}</div>` : ''}
      ${diff.truncated ? '<p class="bs-muted">Diff 过长已截断，可在对应 Worktree 中查看完整变更。</p>' : ''}
      ${linesHtml ? `<div class="bs-diff-view mono">${linesHtml}</div>` : '<p class="bs-muted">无文本 Diff（可能为二进制文件或仅状态变更）。</p>'}`;
    }

    function renderDirect(m) {
      const items = detail?.directMessages || [];
      if (!m.external) {
        directHist.innerHTML = '<p class="bs-muted">原生 Antigravity 成员请直接打开其原生对话进行沟通。</p>';
        return;
      }
      if (!logsLoaded) {
        directHist.innerHTML = '<p class="bs-muted">正在加载私聊记录…</p>';
        return;
      }
      if (!items.length) {
        const closed = Boolean(host.getSnap?.()?.closed);
        const emptyText = closed
          ? '当前蜂群已关闭，无私聊记录。'
          : m.killed
            ? '暂无私聊记录（该成员已终止）。'
            : '暂无私聊记录。上方输入追问内容按 Ctrl+Enter 即可私聊该 Worker（不上公共 Board）。';
        directHist.innerHTML = `<p class="bs-muted">${emptyText}</p>`;
        return;
      }
      directHist.innerHTML = items.map((it) => `<article class="bs-direct-item">
        <div class="bs-direct-meta"><strong>你 → @${esc(workerName)}</strong><span class="bs-muted mono">${esc(fmtTime(it.timestamp || it.time))}</span></div>
        <p class="bs-direct-txt">${esc(it.request || '')}</p>
        <div class="bs-direct-meta"><strong>@${esc(workerName)} → 你</strong></div>
        <p class="bs-direct-txt${it.error ? ' is-err' : ''}">${esc(it.reply || it.error || '等待回复中…')}</p>
      </article>`).join('');
    }

    function renderSwitchPreview() {
      const m = currentMember();
      const div = divisionFor(m);
      if (isDeptLocked(div)) {
        const slots = div.slots || [];
        const slot = slots.length ? (slots.find((s) => s.id === slotSel?.value) || null) : null;
        const src = slot || div.resolved || null;
        const eng = src?.engine || '';
        if (!eng) { switchPrev.innerHTML = ''; return; }
        const prov = providerOf(eng);
        const vid = src.variant || '';
        const vObj = prov?.variants?.find((v) => v.id === vid);
        const label = slot?.label
          ? `${slot.label} · ${slot.modelLabel || slot.variantLabel || slot.model || vid || engineLabel(eng)}`
          : (src.modelLabel || src.variantLabel || src.model || vid || engineLabel(eng));
        const same = slots.length
          ? Boolean(m && slot && m.slotId === slot.id)
          : Boolean(m && m.engine === eng && (!vid || m.variant === vid));
        const meta = [
          slot?.ready === false ? '当前蜂位不可用' : '受部门分工锁定',
          src.model && `Model: ${src.model}`,
          src.profile && `Profile: ${src.profile}`,
          src.reasoningEffort && `Effort: ${src.reasoningEffort}`,
          div.recommendedCapability && `上限: ${CAP_LABEL[div.recommendedCapability] || div.recommendedCapability}`,
        ].filter(Boolean).join(' · ');
        const ac = safeHex(vObj?.accent || prov?.visual?.color, '#6ba3f7');
        switchPrev.innerHTML = `${beeTileHtml('', eng, prov?.visual?.color, 'sm')}
          <div class="bs-swprev-info">
            <div class="bs-swprev-top"><span class="bs-vdot" style="background:${ac}"></span><strong class="mono">${esc(label)}</strong>${same ? '<span class="bs-tag">当前</span>' : ''}</div>
            <small class="bs-muted mono">${esc(meta)}</small>
          </div>`;
        return;
      }
      const eng = engSel.value;
      const vid = varSel.value;
      if (!eng) { switchPrev.innerHTML = ''; return; }
      const prov = providerOf(eng);
      const vObj = prov?.variants?.find((v) => v.id === vid);
      const same = Boolean(m && m.engine === eng && (!vid || m.variant === vid));
      const meta = [
        vObj?.model && `Model: ${vObj.model}`,
        vObj?.profile && `Profile: ${vObj.profile}`,
        vObj?.reasoningEffort && `Effort: ${vObj.reasoningEffort}`,
        vObj?.capability && `权限: ${CAP_LABEL[vObj.capability] || vObj.capability}`,
      ].filter(Boolean).join(' · ') || (vObj ? 'CLI 默认' : engineLabel(eng));
      const ac = safeHex(vObj?.accent, '#6ba3f7');
      switchPrev.innerHTML = `${beeTileHtml('', eng, prov?.visual?.color, 'sm')}
        <div class="bs-swprev-info">
          <div class="bs-swprev-top"><span class="bs-vdot" style="background:${ac}"></span><strong class="mono">${esc(vid || engineLabel(eng))}</strong>${same ? '<span class="bs-tag">当前</span>' : ''}</div>
          <small class="bs-muted mono">${esc(meta)}</small>
        </div>`;
    }

    function updateChoices() {
      const m = currentMember();
      if (!m) return;
      const div = divisionFor(m);
      const locked = isDeptLocked(div);
      const maxCapRank = locked && div.recommendedCapability && Object.hasOwn(CAP_RANK, div.recommendedCapability)
        ? CAP_RANK[div.recommendedCapability]
        : 2;
      if (capSel) {
        for (const opt of capSel.options) {
          opt.disabled = Boolean(opt.value && Object.hasOwn(CAP_RANK, opt.value) && CAP_RANK[opt.value] > maxCapRank);
        }
        if (!dirtySwitch || (capSel.value && Object.hasOwn(CAP_RANK, capSel.value) && CAP_RANK[capSel.value] > maxCapRank)) {
          capSel.value = '';
        }
      }
      if (locked) {
        const slots = div.slots || [];
        if (slotWrap && slotSel) {
          slotWrap.classList.toggle('hidden', !slots.length);
          if (slots.length) {
            const prevSlot = dirtySwitch ? slotSel.value : (m.slotId || '');
            slotSel.innerHTML = slots.map((s) => {
              const title = `${s.label || s.id}${s.isDefault ? ' · 默认' : ''}${s.ready === false ? ' (不可用)' : ''}`;
              return `<option value="${esc(s.id)}"${s.ready === false ? ' disabled' : ''}>${esc(title)}</option>`;
            }).join('');
            const preferred = slots.find((s) => s.id === prevSlot && s.ready !== false)
              || slots.find((s) => s.isDefault && s.ready !== false)
              || slots.find((s) => s.ready !== false)
              || slots.find((s) => s.id === prevSlot)
              || slots[0];
            slotSel.value = preferred?.id || '';
          } else {
            slotSel.innerHTML = '';
          }
        }
        const chosen = slots.length ? (slots.find((s) => s.id === slotSel?.value) || null) : div.resolved;
        const eng = chosen?.engine || '';
        const modLbl = chosen?.modelLabel || chosen?.variantLabel || chosen?.model || chosen?.variant || '默认';
        engSel.innerHTML = `<option value="${esc(eng)}">${esc(eng ? `${engineLabel(eng)} (分工锁定)` : '分工未就绪')}</option>`;
        engSel.value = eng;
        engSel.disabled = true;
        varSel.innerHTML = `<option value="${esc(chosen?.variant || '')}">${esc(modLbl)}</option>`;
        varSel.value = chosen?.variant || '';
        varSel.disabled = true;
        const ready = slots.length ? Boolean(chosen && chosen.ready !== false) : (div.effectiveMode === 'assigned');
        if (switchBtn) switchBtn.disabled = switching || !ready || isSpectatorMember(m);
        renderSwitchPreview();
        return;
      }

      slotWrap?.classList.add('hidden');
      const spectator = isSpectatorMember(m);
      engSel.disabled = spectator;
      varSel.disabled = spectator;
      const list = providers();
      const selEng = dirtySwitch ? engSel.value : (m.engine || 'codex');
      const health = host.getEngineHealth?.() || {};
      const engOpts = list
        .filter((p) => p.enabled || p.id === selEng)
        .map((p) => {
          const h = health[p.id];
          const warn = h ? ` · ${h.label}` : '';
          return {
            value: p.id,
            label: `${engineLabel(p.id)}${p.native ? ' (原生)' : p.available ? '' : ' (未安装 CLI)'}${warn}`,
            disabled: !p.available || !p.enabled,
          };
        });
      engSel.innerHTML = engOpts.length
        ? engOpts.map((o) => `<option value="${esc(o.value)}"${o.disabled ? ' disabled' : ''}>${esc(o.label)}</option>`).join('')
        : '<option value="">无可用引擎</option>';
      engSel.value = engOpts.find((o) => o.value === selEng)?.value || engOpts.find((o) => !o.disabled)?.value || '';

      const prov = providerOf(engSel.value);
      const vs = (prov?.variants || []).filter((v) => v.enabled);
      const selVar = dirtySwitch ? varSel.value : m.variant;
      varSel.innerHTML = vs.length
        ? vs.map((v) => `<option value="${esc(v.id)}">${esc(v.label ? `${v.id} · ${v.label}` : v.id)}</option>`).join('')
        : '<option value="">无已启用品系</option>';
      varSel.value = vs.find((v) => v.id === selVar)?.id || vs[0]?.id || '';

      if (switchBtn) switchBtn.disabled = switching || spectator || !prov || !prov.enabled || !prov.available || !varSel.value;
      renderSwitchPreview();
    }

    function renderTabBody() {
      const m = currentMember();
      if (!m || !detail) return;
      if (activeTab === 'stream') renderStream();
      else if (activeTab === 'diff') diffEl.innerHTML = renderDiff(detail.diff);
      else renderDirect(m);
    }

    function render() {
      const m = currentMember();
      if (!m) return;
      titleEl.textContent = `@${m.name}`;
      const rawSt = effectiveStatus(m);
      const [stText, stCls] = STATUS_META[rawSt] || [rawSt, ''];
      const taskSt = m.taskState || '';
      const taskMeta = taskSt ? TASK_META[taskSt] : null;
      const deptTag = m.department && DEPT_BADGE[m.department] ? `<span class="bs-pill">${esc(DEPT_BADGE[m.department])}</span>` : '';
      const ac = safeHex(m.variantAccent || m.visual?.accent, '');
      const cap = m.capability || 'workspace';
      const steps = m.steps || m.stepCount || detail?.summary?.steps?.length || 0;
      const turns = m.turnCount || detail?.member?.turnCount || 0;
      const u = m.usage || detail?.summary?.usage;
      const tok = Number(u?.input_tokens || 0) + Number(u?.output_tokens || 0);
      const stats = [
        m.branch || m.workspace_mode || m.mode || 'inherit',
        turns ? `${turns} 轮` : '',
        steps ? `${steps} 步` : '',
        tok > 0 ? `${fmtTok(tok)} tok` : '',
      ].filter(Boolean).join(' · ');

      const spectator = isSpectatorMember(m);
      memberEl.innerHTML = `${beeTileHtml(m.name, m.engine, m.visual?.color, 'md')}
        <div class="bs-ins-meta">
          <div class="bs-ins-badges">
            <span class="bs-tag ${stCls}">${esc(stText)}</span>
            ${taskMeta ? `<span class="bs-tag ${taskMeta[1]}">${esc(taskMeta[0])}</span>` : ''}
            ${spectator ? '<span class="bs-tag muted">只读围观</span>' : ''}
            ${deptTag}
            ${m.slotLabel ? `<span class="bs-slot-badge">${esc(m.slotLabel)}</span>` : ''}
            <span class="bs-pill mono">${ac ? `<span class="bs-vdot" style="background:${ac}"></span>` : ''}${esc(m.variant || engineLabel(m.engine))}</span>
            <span class="bs-pill bs-cap-${esc(cap)}">权限: ${esc(CAP_LABEL[cap] || cap)}</span>
          </div>
          <small class="bs-muted mono">${esc(stats)}</small>
        </div>`;

      if (evidenceEl) {
        const ev = m.evidence && typeof m.evidence === 'object' ? m.evidence : {};
        const chCount = m.changedFilesCount ?? m.changedFileCount ?? (Array.isArray(detail?.diff?.changedFiles) ? detail.diff.changedFiles.length : null);
        const filesVal = ev.files || (Number.isFinite(chCount) ? (chCount > 0 ? `${chCount} 个文件` : '无文件变更') : '—');
        const statusVal = ev.test || (m.failedStage ? m.failedStage : (m.dispatchStatus === 'ready_manual' ? '待确认派发' : (taskMeta ? taskMeta[0] : stText)));
        const pathVal = ev.path || m.branch || m.workspace || m.workspace_mode || m.mode || '—';
        const tags = [];
        if (m.quarantined) tags.push('<span class="bs-tag bad">隔离中</span>');
        if (m.upstreamStale) tags.push('<span class="bs-tag warn">上游已返工</span>');
        if (m.forkMode) tags.push(`<span class="bs-tag info mono">Fork · ${esc(m.forkMode)}</span>`);
        if (m.leadChannel) tags.push(`<span class="mb-role-pill is-lead">工头 #${esc(m.leadChannel)}</span>`);
        if (m.dispatchStatus === 'ready_manual') tags.push('<span class="bs-tag info">待确认派发</span>');
        evidenceEl.classList.remove('hidden');
        evidenceEl.innerHTML = `<div class="bs-ins-ev-row"><span class="bs-ins-ev-k">变更</span><span class="bs-ins-ev-v" title="${esc(filesVal)}">${esc(filesVal)}</span></div>
          <div class="bs-ins-ev-row"><span class="bs-ins-ev-k">状态</span><span class="bs-ins-ev-v" title="${esc(statusVal)}">${esc(statusVal)}</span></div>
          <div class="bs-ins-ev-row"><span class="bs-ins-ev-k">路径</span><span class="bs-ins-ev-v" title="${esc(pathVal)}">${esc(pathVal)}</span></div>
          ${tags.length ? `<div class="bs-ins-ev-tags">${tags.join('')}</div>` : ''}`;
      }

      renderErrorNotice(m);
      updateChoices();

      const snap = getSnap();
      const alive = rawSt !== 'killed' && !m.killed && !snap?.closed;
      const canConfirmDispatch = alive && m.dispatchStatus === 'ready_manual';
      const canAccept = alive && (taskSt === 'review' || taskSt === 'blocked');
      const canNative = Boolean((m.conversation_id || m.conversationId) && host.canOpenConversation());
      controlsWrap.classList.toggle('hidden', !alive && !canNative);
      readonlyBadge?.classList.toggle('hidden', !spectator);
      directForm.classList.toggle('hidden', !m.external || !alive);
      directHist.classList.remove('hidden');
      switchForm.classList.toggle('hidden', !alive);
      confirmDispatchBtn?.classList.toggle('hidden', !canConfirmDispatch);
      if (confirmDispatchBtn) confirmDispatchBtn.disabled = spectator;
      acceptBtn?.classList.toggle('hidden', !canAccept);
      if (acceptBtn) acceptBtn.disabled = spectator || Boolean(m.upstreamStale);
      retryBtn.textContent = '重试';
      retryBtn.classList.toggle('hidden', !alive);
      retryBtn.disabled = spectator;
      killBtn.classList.toggle('hidden', !alive);
      killBtn.disabled = spectator;
      nativeBtn.classList.toggle('hidden', !canNative);
      if (directTxt) directTxt.disabled = spectator;
      if (directBtn) directBtn.disabled = spectator;
      if (capSel) capSel.disabled = spectator;
      if (resetChk) resetChk.disabled = spectator;

      if (!detail) return;
      const cmd = detail.takeoverCommand || '';
      takeoverWrap.classList.toggle('hidden', !cmd);
      if (cmd) {
        const shellKind = cmd.startsWith('Set-Location ') ? 'PowerShell' : 'POSIX Shell';
        takeoverShell.textContent = `${shellKind} · ${m.workspace || ''}`;
        takeoverCmd.textContent = cmd;
      }
      renderTabBody();
    }

    async function refresh({ force = false, changed = true } = {}) {
      if (!workerName || document.hidden || (inFlight && !force)) return;
      const m = currentMember();
      const wantDiff = activeTab === 'diff';
      if (!force && !changed) {
        if (wantDiff && detail?.diff) return;
        if (m && effectiveStatus(m) !== 'working' && detail) return;
      }
      const token = ++gen;
      inFlight = true;
      try {
        const res = await request(query('/api/worker', scoped({
          name: workerName,
          include_diff: wantDiff ? '1' : '0',
          log_limit: wantDiff ? '0' : '120',
        })));
        if (token !== gen) return;
        const logsJustLoaded = !wantDiff && !logsLoaded;
        if (wantDiff && logsLoaded && detail) {
          res.logs = detail.logs;
          res.directMessages = detail.directMessages;
          res.nativeTranscript = detail.nativeTranscript;
        } else if (!wantDiff) {
          logsLoaded = true;
          if (detail?.diff) res.diff = detail.diff;
        }
        const hadLoadErr = !errEl.classList.contains('hidden') && errEl.textContent.includes('加载失败');
        if (logsJustLoaded || JSON.stringify(detail) !== JSON.stringify(res) || hadLoadErr) {
          detail = res;
          render();
        }
      } catch (err) {
        if (token === gen) {
          errEl.classList.remove('hidden');
          errEl.innerHTML = `<div class="bs-err-top"><span class="bs-tag bad">加载失败</span><span class="bs-err-msg">${esc(err.message)}</span></div>`;
        }
      } finally {
        if (token === gen) inFlight = false;
      }
    }

    function open(name, view = 'stream') {
      if (!name || name === 'coordinator' || !getMember(name)) return;
      if (!workerName || !el.contains(document.activeElement)) opener = document.activeElement;
      if (workerName !== name) {
        directForm.reset();
        switchForm.reset();
        openCards.clear();
        expandedBodies.clear();
        detail = null;
        logsLoaded = false;
        dirtySwitch = false;
        diffEl.innerHTML = '';
        streamEl.innerHTML = '<p class="bs-muted">正在加载执行流…</p>';
        directHist.innerHTML = '';
        takeoverWrap.classList.add('hidden');
        const m = getMember(name);
        kindSel.value = m && !m.external ? 'native' : 'steps';
      }
      workerName = name;
      syncLayout();
      setTab(view);
      render();
      closeBtn.focus({ preventScroll: true });
    }

    function close({ restoreFocus = true } = {}) {
      if (!workerName) return;
      gen++;
      inFlight = false;
      workerName = '';
      detail = null;
      logsLoaded = false;
      syncLayout();
      if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true });
    }

    async function doAction(action, payload = {}, target = workerName) {
      if (!target) return;
      const res = await request('/api/worker/action', 'POST', scoped({ name: target, action, ...payload }));
      await host.forcePoll();
      if (workerName === target) await refresh({ force: true });
      return res;
    }

    // Events
    narrowMq.addEventListener('change', syncLayout);
    bg.addEventListener('click', () => close());
    closeBtn.addEventListener('click', () => close());
    refreshBtn.addEventListener('click', () => void refresh({ force: true }));
    kindSel.addEventListener('change', renderStream);
    takeoverCopy.addEventListener('click', () => void copy(detail?.takeoverCommand || ''));

    el.querySelectorAll('[data-inspect-tab]').forEach((btn) => {
      btn.addEventListener('click', () => setTab(btn.dataset.inspectTab));
    });

    streamEl.addEventListener('toggle', (ev) => {
      const det = ev.target;
      if (det?.matches?.('[data-card-key]')) {
        const k = det.dataset.cardKey;
        if (det.open) openCards.add(k); else openCards.delete(k);
      }
    }, true);

    streamEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-body-toggle]');
      if (!btn) return;
      const k = btn.dataset.bodyToggle;
      if (expandedBodies.has(k)) expandedBodies.delete(k); else expandedBodies.add(k);
      renderStream();
    });

    diffEl.addEventListener('click', (ev) => {
      const btn = ev.target.closest('[data-diff-file]');
      if (!btn) return;
      const target = btn.dataset.diffFile;
      const anchors = [...diffEl.querySelectorAll('[data-diff-anchor]')];
      const match = anchors.find((a) => a.dataset.diffAnchor === target) ||
        anchors.find((a) => a.dataset.diffAnchor.endsWith(`/${target}`) || target.endsWith(`/${a.dataset.diffAnchor}`));
      if (!match) return toast(`未找到 ${target} 的文本 Diff 片段`);
      match.scrollIntoView({ block: 'start', behavior: reduceMq.matches ? 'auto' : 'smooth' });
      match.classList.add('bs-diff-flash');
      setTimeout(() => match.classList.remove('bs-diff-flash'), 900);
    });

    slotSel?.addEventListener('change', () => { dirtySwitch = true; updateChoices(); });
    engSel.addEventListener('change', () => { dirtySwitch = true; updateChoices(); });
    varSel.addEventListener('change', () => { dirtySwitch = true; renderSwitchPreview(); });
    capSel?.addEventListener('change', () => { dirtySwitch = true; });

    directTxt.addEventListener('keydown', (ev) => {
      if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
        ev.preventDefault();
        directForm.requestSubmit();
      }
    });

    directForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const target = workerName;
      const text = directTxt.value.trim();
      if (!text || !target || isSpectatorMember(currentMember())) return;
      const btn = directForm.querySelector('[type="submit"]');
      if (btn.disabled) return;
      btn.disabled = true;
      try {
        const res = await request('/api/direct', 'POST', scoped({ name: target, text }));
        if (!res.queued) throw new Error(`私聊暂不可用：${res.reason || 'Worker 未激活'}`);
        if (workerName === target && directTxt.value.trim() === text) directTxt.value = '';
        toast(`已发送私聊追问给 @${target}`);
        void host.forcePoll?.();
        if (workerName === target) await refresh({ force: true });
      } catch (err) {
        toast(err.message);
      } finally {
        btn.disabled = isSpectatorMember(currentMember());
      }
    });

    switchForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const target = workerName;
      const m = currentMember();
      const div = divisionFor(m);
      const locked = isDeptLocked(div);
      if (!target || switching || switchBtn?.disabled || isSpectatorMember(m)) return;
      if (!locked && !varSel.value) return;
      switching = true;
      if (switchBtn) switchBtn.disabled = true;
      try {
        const payload = locked
          ? {
              ...(slotSel?.value ? { role_slot: slotSel.value } : {}),
              resetSession: resetChk.checked,
              ...(capSel?.value ? { capability: capSel.value } : {}),
            }
          : {
              engine: engSel.value,
              variant: varSel.value,
              resetSession: resetChk.checked,
              ...(capSel?.value ? { capability: capSel.value } : {}),
            };
        await doAction('switch', payload, target);
        if (workerName === target) {
          dirtySwitch = false;
          resetChk.checked = false;
        }
        toast(`已切换 @${target} 的模型与配置`);
      } catch (err) {
        toast(err.message);
      } finally {
        switching = false;
        updateChoices();
      }
    });

    confirmDispatchBtn?.addEventListener('click', async () => {
      const target = workerName;
      const m = currentMember();
      if (confirmDispatchBtn.disabled || !target || isSpectatorMember(m)) return;
      confirmDispatchBtn.disabled = true;
      try {
        const snap = getSnap();
        const taskId = m?.currentTaskId || '';
        const taskRec = taskId ? snap?.tasks?.[taskId] : null;
        const leaseVersion = taskRec?.leaseVersion ?? m?.leaseVersion;
        const requestId = `ins-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        const payload = { requestId };
        if (taskId) payload.taskId = taskId;
        if (Number.isInteger(leaseVersion)) payload.leaseVersion = leaseVersion;
        await doAction('confirm_dispatch', payload, target);
        toast(`已确认派发 @${target}`);
      } catch (err) {
        toast(err.message);
      } finally {
        confirmDispatchBtn.disabled = isSpectatorMember(currentMember());
      }
    });

    acceptBtn?.addEventListener('click', async () => {
      const target = workerName;
      const m = currentMember();
      if (acceptBtn.disabled || !target || isSpectatorMember(m) || m?.upstreamStale) return;
      acceptBtn.disabled = true;
      try {
        const snap = getSnap();
        const payload = { task_state: 'done' };
        if (snap?.tasks && m?.currentTaskId) payload.taskId = m.currentTaskId;
        await doAction('task', payload, target);
        toast(`已验收完成 @${target}`);
      } catch (err) {
        toast(err.message);
      } finally {
        const cur = currentMember();
        acceptBtn.disabled = isSpectatorMember(cur) || Boolean(cur?.upstreamStale);
      }
    });

    retryBtn.addEventListener('click', async () => {
      const target = workerName;
      if (retryBtn.disabled || !target || isSpectatorMember(currentMember())) return;
      retryBtn.disabled = true;
      try {
        await doAction('retry', {}, target);
        toast(`已重新触发 @${target}`);
      } catch (err) {
        toast(err.message);
      } finally {
        retryBtn.disabled = isSpectatorMember(currentMember());
      }
    });

    nativeBtn.addEventListener('click', () => {
      const m = currentMember();
      const cid = m?.conversation_id || m?.conversationId;
      if (cid) host.openConversation(cid);
    });

    killBtn.addEventListener('click', async () => {
      const target = workerName;
      if (!target || killBtn.disabled || isSpectatorMember(currentMember())) return;
      const ok = await ask(`终止 @${target}？`, '将停止该 Worker 进程并清理其临时 Worktree（已提交的 Board 消息会保留）。', '确认终止');
      if (!ok || target !== workerName || killBtn.disabled || isSpectatorMember(currentMember())) return;
      killBtn.disabled = true;
      try {
        await doAction('kill', {}, target);
        toast(`已终止 @${target}`);
      } catch (err) {
        toast(err.message);
      } finally {
        killBtn.disabled = isSpectatorMember(currentMember());
      }
    });

    el.addEventListener('keydown', (ev) => {
      if (ev.key === 'Escape' && !$('confirm')?.open) {
        ev.preventDefault();
        close();
        return;
      }
      if (ev.key !== 'Tab' || !narrowMq.matches) return;
      const focusables = [...el.querySelectorAll('button, select, textarea, input, summary')].filter(
        (x) => !x.disabled && x.tabIndex >= 0 && x.getClientRects().length
      );
      if (!focusables.length) return;
      const edge = ev.shiftKey ? focusables[0] : focusables[focusables.length - 1];
      if (document.activeElement === edge) {
        ev.preventDefault();
        (ev.shiftKey ? focusables[focusables.length - 1] : focusables[0]).focus();
      }
    });

    const api = {
      open,
      close,
      refresh,
      render,
      updateChoices,
      get activeWorker() { return workerName; },
    };
    Object.assign(window.BetterSwarmInspector, api);
    return api;
  }

  window.BetterSwarmInspector = {
    createInspector,
    open() {},
    close() {},
    refresh() {},
    render() {},
    updateChoices() {},
  };
})();
