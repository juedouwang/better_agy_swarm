import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const source = path.join(root, 'src/l3-surfaces/ui');
const output = path.join(root, 'dist/board.html');
const check = process.argv.includes('--check');
const read = file => readFileSync(path.join(source, file), 'utf8').replaceAll('\r\n', '\n').trimEnd();

function inject(html, placeholder, block) {
  if (html.split(placeholder).length !== 2) throw new Error('Expected one ' + placeholder + ' placeholder');
  return html.replace(placeholder, () => block);
}

function bundle() {
  // These modules use named declarations and single-line imports. The outer scope
  // keeps their shared bindings private once the imports and exports are removed.
  const modules = ['mcp-bridge.js', 'graph.js', 'app.js'].map(file => read(file)
    .replace(/^import [^\n]+\n/gm, '')
    .replace(/^export (?=(?:async )?function |const |class )/gm, ''));
  const css = read('styles.css');
  const js = ['(() => {', "'use strict';", ...modules, '})();'].join('\n\n');
  if (/<\/style\b/i.test(css) || /<\/script\b/i.test(js)) {
    throw new Error('Source contains an inline HTML closing tag');
  }
  let html = inject(read('index.html'), '<!-- INLINE_STYLE -->', '<style>\n' + css + '\n</style>');
  html = inject(html, '<!-- INLINE_SCRIPT -->', '<script>\n' + js + '\n</script>');
  return html + '\n';
}

function verify(html) {
  if (Buffer.byteLength(html) >= 150 * 1024) throw new Error('Board HTML must be smaller than 150 KiB');
  const markup = html.replace(/(<script\b[^>]*>)[\s\S]*?<\/script\s*>/gi, '$1');
  if (/<(?:script|link|img|iframe|source)\b[^>]*(?:https?:)?\/\//i.test(markup) ||
      /@import\b/i.test(markup) || /url\(\s*['"]?(?:https?:)?\/\//i.test(markup)) {
    throw new Error('Board HTML contains an external asset or CSS import');
  }
  if (/\beval\s*\(|\bnew\s+Function\s*\(/.test(html)) throw new Error('Board HTML contains dynamic code execution');
}

try {
  const html = bundle();
  verify(html);
  if (check) {
    const current = readFileSync(output);
    verify(current.toString('utf8'));
    if (!current.equals(Buffer.from(html))) throw new Error('dist/board.html is stale. Run npm run build:ui.');
  } else {
    mkdirSync(path.dirname(output), { recursive: true });
    writeFileSync(output, html);
  }
  console.log('dist/board.html: ' + Buffer.byteLength(html) + ' bytes');
} catch (error) {
  console.error(error.code === 'ENOENT' && error.path === output
    ? 'dist/board.html is missing. Run npm run build:ui.'
    : error.message);
  process.exitCode = 1;
}
