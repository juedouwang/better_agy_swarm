const svgNamespace = 'http://www.w3.org/2000/svg';

const engineLabels = new Map([
  ['antigravity', 'AGY'], ['claude', 'Claude'], ['codex', 'Codex'],
  ['dsh', 'DSH'], ['opencode', 'OpenCode'], ['pi', 'Pi'],
]);

export function engineLabel(engine) {
  return engineLabels.get(engine) || engine || '—';
}

function svgElement(tag, attributes = {}, content) {
  const element = document.createElementNS(svgNamespace, tag);
  for (const [key, value] of Object.entries(attributes)) element.setAttribute(key, value);
  if (content !== undefined) element.textContent = content;
  return element;
}

function plotNodes(coordinator, workers, radius, center) {
  const points = new Map([[coordinator.name, { x: center, y: center }]]);
  workers.forEach((node, index) => {
    const angle = index / workers.length * 2 * Math.PI - Math.PI / 2;
    points.set(node.name, {
      x: center + Math.cos(angle) * radius,
      y: center + Math.sin(angle) * radius,
    });
  });
  return points;
}

function drawEdge(edge, start, end, count) {
  const distance = Math.hypot(end.x - start.x, end.y - start.y);
  if (!distance) return null;
  const ux = (end.x - start.x) / distance;
  const uy = (end.y - start.y) / distance;
  const bend = Math.min(48, distance * .20);
  const x1 = start.x + ux * 25;
  const y1 = start.y + uy * 25;
  const x2 = end.x - ux * 29;
  const y2 = end.y - uy * 29;
  const midX = (x1 + x2) / 2 - uy * bend;
  const midY = (y1 + y2) / 2 + ux * bend;
  const group = svgElement('g', { class: 'graph-edge' });
  group.append(
    svgElement('title', {}, edge.from + ' → ' + edge.to + ' · ' + count),
    svgElement('path', {
      d: ['M', x1, y1, 'Q', midX, midY, x2, y2].join(' '),
      'marker-end': 'url(#mention-arrow)',
      'stroke-width': Math.min(5, 1 + Math.log2(count)),
    }),
    svgElement('text', { x: (x1 + 2 * midX + x2) / 4, y: (y1 + 2 * midY + y2) / 4 - 3 }, count),
  );
  return group;
}

export function createGraph(container, openWorker) {
  const make = tag => document.createElement(tag);
  const canvas = make('div');
  canvas.className = 'graph-canvas';
  const empty = make('p');
  empty.className = 'empty';
  empty.textContent = 'Graph topology appears when a swarm is open.';
  const timeline = make('div');
  timeline.className = 'timeline';
  const buttons = make('div');
  buttons.className = 'timeline-toolbar';
  function control(text, label, run) {
    const button = make('button');
    button.type = 'button';
    button.textContent = text;
    button.setAttribute('aria-label', label);
    buttons.append(button);
    button.addEventListener('click', run);
    return button;
  }
  const start = control('|<', 'Start of timeline', () => seek(0));
  const back = control('<', 'Previous handoff', () => seek(handoffs.findLast(value => value < sequence) ?? 0));
  const play = control('Play', 'Play timeline', togglePlayback);
  const next = control('>', 'Next handoff', () => seek(handoffs.find(value => value > sequence) ?? maxSeq));
  const live = control('Live', 'Go live', () => {
    stop();
    following = true;
    sequence = maxSeq;
    render();
  });
  const slider = make('input');
  slider.type = 'range';
  slider.min = 0;
  slider.setAttribute('aria-label', 'Replay through board sequence');
  slider.addEventListener('input', () => seek(Number(slider.value)));
  const label = make('output');
  const selection = make('div');
  selection.className = 'toolbar graph-selection';
  const selectedName = make('span');
  const details = make('button');
  details.type = 'button';
  details.textContent = 'Worker details';
  details.addEventListener('click', () => openWorker(selected));
  selection.append(selectedName, details);
  timeline.append(buttons, slider, label);
  canvas.hidden = timeline.hidden = selection.hidden = true;
  container.append(canvas, empty, timeline, selection);

  let data = { nodes: [], edges: [] };
  let signature;
  let handoffs = [];
  let maxSeq = 0;
  let sequence = 0;
  let following = true;
  let selected = null;
  let active = false;
  let timer;

  function stop() {
    clearTimeout(timer);
    timer = undefined;
  }

  function seek(value) {
    stop();
    following = false;
    sequence = value;
    render();
  }

  function togglePlayback() {
    if (timer !== undefined) {
      stop();
    } else if (active && document.visibilityState === 'visible' && handoffs.length) {
      if (following || !handoffs.some(value => value > sequence)) sequence = 0;
      following = false;
      timer = setTimeout(advance, 650);
    }
    render();
  }

  function advance() {
    timer = undefined;
    const upcoming = handoffs.find(value => value > sequence);
    sequence = upcoming ?? maxSeq;
    if (upcoming !== undefined && handoffs.at(-1) > sequence) timer = setTimeout(advance, 650);
    render();
  }

  function selectWorker(name) {
    selected = selected === name ? null : name;
    render();
  }

  function render() {
    if (!active) return;
    const coordinator = data.nodes.find(node => node.name === 'coordinator');
    const workers = data.nodes.filter(node => node.name !== 'coordinator');
    const hasGraph = Boolean(coordinator);
    canvas.hidden = timeline.hidden = !hasGraph;
    empty.hidden = hasGraph;
    selection.hidden = !hasGraph || !selected;
    if (!hasGraph) return;
    selectedName.textContent = selected || '';
    details.hidden = selected === 'coordinator';
    const playing = timer !== undefined;
    slider.max = maxSeq;
    slider.value = sequence;
    slider.disabled = maxSeq === 0;
    start.disabled = sequence === 0;
    back.disabled = sequence === 0;
    next.disabled = sequence >= maxSeq;
    play.disabled = handoffs.length === 0;
    play.textContent = playing ? 'Pause' : 'Play';
    play.setAttribute('aria-label', playing ? 'Pause timeline' : 'Play timeline');
    live.setAttribute('aria-pressed', String(following));
    label.textContent = (following ? 'Live · #' : '#') + sequence + ' / #' + maxSeq;

    const focused = document.activeElement?.dataset.graphNode;
    const radius = Math.max(108, workers.length * 12);
    const center = radius + 67;
    const size = center * 2;
    const points = plotNodes(coordinator, workers, radius, center);
    const svg = svgElement('svg', { viewBox: [0, 0, size, size].join(' '), 'aria-label': 'Directed mention graph' });
    svg.style.minWidth = size > 390 ? size + 'px' : '';
    const definitions = svgElement('defs');
    const marker = svgElement('marker', {
      id: 'mention-arrow', viewBox: '0 0 8 8', refX: 7, refY: 4,
      markerWidth: 7, markerHeight: 7, markerUnits: 'userSpaceOnUse', orient: 'auto',
    });
    marker.append(svgElement('path', { d: 'M 0 0 L 8 4 L 0 8 z', fill: 'context-stroke' }));
    definitions.append(marker);
    svg.append(definitions);
    for (const edge of data.edges) {
      const count = following ? edge.count : edge.seqs.filter(value => value <= sequence).length;
      const from = points.get(edge.from);
      const to = points.get(edge.to);
      if (!count || !from || !to) continue;
      const element = drawEdge(edge, from, to, count);
      if (!element) continue;
      if (selected) element.classList.add([edge.from, edge.to].includes(selected) ? 'is-highlighted' : 'is-muted');
      svg.append(element);
    }
    let focusTarget;
    for (const node of [coordinator, ...workers]) {
      const { x, y } = points.get(node.name);
      const displayName = node === coordinator ? 'Coordinator' : node.name;
      const shortName = displayName.length > 18 ? displayName.slice(0, 17) + '…' : displayName;
      const group = svgElement('g', {
        class: 'graph-worker', 'data-status': node.status, 'data-graph-node': node.name,
        transform: 'translate(' + x + ' ' + y + ')', tabindex: 0, role: 'button',
        'aria-pressed': String(node.name === selected), 'aria-label': displayName + ', ' + node.status,
      });
      const engine = engineLabel(node.engine);
      group.append(
        svgElement('title', {}, displayName + ' · ' + engine + ' · ' + node.status),
        svgElement('circle', { r: 24 }),
        svgElement('text', { class: 'graph-engine', y: 4 }, engine.length > 8 ? engine.slice(0, 7) + '…' : engine),
        svgElement('text', { class: 'graph-name', y: 40 }, shortName),
      );
      group.addEventListener('click', () => selectWorker(node.name));
      group.addEventListener('keydown', event => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        event.preventDefault();
        selectWorker(node.name);
      });
      if (focused === node.name) focusTarget = group;
      svg.append(group);
    }
    canvas.replaceChildren(svg);
    focusTarget?.focus({ preventScroll: true });
  }

  return {
    update(graph, lastSeq, reset) {
      const next = JSON.stringify([lastSeq, graph?.nodes.map(node => [node.name, node.status, node.engine]), graph?.edges]);
      if (!reset && next === signature) return;
      signature = next;
      data = graph || { nodes: [], edges: [] };
      if (reset) {
        stop();
        selected = null;
        following = true;
      }
      if (selected && !data.nodes.some(node => node.name === selected)) selected = null;
      handoffs = [...new Set(data.edges.flatMap(edge => edge.seqs))].sort((a, b) => a - b);
      maxSeq = lastSeq;
      sequence = following ? maxSeq : Math.min(sequence, maxSeq);
      render();
    },
    setActive(value) {
      if (active === value) return;
      active = value;
      if (!active) stop();
      render();
    },
  };
}
