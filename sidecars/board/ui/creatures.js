/* SPDX-License-Identifier: MIT — Original Better Swarm 22x18 3D Normal-Shaded Pixel-Art Engine. */
(() => {
  'use strict';

  const W = 22, H = 18, MAX_CACHE = 320, STYLE_ID = 'bswarm-creatures-css';
  const SIZES = new Set(['xs', 'sm', 'md', 'lg']);
  const STATES = new Set(['working', 'landed', 'waiting', 'parked', 'waiting_on', 'error', 'killed']);
  const N4 = [[1, 0], [-1, 0], [0, 1], [0, -1]];

  // Top-left directional light vector for 3D ellipsoid normal shading
  const LIGHT = (() => {
    const lx = -0.42, ly = -0.62, lz = 0.66;
    const len = Math.hypot(lx, ly, lz) || 1;
    return [lx / len, ly / len, lz / len];
  })();

  // Built-in species metadata matching backend registry visuals
  const SPECIES = {
    queen:       { creature: 'bee',   color: '#f5bd38', highlight: '#fff9d6', accent: '#f43f5e' },
    antigravity: { creature: 'bee',   color: '#a78bfa', highlight: '#efeaff', accent: '#7c5ce6' },
    codex:       { creature: 'bee',   color: '#ede8da', highlight: '#ffffff', accent: '#525d76' },
    claude:      { creature: 'bee',   color: '#d58363', highlight: '#ffe6cc', accent: '#9d533c' },
    opencode:    { creature: 'bee',   color: '#262934', highlight: '#c5d4ef', accent: '#4c546c' },
    pi:          { creature: 'bee',   color: '#b2cf86', highlight: '#f2fde0', accent: '#7e9b59' },
    dsh:         { creature: 'whale', color: '#4b9cdd', highlight: '#ecfbff', accent: '#7acbd1' },
  };

  // Original clean-room MIT 3D multi-stop hybrid ramps (bee_style_comparison.html + companion species)
  const HYBRID_RAMPS = {
    opencode: {
      spec: '#dce7ff', hi: '#6d7c9f', mid: '#485370', sh: '#2b3246',
      ol: '#cdd9f2', skh: '#536080', sk: '#23293b', skd: '#131722',
      darkBody: true,
    },
    codex: {
      spec: '#ffffff', hi: '#fcfaf4', mid: '#ede8da', sh: '#c9c2b0',
      ol: '#2a3040', skh: '#525d76', sk: '#303748', skd: '#1b202c',
    },
    claude: {
      spec: '#fff0dd', hi: '#f7b994', mid: '#e28f6e', sh: '#ad5b42',
      ol: '#3b1d19', skh: '#5b393e', sk: '#351f26', skd: '#1e1117',
    },
    pi: {
      spec: '#f2fde0', hi: '#d3eab0', mid: '#b2cf86', sh: '#7e9b59',
      ol: '#263420', skh: '#3c4a38', sk: '#232d22', skd: '#131a13',
    },
    antigravity: {
      spec: '#efeaff', hi: '#c9b7ff', mid: '#a78bfa', sh: '#6f55c9',
      ol: '#241c44', skh: '#4e3f80', sk: '#2e2452', skd: '#191331',
    },
    queen: {
      spec: '#fffbe0', hi: '#ffe478', mid: '#f5bd38', sh: '#bf7f14',
      ol: '#3d2306', skh: '#633d14', sk: '#3c230a', skd: '#211205',
    },
  };

  const WHALE_RAMP = {
    spec: '#f2fcff', hi: '#8cd6ff', mid: '#56a8e8', sh: '#2b6cb0',
    ol: '#183052',
    bHi: '#eefaff', bMid: '#c6ecff', bSh: '#8bc4e8',
    eye: '#0c162b',
    fin: '#7acbd1',
    spoutBase: '#7ed0ff',
    spoutMid: '#b2e6ff',
    spoutTip: '#ffffff',
  };

  const SLEEP_Z = ['ZZZ', '..Z', '.Z.', 'ZZZ'];
  const ERR_DOT = ['.qq.', 'qXSq', 'qXXq', '.qq.'];
  const WAIT_DOT = ['.nn.', 'nYSn', 'nYYn', '.nn.'];

  const hex = (v, fb) => (typeof v === 'string' && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim().toLowerCase() : fb);
  const parseHex = h => [parseInt(h.slice(1, 3), 16), parseInt(h.slice(3, 5), 16), parseInt(h.slice(5, 7), 16)];
  const mix = (a, b, t) => [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
  const rgb = (c, a) => (a === undefined ? `rgb(${c[0]},${c[1]},${c[2]})` : `rgba(${c[0]},${c[1]},${c[2]},${a})`);
  const lum = c => (0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]) / 255;

  function rgbToHex(c) {
    return '#' + c.slice(0, 3).map(v => Math.max(0, Math.min(255, v | 0)).toString(16).padStart(2, '0')).join('');
  }

  function toRgba(col, alphaOverride) {
    if (!col) return null;
    if (Array.isArray(col)) {
      return [col[0] | 0, col[1] | 0, col[2] | 0, alphaOverride ?? (col[3] ?? 255)];
    }
    const s = String(col).trim();
    if (s[0] === '#') {
      const c = parseHex(hex(s, '#000000'));
      return [c[0], c[1], c[2], alphaOverride ?? 255];
    }
    const m = s.match(/rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i);
    if (!m) return null;
    const a = alphaOverride ?? (m[4] === undefined ? 255 : Math.max(0, Math.min(255, Math.round(Number(m[4]) * 255))));
    return [Number(m[1]) | 0, Number(m[2]) | 0, Number(m[3]) | 0, a];
  }

  function blendPixel(buf, x, y, rgba) {
    if (!rgba) return;
    const px = x | 0, py = y | 0;
    if (px < 0 || px >= W || py < 0 || py >= H) return;
    const sa = rgba[3];
    if (sa <= 0) return;
    const idx = (py * W + px) * 4;
    const da = buf[idx + 3];
    if (sa >= 255 || da === 0) {
      buf[idx] = rgba[0];
      buf[idx + 1] = rgba[1];
      buf[idx + 2] = rgba[2];
      buf[idx + 3] = sa;
      return;
    }
    const a = sa / 255;
    const inv = 1 - a;
    const outA = sa + da * inv;
    if (outA <= 0) return;
    buf[idx] = Math.round((rgba[0] * sa + buf[idx] * da * inv) / outA);
    buf[idx + 1] = Math.round((rgba[1] * sa + buf[idx + 1] * da * inv) / outA);
    buf[idx + 2] = Math.round((rgba[2] * sa + buf[idx + 2] * da * inv) / outA);
    buf[idx + 3] = Math.round(outA);
  }

  function stampMask(buf, x0, y0, rows, table) {
    for (let dy = 0; dy < rows.length; dy++) {
      const line = rows[dy];
      for (let dx = 0; dx < line.length; dx++) {
        const ch = line[dx];
        if (ch === '.' || !table[ch]) continue;
        blendPixel(buf, x0 + dx, y0 + dy, table[ch]);
      }
    }
  }

  function resolveSpecies(engineId, colorHex, queen = false) {
    const id = String(engineId || '').toLowerCase();
    if (queen || id === 'coordinator' || id === 'queen') {
      return { ...SPECIES.queen, id: 'queen' };
    }
    const preset = Object.hasOwn(SPECIES, id) ? SPECIES[id] : null;
    const customColor = hex(colorHex, '');
    if (preset) {
      if (customColor && customColor !== preset.color) {
        const c = parseHex(customColor);
        const hi = rgbToHex(mix(c, [255, 255, 255], lum(c) < 0.3 ? 0.72 : 0.56));
        return { id, creature: preset.creature, color: customColor, highlight: hi, accent: preset.accent };
      }
      return { id, ...preset };
    }
    const baseHex = customColor || '#7aa2f7';
    const base = parseHex(baseHex);
    const isDark = lum(base) < 0.30;
    return {
      id: id || 'custom',
      creature: 'bee',
      color: baseHex,
      highlight: rgbToHex(mix(base, [255, 255, 255], isDark ? 0.72 : 0.58)),
      accent: rgbToHex(mix(base, isDark ? [140, 200, 255] : [48, 56, 86], 0.48)),
    };
  }

  function buildBeeRamp(speciesId, colorHex, hiHex, accHex, queen, mode) {
    const presetKey = queen ? 'queen' : (Object.hasOwn(HYBRID_RAMPS, speciesId) ? speciesId : '');
    const presetColor = presetKey ? SPECIES[presetKey]?.color : '';
    let baseRamp;
    if (presetKey && (!colorHex || colorHex === presetColor)) {
      baseRamp = HYBRID_RAMPS[presetKey];
    } else {
      const base = parseHex(hex(colorHex, '#7aa2f7'));
      const hi = parseHex(hex(hiHex, '#d6e4ff'));
      const acc = parseHex(hex(accHex, '#475569'));
      const isDark = lum(base) < 0.28;
      const isVeryLight = lum(base) > 0.85;
      const ink = [24, 26, 40];
      baseRamp = {
        darkBody: isDark,
        spec: rgbToHex(mix(hi, [255, 255, 255], isDark ? 0.56 : 0.74)),
        hi: rgbToHex(isDark ? mix(base, hi, 0.36) : isVeryLight ? mix(base, [255, 255, 255], 0.82) : mix(base, hi, 0.55)),
        mid: rgbToHex(base),
        sh: rgbToHex(isDark ? mix(base, [8, 10, 16], 0.45) : mix(base, [34, 28, 56], isVeryLight ? 0.18 : 0.34)),
        ol: rgbToHex(isDark ? mix(hi, [224, 232, 244], 0.68) : mix(base, ink, isVeryLight ? 0.78 : 0.84)),
        skh: rgbToHex(mix(acc, [92, 104, 134], isDark ? 0.25 : 0.42)),
        sk: rgbToHex(mix(acc, [18, 20, 32], isDark ? 0.62 : 0.66)),
        skd: rgbToHex(mix(acc, [8, 10, 18], 0.82)),
      };
    }

    let ol = parseHex(baseRamp.ol);
    if (mode === 'err') ol = mix(ol, [239, 68, 68], 0.78);
    else if (mode === 'wait') ol = mix(ol, [245, 158, 11], 0.54);

    return {
      darkBody: Boolean(baseRamp.darkBody),
      spec: toRgba(baseRamp.spec),
      hi: toRgba(baseRamp.hi),
      mid: toRgba(baseRamp.mid),
      sh: toRgba(baseRamp.sh),
      ol: [ol[0], ol[1], ol[2], 255],
      skh: toRgba(baseRamp.skh),
      sk: toRgba(baseRamp.sk),
      skd: toRgba(baseRamp.skd),
    };
  }

  function ellipsoidIntensity(x, y, cx, cy, rx, ry) {
    const nx = (x + 0.5 - cx) / rx;
    const ny = (y + 0.5 - cy) / ry;
    const rr = Math.min(1, nx * nx + ny * ny);
    const nz = Math.sqrt(Math.max(0, 1 - rr));
    return { I: nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2], nx, ny, nz, rr };
  }

  // Original 22x18 3D normal-shaded facing-left Honeybee
  function renderBeePixels(buf, ramp, queen, mode, frame) {
    const asleep = mode === 'parked' || mode === 'kill';
    const dy = (!asleep && frame === 1) ? -1 : 0;

    // Ground shadow beneath body
    const shY = 16;
    const shStart = dy === -1 ? 6 : 5;
    const shEnd = dy === -1 ? 16 : 17;
    const shCol = [18, 22, 34, 50];
    for (let x = shStart; x <= shEnd; x++) blendPixel(buf, x, shY, shCol);

    // Three volumetric segments facing left: Head -> Thorax -> Rounded Striped Abdomen
    const hx = 6.1, hy = 10.1 + dy, hrx = 3.05, hry = 3.05;
    const tx = 10.3, ty = 10.3 + dy, trx = 2.85, try_ = 3.15;
    const ax = 15.1, ay = 10.6 + dy, arx = 4.25, ary = 3.65;

    const inHead = (x, y) => {
      const nx = (x + 0.5 - hx) / hrx, ny = (y + 0.5 - hy) / hry;
      return nx * nx + ny * ny <= 1;
    };
    const inThorax = (x, y) => {
      const nx = (x + 0.5 - tx) / trx, ny = (y + 0.5 - ty) / try_;
      return nx * nx + ny * ny <= 1;
    };
    const inAbdomen = (x, y) => {
      const nx = (x + 0.5 - ax) / arx, ny = (y + 0.5 - ay) / ary;
      return nx * nx + ny * ny <= 1;
    };
    const inside = (x, y) => inHead(x, y) || inThorax(x, y) || inAbdomen(x, y);

    // 1. Fill 3D normal-shaded body + curved chitin stripes
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (!inside(x, y)) continue;
        if (inHead(x, y)) {
          const { I } = ellipsoidIntensity(x, y, hx, hy, hrx, hry);
          blendPixel(buf, x, y, I > 0.90 ? ramp.spec : I > 0.62 ? ramp.hi : I > 0.16 ? ramp.mid : ramp.sh);
        } else if (inThorax(x, y)) {
          const { I } = ellipsoidIntensity(x, y, tx, ty, trx, try_);
          if (I > 0.72) blendPixel(buf, x, y, ramp.hi);
          else blendPixel(buf, x, y, I > 0.54 ? ramp.skh : I > 0.12 ? ramp.sk : ramp.skd);
        } else {
          const { I, ny } = ellipsoidIntensity(x, y, ax, ay, arx, ary);
          // Wrap-around 3D stripe coordinate curving along vertical normal
          const u = (x + 0.5 - 11.4) - 0.88 * ny * ny;
          const isStripe = Math.floor(u / 1.9) % 2 === 0;
          if (isStripe) {
            blendPixel(buf, x, y, I > 0.58 ? ramp.skh : I > 0.14 ? ramp.sk : ramp.skd);
          } else {
            blendPixel(buf, x, y, I > 0.90 ? ramp.spec : I > 0.62 ? ramp.hi : I > 0.16 ? ramp.mid : ramp.sh);
          }
        }
      }
    }

    // 2. Crisp 4-neighbor 1px outline + tiny stinger tip on tail
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (inside(x, y)) continue;
        if (N4.some(([dx, dy2]) => inside(x + dx, y + dy2))) {
          blendPixel(buf, x, y, ramp.ol);
        }
      }
    }
    blendPixel(buf, 20, 10 + dy, ramp.ol);

    // 3. Cute face (left side): glossy 2x2 eye + rosy cheek
    if (asleep) {
      const lash = ramp.darkBody ? [184, 196, 220, 255] : ramp.ol;
      blendPixel(buf, 4, 10 + dy, lash);
      blendPixel(buf, 5, 10 + dy, lash);
    } else {
      const eyeInk = ramp.darkBody ? [12, 14, 22, 255] : [18, 20, 32, 255];
      const eyeRim = ramp.darkBody ? [146, 168, 206, 255] : eyeInk;
      blendPixel(buf, 4, 9 + dy, [255, 255, 255, 255]);
      blendPixel(buf, 5, 9 + dy, eyeRim);
      blendPixel(buf, 4, 10 + dy, eyeInk);
      blendPixel(buf, 5, 10 + dy, eyeRim);
    }
    blendPixel(buf, 6, 11 + dy, [255, 146, 170, 142]);

    // 4. Double translucent wings above thorax (frame 0 spread / frame 1 flapped)
    const wingEdge = ramp.darkBody ? [168, 188, 224, 205] : [ramp.ol[0], ramp.ol[1], ramp.ol[2], 185];
    const wingFill = [222, 238, 255, 152];
    const wingGlint = [255, 255, 255, 225];
    const wings = (!asleep && frame === 1)
      ? [
          [13, 3, wingEdge], [14, 3, wingGlint], [15, 3, wingEdge],
          [12, 4, wingEdge], [13, 4, wingGlint], [14, 4, wingFill], [15, 4, wingEdge],
          [12, 5, wingFill], [13, 5, wingFill], [14, 5, wingEdge],
          [9, 4, wingEdge], [10, 4, wingGlint], [11, 4, wingGlint],
          [8, 5, wingEdge], [9, 5, wingGlint], [10, 5, wingFill], [11, 5, wingFill], [12, 5, wingEdge],
          [8, 6, wingEdge], [9, 6, wingFill], [10, 6, wingFill], [11, 6, wingEdge],
        ]
      : [
          [14, 2, wingEdge], [15, 2, wingGlint], [16, 2, wingEdge],
          [13, 3, wingEdge], [14, 3, wingGlint], [15, 3, wingFill], [16, 3, wingEdge],
          [13, 4, wingFill], [14, 4, wingFill], [15, 4, wingEdge],
          [10, 3, wingEdge], [11, 3, wingGlint], [12, 3, wingGlint],
          [9, 4, wingEdge], [10, 4, wingGlint], [11, 4, wingFill], [12, 4, wingFill], [13, 4, wingEdge],
          [9, 5, wingEdge], [10, 5, wingFill], [11, 5, wingFill], [12, 5, wingEdge],
          [10, 6, wingEdge], [11, 6, wingEdge],
        ];
    for (let i = 0; i < wings.length; i++) blendPixel(buf, wings[i][0], wings[i][1], wings[i][2]);

    // 5. Golden 3-prong Queen crown OR twin worker antennae
    if (queen) {
      stampMask(buf, 3, 2 + dy, [
        '.k...k.',
        'gKgKgKg',
        'gKARKKg',
        'ggggggg',
      ], {
        k: [255, 246, 178, 255],
        K: [245, 189, 56, 255],
        g: [139, 81, 16, 255],
        R: [244, 63, 94, 255],
        A: [255, 182, 198, 255],
      });
    } else {
      const antCol = ramp.darkBody ? ramp.spec : ramp.ol;
      blendPixel(buf, 4, 5 + dy, antCol);
      blendPixel(buf, 5, 6 + dy, antCol);
      blendPixel(buf, 6, 5 + dy, antCol);
      blendPixel(buf, 7, 6 + dy, antCol);
    }
  }

  // Original 22x18 3D-shaded facing-left Blue Whale for DSH (MIT drawWhaleV4)
  function renderWhalePixels(buf, mode, frame) {
    const asleep = mode === 'parked' || mode === 'kill';
    const err = mode === 'err';
    const wait = mode === 'wait';
    const dy = (!asleep && frame === 1) ? -1 : 0;

    // Ground shadow
    const shCol = [18, 22, 34, 48];
    for (let x = 4; x <= 16; x++) blendPixel(buf, x, 16, shCol);

    let ol = parseHex(WHALE_RAMP.ol);
    if (err) ol = [239, 68, 68];
    else if (wait) ol = mix(ol, [245, 158, 11], 0.65);

    const R = {
      spec: toRgba(WHALE_RAMP.spec),
      hi: toRgba(WHALE_RAMP.hi),
      mid: toRgba(WHALE_RAMP.mid),
      sh: toRgba(WHALE_RAMP.sh),
      ol: [ol[0], ol[1], ol[2], 255],
      bHi: toRgba(WHALE_RAMP.bHi),
      bMid: toRgba(WHALE_RAMP.bMid),
      bSh: toRgba(WHALE_RAMP.bSh),
      eye: toRgba(WHALE_RAMP.eye),
      fin: toRgba(WHALE_RAMP.fin),
      spoutBase: toRgba(WHALE_RAMP.spoutBase),
      spoutMid: toRgba(WHALE_RAMP.spoutMid),
      spoutTip: toRgba(WHALE_RAMP.spoutTip),
    };

    const cx = 8.6, cy = 11.1 + dy, rx = 6.3, ry = 4.5;
    const inBody = (x, y) => {
      const nx = (x + 0.5 - cx) / rx, ny = (y + 0.5 - cy) / ry;
      if (nx * nx + ny * ny <= 1) return true;
      if (x >= 14 && x <= 16 && y >= 10 + dy && y <= 13 + dy) return true;
      if (x === 17 && y >= 10 + dy && y <= 12 + dy) return true;
      return false;
    };
    const flukePts = (!asleep && frame === 1)
      ? [[18, 8 + dy], [19, 7 + dy], [20, 7 + dy], [18, 9 + dy], [19, 8 + dy], [20, 8 + dy], [18, 10 + dy], [19, 9 + dy],
         [18, 11 + dy], [19, 12 + dy], [20, 12 + dy], [18, 12 + dy], [19, 13 + dy]]
      : [[18, 9 + dy], [19, 8 + dy], [20, 8 + dy], [18, 10 + dy], [19, 9 + dy], [20, 9 + dy], [18, 11 + dy],
         [18, 12 + dy], [19, 12 + dy], [20, 13 + dy], [19, 13 + dy]];
    const flukeSet = new Set(flukePts.map(p => `${p[0]},${p[1]}`));
    const inside = (x, y) => inBody(x, y) || flukeSet.has(`${x},${y}`);

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (!inside(x, y)) continue;
        if (flukeSet.has(`${x},${y}`)) {
          blendPixel(buf, x, y, y <= 9 + dy ? R.hi : y <= 11 + dy ? R.mid : R.sh);
          continue;
        }
        const { I } = ellipsoidIntensity(x, y, cx, cy, rx, ry);
        const belly = (y >= 13 + dy && x >= 3 && x <= 12) || (y === 12 + dy && x >= 3 && x <= 7);
        if (belly) {
          blendPixel(buf, x, y, y === 12 + dy ? R.bHi : (x % 3 === 1 && y === 14 + dy) ? R.bSh : R.bMid);
        } else {
          blendPixel(buf, x, y, I > 0.94 ? R.spec : I > 0.72 ? R.hi : I > 0.24 ? R.mid : R.sh);
        }
      }
    }

    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W; x++) {
        if (inside(x, y)) continue;
        if (N4.some(([dx, dy2]) => inside(x + dx, y + dy2))) blendPixel(buf, x, y, R.ol);
      }
    }

    // Side pectoral fin (cyan accent)
    blendPixel(buf, 10, 13 + dy, R.fin);
    blendPixel(buf, 11, 13 + dy, R.fin);
    blendPixel(buf, 11, 14 + dy, R.sh);
    blendPixel(buf, 12, 14 + dy, R.ol);

    // Cute face (left side)
    if (asleep) {
      blendPixel(buf, 4, 10 + dy, R.ol);
      blendPixel(buf, 5, 10 + dy, R.ol);
    } else {
      blendPixel(buf, 4, 9 + dy, R.eye);
      blendPixel(buf, 5, 9 + dy, [255, 255, 255, 255]);
      blendPixel(buf, 4, 10 + dy, R.eye);
      blendPixel(buf, 5, 10 + dy, R.eye);
    }
    blendPixel(buf, 3, 11 + dy, [255, 146, 170, 122]);

    // Iconic water spout on top
    if (!asleep) {
      const sp = frame === 0
        ? [[7, 5 + dy, R.spoutBase], [7, 4 + dy, R.spoutMid], [6, 3 + dy, R.spoutMid], [8, 3 + dy, R.spoutMid], [5, 2 + dy, R.spoutTip], [9, 2 + dy, R.spoutTip]]
        : [[7, 5 + dy, R.spoutBase], [7, 4 + dy, R.spoutMid], [7, 3 + dy, R.spoutMid], [5, 2 + dy, R.spoutMid], [9, 2 + dy, R.spoutMid], [4, 1 + dy, R.spoutTip], [10, 1 + dy, R.spoutTip]];
      for (let i = 0; i < sp.length; i++) blendPixel(buf, sp[i][0], sp[i][1], sp[i][2]);
    } else {
      blendPixel(buf, 7, 5 + dy, R.spoutBase);
    }
  }

  function composePixels(creature, speciesId, colorHex, hiHex, accHex, queen, mode, frame, showBadge = true) {
    const buf = new Uint8ClampedArray(W * H * 4);
    if (creature === 'whale') {
      renderWhalePixels(buf, mode, frame);
    } else {
      const ramp = buildBeeRamp(speciesId, colorHex, hiHex, accHex, queen, mode);
      renderBeePixels(buf, ramp, queen, mode, frame);
    }

    if (mode === 'kill') {
      for (let i = 0; i < buf.length; i += 4) {
        const a = buf[i + 3];
        if (!a) continue;
        const g = Math.round(0.299 * buf[i] + 0.587 * buf[i + 1] + 0.114 * buf[i + 2]);
        const slate = Math.round(g * 0.55 + 62);
        buf[i] = slate;
        buf[i + 1] = slate + 4;
        buf[i + 2] = Math.min(255, slate + 14);
        buf[i + 3] = Math.round(a * 0.56);
      }
    }

    if (showBadge) {
      if (mode === 'parked' && !queen) {
        stampMask(buf, 18, 1, SLEEP_Z, { Z: [148, 163, 184, 240] });
      } else if (mode === 'err') {
        stampMask(buf, 18, 13, ERR_DOT, {
          q: [127, 29, 29, 255],
          X: [239, 68, 68, 255],
          S: [255, 255, 255, 255],
        });
      } else if (mode === 'wait') {
        stampMask(buf, 18, 13, WAIT_DOT, {
          n: [120, 53, 15, 255],
          Y: [245, 158, 11, 255],
          S: [255, 255, 255, 255],
        });
      }
    }

    return buf;
  }

  function rgbaCss(r, g, b, a) {
    return a >= 255 ? `rgb(${r},${g},${b})` : `rgba(${r},${g},${b},${(a / 255).toFixed(3)})`;
  }

  function extractPixelRuns(buf) {
    const runs = [];
    for (let y = 0; y < H; y++) {
      for (let x = 0; x < W;) {
        const idx = (y * W + x) * 4;
        const a = buf[idx + 3];
        if (!a) { x++; continue; }
        const r = buf[idx], g = buf[idx + 1], b = buf[idx + 2];
        let len = 1;
        while (x + len < W) {
          const nIdx = (y * W + x + len) * 4;
          if (buf[nIdx] !== r || buf[nIdx + 1] !== g || buf[nIdx + 2] !== b || buf[nIdx + 3] !== a) break;
          len++;
        }
        runs.push([x, y, len, rgbaCss(r, g, b, a)]);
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
  function getSpriteAsset(creature, speciesId, colorHex, hiHex, accHex, queen, stateOrPhase, explicitPhase, showBadge = true) {
    const isPhaseNum = stateOrPhase === 0 || stateOrPhase === 1;
    const mode = isPhaseNum ? 'norm' : modeFromState(stateOrPhase);
    const frame = explicitPhase !== undefined ? (explicitPhase ? 1 : 0) : (stateOrPhase === 1 ? 1 : 0);
    const key = `${creature}|${speciesId}|${colorHex}|${hiHex}|${accHex}|${queen ? 1 : 0}|${mode}|${frame}|${showBadge ? 1 : 0}`;
    const hit = cache.get(key);
    if (hit) return hit;

    const buf = composePixels(creature, speciesId, colorHex, hiHex, accHex, queen, mode, frame, showBadge);
    const runs = extractPixelRuns(buf);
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
          img.data.set(buf);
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
    const asset = getSpriteAsset(sp.creature, sp.id, sp.color, sp.highlight, sp.accent, isQueen, state, phase);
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
    return getSpriteAsset(creature, sp.id, sp.color, sp.highlight, acc, isQueen, st, ph).src;
  }

  function tileBgForEngine(engineId, colorHex) {
    const isQueen = engineId === 'coordinator' || engineId === 'queen';
    const sp = resolveSpecies(engineId, colorHex, isQueen);
    let c = parseHex(sp.color);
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
    const buf = composePixels(creature, sp.id, sp.color, sp.highlight, hex(cfg.accent, sp.accent), isQueen, mode, frame);
    const runs = extractPixelRuns(buf);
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

  function render({ visual = {}, status = 'landed', queen = false, size = 'md', engine = '', name = '', taskState = '', badge = true } = {}) {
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
    const showBadge = badge !== false;

    const inner = resolvedState === 'working'
      ? layerHtml(getSpriteAsset(creature, sp.id, colorHex, hiHex, accHex, isQueen, 'working', 0, showBadge), 'cf-f0')
        + layerHtml(getSpriteAsset(creature, sp.id, colorHex, hiHex, accHex, isQueen, 'working', 1, showBadge), 'cf-f1')
      : layerHtml(getSpriteAsset(creature, sp.id, colorHex, hiHex, accHex, isQueen, resolvedState, 0, showBadge), 'cf-f0');

    return `<span class="creature-frame creature-${sz} is-${resolvedState}${isQueen ? ' is-queen' : ''} is-${creature}" aria-hidden="true">${inner}</span>`;
  }

  const rootGlobal = typeof window !== 'undefined' ? window : globalThis;
  const spriteHelpers = { beeSrc, beeSrcForEngine, tileBgForEngine, drawBee, setMemberMeta };
  rootGlobal.BetterSwarmCreatures = { render, setMotionPaused, ...spriteHelpers, W, H };
  rootGlobal.SwarmHive = Object.assign(rootGlobal.SwarmHive || {}, spriteHelpers);
})();
