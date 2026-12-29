// Guardrails for the renderer ASAR diet:
// 1. lucide-icons-plugin packs every dynamic Lucide icon + alias into one lazy
//    data chunk without dropping any icon name or leaving React `key` attrs.
// 2. codeHighlightLangs keeps curated developer grammars + all EXTRA_ALIASES
//    targets while excluding heavy exotic grammars that bloated dist/assets.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { extractLucideCatalog, durangoLucideIconsPlugin } from './lucide-icons-plugin.mjs';

const codeRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { EXTRA_ALIASES, resolveGrammar } = await import('../src/app/codeHighlightEngine.ts');
const curatedLangs = await import('../src/app/codeHighlightLangs.ts');
const { filenameLanguageMap, extensionLanguageMap } = await import('../src/app/language.ts');

// 1. Lucide single-chunk catalog matches every dynamic icon import cleanly.
const catalog = await extractLucideCatalog();
const { iconNames: upstreamNames } = await import('lucide-react/dynamic');
assert.deepEqual(
  [...new Set(catalog.iconNames)].sort(),
  [...new Set(upstreamNames)].sort(),
  'extracted Lucide iconNames must match lucide-react/dynamic 1:1',
);
assert.ok(Object.keys(catalog.icons).length >= 1400, `expected >= 1400 canonical icons`);

// Determinism: a second extraction produces identical serialized key order.
const catalogAgain = await extractLucideCatalog();
assert.equal(
  JSON.stringify({ icons: catalog.icons, aliases: catalog.aliases }),
  JSON.stringify({ icons: catalogAgain.icons, aliases: catalogAgain.aliases }),
  'Lucide catalog JSON must be byte-for-byte deterministic',
);

const nameSet = new Set(catalog.iconNames);
for (const sample of ['snowflake', 'sun', 'moon', 'cloud-snow', 'sparkles', 'alarm-check']) {
  assert.ok(nameSet.has(sample), `expected Lucide icon "${sample}" in iconNames`);
  const canonical = catalog.aliases[sample] ?? sample;
  const nodes = catalog.icons[canonical];
  assert.ok(Array.isArray(nodes) && nodes.length > 0, `expected SVG nodes for "${sample}" (-> "${canonical}")`);
}

for (const name of catalog.iconNames) {
  const canonical = catalog.aliases[name] ?? name;
  assert.ok(catalog.icons[canonical], `every name "${name}" must resolve to a canonical icon "${canonical}"`);
}

for (const [canonical, nodes] of Object.entries(catalog.icons)) {
  for (const [tag, attrs] of nodes) {
    assert.equal(typeof tag, 'string', `${canonical}: node tag must be string`);
    assert.equal('key' in attrs, false, `${canonical}: stripped React key attribute`);
    for (const attr of Object.keys(attrs)) {
      if (!attr.startsWith('aria-') && !attr.startsWith('data-')) {
        assert.equal(attr.includes('-'), false, `${canonical}: SVG attr "${attr}" must be camelCased for React`);
      }
    }
  }
}

// Virtual plugin resolves and emits valid JS modules for both virtual ids.
const plugin = durangoLucideIconsPlugin();
const namesId = plugin.resolveId('virtual:durango-lucide-names');
const dataId = plugin.resolveId('virtual:durango-lucide-data');
assert.ok(namesId && dataId);
assert.equal(plugin.resolveId('virtual:unrelated'), null);
const namesCode = await plugin.load(namesId);
const dataCode = await plugin.load(dataId);
assert.ok(namesCode.includes('export const iconNames = JSON.parse('));
assert.ok(dataCode.includes('export const lucideCatalog = JSON.parse('));

// 2. Curated Shiki languages: every EXTRA_ALIASES target resolves and loads,
//    and heavy exotic grammars stay excluded.
assert.ok(
  curatedLangs.bundledLanguagesInfo.length >= 75 && curatedLangs.bundledLanguagesInfo.length <= 120,
  `expected curated language count in [75, 120], got ${curatedLangs.bundledLanguagesInfo.length}`,
);

for (const [alias, target] of Object.entries(EXTRA_ALIASES)) {
  assert.equal(
    resolveGrammar(alias, curatedLangs),
    target,
    `EXTRA_ALIASES "${alias}" -> "${target}" must resolve in curatedShikiLangs`,
  );
  assert.equal(typeof curatedLangs.bundledLanguages[target], 'function', `loader exists for "${target}"`);
}

for (const excluded of ['emacs-lisp', 'wolfram', 'vue-vine', 'angular-ts', 'typst', 'asciidoc', 'fortran-free-form']) {
  assert.equal(resolveGrammar(excluded, curatedLangs), null, `heavy exotic grammar "${excluded}" should stay excluded`);
}

// Prototype keys and messy casing/whitespace resolve safely.
for (const protoKey of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
  assert.equal(resolveGrammar(protoKey, curatedLangs), null, `prototype key "${protoKey}" must resolve to null`);
}
assert.equal(resolveGrammar('  Py  ', curatedLangs), 'python');
assert.equal(resolveGrammar('DOCKERFILE', curatedLangs), 'docker');
assert.equal(resolveGrammar(' C++ ', curatedLangs), 'cpp');

// Verify every curated loader resolves cleanly to a valid Shiki grammar array.
await Promise.all(
  curatedLangs.bundledLanguagesInfo.map(async ({ id }) => {
    const loader = curatedLangs.bundledLanguages[id];
    assert.equal(typeof loader, 'function', `missing loader for "${id}"`);
    const mod = await loader();
    const list = Array.isArray(mod) ? mod : mod?.default;
    assert.ok(Array.isArray(list) && list.length > 0, `loader for "${id}" returned invalid grammar`);
  }),
);

// 3. Every language mapped in src/app/language.ts (other than plaintext) has a
//    lazy loader in src/MonacoEditor.tsx, and MonacoEditor does not statically
//    import json/monaco.contribution or language definitions.
const monacoSource = fs.readFileSync(path.join(codeRoot, 'src', 'MonacoEditor.tsx'), 'utf8');
assert.equal(
  /^\s*import\s+['"]monaco-editor\/(?:language|languages)\//m.test(monacoSource),
  false,
  'MonacoEditor.tsx must load Monaco language contributions lazily, not statically',
);
const mappedLanguages = new Set([
  ...Object.values(filenameLanguageMap),
  ...Object.values(extensionLanguageMap),
]);
mappedLanguages.delete('plaintext');
for (const lang of mappedLanguages) {
  const keyPattern = new RegExp(`(?:['"]${lang.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"]|\\b${lang.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})\\s*:\\s*\\(\\)\\s*=>\\s*import\\(`);
  assert.ok(keyPattern.test(monacoSource), `MonacoEditor.tsx missing lazy loader for language "${lang}"`);
}

// 4. Heavy main-process externals & non-boot subsystems stay lazy so they do
//    not inflate the boot-critical main bundle.
for (const rel of [
  'src/main/orion-mcps.js',
  'src/main/mcp-on-demand.js',
  'src/main/mcp-apps.js',
  'src/main/remote-transport.js',
  'src/main/codex-app-server-manager.js',
  'src/main/ui-themes-store.js',
]) {
  const src = fs.readFileSync(path.join(codeRoot, rel), 'utf8');
  assert.equal(
    /^\s*import\s+[^;]*from\s+['"](?:undici|@modelcontextprotocol\/sdk\/|\.\.\/ui-themes-builtin\.js)['"]/m.test(src),
    false,
    `${rel} must lazily import undici / @modelcontextprotocol/sdk / ui-themes-builtin`,
  );
}

for (const [rel, pattern, label] of [
  ['src/main/durango-realtime.js', /^\s*import\s+[^;]*from\s+['"]andromedus-sdk['"]/m, 'andromedus-sdk'],
  ['src/main/remote/host-linked-files.js', /^\s*import\s+[^;]*from\s+['"]mdast-util-from-markdown['"]/m, 'mdast-util-from-markdown'],
  ['src/main/mcp-bridge.js', /^\s*import\s+[^;]*from\s+['"]\.\.\/mcp-bridge-shim\.cjs(?:\?raw)?['"]/m, 'mcp-bridge-shim.cjs'],
  ['src/main/theme-tools.js', /^\s*import\s+[^;]*from\s+['"]\.\/theme-(?:community|t3)\.js['"]/m, 'theme-community/theme-t3'],
  ['src/main/browser/repl.js', /^\s*import\s+[^;]*from\s+['"]\.\/repl-worker\.cjs['"]/m, 'browser/repl-worker.cjs'],
  ['src/main/computer/repl.js', /^\s*import\s+[^;]*from\s+['"]\.\/repl-worker\.cjs['"]/m, 'computer/repl-worker.cjs'],
  [
    'src/main.js',
    /^\s*import\s+[^;]*from\s+['"]\.\/(?:main\/(?:session-import|chatgpt-session-import|usage-stats|usage-pricing|theme-community|theme-t3|browser\/manager|browser\/chrome-bridge)\.js|(?:chrome-native-host|main\/browser\/repl-worker|main\/computer\/repl-worker)\.cjs\?raw)['"]/m,
    'non-boot main.js subsystems & raw worker shims',
  ],
]) {
  const src = fs.readFileSync(path.join(codeRoot, rel), 'utf8');
  assert.equal(pattern.test(src), false, `${rel} must lazily import ${label}`);
}

console.log(
  `asar diet: ok (${catalog.iconNames.length} lucide names / ${Object.keys(catalog.icons).length} canonical icons, ${curatedLangs.bundledLanguagesInfo.length} curated shiki langs, ${mappedLanguages.size} lazy monaco langs)`,
);
