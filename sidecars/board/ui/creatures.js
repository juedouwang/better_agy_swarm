/* SPDX-License-Identifier: MIT — Original Better Swarm pixel-art Canvas engine. */
(() => {
  'use strict';

  const W = 24, H = 20, MAX_CACHE = 256, STYLE_ID = 'bswarm-creatures-css';
  const SIZES = new Set(['xs', 'sm', 'md', 'lg']);
  const STATES = new Set(['working', 'waiting', 'error', 'killed']);

  // Shared 10-row honeybee body (y=6 frame 0, y=5 frame 1)
  const BEE_BODY = [
    '.....OOOOOOOOOOOOOO.....',
    '....OHHTTBBaATHHSHBO....',
    '...OHBBTTBBBaATBBBBHO...',
    '...OBBBTTBBBAATBBIEBBO..',
    '..OOBBBTTBBBAATBBEEBBO..',
    '.OOOBBBTTBBBAATBCEeBBO..',
    '...ODBBTTBBBAATBBBBDBO..',
    '...ODDDTTBBBvvTBBBDDBO..',
    '....OODTTDDDvVDDDDDOO...',
    '......OOOOOOOOOOOOO.....',
  ];
  const BEE_WINGS = [
    [[2, 4, 'mmm..mmm'], [3, 3, 'mwwmmWwWm'], [4, 3, 'mwWWmmwWWm'], [5, 4, 'mWWmmWWm']],
    [[3, 2, 'mmmm..mmmm'], [4, 1, 'mwwWWmmWwWWm'], [5, 2, 'mmWWWWWWmm']],
  ];
  const BEE_ANT = [
    [[3, 16, 'm....m'], [4, 17, 'm..m'], [5, 17, 'm.m']],
    [[2, 16, 'm....m'], [3, 17, 'm..m'], [4, 17, 'm.m']],
  ];
  const CROWN = ['...g...', 'g.gkg.g', 'gkKkkKg', 'gKARKKg', 'ggggggg'];

  // Shared 12-row Blue Whale body (y=4 frame 0, y=3 frame 1)
  const WHALE_BODY = [
    '...........OOOOOOOO.....',
    '.........OOHHHHSSHOO....',
    '........OHHBBBBBBHHBO...',
    '.......OHBBBaABBBBBBO...',
    '.......OBBBBAABBBBBBBO..',
    '......OOBBBBBBBBBBBBBO..',
    '......OOBBBBBBBBBIEBBO..',
    '.......ODBBaAABBBEEBBO..',
    '........ODBAABUUUUUUOO..',
    '.........ODvAUUUUPUOO...',
    '..........OOUUUUUUUO....',
    '...........OOOOOOOO.....',
  ];
  const WHALE_TAIL = [
    [[6, 1, 'OOO'], [7, 1, 'OHBO'], [8, 2, 'OBBO'], [9, 3, 'OOBO'], [10, 2, 'OBBBO'], [11, 1, 'OBBO'], [12, 1, 'OOO']],
    [[5, 1, 'OOO'], [6, 2, 'OHBO'], [7, 3, 'OBBO'], [8, 2, 'OBBBO'], [9, 1, 'OBBO'], [10, 1, 'OOO']],
  ];
  const WHALE_SPOUT = [
    [[1, 13, 'pp..pp'], [2, 12, 'P..PP..P'], [3, 15, 'PP']],
    [[0, 12, 'P......P'], [1, 11, 'p.PP..PP.p'], [2, 15, 'PP']],
  ];
  const ERR_DOT = ['.qq.', 'qXSq', 'qXXq', '.qq.'];

  const hex = (v, fb) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v) ? v.toLowerCase() : fb);
  const parse = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  const mix = (a, b, t) => [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];
  const rgb = (c, a) => (a === undefined ? `rgb(${c[0]},${c[1]},${c[2]})` : `rgba(${c[0]},${c[1]},${c[2]},${a})`);
  const lum = c => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;

  function buildPalette(colorHex, hiHex, accHex, mode) {
    if (mode === 'kill') {
      const s = a => `rgba(124,132,148,${a})`;
      return {
        O: s(0.88), m: s(0.76), g: s(0.8), E: s(0.84), I: s(0.32), e: s(0.32),
        T: s(0.28), B: s(0.12), H: s(0.16), S: s(0.22), D: s(0.15), C: s(0.12),
        W: s(0.18), w: s(0.25), A: s(0.22), a: s(0.26), v: s(0.18), V: s(0.18),
        U: s(0.14), P: s(0.34), p: s(0.24), K: s(0.22), k: s(0.3), R: s(0.28), G: s(0.12),
      };
    }

    const base = parse(colorHex), hi = parse(hiHex), acc = parse(accHex);
    const L = lum(base), isDark = L < 0.30, isVeryLight = L > 0.86;
    const white = [255, 255, 255], ink = [22, 24, 38];

    let outline = isDark
      ? (lum(hi) > 0.65 ? hi : mix(base, [228, 234, 244], 0.86))
      : mix(base, ink, isVeryLight ? 0.78 : 0.82);
    if (mode === 'err') outline = mix(outline, isDark ? [242, 74, 82] : [206, 42, 50], isDark ? 0.56 : 0.40);

    const wingEdge = isDark ? mix(hi, [76, 88, 114], 0.42) : outline;
    const wingBody = isDark ? mix(hi, [154, 168, 198], 0.28) : hi;
    const bodyHi = isDark ? mix(base, hi, 0.36) : isVeryLight ? white : mix(base, hi, 0.72);
    const shade = isDark ? mix(base, [8, 10, 16], 0.54) : mix(base, [36, 30, 62], isVeryLight ? 0.16 : 0.32);
    const stripe = isDark ? mix(base, [10, 11, 18], 0.68) : mix(base, [24, 22, 38], isVeryLight ? 0.80 : 0.74);
    const eye = isDark ? [11, 13, 20] : [20, 22, 34];
    const accShade = mix(acc, [30, 26, 48], 0.32);

    return {
      O: rgb(outline), m: rgb(wingEdge), B: rgb(base), H: rgb(bodyHi), S: '#ffffff',
      D: rgb(shade), T: rgb(stripe), W: rgb(wingBody), w: rgb(mix(wingBody, white, 0.56)),
      A: rgb(acc), a: rgb(mix(acc, white, 0.44)), v: rgb(accShade), V: rgb(mix(accShade, ink, 0.18)),
      E: rgb(eye), I: rgb(isVeryLight ? [190, 208, 236] : white), e: rgb(isDark ? [146, 168, 206] : eye),
      C: rgb(isDark ? mix(base, acc, 0.42) : mix(base, [255, 116, 140], 0.36)),
      U: rgb(mix(hi, white, 0.48)), P: rgb(mix(base, hi, 0.36)), p: rgb(mix(base, hi, 0.72)),
      K: '#f2b84b', k: '#fff0a8', g: '#8d5312', R: '#f44b7a', X: '#ef4444', q: '#7e161d',
      G: 'rgba(18,22,34,0.22)',
    };
  }

  function stamp(grid, x0, y0, rows) {
    for (let dy = 0; dy < rows.length; dy++) {
      const y = y0 + dy;
      if (y < 0 || y >= H) continue;
      const line = rows[dy];
      for (let dx = 0; dx < line.length; dx++) {
        const ch = line[dx], x = x0 + dx;
        if (ch !== '.' && x >= 0 && x < W) grid[y][x] = ch;
      }
    }
  }

  function stampRows(grid, entries) {
    for (let i = 0; i < entries.length; i++) stamp(grid, entries[i][1], entries[i][0], [entries[i][2]]);
  }

  function composeGrid(creature, frame, queen, mode) {
    const grid = Array.from({ length: H }, () => Array(W).fill('.'));
    const lift = frame === 1 ? 1 : 0;

    if (creature === 'whale') {
      stamp(grid, 0, 4 - lift, WHALE_BODY);
      stampRows(grid, WHALE_TAIL[lift]);
      stampRows(grid, WHALE_SPOUT[lift]);
      stamp(grid, lift ? 5 : 6, 18, [lift ? 'GGG.GGGGGGGG.GGG' : 'GGGGGGGGGGGGGG']);
    } else {
      stamp(grid, 0, 6 - lift, BEE_BODY);
      stampRows(grid, BEE_WINGS[lift]);
      if (queen) stamp(grid, 13, 1 - lift, CROWN);
      else stampRows(grid, BEE_ANT[lift]);
      stamp(grid, lift ? 6 : 5, 18, [lift ? 'GGGGGGGGGGGG' : 'GGGGGGGGGGGGGG']);
    }

    if (mode === 'err') {
      stamp(grid, 20, 15, ERR_DOT);
    } else if (mode === 'kill') {
      if (creature === 'whale') {
        grid[10][17] = grid[10][18] = 'O';
        grid[11][17] = grid[11][18] = 'B';
      } else {
        grid[9][17] = grid[9][18] = 'B';
        grid[10][17] = grid[10][18] = 'O';
        grid[11][17] = grid[11][18] = 'B';
      }
    }
    return grid;
  }

  function extractRuns(grid, pal) {
    const runs = [];
    for (let y = 0; y < H; y++) {
      const row = grid[y];
      for (let x = 0; x < W;) {
        const ch = row[x], fill = ch === '.' ? '' : pal[ch];
        if (!fill) { x++; continue; }
        let len = 1;
        while (x + len < W && row[x + len] === ch) len++;
        runs.push([x, y, len, fill]);
        x += len;
      }
    }
    return runs;
  }

  let scratchCanvas = null, scratchCtx = null, canvasChecked = false;
  function getContext() {
    if (canvasChecked) return scratchCtx;
    canvasChecked = true;
    if (typeof document === 'undefined' || !document.createElement) return null;
    try {
      const c = document.createElement('canvas');
      c.width = W; c.height = H;
      const ctx = c.getContext && c.getContext('2d');
      if (ctx && typeof c.toDataURL === 'function') {
        ctx.imageSmoothingEnabled = false;
        scratchCanvas = c; scratchCtx = ctx;
      }
    } catch { scratchCanvas = scratchCtx = null; }
    return scratchCtx;
  }

  const cache = new Map();
  function getSpriteAsset(creature, colorHex, hiHex, accHex, queen, frameKey) {
    const key = `${creature}|${colorHex}|${hiHex}|${accHex}|${queen ? 1 : 0}|${frameKey}`;
    const hit = cache.get(key);
    if (hit) return hit;

    const mode = frameKey === 'err' ? 'err' : frameKey === 'kill' ? 'kill' : 'norm';
    const runs = extractRuns(composeGrid(creature, frameKey === 1 ? 1 : 0, queen, mode), buildPalette(colorHex, hiHex, accHex, mode));
    const ctx = getContext();
    let asset;
    if (ctx && scratchCanvas) {
      ctx.clearRect(0, 0, W, H);
      let last = '';
      for (let i = 0; i < runs.length; i++) {
        const [x, y, len, fill] = runs[i];
        if (fill !== last) { ctx.fillStyle = fill; last = fill; }
        ctx.fillRect(x, y, len, 1);
      }
      asset = { kind: 'img', src: scratchCanvas.toDataURL('image/png') };
    } else {
      const rects = runs.map(([x, y, len, fill]) => `<rect x="${x}" y="${y}" width="${len}" height="1" fill="${fill}"/>`).join('');
      asset = { kind: 'svg', markup: `<svg class="cf-layer" viewBox="0 0 ${W} ${H}" shape-rendering="crispEdges" aria-hidden="true">${rects}</svg>` };
    }
    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(key, asset);
    return asset;
  }

  const layerHtml = (asset, cls) => asset.kind === 'img'
    ? `<img class="cf-layer ${cls}" src="${asset.src}" width="${W}" height="${H}" alt="" decoding="async" draggable="false">`
    : asset.markup.replace('class="cf-layer"', `class="cf-layer ${cls}"`);

  let styleInjected = false;
  function ensureStyles() {
    if (styleInjected || typeof document === 'undefined' || !document.head) return;
    styleInjected = true;
    if (document.getElementById(STYLE_ID)) return;
    const el = document.createElement('style');
    el.id = STYLE_ID;
    el.textContent = [
      ':where(.creature-frame){position:relative;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;vertical-align:middle;line-height:0;user-select:none}',
      ':where(.creature-xs){width:20px;height:20px}',
      ':where(.creature-sm){width:28px;height:28px}',
      ':where(.creature-md){width:40px;height:40px}',
      ':where(.creature-lg){width:56px;height:56px}',
      '.creature-frame{position:relative}',
      '.creature-frame>.cf-layer{position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:contain;image-rendering:crisp-edges;image-rendering:pixelated;pointer-events:none}',
      '.creature-frame>.cf-f1{opacity:0}',
      '.creature-frame.is-working.is-bee>.cf-f0{animation:bs-cf-a .44s steps(1,end) infinite}',
      '.creature-frame.is-working.is-bee>.cf-f1{animation:bs-cf-b .44s steps(1,end) infinite}',
      '.creature-frame.is-working.is-whale>.cf-f0{animation:bs-cf-a .96s steps(1,end) infinite}',
      '.creature-frame.is-working.is-whale>.cf-f1{animation:bs-cf-b .96s steps(1,end) infinite}',
      ':where(.creature-frame.is-killed){opacity:.62}',
      ':where(.hive-card .creature-frame.is-waiting:not(.is-queen):not(.creature-xs)::after){content:"z";position:absolute;top:-2px;right:-1px;font:700 8px/1 ui-monospace,monospace;color:var(--sw-fg-faint,#8a92a0);opacity:.72;pointer-events:none}',
      'html.creatures-paused .creature-frame>.cf-layer{animation:none!important}',
      'html.creatures-paused .creature-frame>.cf-f0{opacity:1!important}',
      'html.creatures-paused .creature-frame>.cf-f1{opacity:0!important}',
      '@media (prefers-reduced-motion:reduce){.creature-frame>.cf-layer{animation:none!important}.creature-frame>.cf-f0{opacity:1!important}.creature-frame>.cf-f1{opacity:0!important}}',
      '@keyframes bs-cf-a{0%{opacity:1}50%{opacity:0}100%{opacity:1}}',
      '@keyframes bs-cf-b{0%{opacity:0}50%{opacity:1}100%{opacity:0}}',
    ].join('');
    document.head.prepend(el);
  }

  let manualPaused = false;
  function syncMotion() {
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.classList.toggle('creatures-paused', manualPaused || Boolean(document.hidden));
    }
  }
  function setMotionPaused(paused) {
    manualPaused = Boolean(paused);
    syncMotion();
  }

  if (typeof document !== 'undefined' && document.addEventListener) {
    document.addEventListener('visibilitychange', syncMotion);
    ensureStyles();
    syncMotion();
  }

  function render({ visual = {}, status = 'waiting', queen = false, size = 'md' } = {}) {
    ensureStyles();
    const v = visual && typeof visual === 'object' ? visual : {};
    const state = STATES.has(status) ? status : 'waiting';
    const sz = SIZES.has(size) ? size : 'md';
    const creature = v.creature === 'whale' ? 'whale' : 'bee';
    const isQueen = Boolean(queen);
    const colorHex = hex(v.color, creature === 'whale' ? '#4b9cdd' : '#a78bfa');
    const hiHex = hex(v.highlight, creature === 'whale' ? '#b2e6ff' : '#ddd0ff');
    const accHex = hex(v.accent, creature === 'whale' ? '#7acbd1' : '#9bb9ed');

    const inner = state === 'working'
      ? layerHtml(getSpriteAsset(creature, colorHex, hiHex, accHex, isQueen, 0), 'cf-f0')
        + layerHtml(getSpriteAsset(creature, colorHex, hiHex, accHex, isQueen, 1), 'cf-f1')
      : layerHtml(getSpriteAsset(creature, colorHex, hiHex, accHex, isQueen, state === 'error' ? 'err' : state === 'killed' ? 'kill' : 0), 'cf-f0');

    return `<span class="creature-frame creature-${sz} is-${state}${isQueen ? ' is-queen' : ''} is-${creature}" aria-hidden="true">${inner}</span>`;
  }

  (typeof window !== 'undefined' ? window : globalThis).BetterSwarmCreatures = { render, setMotionPaused };
})();
