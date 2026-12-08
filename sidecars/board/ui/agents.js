(() => {
  'use strict';

  function createAgents({ $, esc, sprite, engineLabel, request, toast, submit, ask, getProviders }) {
    const familyOrder = ['codex', 'claude', 'antigravity', 'dsh', 'opencode', 'pi'];
    const families = $('agent-families');
    const detail = $('agent-detail');
    const editor = $('agent-editor');
    let providers = [];
    let selected = '';

    function render() {
      const order = id => familyOrder.includes(id) ? familyOrder.indexOf(id) : familyOrder.length;
      const sorted = [...providers].sort((a, b) => order(a.id) - order(b.id));
      families.innerHTML = sorted.map(engine => `<button type="button" class="surface family" data-family="${esc(engine.id)}" aria-pressed="${selected === engine.id}" aria-controls="agent-detail">
        <span class="sprite-tile">${sprite({ visual: engine.visual })}</span>
        <span><strong>${esc(engineLabel(engine.id))}</strong><small>${engine.variants.length} ${engine.variants.length === 1 ? 'variant' : 'variants'}</small></span>
        <span class="tag ${engine.available && engine.enabled ? 'positive' : ''}">${!engine.enabled ? 'Disabled' : engine.native ? 'Native' : engine.available ? 'On PATH' : 'Missing CLI'}</span>
      </button>`).join('') + '<button type="button" class="surface family family-add" data-custom><b aria-hidden="true">+</b> Add Custom CLI</button>';

      const engine = providers.find(item => item.id === selected);
      detail.hidden = !engine;
      if (!engine) return;
      detail.innerHTML = `<div class="section-heading"><div><h2>${esc(engineLabel(engine.id))} variants</h2><p class="muted mono">${esc(engine.bin || 'Antigravity host')}</p></div><button class="primary" type="button" data-variant="new">+ New Variant</button></div>
        <div class="variants">${engine.variants.map(variant => `<article class="variant surface${variant.enabled ? '' : ' disabled'}">
          <div class="variant-title"><span class="sprite-tile">${sprite({ visual: { ...engine.visual, accent: variant.accent } })}</span><div><h3>${esc(variant.id)}</h3><span class="muted">${esc(variant.label || '')}</span></div><span class="tag">${esc(variant.source)}</span></div>
          <dl class="variant-config">
            <dt>Model</dt><dd>${esc(variant.model || 'Engine default')}</dd>
            ${variant.profile ? `<dt>Profile</dt><dd>${esc(variant.profile)}</dd>` : ''}
            ${variant.reasoningEffort ? `<dt>Reasoning</dt><dd>${esc(variant.reasoningEffort)}</dd>` : ''}
            <dt>Extra args</dt><dd>${variant.extraArgs.length ? esc(JSON.stringify(variant.extraArgs)) : 'None'}</dd>
          </dl>
          <div class="variant-actions"><label class="checkbox"><input type="checkbox" role="switch" data-enable="${esc(variant.id)}" aria-label="Enable ${esc(variant.id)}" ${variant.enabled ? 'checked' : ''}> Enabled</label><div class="cluster">
            <button type="button" data-variant="edit" data-id="${esc(variant.id)}">Edit</button><button type="button" data-variant="duplicate" data-id="${esc(variant.id)}">Duplicate</button>
            ${variant.source === 'custom' ? `<button type="button" class="danger" data-variant="delete" data-id="${esc(variant.id)}">Delete</button>` : ''}
          </div></div>
        </article>`).join('')}</div>`;
    }

    function closeEditor() {
      editor.hidden = true;
      editor.replaceChildren();
    }

    function openEditor(html) {
      editor.innerHTML = html;
      editor.hidden = false;
      editor.querySelector('input:not([readonly])')?.focus();
      editor.scrollIntoView({ block: 'nearest' });
    }

    function openVariant(engine, action, variant = {}) {
      const editing = action === 'edit';
      const title = editing ? 'Edit Variant' : action === 'duplicate' ? 'Duplicate Variant' : 'New Variant';
      openEditor(`<form id="variant-form" class="surface editor agent-form">
        <h2>${title}</h2>
        <div class="form-grid">
          <label>Variant ID<input name="id" required maxlength="64" pattern="[a-z0-9][a-z0-9_.\\-]*" value="${editing ? esc(variant.id) : action === 'duplicate' ? esc(variant.id + '-copy') : ''}" placeholder="${esc(engine.id)}-example" ${editing ? 'readonly' : ''}></label>
          <label>Label<input name="label" maxlength="160" value="${esc(variant.label || '')}"></label>
          <label>Model<input name="model" maxlength="160" placeholder="Use engine default" value="${esc(variant.model || '')}"></label>
          ${engine.id === 'codex' ? `<label>Profile<input name="profile" maxlength="160" value="${esc(variant.profile || '')}"></label><label>Reasoning effort<select name="reasoningEffort"><option value="">Engine default</option>${['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'].map(level => `<option ${variant.reasoningEffort === level ? 'selected' : ''}>${level}</option>`).join('')}</select></label>` : ''}
          <label>Accent<input type="color" name="accent" value="${/^#[0-9a-f]{6}$/i.test(variant.accent || '') ? variant.accent : '#9bb9ed'}"></label>
        </div>
        <label>Extra arguments (JSON array)<textarea name="extraArgs" rows="2" spellcheck="false">${esc(JSON.stringify(variant.extraArgs || []))}</textarea></label>
        <label class="checkbox"><input name="enabled" type="checkbox" ${variant.enabled !== false ? 'checked' : ''}> Enabled for dispatch</label>
        <div class="form-foot"><button type="button" data-cancel>Cancel</button><button type="submit" class="primary">Save Variant</button></div>
      </form>`);
      $('variant-form').addEventListener('submit', event => submit(event, async () => {
        const data = new FormData(event.target);
        const spec = {
          id: data.get('id').trim(), label: data.get('label').trim(), model: data.get('model').trim() || null,
          extraArgs: parseArgs(data.get('extraArgs')), accent: data.get('accent'), enabled: data.has('enabled'),
        };
        if (engine.id === 'codex') {
          spec.profile = data.get('profile').trim() || null;
          spec.reasoningEffort = data.get('reasoningEffort') || null;
        }
        await request('/api/providers/variant', 'POST', { engine: engine.id, variant: spec });
        closeEditor();
        await getProviders();
        toast(`Saved ${spec.id}`);
      }));
    }

    function parseArgs(value) {
      try {
        const parsed = JSON.parse(value?.trim() || '[]');
        if (Array.isArray(parsed) && parsed.every(value => typeof value === 'string')) return parsed;
      } catch { /* Use the same validation message for malformed JSON. */ }
      throw new Error('Arguments must be a JSON array of strings.');
    }

    function openCustom() {
      openEditor(`<form id="custom-form" class="surface editor agent-form">
        <h2>Add Custom CLI</h2>
        <div class="form-grid">
          <label>Engine ID<input name="id" required maxlength="64" pattern="[a-z0-9][a-z0-9_.\\-]*" placeholder="my-cli"></label>
          <label>Executable<input name="bin" required placeholder="CLI name or absolute path"></label>
          <label>Prompt input<select name="promptMode"><option value="stdin">Standard input</option><option value="arg">Argument</option></select></label>
          <label>Output format<select name="outputFormat"><option value="text">Plain text</option><option value="ndjson">JSON lines</option></select></label>
          <label>Bee color<input name="color" type="color" value="#b2cf86"></label>
        </div>
        <label>Arguments (JSON array)<textarea name="args" rows="2" spellcheck="false">[]</textarea></label>
        <p class="muted">Use <code>{{prompt}}</code> in the argument list for argument input.</p>
        <div class="form-foot"><button type="button" data-cancel>Cancel</button><button type="submit" class="primary">Save CLI</button></div>
      </form>`);
      $('custom-form').addEventListener('submit', event => submit(event, async () => {
        const data = new FormData(event.target);
        const provider = { id: data.get('id').trim(), bin: data.get('bin').trim(), promptMode: data.get('promptMode'), outputFormat: data.get('outputFormat'), args: parseArgs(data.get('args')), visual: { creature: 'bee', color: data.get('color') } };
        await request('/api/providers/custom', 'POST', { provider });
        selected = provider.id;
        closeEditor();
        await getProviders();
        toast(`Saved ${provider.id}`);
      }));
    }

    $('refresh-agents').addEventListener('click', () => void getProviders().catch(error => toast(error.message)));
    families.addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button) return;
      if (button.hasAttribute('data-custom')) return openCustom();
      selected = selected === button.dataset.family ? '' : button.dataset.family;
      closeEditor();
      render();
      [...families.children].find(card => card.dataset.family === button.dataset.family)?.focus({ preventScroll: true });
    });
    editor.addEventListener('click', event => { if (event.target.closest('[data-cancel]')) closeEditor(); });
    detail.addEventListener('click', async event => {
      const button = event.target.closest('[data-variant]');
      if (!button) return;
      const engine = providers.find(item => item.id === selected);
      const variant = engine?.variants.find(item => item.id === button.dataset.id);
      const action = button.dataset.variant;
      if (action !== 'delete') return openVariant(engine, action, variant);
      if (!await ask('Delete variant?', `Remove the local override for ${variant.id}? Built-in and detected values reappear after removal.`, 'Delete Variant')) return;
      try {
        await request('/api/providers/variant', 'DELETE', { engine: engine.id, id: variant.id });
        closeEditor();
        await getProviders();
        toast(`Removed override for ${variant.id}`);
      } catch (error) { toast(error.message); }
    });
    detail.addEventListener('change', async event => {
      const input = event.target.closest('[data-enable]');
      if (!input) return;
      const engine = providers.find(item => item.id === selected);
      const variant = engine?.variants.find(item => item.id === input.dataset.enable);
      if (!variant) return;
      input.disabled = true;
      try {
        await request('/api/providers/variant', 'POST', { engine: engine.id, variant: { id: variant.id, enabled: input.checked } });
        await getProviders();
        toast(`${input.checked ? 'Enabled' : 'Disabled'} ${variant.id}`);
      } catch (error) { input.checked = variant.enabled; toast(error.message); }
      finally { input.disabled = false; }
    });
    return { update(values) { providers = values; render(); } };
  }

  window.BetterSwarmAgents = { createAgents };
})();
