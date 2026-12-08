(() => {
  'use strict';

  function createInspector({ $, esc, sprite, engineLabel, status, request, query, scoped, toast, submit, ask, copy, bindTabs, fillEngines, fillVariants, getMember, getSwarm, onChange }) {
    const panel = $('inspector');
    const backdrop = $('inspector-backdrop');
    const narrow = matchMedia('(max-width: 899px)');
    const engine = $('switch-engine');
    const variant = $('switch-variant');
    const streamKind = $('stream-kind');
    let name = '';
    let tab = 'stream';
    let detail = null;
    let opener;
    let generation = 0;
    let pending = false;
    let selectionDirty = false;

    function layout() {
      const modal = Boolean(name) && narrow.matches;
      $('workspace').classList.toggle('inspecting', Boolean(name));
      backdrop.hidden = !modal;
      $('main').inert = modal;
      document.querySelector('.shell-head').inert = modal;
      document.body.classList.toggle('drawer-open', modal);
      panel.setAttribute('role', modal ? 'dialog' : 'complementary');
      if (modal) panel.setAttribute('aria-modal', 'true');
      else panel.removeAttribute('aria-modal');
      if (modal && !panel.contains(document.activeElement)) $('inspector-close').focus();
    }

    function renderDiff(diff) {
      if (!diff || diff.error) return `<p class="muted">${esc(diff?.error || 'Diff unavailable.')}</p>`;
      const files = diff.changedFiles || [];
      const note = diff.truncated ? '<p class="muted">Diff truncated. Open the worktree to see all changes.</p>' : '';
      if (!files.length && !diff.diff) return '<p class="muted">Working tree clean.</p>';
      return `<p class="eyebrow">${files.length} changed ${files.length === 1 ? 'file' : 'files'}</p><ul class="changed-files">${files.map(file => `<li>${esc(file)}</li>`).join('')}</ul>${note}
        <div class="diff-view">${(diff.diff || '').split('\n').map(line => {
          const kind = line.startsWith('+++') || line.startsWith('---') || line.startsWith('diff ') ? 'file'
            : line.startsWith('+') ? 'add' : line.startsWith('-') ? 'del' : line.startsWith('@@') ? 'hunk' : '';
          return `<div class="diff-line ${kind}">${esc(line)}</div>`;
        }).join('')}</div>`;
    }

    function renderStream() {
      const el = $('stream-content');
      if (!detail) return;
      if (streamKind.value === 'jsonl') {
        el.innerHTML = `<pre class="code-block">${esc((detail.logs || []).map(log => JSON.stringify(log)).join('\n') || 'No worker logs yet.')}</pre>`;
      } else if (streamKind.value === 'native') {
        const rows = detail.nativeTranscript || [];
        el.innerHTML = rows.length ? `<ol class="steps">${rows.map(row => {
          const content = row.content ?? row.text ?? row.message ?? row;
          return `<li><strong>${esc(row.role || row.type || 'Transcript entry')}</strong><pre>${esc(typeof content === 'string' ? content : JSON.stringify(content, null, 2))}</pre></li>`;
        }).join('')}</ol>` : '<p class="muted">No native transcript found for this worker.</p>';
      } else {
        const steps = (detail.summary?.steps || []).slice(-60);
        el.innerHTML = steps.length ? `<ol class="steps">${steps.map(step => {
          const info = step.item || step;
          const title = info.type || step.type || 'Step';
          const body = info.command || info.file || info.text || info.name || JSON.stringify(info).slice(0, 500);
          return `<li${info.is_error || info.status === 'failed' || info.exit_code > 0 ? ' class="error"' : ''}><strong>${esc(title)}${info.status ? ` · ${esc(info.status)}` : ''}</strong><pre>${esc(body)}</pre></li>`;
        }).join('')}</ol>` : '<p class="muted">No tool steps recorded yet.</p>';
      }
    }

    function updateChoices() {
      const member = getMember(name) || detail?.member;
      if (!member) return;
      const selected = selectionDirty ? engine.value : member.engine;
      const currentVariant = selectionDirty ? variant.value : member.variant;
      fillEngines(engine, selected, true);
      fillVariants(variant, engine.value, currentVariant);
      $('switch-form').querySelector('[type="submit"]').disabled = !variant.value;
    }

    function render() {
      const member = getMember(name) || detail?.member;
      if (!member) return;
      $('inspector-title').textContent = member.name;
      const html = `<span class="sprite-tile">${sprite(member)}</span><div><div class="cluster">${status(member.status)} <span class="tag mono">${esc(member.variant || engineLabel(member.engine))}</span></div><small class="muted">${esc(member.branch || member.mode || 'Workspace')} · ${member.turnCount || 0} turns</small></div>`;
      if ($('inspector-member').innerHTML !== html) $('inspector-member').innerHTML = html;
      const error = $('inspector-error');
      error.hidden = !member.error;
      error.textContent = member.error || '';
      updateChoices();
      const inactive = member.status === 'killed' || getSwarm()?.closed;
      $('worker-controls').hidden = inactive && !(member.conversationId && window.sidecar?.ui?.toggleConversation);
      $('direct-form').hidden = member.engine === 'antigravity' || inactive;
      $('switch-form').hidden = inactive;
      $('worker-retry').hidden = inactive;
      $('worker-kill').hidden = inactive;
      $('worker-native').hidden = !(member.conversationId && window.sidecar?.ui?.toggleConversation);
      if (!detail) return;
      const command = detail.takeoverCommand;
      $('takeover').hidden = !command;
      $('takeover-shell').textContent = `${command?.startsWith('Set-Location ') ? 'PowerShell' : 'POSIX shell'} · ${member.workspace || ''}`;
      $('takeover-command').textContent = command || '';
      if (tab === 'stream') renderStream();
      if (tab === 'diff') $('diff-content').innerHTML = renderDiff(detail.diff);
      if (tab === 'controls') $('direct-history').innerHTML = (detail.directMessages || []).map(item => `<article class="direct-entry"><strong>You → ${esc(name)}</strong><p>${esc(item.request)}</p><strong>${esc(name)} → You</strong><p>${esc(item.reply || item.error || '')}</p></article>`).join('');
    }

    async function refresh({ force = false } = {}) {
      if (!name || document.hidden || (pending && !force)) return;
      const token = ++generation;
      pending = true;
      try {
        const data = await request(query('/api/worker', scoped({ name, include_diff: tab === 'diff' ? '1' : '0', log_limit: tab === 'diff' ? '0' : '100' })));
        if (token !== generation) return;
        if (JSON.stringify(detail) !== JSON.stringify(data)) { detail = data; render(); }
      } catch (error) {
        if (token === generation) {
          const element = $('inspector-error');
          element.textContent = error.message;
          element.hidden = false;
        }
      } finally {
        if (token === generation) pending = false;
      }
    }

    function selectTab(next) {
      tab = next;
      setTab(next);
      if (next === 'diff') $('diff-content').innerHTML = '<p class="muted">Loading changes…</p>';
      detail = null;
      if (name) void refresh({ force: true });
    }

    function open(worker, view = 'stream') {
      if (!worker || worker === 'coordinator' || !getMember(worker)) return;
      if (!name || !panel.contains(document.activeElement)) opener = document.activeElement;
      if (name !== worker) {
        $('direct-form').reset();
        $('switch-form').reset();
        $('diff-content').replaceChildren();
        $('stream-content').textContent = 'Loading stream…';
        $('direct-history').replaceChildren();
        $('takeover').hidden = true;
        selectionDirty = false;
        streamKind.value = getMember(worker).engine === 'antigravity' ? 'native' : 'steps';
      }
      name = worker;
      panel.hidden = false;
      layout();
      selectTab(view);
      render();
      $('inspector-close').focus({ preventScroll: true });
    }

    function close({ restoreFocus = true } = {}) {
      if (!name) return;
      generation++;
      pending = false;
      name = '';
      detail = null;
      panel.hidden = true;
      layout();
      if (restoreFocus && opener?.isConnected) opener.focus({ preventScroll: true });
    }

    const setTab = bindTabs('[data-inspect]', 'inspect', 'inspect-', selectTab);
    narrow.addEventListener('change', layout);
    backdrop.tabIndex = -1;
    backdrop.addEventListener('click', () => close());
    $('inspector-close').addEventListener('click', () => close());
    $('worker-refresh').addEventListener('click', () => void refresh({ force: true }));
    streamKind.addEventListener('change', renderStream);
    $('takeover-copy').addEventListener('click', () => void copy(detail?.takeoverCommand));
    engine.addEventListener('change', () => { selectionDirty = true; updateChoices(); });
    variant.addEventListener('change', () => { selectionDirty = true; });
    panel.addEventListener('keydown', event => {
      if (event.key === 'Escape' && !$('confirm').open) { event.preventDefault(); close(); }
      if (event.key !== 'Tab' || !narrow.matches) return;
      const controls = [...panel.querySelectorAll('button, select, textarea, input')].filter(el => !el.disabled && el.tabIndex >= 0 && el.getClientRects().length);
      if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1)?.focus(); }
      else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0]?.focus(); }
    });

    async function workerAction(action, worker = name, payload = {}) {
      if (!worker) return;
      const result = await request('/api/worker/action', 'POST', scoped({ name: worker, action, ...payload }));
      await onChange();
      await refresh({ force: true });
      return result;
    }

    $('direct-form').addEventListener('submit', event => submit(event, async () => {
      const text = $('direct-text').value.trim();
      if (!text) return;
      const result = await request('/api/direct', 'POST', scoped({ name, text }));
      if (!result.queued) throw new Error(`Direct message unavailable: ${result.reason || 'worker inactive'}`);
      $('direct-text').value = '';
      toast('Direct message queued.');
      await refresh({ force: true });
    }));
    $('switch-form').addEventListener('submit', event => submit(event, async () => {
      if (!variant.value) return;
      selectionDirty = false;
      await workerAction('switch', name, { engine: engine.value, variant: variant.value, resetSession: $('reset-session').checked });
      $('reset-session').checked = false;
      toast('Worker variant updated.');
    }));
    $('worker-retry').addEventListener('click', async event => {
      const button = event.currentTarget;
      button.disabled = true;
      try { await workerAction('retry'); toast('Retry requested.'); }
      catch (error) { toast(error.message); }
      finally { button.disabled = false; }
    });
    $('worker-native').addEventListener('click', () => {
      const member = getMember(name);
      if (member?.conversationId) window.sidecar?.ui?.toggleConversation(member.conversationId);
    });
    $('worker-kill').addEventListener('click', async () => {
      const worker = name;
      if (!await ask(`Kill ${worker}?`, 'This stops the worker and removes its managed worktree. Save any changes you need before continuing.', 'Kill worker')) return;
      if (worker !== name) return;
      try { await workerAction('kill', worker); toast(`Stopped ${worker}.`); }
      catch (error) { toast(error.message); }
    });

    return { open, close, refresh, render, updateChoices };
  }
  window.BetterSwarmInspector = { createInspector };
})();
