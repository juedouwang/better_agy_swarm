import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, mkdtempSync, mkdirSync, symlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { execFileSync } from 'node:child_process';
import { Script } from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isSafeId, assertSafeId, isSafeMemberName, isPathInside, getDataRoot } from '../../src/l0-foundation/paths.mjs';
import { stripHostInternalEnv, redactEnvMap } from '../../src/l0-foundation/redact.mjs';
import { createMcpHandler } from '../../src/l3-surfaces/mcp-server.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
function files(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap(entry => entry.isDirectory()
    ? files(path.join(dir, entry.name)) : [path.join(dir, entry.name)]);
}
function imports(file) {
  const source = readFileSync(file, 'utf8');
  return [...source.matchAll(/(?:\b(?:import|export)\s+(?:[^'";]*?\s+from\s*)?|\bimport\s*\(\s*|\brequire\s*\(\s*)['"]([^'"]+)['"]/g)].map(match => match[1]);
}
const sources = [...files(path.join(root, 'src')), ...files(path.join(root, 'bin')), ...files(path.join(root, 'sidecars'))].filter(file => !file.endsWith('.json'));
test('Gate 1 — package contract and zero external dependencies', () => {
  const pkg = JSON.parse(readFileSync(path.join(root, 'package.json')));
  assert.equal(pkg.name, 'better-agy-swarm');
  assert.equal(pkg.version, '0.1.0');
  assert.equal(pkg.type, 'module');
  assert.equal(pkg.license, 'MIT');
  assert.deepEqual(pkg.engines, { node: '>=20.0.0' });
  assert.equal(Object.keys(pkg.dependencies || {}).length, 0);
  assert.equal(Object.keys(pkg.devDependencies || {}).length, 0);
  assert.deepEqual(pkg.bin, { bswarm: './bin/bswarm' });
  for (const file of [...sources, ...files(path.join(root, 'scripts'))]) for (const specifier of imports(file)) {
    assert.ok(specifier.startsWith('node:') || specifier.startsWith('.'), `${file}: ${specifier}`);
    if (specifier.startsWith('.')) assert.ok(isPathInside(root, path.resolve(path.dirname(file), specifier)));
  }
});
test('Gate 2 — strict unidirectional imports allowing same-layer siblings', () => {
  for (const file of sources) {
    const sourceLevel = (file.includes('/bin/') || file.includes('/sidecars/')) ? 3 : Number(file.match(/\/l([0-3])-/)?.[1]);
    assert.ok(Number.isInteger(sourceLevel), file);
    for (const specifier of imports(file)) {
      if (specifier.startsWith('node:')) continue;
      const target = path.resolve(path.dirname(file), specifier);
      const targetLevel = Number(target.match(/\/l([0-3])-/)?.[1]);
      assert.ok(Number.isInteger(targetLevel) && targetLevel <= sourceLevel, `${file} -> ${target}`);
    }
  }
});
test('Gate 3 — deterministic offline UI bundle and exact MCP resource bytes', async () => {
  const builder = path.join(root, 'scripts/build-ui.mjs');
  const output = path.join(root, 'dist/board.html');
  const build = (...args) => execFileSync(process.execPath, [builder, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  build('--check');
  const initial = readFileSync(output);
  build();
  const rebuilt = readFileSync(output);
  assert.deepEqual(rebuilt, initial);
  build('--check');

  const html = rebuilt.toString('utf8');
  assert.ok(Buffer.byteLength(html) < 150 * 1024);
  assert.doesNotMatch(html, /<(?:script|link)\b[^>]*(?:https?:)?\/\//i);
  assert.doesNotMatch(html, /@import\b|\beval\s*\(|\bnew\s+Function\s*\(/i);
  const scripts = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script\s*>/gi)];
  assert.equal(scripts.length, 1);
  assert.doesNotThrow(() => new Script(scripts[0][1], { filename: 'board.html' }));

  const handle = createMcpHandler({ env: {} });
  const uri = 'ui://better-agy-swarm/board.html';
  const response = await handle({ jsonrpc: '2.0', id: 1, method: 'resources/read', params: { uri } });
  const [resource] = response.result.contents;
  assert.equal(resource.mimeType, 'text/html;profile=mcp-app');
  assert.deepEqual(Buffer.from(resource.text), rebuilt);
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
    symlinkSync(tmpdir(), path.join(inside, 'escape'));
    symlinkSync(path.join(temp, 'missing'), path.join(inside, 'dangling'));
    assert.ok(isPathInside(inside, path.join(inside, 'new', 'file')));
    for (const target of [inside, path.join(inside, '..', 'outside'), path.join(inside, 'escape', 'file'), path.join(inside, 'dangling', 'file')]) {
      assert.equal(isPathInside(inside, target), false, target);
    }
    assert.equal(getDataRoot({ BSWARM_DATA_DIR: inside, PLUGIN_DATA: temp }), inside);
    assert.equal(getDataRoot({ PLUGIN_DATA: temp }), temp);
  } finally { rmSync(temp, { recursive: true, force: true }); }
  const env = { PATH: '/bin', ANOTHER: 'visible', ANTiGRAVITY_CSRF_TOKEN: 'secret', ANTIGRAVITY_LS_ADDRESS: 'internal', ANTIGRAVITY_CONVERSATION_ID: 'conv', AGY_TOKEN: 'host', GEMINI_API_KEY: 'user-key', BSWARM_WORKER: '0' };
  const clean = stripHostInternalEnv(env);
  assert.deepEqual(clean, { PATH: '/bin', ANOTHER: 'visible', GEMINI_API_KEY: 'user-key', BSWARM_WORKER: '1' });
  const redacted = redactEnvMap({ ...env, PASSWORD: 'password', Authorization: 'bearer', PRIVATE_KEY: 'private' });
  for (const key of ['ANTiGRAVITY_CSRF_TOKEN', 'AGY_TOKEN', 'GEMINI_API_KEY', 'PASSWORD', 'Authorization', 'PRIVATE_KEY']) assert.equal(redacted[key], '[REDACTED]');
  assert.equal(redacted.PATH, '/bin');
  assert.equal(env.BSWARM_WORKER, '0');
});

test('Gate 4 — official wake sidecar manifest', () => {
  const manifest = JSON.parse(readFileSync(path.join(root, 'sidecars/wake/sidecar.json'), 'utf8'));
  assert.deepEqual(manifest, {
    command: 'node', args: ['main.mjs'], restart_policy: 'always', display_name: 'Better Swarm Wake',
    description: 'Event-driven board watcher that wakes the Antigravity coordinator via agentapi when external CLI workers post @coordinator updates or encounter errors.',
  });
  assert.ok(sources.includes(path.join(root, 'sidecars/wake/main.mjs')));
});
