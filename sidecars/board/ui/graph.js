(() => {
  'use strict';

  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ENGINE_LABELS = {
    antigravity: 'AGY',
    claude: 'Claude',
    codex: 'Codex',
    dsh: 'DSH',
    opencode: 'OpenCode',
    pi: 'Pi',
  };

  function engineLabel(engine) {
    return ENGINE_LABELS[engine] || engine || 'worker';
  }

  function svgEl(tag, attrs = {}, text) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, String(v));
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function createGraphController({ svgElNode, captionEl, onOpenWorker, onPair }) {
    let snap = null;
    let visible = false;
    let hideInactive = false;
    let expandAll = false;
    let speed = 1;
    let live = true;
    let replayIndex = 0; // 0..messages.length
    let playing = false;
    let playTimer = null;

    function allPosts() {
      return snap?.messages || [];
    }

    function stop() {
      playing = false;
      if (playTimer) {
        clearTimeout(playTimer);
        playTimer = null;
      }
    }

    function computeState() {
      const members = Object.values(snap?.swarm?.members || {});
      const posts = allPosts();
      const total = posts.length;
      if (live) replayIndex = total;
      replayIndex = Math.max(0, Math.min(replayIndex, total));
      const slice = posts.slice(0, replayIndex);
      const currentPost = replayIndex > 0 ? slice[slice.length - 1] : null;
      const activeNames = new Set(['coordinator']);
      const edges = new Map();
      const broadcasts = new Map();

      for (const m of slice) {
        activeNames.add(m.sender);
        const isAll = /@all\b/i.test(m.text || '');
        if (isAll) broadcasts.set(m.sender, (broadcasts.get(m.sender) || 0) + 1);
        for (const to of m.recipients || []) {
          activeNames.add(to);
          if (isAll && !expandAll) continue;
          const k = `${m.sender}>${to}`;
          const e = edges.get(k) || { from: m.sender, to, direct: 0, viaAll: 0 };
          if (isAll) e.viaAll++;
          else e.direct++;
          edges.set(k, e);
        }
      }

      const visibleMembers = members.filter(m => {
        if (!hideInactive) return true;
        if (currentPost && (m.name === currentPost.sender || (currentPost.recipients || []).includes(m.name))) return true;
        return m.status !== 'killed' && activeNames.has(m.name);
      });

      return { members: visibleMembers, posts, slice, total, currentPost, activeNames, edges: [...edges.values()], broadcasts };
    }

    function makeClickable(element, action) {
      element.addEventListener('click', action);
      element.addEventListener('keydown', event => {
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); action(); }
      });
    }

    function renderMentions(ctx) {
      const width = Math.max(320, svgElNode.clientWidth || 640);
      const coord = ctx.members.find(m => m.name === 'coordinator');
      const workers = ctx.members.filter(m => m.name !== 'coordinator');
      const nodes = [...(coord ? [coord] : []), ...workers];
      const pos = new Map();
      const nodeW = 132;
      const nodeH = 30;
      let height = 240;

      if (nodes.length <= 1) {
        if (nodes[0]) pos.set(nodes[0].name, { x: width / 2, y: 70, w: nodeW, h: nodeH });
        height = 140;
      } else {
        const rx = Math.max(85, Math.min(240, width / 2 - nodeW / 2 - 20));
        const ry = Math.max(75, Math.min(180, nodes.length * 18));
        const cx = width / 2;
        const cy = ry + 36;
        height = cy + ry + 38;
        if (coord) pos.set(coord.name, { x: cx, y: 36, w: nodeW, h: nodeH });
        workers.forEach((w, i) => {
          const angle = -Math.PI / 2 + (2 * Math.PI * i) / Math.max(1, workers.length);
          pos.set(w.name, {
            x: cx + rx * Math.cos(angle),
            y: cy + ry * Math.sin(angle) + (coord ? 14 : 0),
            w: nodeW,
            h: nodeH,
          });
        });
      }

      svgElNode.setAttribute('viewBox', `0 0 ${width} ${height}`);
      svgElNode.style.height = `${height}px`;
      svgElNode.replaceChildren();

      const defs = svgEl('defs');
      const marker = svgEl('marker', {
        id: 'bswarm-arrow', viewBox: '0 0 8 8', refX: 7, refY: 4,
        markerWidth: 7, markerHeight: 7, markerUnits: 'userSpaceOnUse', orient: 'auto',
      });
      marker.append(svgEl('path', { d: 'M 0 0 L 8 4 L 0 8 z', class: 'arrowhead' }));
      defs.append(marker);
      svgElNode.append(defs);

      for (const e of ctx.edges) {
        const a = pos.get(e.from);
        const b = pos.get(e.to);
        if (!a || !b) continue;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.hypot(dx, dy) || 1;
        const nx = -dy / dist;
        const ny = dx / dist;
        const mx = (a.x + b.x) / 2 + nx * 24;
        const my = (a.y + b.y) / 2 + ny * 24;
        const isCurrent = ctx.currentPost && ctx.currentPost.sender === e.from && (ctx.currentPost.recipients || []).includes(e.to);
        const total = e.direct + e.viaAll;
        const pathNode = svgEl('path', {
          d: `M${a.x},${a.y} Q${mx},${my} ${b.x},${b.y}`,
          class: ['edge', e.direct === 0 ? 'via-all' : '', isCurrent ? 'cur' : ''].filter(Boolean).join(' '),
          'stroke-width': Math.min(4.5, 1 + Math.log2(Math.max(1, total))),
          'marker-end': 'url(#bswarm-arrow)',
          tabindex: 0, role: 'button', 'aria-label': `${e.from} to ${e.to}, ${total} handoffs`,
        });
        const last = ctx.slice.findLast(post => post.sender === e.from && post.recipients?.includes(e.to));
        makeClickable(pathNode, () => onPair(e.from, e.to, last?.seq));
        svgElNode.append(pathNode);
        const lx = (a.x + 2 * mx + b.x) / 4;
        const ly = (a.y + 2 * my + b.y) / 4;
        svgElNode.append(svgEl('text', { x: lx, y: ly, class: 'count', 'text-anchor': 'middle' }, String(total)));
      }

      for (const m of nodes) {
        const p = pos.get(m.name);
        if (!p) continue;
        const isHot = ctx.currentPost && (m.name === ctx.currentPost.sender || (ctx.currentPost.recipients || []).includes(m.name));
        const g = svgEl('g', {
          class: ['node', isHot ? 'hot' : '', m.status === 'killed' ? 'killed' : '', !ctx.activeNames.has(m.name) ? 'inactive' : ''].filter(Boolean).join(' '),
          transform: `translate(${p.x - p.w / 2}, ${p.y - p.h / 2})`,
        });
        g.append(svgEl('rect', { width: p.w, height: p.h, rx: 15, class: 'node-box' }));
        g.append(svgEl('circle', {
          cx: 14, cy: p.h / 2, r: 3.5,
          fill: m.status === 'working' ? 'var(--sw-success)' : m.status === 'error' ? 'var(--sw-error)' : 'var(--sw-fg-faint)',
        }));
        const label = `${m.name} (${engineLabel(m.engine)})`;
        const short = label.length > 17 ? `${label.slice(0, 16)}…` : label;
        g.append(svgEl('text', { x: 24, y: p.h / 2 + 4, class: 'node-label' }, short));
        if (m.name !== 'coordinator') {
          g.setAttribute('tabindex', '0');
          g.setAttribute('role', 'button');
          g.setAttribute('aria-label', `Inspect ${m.name}`);
          makeClickable(g, () => onOpenWorker(m.name));
        }
        svgElNode.append(g);
      }
    }

    function renderCaption(ctx) {
      captionEl.hidden = !ctx.currentPost || live;
      if (captionEl.hidden) return;
      const post = ctx.currentPost;
      captionEl.textContent = `#${post.seq} · ${post.sender} — ${post.text}`;
    }

    function render() {
      if (!visible || !snap?.swarm) return;
      const ctx = computeState();
      renderMentions(ctx);
      renderCaption(ctx);

      const slider = document.getElementById('replay-slider');
      const label = document.getElementById('replay-label');
      const playBtn = document.getElementById('replay-play');
      const liveBtn = document.getElementById('replay-live');
      if (slider) {
        slider.max = String(ctx.total);
        slider.value = String(replayIndex);
      }
      if (label) {
        label.textContent = live
          ? `Live · ${ctx.total} posts`
          : `Replay ${replayIndex} / ${ctx.total}${ctx.currentPost ? ` (#${ctx.currentPost.seq} ${ctx.currentPost.sender})` : ''}`;
      }
      if (playBtn) {
        playBtn.setAttribute('aria-label', playing ? 'Pause replay' : 'Play replay');
        playBtn.innerHTML = playing
          ? '<svg class="icon" width="14" height="14" viewBox="0 0 16 16"><rect class="fill" x="4" y="3.5" width="2.75" height="9" rx=".75"/><rect class="fill" x="9.25" y="3.5" width="2.75" height="9" rx=".75"/></svg>'
          : '<svg class="icon" width="14" height="14" viewBox="0 0 16 16"><path class="fill" d="M5 3.6v8.8a.5.5 0 0 0 .76.43l7-4.4a.5.5 0 0 0 0-.86l-7-4.4A.5.5 0 0 0 5 3.6z"/></svg>';
      }
      if (liveBtn) {
        liveBtn.setAttribute('aria-pressed', String(live));
      }
    }

    function tick() {
      if (!playing) return;
      const total = allPosts().length;
      if (replayIndex >= total) {
        stop();
        live = true;
        render();
        return;
      }
      replayIndex++;
      render();
      playTimer = setTimeout(tick, Math.max(120, Math.round(900 / speed)));
    }

    function bindControls() {
      document.getElementById('g-hide-inactive')?.addEventListener('change', e => {
        hideInactive = e.target.checked;
        render();
      });
      document.getElementById('g-all')?.addEventListener('change', e => {
        expandAll = e.target.checked;
        render();
      });
      document.getElementById('replay-speed')?.addEventListener('change', e => {
        speed = Number(e.target.value) || 1;
      });
      document.getElementById('replay-slider')?.addEventListener('input', e => {
        stop();
        live = false;
        replayIndex = Number(e.target.value) || 0;
        render();
      });
      document.getElementById('replay-start')?.addEventListener('click', () => {
        stop();
        live = false;
        replayIndex = 0;
        render();
      });
      document.getElementById('replay-back')?.addEventListener('click', () => {
        stop();
        live = false;
        replayIndex = Math.max(0, replayIndex - 1);
        render();
      });
      document.getElementById('replay-fwd')?.addEventListener('click', () => {
        stop();
        live = false;
        replayIndex = Math.min(allPosts().length, replayIndex + 1);
        render();
      });
      document.getElementById('replay-live')?.addEventListener('click', () => {
        stop();
        live = true;
        replayIndex = allPosts().length;
        render();
      });
      document.getElementById('replay-play')?.addEventListener('click', () => {
        if (playing) {
          stop();
          render();
          return;
        }
        const total = allPosts().length;
        if (!total) return;
        if (live || replayIndex >= total) replayIndex = 0;
        live = false;
        playing = true;
        render();
        playTimer = setTimeout(tick, Math.max(120, Math.round(900 / speed)));
      });
    }

    bindControls();
    let graphWidth = 0;
    new ResizeObserver(([entry]) => {
      if (entry.contentRect.width === graphWidth) return;
      graphWidth = entry.contentRect.width;
      render();
    }).observe(svgElNode);

    return {
      update(nextSnap) {
        snap = nextSnap;
        render();
      },
      setVisible(next) { visible = next; if (!next) stop(); },
      pause: stop,
      reset() { stop(); live = true; replayIndex = 0; snap = null; },
    };
  }

  window.BetterSwarmGraph = { createGraphController, engineLabel };
})();
