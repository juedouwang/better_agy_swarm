import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync, mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { Script } from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSafeId, assertSafeId, isSafeMemberName, isPathInside, getDataRoot, getConcurrencyRoot } from '../../src/l0-foundation/paths.mjs';
import { stripHostInternalEnv, redactEnvMap } from '../../src/l0-foundation/redact.mjs';
import { createMcpHandler, EAGER_TOOL_NAMES, getPublicTools } from '../../src/l3-surfaces/mcp-server.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = file => readFileSync(path.join(root, file), 'utf8');
const readJson = file => JSON.parse(read(file));
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
}
function imports(file) {
  const source = readFileSync(file, 'utf8');
  return [...source.matchAll(/(?:\b(?:import|export)\s+(?:[^'";]*?\s+from\s*)?|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)].map(match => match[1]);
}
const sources = [...files(path.join(root, 'src')), ...files(path.join(root, 'bin')), ...files(path.join(root, 'sidecars'))].filter(file => /\.(?:m?js)$/.test(file));
test('Gate 1 — package contract and zero external dependencies', () => {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json')));
  assert.equal(pkg.name, 'better-agy-swarm');
  assert.equal(pkg.version, '0.6.0');
  assert.equal(pkg.private, undefined);
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');
  assert.equal(existsSync(path.join(root, 'LICENSE')), true);
  assert.deepEqual(pkg.engines, { node: '>=20.0.0' });
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0);
  assert.equal(Object.keys(pkg.devDependencies || {}).length, 0);
  assert.deepEqual(pkg.bin, { bswarm: './bin/bswarm' });
  for (const file of [...sources, ...files(path.join(root, 'scripts'))]) for (const specifier of imports(file)) {
    if (specifier === 'sidecar_sdk' && file.replaceAll('\\', '/').includes('/sidecars/board/')) continue;
    assert.ok(specifier.startsWith('node:') || specifier.startsWith('.'), `${file}: ${specifier}`);
    if (specifier.startsWith('.')) assert.ok(isPathInside(root, path.resolve(path.dirname(file), specifier)));
  }
});
test('Gate 2 — strict unidirectional imports allowing same-layer siblings', () => {
  for (const file of sources) {
    const norm = file.replaceAll('\\', '/');
    if (norm.includes('/sidecars/board/ui/')) continue;
    const sourceLevel = (norm.includes('/bin/') || norm.includes('/sidecars/')) ? 3 : Number(norm.match(/\/l([0-3])-/)?.[1]);
    assert.ok(Number.isInteger(sourceLevel), file);
    for (const specifier of imports(file)) {
      if (specifier.startsWith('node:') || specifier === 'sidecar_sdk') continue;
      const target = path.resolve(path.dirname(file), specifier).replaceAll('\\', '/');
      const targetLevel = (norm.includes('/sidecars/') && target.includes('/sidecars/')) ? 3 : Number(target.match(/\/l([0-3])-/)?.[1]);
      assert.ok(Number.isInteger(targetLevel) && targetLevel <= sourceLevel, `${file} -> ${target}`);
    }
  }
});
test('Gate 3 — offline Sidecar UI, valid scripts and 600 KB asset budget', () => {
  const assets = files(path.join(root, 'sidecars/board/ui'));
  assert.ok(assets.reduce((bytes, file) => bytes + Buffer.byteLength(readFileSync(file)), 0) < 600 * 1024);
  const definedSwTokens = new Set();
  for (const cssFile of ['sidecars/board/ui/styles.css', 'sidecars/board/ui/bswarm-ext.css']) {
    const stripped = read(cssFile).replace(/\/\*[\s\S]*?\*\//g, '');
    for (const match of stripped.matchAll(/(?:^|[{;\s])(--sw-[a-z0-9_-]+)\s*:/gi)) {
      definedSwTokens.add(match[1]);
    }
  }
  assert.ok(definedSwTokens.size > 0, 'Expected --sw-* custom properties to be defined in Sidecar CSS');
  for (const file of assets) {
    const text = readFileSync(file, 'utf8');
    assert.doesNotMatch(text, /<(?:script|link)\b[^>]*(?:https?:)?\/\//i);
    assert.doesNotMatch(text, /@import\b|\beval\s*\(|\bnew\s+Function\s*\(/i);
    if (file.endsWith('.js')) assert.doesNotThrow(() => new Script(text, { filename: file }));
    if (file.endsWith('.css') || file.endsWith('.js')) {
      const scanText = file.endsWith('.css') ? text.replace(/\/\*[\s\S]*?\*\//g, '') : text;
      for (const match of scanText.matchAll(/\bvar\(\s*(--sw-[a-z0-9_-]+)/gi)) {
        assert.ok(definedSwTokens.has(match[1]), `Undefined CSS token ${match[1]} referenced in ${path.relative(root, file)}`);
      }
    }
  }
  assert.equal(readJson('package.json').scripts['build:ui'], undefined);
});
test('Gate 4 — IDs, repository boundaries and environment hygiene', () => {
  for (const id of ['../', '/', '\\', 'UPPER', 'a..b', '.', '..', 'a\0b', 'a\n', 'a\r', '', 'a'.repeat(65), '-bad']) {
    assert.equal(isSafeId(id), false, id);
    assert.throws(() => assertSafeId(id));
  }
  for (const id of ['swarm-1', 'a.b_c', 'a'.repeat(64)]) assert.equal(isSafeId(id), true);
  for (const name of ['all', 'coordinator', 'coordinator-1', 'Bad', 'a.b', 'a\n', 'a'.repeat(33)]) assert.equal(isSafeMemberName(name), false);
  assert.ok(isSafeMemberName('fix-1'));
  const temp = mkdtempSync(path.join(tmpdir(), 'bswarm-gate-'));
  try {
    const inside = path.join(temp, 'inside');
    mkdirSync(inside);
    const linkType = process.platform === 'win32' ? 'junction' : undefined;
    symlinkSync(tmpdir(), path.join(inside, 'escape'), linkType);
    symlinkSync(path.join(temp, 'missing'), path.join(inside, 'dangling'), linkType);
    assert.ok(isPathInside(inside, path.join(inside, 'new', 'file')));
    for (const target of [inside, path.join(inside, '..', 'outside'), path.join(inside, 'escape', 'file'), path.join(inside, 'dangling', 'file')]) {
      assert.equal(isPathInside(inside, target), false, target);
    }
    assert.equal(getDataRoot({ BSWARM_DATA_DIR: inside, PLUGIN_DATA: temp }), inside);
    assert.equal(getDataRoot({ PLUGIN_DATA: temp }), temp);
    assert.equal(getDataRoot({ HOME: temp }), path.join(temp, '.gemini', 'antigravity', 'plugin_data', 'better-agy-swarm'));
    assert.equal(getDataRoot({ USERPROFILE: temp }), path.join(temp, '.gemini', 'antigravity', 'plugin_data', 'better-agy-swarm'));
    assert.equal(getConcurrencyRoot({ BSWARM_DATA_DIR: inside }), path.join(inside, 'slots'));
  } finally { rmSync(temp, { recursive: true, force: true }); }
  const env = { PATH: '/bin', ANOTHER: 'visible', ANTiGRAVITY_CSRF_TOKEN: 'secret', ANTIGRAVITY_LS_ADDRESS: 'internal', ANTIGRAVITY_CONVERSATION_ID: 'conv', AGY_TOKEN: 'host', GEMINI_API_KEY: 'user-key', BSWARM_WORKER: '0' };
  const clean = stripHostInternalEnv(env);
  assert.deepEqual(clean, { PATH: '/bin', ANOTHER: 'visible', GEMINI_API_KEY: 'user-key', BSWARM_WORKER: '1' });
  const redacted = redactEnvMap({ ...env, PASSWORD: 'password', Authorization: 'bearer', PRIVATE_KEY: 'private' });
  for (const key of ['ANTiGRAVITY_CSRF_TOKEN', 'AGY_TOKEN', 'GEMINI_API_KEY', 'PASSWORD', 'Authorization', 'PRIVATE_KEY']) assert.equal(redacted[key], '[REDACTED]');
  assert.equal(redacted.PATH, '/bin');
  assert.equal(env.BSWARM_WORKER, '0');
  for (const file of sources) {
    if (file.includes(`${path.sep}ui${path.sep}`)) continue;
    const text = readFileSync(file, 'utf8');
    const rel = path.relative(root, file);
    for (const match of text.matchAll(/(?<![.\w])(?:spawn|spawnSync|spawnImpl|execFile|execFileSync|execFileAsync|execute)\s*\(/g)) {
      const start = match.index + match[0].length - 1;
      let depth = 0, end = start;
      for (let i = start; i < text.length; i++) {
        const ch = text[i];
        if (ch === '(') depth++;
        else if (ch === ')' && --depth === 0) { end = i + 1; break; }
      }
      const callText = text.slice(match.index, end);
      assert.match(callText, /\bwindowsHide\s*:\s*true\b/, `${rel} child_process call missing windowsHide: true -> ${callText.slice(0, 120)}`);
    }
  }
});

test('Gate 4 — official board & wake sidecar manifest', () => {
  const manifest = readJson('sidecars/board/sidecar.json');
  assert.equal(manifest.command, 'node');
  assert.deepEqual(manifest.args, ['main.mjs']);
  assert.equal(manifest.restart_policy, 'always');
  assert.equal(manifest.has_web_ui, true);
  assert.equal(manifest.ui_config?.views?.[0]?.entrypoint, 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
  assert.ok(sources.includes(path.join(root, 'sidecars/board/main.mjs')));
});

function checkLogo(file) {
  assert.ok(isPathInside(root, path.resolve(root, file)));
  assert.equal(path.extname(file), '.svg');
  const stack = [];
  let rootCount = 0;
  // The logo uses only inline SVG shapes with literal, double-quoted attributes.
  const remaining = read(file).replace(/<(\/?)(svg|g|path|circle)((?:\s+[\w-]+="[^"<>&]*")*)\s*(\/?)>/g,
    (_, end, name, attributes, selfClosing) => {
      if (end) {
        assert.equal(attributes + selfClosing, '');
        assert.equal(stack.pop(), name);
      } else {
        if (stack.length === 0) {
          assert.equal(name, 'svg');
          assert.match(attributes, /\bxmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
          assert.match(attributes, /\bviewBox="0 0 128 128"/);
          rootCount++;
        } else {
          assert.notEqual(name, 'svg');
          assert.doesNotMatch(attributes, /(?:https?:|href\s*=|url\s*\()/i);
        }
        const names = [...attributes.matchAll(/\s+([\w-]+)=/g)].map(match => match[1]);
        assert.equal(names.length, new Set(names).size);
        if (!selfClosing) stack.push(name);
      }
      return '';
    });
  assert.equal(remaining.trim(), '', 'Invalid SVG markup');
  assert.deepEqual(stack, []);
  assert.equal(rootCount, 1);
}

test('Gate 4 — Antigravity v1 plugin manifest and offline SVG logo', () => {
  const manifest = readJson('plugin.json');
  const pkg = readJson('package.json');
  const keys = ['\$schema', 'name', 'displayName', 'version', 'description', 'logo',
    'suggestedPrompts', 'author', 'homepage', 'repository', 'license', 'keywords'];
  assert.deepEqual(Object.keys(manifest).sort(), keys.sort());
  assert.equal(manifest.$schema, 'https://antigravity.google/schemas/v1/plugin.json');
  assert.match(manifest.name, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
  assert.equal(manifest.name, pkg.name);
  assert.match(manifest.displayName, /^\S/);
  assert.doesNotMatch(manifest.displayName, /^(Antigravity|Gemini|Claude|Cursor)/i);
  assert.equal(manifest.version, pkg.version);
  for (const field of ['description', 'logo', 'homepage', 'repository', 'license']) {
    assert.match(manifest[field], /\S/);
  }
  assert.equal(manifest.license, pkg.license);
  assert.deepEqual(Object.keys(manifest.author).sort(), ['name', 'url']);
  assert.match(manifest.author.name, /\S/);
  for (const url of [manifest.author.url, manifest.homepage, manifest.repository]) {
    assert.equal(new URL(url).protocol, 'https:');
  }
  assert.ok(Array.isArray(manifest.suggestedPrompts) && manifest.suggestedPrompts.length <= 3);
  assert.ok(Array.isArray(manifest.keywords));
  for (const value of [...manifest.suggestedPrompts, ...manifest.keywords]) assert.match(value, /\S/);
  checkLogo(manifest.logo);
});

test('Gate 4 — MCP server uses host plugin path variables and bounded eager flat schemas', () => {
  const manifest = readJson('mcp_config.json');
  const server = 'src/l3-surfaces/mcp-server.mjs';
  assert.deepEqual(manifest, {
    mcpServers: {
      bswarm: {
        command: 'node',
        args: ['${PLUGIN_ROOT}/' + server],
        env: { BSWARM_DATA_DIR: '${PLUGIN_DATA}' },
        tools: {
          bswarm: { eager: true },
          bswarm_board: { eager: true },
          bswarm_batch: { eager: true },
        },
      },
    },
  });
  assert.ok(sources.includes(path.join(root, server)));
  const publicTools = getPublicTools();
  const eagerTools = publicTools.filter(t => EAGER_TOOL_NAMES.includes(t.name));
  assert.equal(eagerTools.length, 3);
  let totalEagerBytes = 0;
  for (const t of eagerTools) {
    const serialized = JSON.stringify({ name: t.name, description: t.description, parameters: t.inputSchema });
    const bytes = Buffer.byteLength(serialized, 'utf8');
    assert.ok(bytes <= 1280, `Eager tool ${t.name} schema ${bytes}B exceeds 1280B eviction cap`);
    assert.equal(bytes, { bswarm: 1263, bswarm_board: 821, bswarm_batch: 1126 }[t.name], `Schema snapshot changed for ${t.name}`);
    totalEagerBytes += bytes;
    for (const [key, prop] of Object.entries(t.inputSchema.properties || {})) {
      if (prop.type === 'array') {
        assert.notEqual(prop.items?.type, 'object', `Eager tool ${t.name}.${key} must not contain nested object arrays`);
      }
    }
  }
  assert.ok(totalEagerBytes <= 3210, `Total eager schema ${totalEagerBytes}B exceeds 3210B budget`);
});

test('Gate 4 — coordinator skill and routing frontmatter', () => {
  for (const [file, expected] of [
    ['skills/bswarm/SKILL.md', { name: 'bswarm', compatibility: 'Node.js >= 20, git' }],
    ['rules/bswarm-routing.md', { trigger: 'model_decision' }],
  ]) {
    const header = read(file).match(/^---\r?\n([\s\S]+?)\r?\n---\r?\n/)?.[1];
    assert.ok(header, file);
    const entries = header.split(/\r?\n/).map(line => {
      const match = line.match(/^([a-z]+): (\S.*)$/);
      assert.ok(match, line);
      return match.slice(1);
    });
    const { description, ...fields } = Object.fromEntries(entries);
    assert.equal(entries.length, Object.keys(expected).length + 1);
    assert.match(description, /\S/);
    assert.deepEqual(fields, expected);
    if (fields.name) assert.equal(fields.name, path.basename(path.dirname(file)));
  }
});
