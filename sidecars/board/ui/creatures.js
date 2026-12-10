/* SPDX-License-Identifier: MIT — Original Better Swarm 22x18 Pixel-Art Canvas Engine. */
(() => {
  'use strict';

  const W = 22, H = 18, MAX_CACHE = 320, STYLE_ID = 'bswarm-creatures-css';
  const SIZES = new Set(['xs', 'sm', 'md', 'lg']);
  const STATES = new Set(['working', 'landed', 'waiting', 'parked', 'waiting_on', 'error', 'killed']);

  // Built-in species ramps matching backend registry visuals
  const SPECIES = {
    queen:       { creature: 'bee',   color: '#f5bd38', highlight: '#fff2a6', accent: '#f43f5e' },
    antigravity: { creature: 'bee',   color: '#a78bfa', highlight: '#ddd0ff', accent: '#7c5ce6' },
    codex:       { creature: 'bee',   color: '#f4f1e8', highlight: '#ffffff', accent: '#8ca9d3' },
    claude:      { creature: 'bee',   color: '#d58363', highlight: '#ffd1a6', accent: '#ef8f66' },
    opencode:    { creature: 'bee',   color: '#2b303c', highlight: '#c9d4e8', accent: '#7283a6' },
    pi:          { creature: 'bee',   color: '#b2cf86', highlight: '#e6f7c8', accent: '#7fb347' },
    dsh:         { creature: 'whale', color: '#4b9cdd', highlight: '#b2e6ff', accent: '#7acbd1' },
  };

  // 22-column x 10-row bee body (y=6 resting, y=5 lifted)
  const BEE_BODY = [
    '......OOOOOOOOOOO.....',
    '....OOHHHTTBBaASHBO...',
    '...OHBBBTTTBBaATBBHO..',
    '...OBBBBTTTBBBATBIEBO.',
    '..OOBBBBTTTBBBATBEEBO.',
    '.OOOBBBBTTTBBBATBCeBO.',
    '...ODBBBTTTBBBATBBBBO.',
    '...ODDDDTTTBBBvvBBDBO.',
    '....OODDTTDDDDvVDDDO..',
    '.....OOOOOOOOOOOOOO...',
  ];
  const BEE_WINGS = [
    [[2, 5, 'mmm..mmm'], [3, 4, 'mwwmmWwWm'], [4, 4, 'mwWWmmwWWm'], [5, 5, 'mWWmmWWm']],
    [[3, 2, 'mmmm..mmmm'], [4, 1, 'mwwWWmmWwWWm'], [5, 2, 'mmWWWWWWmm']],
  ];
  const BEE_ANT = [
    [[3, 13, 'm...m'], [4, 14, 'm.m'], [5, 14, 'm.m']],
    [[2, 13, 'm...m'], [3, 14, 'm.m'], [4, 14, 'm.m']],
  ];
  const CROWN = [
    '.g...g.',
    'gkgkgkg',
    'gkKkkKg',
    'gKARKKg',
    'ggggggg',
  ];

  // 22-column mirrored facing-left Blue Whale for DSH (y=4 resting, y=3 lifted)
  const WHALE_BODY = [
    '.....OOOOOOOO.........',
    '...OOHHSSHHHHHOO......',
    '..OHHBBBBBBBaABBOO....',
    '..OBBBBBBBBBAABBBO....',
    '.OOBBBBBBBBBBBBBBO....',
    '.OOBBIEBBBBBBBBBBBO...',
    '.OOBBEEBBBBBaAABBBO...',
    '..OOUUUUUUBBAABBBDO...',
    '...OOUUPUUUAvDBBDO....',
    '....OOUUUUUUUDDOO.....',
    '.....OOOOOOOOOO.......',
  ];
  const WHALE_TAIL = [
    [[5, 19, 'OO'], [6, 18, 'OBO'], [7, 18, 'OBHO'], [8, 17, 'OBBO'], [9, 17, 'BBBO'], [10, 18, 'OBBO'], [11, 18, 'OBO'], [12, 19, 'OO']],
    [[4, 19, 'OO'], [5, 18, 'OBO'], [6, 18, 'OBHO'], [7, 17, 'OBBO'], [8, 17, 'BBBO'], [9, 18, 'OBBO'], [10, 18, 'OBO'], [11, 19, 'OO']],
  ];
  const WHALE_SPOUT = [
    [[1, 5, 'pp..pp'], [2, 4, 'P..PP..P'], [3, 7, 'PP']],
    [[0, 4, 'P......P'], [1, 3, 'p.PP..PP.p'], [2, 7, 'PP']],
  ];
  const SLEEP_Z = ['ZZZ', '..Z', '.Z.', 'ZZZ'];
  const ERR_DOT = ['.qq.', 'qXSq', 'qXXq', '.qq.'];
  const WAIT_DOT = ['.nn.', 'nYSn', 'nYYn', '.nn.'];

  const hex = (v, fb) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim().toLowerCase() : fb);
  const parse = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  const mix = (a, b, t) => [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
  const rgb = (c, a) => (a === undefined ? `rgb(${c[0]},${c[1]},${c[2]})` : `rgba(${c[0]},${c[1]},${c[2]},${a})`);
  const rgbaArr = (c, a = 255) => [c[0], c[1], c[2], a];
  const lum = c => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;

  function parseRgbaCss(str) {
    if (!str) return null;
    if (str[0] === '#') {
      const c = parse(hex(str, '#000000'));
      return [c[0], c[1], c[2], 255];
    }
    const m = str.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
    if (!m) return null;
    const a = m[4] === undefined ? 255 : Math.max(0, Math.min(255, Math.round(Number(m[4]) * 255)));
    return [Number(m[1]) | 0, Number(m[2]) | 0, Number(m[3]) | 0, a];
  }

  function resolveSpecies(engineId, colorHex, queen = false) {
    const id = String(engineId || '').toLowerCase();
    if (queen || id === 'coordinator' || id === 'queen') {
      return { ...SPECIES.queen };
    }
    const preset = Object.hasOwn(SPECIES, id) ? SPECIES[id] : null;
    const customColor = hex(colorHex, '');
    if (preset) {
      if (customColor && customColor !== preset.color) {
        const c = parse(customColor);
        const hi = rgbToHex(mix(c, [255, 255, 255], lum(c) < 0.3 ? 0.66 : 0.52));
        return { creature: preset.creature, color: customColor, highlight: hi, accent: preset.accent };
      }
      return { ...preset };
    }
    const baseHex = customColor || '#7aa2f7';
    const base = parse(baseHex);
    const isDark = lum(base) < 0.30;
    return {
      creature: 'bee',
      color: baseHex,
      highlight: rgbToHex(mix(base, [255, 255, 255], isDark ? 0.70 : 0.56)),
      accent: rgbToHex(mix(base, isDark ? [140, 200, 255] : [64, 96, 176], 0.42)),
    };
  }

  function rgbToHex(c) {
    return '#' + c.slice(0, 3).map(v => Math.max(0, Math.min(255, v | 0)).toString(16).padStart(2, '0')).join('');
  }

  function buildPalette(colorHex, hiHex, accHex, mode) {
    if (mode === 'kill') {
      const s = a => `rgba(128,136,154,${a})`;
      return {
        O: s(0.86), m: s(0.74), g: s(0.78), E: s(0.82), I: s(0.32), e: s(0.32),
        T: s(0.28), B: s(0.13), H: s(0.18), S: s(0.24), D: s(0.15), C: s(0.12),
        W: s(0.18), w: s(0.26), A: s(0.22), a: s(0.26), v: s(0.18), V: s(0.18),
        U: s(0.15), P: s(0.34), p: s(0.24), K: s(0.22), k: s(0.30), R: s(0.28),
        Z: s(0.65), G: 'rgba(18,22,34,0.12)',
      };
    }

    const base = parse(colorHex), hi = parse(hiHex), acc = parse(accHex);
    const L = lum(base), isDark = L < 0.28, isVeryLight = L > 0.85;
    const white = [255, 255, 255], ink = [24, 26, 40];

    let outline = isDark
      ? (lum(hi) > 0.62 ? mix(hi, [215, 224, 240], 0.55) : mix(base, [224, 232, 244], 0.82))
      : mix(base, ink, isVeryLight ? 0.78 : 0.84);
    if (mode === 'err') {
      outline = mix(outline, isDark ? [248, 82, 88] : [220, 38, 38], isDark ? 0.76 : 0.72);
    } else if (mode === 'wait') {
      outline = mix(outline, isDark ? [245, 180, 62] : [184, 114, 14], 0.42);
    }

    const wingEdge = isDark ? mix(hi, [82, 96, 126], 0.40) : outline;
    const wingBody = isDark ? mix(hi, [154, 168, 198], 0.26) : hi;
    const bodyHi = isDark ? mix(base, hi, 0.40) : isVeryLight ? white : mix(base, hi, 0.72);
    const shade = isDark ? mix(base, [8, 10, 16], 0.52) : mix(base, [36, 30, 62], isVeryLight ? 0.17 : 0.34);
    const stripe = isDark ? mix(base, [10, 11, 18], 0.66) : mix(base, [24, 22, 38], isVeryLight ? 0.82 : 0.74);
    const eye = isDark ? [12, 14, 22] : [20, 22, 34];
    const accShade = mix(acc, [30, 26, 48], 0.32);

    return {
      O: rgb(outline), m: rgb(wingEdge), B: rgb(base), H: rgb(bodyHi), S: '#ffffff',
      D: rgb(shade), T: rgb(stripe), W: rgb(wingBody), w: rgb(mix(wingBody, white, 0.56)),
      A: rgb(acc), a: rgb(mix(acc, white, 0.44)), v: rgb(accShade), V: rgb(mix(accShade, ink, 0.18)),
      E: rgb(eye), I: rgb(isVeryLight ? [184, 204, 236] : white), e: rgb(isDark ? [146, 168, 206] : eye),
      C: rgb(isDark ? mix(base, acc, 0.44) : mix(base, [255, 114, 140], 0.38)),
      U: rgb(mix(hi, white, 0.46)), P: rgb(mix(base, hi, 0.36)), p: rgb(mix(base, hi, 0.72)),
      K: '#f5bd38', k: '#fff1a8', g: '#8b5110', R: '#f43f5e',
      X: '#ef4444', q: '#7f1d1d',
      Y: '#f59e0b', n: '#78350f',
      Z: isDark ? '#cbd5e1' : '#64748b',
      G: 'rgba(18,22,34,0.20)',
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
      stamp(grid, lift ? 4 : 5, 16, [lift ? 'GGG.GGGGGG.GGG' : 'GGGGGGGGGGGG']);
      if (mode === 'parked' || mode === 'kill') {
        const ey = 4 - lift + 5;
        grid[ey][5] = grid[ey][6] = 'B';
        grid[ey + 1][5] = grid[ey + 1][6] = 'O';
      }
    } else {
      stamp(grid, 0, 6 - lift, BEE_BODY);
      stampRows(grid, BEE_WINGS[lift]);
      if (queen) stamp(grid, 12, 1 - lift, CROWN);
      else stampRows(grid, BEE_ANT[lift]);
      stamp(grid, lift ? 5 : 4, 16, [lift ? 'GGGGGGGGGGGG' : 'GGGGGGGGGGGGGG']);
      if (mode === 'parked' || mode === 'kill') {
        const ey = 6 - lift + 3;
        grid[ey][17] = grid[ey][18] = 'B';
        grid[ey + 1][17] = grid[ey + 1][18] = 'O';
        grid[ey + 2][18] = 'B';
      }
    }

    if (mode === 'parked') stamp(grid, 18, 1, SLEEP_Z);
    else if (mode === 'err') stamp(grid, 18, 13, ERR_DOT);
    else if (mode === 'wait') stamp(grid, 18, 13, WAIT_DOT);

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
      if (ctx && typeof c.toDataURL === 'function' && (typeof ctx.createImageData === 'function' || typeof ctx.fillRect === 'function')) {
        if ('imageSmoothingEnabled' in ctx) ctx.imageSmoothingEnabled = false;
        scratchCanvas = c; scratchCtx = ctx;
      }
    } catch { scratchCanvas = scratchCtx = null; }
    return scratchCtx;
  }

  function modeFromState(state) {
    const s = String(state || 'landed').toLowerCase();
    if (s === 'error' || s === 'failed' || s === 'issue') return 'err';
    if (s === 'killed' || s === 'cancelled' || s === 'retired') return 'kill';
    if (s === 'parked' || s === 'idle') return 'parked';
    if (s === 'waiting_on' || s === 'blocked' || s === 'wait') return 'wait';
    return 'norm';
  }

  const cache = new Map();
  function getSpriteAsset(creature, colorHex, hiHex, accHex, queen, stateOrPhase, explicitPhase) {
    const isPhaseNum = stateOrPhase === 0 || stateOrPhase === 1;
    const mode = isPhaseNum ? 'norm' : modeFromState(stateOrPhase);
    const frame = explicitPhase !== undefined ? (explicitPhase ? 1 : 0) : (stateOrPhase === 1 ? 1 : 0);
    const key = `${creature}|${colorHex}|${hiHex}|${accHex}|${queen ? 1 : 0}|${mode}|${frame}`;
    const hit = cache.get(key);
    if (hit) return hit;

    const pal = buildPalette(colorHex, hiHex, accHex, mode);
    const grid = composeGrid(creature, frame, queen, mode);
    const runs = extractRuns(grid, pal);
    const svgMarkup = `<svg class="cf-layer" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" shape-rendering="crispEdges" aria-hidden="true">${
      runs.map(([x, y, len, fill]) => `<rect x="${x}" y="${y}" width="${len}" height="1" fill="${fill}"/>`).join('')
    }</svg>`;
    const svgSrc = `data:image/svg+xml;utf8,${encodeURIComponent(svgMarkup)}`;

    let asset;
    const ctx = getContext();
    if (ctx && scratchCanvas) {
      try {
        if (typeof ctx.createImageData === 'function' && typeof ctx.putImageData === 'function') {
          const img = ctx.createImageData(W, H);
          const data = img.data;
          const rgbaCache = new Map();
          for (let y = 0; y < H; y++) {
            const row = grid[y];
            for (let x = 0; x < W; x++) {
              const ch = row[x];
              const css = ch === '.' ? '' : pal[ch];
              if (!css) continue;
              let c = rgbaCache.get(css);
              if (!c) { c = parseRgbaCss(css) || rgbaArr([0, 0, 0], 0); rgbaCache.set(css, c); }
              const idx = (y * W + x) * 4;
              data[idx] = c[0]; data[idx + 1] = c[1]; data[idx + 2] = c[2]; data[idx + 3] = c[3];
            }
          }
          ctx.putImageData(img, 0, 0);
        } else {
          if (typeof ctx.clearRect === 'function') ctx.clearRect(0, 0, W, H);
          let last = '';
          for (let i = 0; i < runs.length; i++) {
            const [x, y, len, fill] = runs[i];
            if (fill !== last) { ctx.fillStyle = fill; last = fill; }
            ctx.fillRect(x, y, len, 1);
          }
        }
        const pngSrc = scratchCanvas.toDataURL('image/png');
        asset = { kind: 'img', src: pngSrc || svgSrc, markup: svgMarkup };
      } catch {
        asset = { kind: 'svg', src: svgSrc, markup: svgMarkup };
      }
    } else {
      asset = { kind: 'svg', src: svgSrc, markup: svgMarkup };
    }

    if (cache.size >= MAX_CACHE) cache.clear();
    cache.set(key, asset);
    return asset;
  }

  // Member metadata registry populated via setMemberMeta(snap.members)
  const memberMeta = new Map();

  function setMemberMeta(members) {
    memberMeta.clear();
    if (!members) return;
    const list = Array.isArray(members) ? members : Object.values(members);
    for (let i = 0; i < list.length; i++) {
      const m = list[i];
      if (!m || !m.name) continue;
      const name = String(m.name);
      const isCoord = name === 'coordinator' || m.role === 'coordinator';
      const engine = m.engine || (isCoord ? 'antigravity' : 'codex');
      const v = m.visual && typeof m.visual === 'object' ? m.visual : {};
      memberMeta.set(name, {
        name,
        role: m.role || (isCoord ? 'coordinator' : 'worker'),
        engine,
        color: v.color || null,
        highlight: v.highlight || null,
        accent: m.variantAccent || v.accent || null,
        creature: v.creature || (engine === 'dsh' ? 'whale' : 'bee'),
        status: m.status || 'waiting',
        rawStatus: m.rawStatus || m.status || 'waiting',
        taskState: m.taskState || null,
        blockedOn: m.blockedOn || m.waitingOn || null,
        killed: Boolean(m.killed || m.rawStatus === 'killed' || m.status === 'killed'),
      });
    }
  }

  function inferEngineFromName(name) {
    const lower = String(name || '').toLowerCase();
    if (lower === 'coordinator' || lower === 'queen') return 'coordinator';
    for (const k of ['antigravity', 'codex', 'claude', 'opencode', 'dsh', 'pi']) {
      if (lower === k || lower.startsWith(`${k}-`) || lower.startsWith(`${k}_`)) return k;
    }
    return 'antigravity';
  }

  function beeSrcForEngine(engineId, colorHex, state = 'landed', phase = 0) {
    const isQueen = engineId === 'coordinator' || engineId === 'queen';
    const sp = resolveSpecies(engineId, colorHex, isQueen);
    const asset = getSpriteAsset(sp.creature, sp.color, sp.highlight, sp.accent, isQueen, state, phase);
    return asset.src;
  }

  function resolveMemberState(meta, stateOrOpts) {
    if (typeof stateOrOpts === 'string' && stateOrOpts) {
      if (stateOrOpts === 'waiting' && meta) {
        if (meta.killed || meta.rawStatus === 'killed' || meta.taskState === 'cancelled') return 'killed';
        if (meta.rawStatus === 'error' || meta.taskState === 'failed') return 'error';
        if (meta.taskState === 'blocked' || meta.blockedOn) return 'waiting_on';
        if (meta.taskState === 'queued') return 'parked';
      }
      return stateOrOpts;
    }
    const o = stateOrOpts && typeof stateOrOpts === 'object' ? stateOrOpts : meta || {};
    if (o.state) return o.state;
    if (o.killed || o.rawStatus === 'killed' || o.status === 'killed' || o.taskState === 'cancelled') return 'killed';
    if (o.rawStatus === 'error' || o.status === 'error' || o.taskState === 'failed' || o.failure) return 'error';
    if (o.taskState === 'blocked' || o.blockedOn) return 'waiting_on';
    if (o.status === 'working' || o.rawStatus === 'working') return 'working';
    if (o.taskState === 'queued') return 'parked';
    return 'landed';
  }

  function beeSrc(name, stateOrOpts, phase = 0) {
    const meta = memberMeta.get(name) || null;
    const isQueen = name === 'coordinator' || meta?.role === 'coordinator';
    const engine = meta?.engine || inferEngineFromName(name);
    const sp = resolveSpecies(engine, meta?.color, isQueen);
    const creature = meta?.creature === 'whale' ? 'whale' : sp.creature;
    const acc = hex(meta?.accent, sp.accent);
    const st = resolveMemberState(meta, stateOrOpts);
    const ph = typeof stateOrOpts === 'object' && stateOrOpts?.phase !== undefined ? stateOrOpts.phase : phase;
    return getSpriteAsset(creature, sp.color, sp.highlight, acc, isQueen, st, ph).src;
  }

  function tileBgForEngine(engineId, colorHex) {
    const isQueen = engineId === 'coordinator' || engineId === 'queen';
    const sp = resolveSpecies(engineId, colorHex, isQueen);
    let c = parse(sp.color);
    const L = lum(c);
    if (L < 0.22) c = mix(c, [148, 163, 184], 0.45);
    else if (L > 0.85) c = mix(c, [148, 163, 184], 0.24);
    return `background:radial-gradient(circle at 50% 42%, ${rgb(c, 0.26)}, ${rgb(c, 0.08)});border-color:${rgb(c, 0.34)};`;
  }

  function drawBee(target, xOrOpts = {}, y = 0, scale = 1, opts = {}) {
    if (!target) return;
    let ctx = target;
    let ox = 0, oy = 0, s = 1, cfg = {};
    if (typeof target.getContext === 'function') {
      ctx = target.getContext('2d');
      cfg = typeof xOrOpts === 'object' && xOrOpts ? xOrOpts : opts;
      s = Math.max(1, Math.floor(Math.min((target.width || W) / W, (target.height || H) / H)));
    } else if (typeof xOrOpts === 'object' && xOrOpts) {
      cfg = xOrOpts;
      ox = Number(cfg.x) || 0;
      oy = Number(cfg.y) || 0;
      s = Math.max(1, Number(cfg.scale) || 1);
    } else {
      ox = Number(xOrOpts) || 0;
      oy = Number(y) || 0;
      s = Math.max(1, Number(scale) || 1);
      cfg = opts && typeof opts === 'object' ? opts : {};
    }
    if (!ctx || typeof ctx.fillRect !== 'function') return;

    const meta = cfg.name ? memberMeta.get(cfg.name) : null;
    const isQueen = Boolean(cfg.queen || cfg.name === 'coordinator' || meta?.role === 'coordinator');
    const sp = resolveSpecies(cfg.engine || meta?.engine || inferEngineFromName(cfg.name), cfg.colorHex || cfg.color || meta?.color, isQueen);
    const creature = cfg.creature === 'whale' || meta?.creature === 'whale' ? 'whale' : sp.creature;
    const mode = modeFromState(cfg.state || resolveMemberState(meta, cfg));
    const frame = cfg.frame ? 1 : 0;
    const runs = extractRuns(composeGrid(creature, frame, isQueen, mode), buildPalette(sp.color, sp.highlight, hex(cfg.accent, sp.accent), mode));
    let last = '';
    for (let i = 0; i < runs.length; i++) {
      const [rx, ry, len, fill] = runs[i];
      if (fill !== last) { ctx.fillStyle = fill; last = fill; }
      ctx.fillRect(ox + rx * s, oy + ry * s, len * s, s);
    }
  }

  const layerHtml = (asset, cls) => asset.kind === 'img'
    ? `<img class="cf-layer ${cls}" src="${asset.src}" width="${W}" height="${H}" alt="" decoding="async" draggable="false">`
    : asset.markup.replace('class="cf-layer"', `class="cf-layer ${cls}"`);

  let styleInjected = false;
  function ensureStyles() {
    if (styleInjected || typeof document === 'undefined' || !document.head) return;
    styleInjected = true;
    if (typeof document.getElementById === 'function' && document.getElementById(STYLE_ID)) return;
    const el = document.createElement('style');
    el.id = STYLE_ID;
    el.textContent = [
      ':where(.creature-frame){position:relative;display:inline-flex;align-items:center;justify-content:center;flex:0 0 auto;vertical-align:middle;line-height:0;user-select:none}',
      ':where(.creature-xs){width:20px;height:20px}',
      ':where(.creature-sm){width:28px;height:28px}',
      ':where(.creature-md){width:40px;height:40px}',
      ':where(.creature-lg){width:56px;height:56px}',
      '.creature-frame>.cf-layer{position:absolute;inset:0;width:100%;height:100%;display:block;object-fit:contain;image-rendering:crisp-edges;image-rendering:pixelated;pointer-events:none}',
      '.creature-frame>.cf-f1{opacity:0}',
      '.creature-frame.is-working.is-bee>.cf-f0{animation:bs-cf-a .42s steps(1,end) infinite}',
      '.creature-frame.is-working.is-bee>.cf-f1{animation:bs-cf-b .42s steps(1,end) infinite}',
      '.creature-frame.is-working.is-whale>.cf-f0{animation:bs-cf-a .92s steps(1,end) infinite}',
      '.creature-frame.is-working.is-whale>.cf-f1{animation:bs-cf-b .92s steps(1,end) infinite}',
      ':where(.creature-frame.is-working){animation:bs-cf-bob 1.6s ease-in-out infinite}',
      ':where(.creature-frame.is-parked){opacity:.88}',
      ':where(.creature-frame.is-waiting_on){filter:drop-shadow(0 0 2px rgba(245,158,11,.55))}',
      ':where(.creature-frame.is-error){filter:drop-shadow(0 0 2px rgba(239,68,68,.75))}',
      ':where(.creature-frame.is-killed){opacity:.55;filter:grayscale(.85)}',
      ':where(.hive-card .creature-frame.is-waiting:not(.is-queen):not(.creature-xs)::after){content:"z";position:absolute;top:-2px;right:-1px;font:700 8px/1 ui-monospace,monospace;color:var(--sw-fg-faint,#8a92a0);opacity:.72;pointer-events:none}',
      'html.creatures-paused .creature-frame,html.creatures-paused .creature-frame>.cf-layer{animation:none!important}',
      'html.creatures-paused .creature-frame>.cf-f0{opacity:1!important}',
      'html.creatures-paused .creature-frame>.cf-f1{opacity:0!important}',
      '@media (prefers-reduced-motion:reduce){.creature-frame,.creature-frame>.cf-layer{animation:none!important}.creature-frame>.cf-f0{opacity:1!important}.creature-frame>.cf-f1{opacity:0!important}}',
      '@keyframes bs-cf-bob{0%,100%{transform:translateY(0)}50%{transform:translateY(-2px)}}',
      '@keyframes bs-cf-a{0%{opacity:1}50%{opacity:0}100%{opacity:1}}',
      '@keyframes bs-cf-b{0%{opacity:0}50%{opacity:1}100%{opacity:0}}',
    ].join('');
    if (typeof document.head.prepend === 'function') document.head.prepend(el);
    else if (typeof document.head.appendChild === 'function') document.head.appendChild(el);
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

  function render({ visual = {}, status = 'landed', queen = false, size = 'md', engine = '', name = '', taskState = '' } = {}) {
    ensureStyles();
    const v = visual && typeof visual === 'object' ? visual : {};
    const meta = name ? memberMeta.get(name) : null;
    const isQueen = Boolean(queen || name === 'coordinator' || meta?.role === 'coordinator');
    const resolvedState = STATES.has(status)
      ? status
      : (taskState === 'blocked' ? 'waiting_on' : taskState === 'cancelled' ? 'killed' : taskState === 'failed' ? 'error' : 'landed');
    const sz = SIZES.has(size) ? size : 'md';
    const eng = engine || meta?.engine || inferEngineFromName(name);
    const sp = resolveSpecies(eng, v.color || meta?.color, isQueen);
    const creature = v.creature === 'whale' || meta?.creature === 'whale' ? 'whale' : sp.creature;
    const colorHex = sp.color;
    const hiHex = hex(v.highlight, sp.highlight);
    const accHex = hex(v.accent || meta?.accent, sp.accent);

    const inner = resolvedState === 'working'
      ? layerHtml(getSpriteAsset(creature, colorHex, hiHex, accHex, isQueen, 'working', 0), 'cf-f0')
        + layerHtml(getSpriteAsset(creature, colorHex, hiHex, accHex, isQueen, 'working', 1), 'cf-f1')
      : layerHtml(getSpriteAsset(creature, colorHex, hiHex, accHex, isQueen, resolvedState, 0), 'cf-f0');

    return `<span class="creature-frame creature-${sz} is-${resolvedState}${isQueen ? ' is-queen' : ''} is-${creature}" aria-hidden="true">${inner}</span>`;
  }

  const rootGlobal = typeof window !== 'undefined' ? window : globalThis;
  const spriteHelpers = { beeSrc, beeSrcForEngine, tileBgForEngine, drawBee, setMemberMeta };
  rootGlobal.BetterSwarmCreatures = { render, setMotionPaused, ...spriteHelpers, W, H };
  rootGlobal.SwarmHive = Object.assign(rootGlobal.SwarmHive || {}, spriteHelpers);
})();
