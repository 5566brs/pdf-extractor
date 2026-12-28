#!/usr/bin/env node
// Bundles the app into a single self-contained dist/index.html.
// No dependencies: the modules are concatenated in dependency order, with
// import/export syntax stripped, then inlined together with the stylesheet.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = dirname(fileURLToPath(import.meta.url));
const ORDER = ['parser.js', 'filters.js', 'ccitt.js', 'crypto.js', 'document.js',
  'image.js', 'text.js', 'resources.js', 'zip.js', 'app.js'];

const declared = new Map();
const chunks = [];

for (const file of ORDER) {
  let src = readFileSync(join(root, 'js', file), 'utf8');

  // drop import statements (single- and multi-line)
  src = src.replace(/^import\s+[\s\S]*?from\s*['"][^'"]+['"];\s*$/gm, '');
  // drop bare re-export lists
  src = src.replace(/^export\s*\{[^}]*\};\s*$/gm, '');
  // strip the export keyword from declarations
  src = src.replace(/^export\s+(?=(async\s+)?(function|class|const|let|var)\b)/gm, '');

  for (const m of src.matchAll(/^(?:async\s+)?(?:function|class|const|let|var)\s+([A-Za-z_$][\w$]*)/gm)) {
    const name = m[1];
    if (declared.has(name)) {
      throw new Error(`duplicate top-level name "${name}" in ${file} (also in ${declared.get(name)})`);
    }
    declared.set(name, file);
  }

  chunks.push(`/* ===== ${file} ===== */\n${src.trim()}\n`);
}

const css = readFileSync(join(root, 'styles.css'), 'utf8');
let html = readFileSync(join(root, 'index.html'), 'utf8');

html = html.replace('<link rel="stylesheet" href="styles.css">', `<style>\n${css}\n</style>`);
html = html.replace('<script type="module" src="js/app.js"></script>',
  `<script type="module">\n${chunks.join('\n')}\n</script>`);

mkdirSync(join(root, 'dist'), { recursive: true });
writeFileSync(join(root, 'dist', 'index.html'), html);
console.log('dist/index.html written -', (Buffer.byteLength(html) / 1024).toFixed(1), 'KB,',
  declared.size, 'top-level declarations');
