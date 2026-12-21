import assert from 'node:assert/strict';
import { mock } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { create } from 'zustand';

mock.module('../src/store', () => ({ useOrionStore: create(() => ({ threads: [] })) }));
const { MarkdownContent, StreamingMarkdownContent } = await import('../src/app/markdown');
const { fenceLanguage } = await import('../src/app/codeHighlight');
const { streamingDiagramSource } = await import('../src/app/MermaidBlock');

const html = (content: string) => renderToStaticMarkup(<MarkdownContent content={content} />);

// Tables sit in a scrolling wrapper, keep GFM alignment, and stay real tables.
const table = html(['| # | Severity | Fix |', '|---|:---:|---:|', '| 1 | High | Clean the CSS |'].join('\n'));
assert.match(table, /<div class="markdown-table"><table>/);
assert.match(table, /<th style="text-align:center">Severity<\/th>|<th align="center">Severity<\/th>/);
assert.match(table, /<td[^>]*>Clean the CSS<\/td>/);

// Prose columns (a cell of 40+ characters) are marked for their minimum width, in
// header and body cells alike; short columns are not.
const proseTable = html(['| # | Fix |', '|---|---|', '| 1 | Theme CSS is now cleaned before it is applied to the page. |'].join('\n'));
assert.match(proseTable, /<th data-prose="">Fix<\/th>/);
assert.match(proseTable, /<td data-prose="">Theme CSS/);
assert.match(proseTable, /<th>#<\/th>/);
assert.match(proseTable, /<td>1<\/td>/);
// Tables nested in lists and blockquotes get the wrapper too.
assert.match(html('> | a | b |\n> |---|---|\n> | 1 | 2 |'), /<blockquote>\s*<div class="markdown-table"><table>/);

// Fenced code gets the frame: language label, wrap toggle, copy, and the code text intact.
const code = html(['```ts', 'const a = 1 < 2;', '```'].join('\n'));
assert.match(code, /class="code-block"/);
assert.match(code, /class="code-block-header" data-label="ts"/);
assert.match(code, /aria-label="Copy code"/);
assert.match(code, /aria-label="Wrap long lines"/);
assert.match(code, /<pre class="code-block-pre"><code><span class="code-lines">const a = 1 &lt; 2;<\/span><\/code><\/pre>/);
assert.doesNotMatch(code, /\n<\/code>/, 'the trailing newline is dropped');

// No language: labelled as text. Indented code is a block too.
assert.match(html(['```', 'plain', '```'].join('\n')), /class="code-block-header" data-label="text"/);
assert.match(html('    indented();'), /class="code-block-pre"><code><span class="code-lines">indented\(\);<\/span><\/code>/);

// One block per group of 16 lines, so coloring lines lays out only their group.
// Every line survives, empty ones included; a group ending in an empty line
// ends with <br> (keeps its height and the copied text).
const codeLines = (markup: string) =>
  [...markup.matchAll(/<span class="code-lines">([^<]*)(?:<br\/>)?<\/span>/g)].flatMap((match) => match[1].split('\n'));
assert.deepEqual(codeLines(html(['```js', 'a();', '', 'b();', '```'].join('\n'))), ['a();', '', 'b();']);
// CR and CRLF line endings are lines too (the highlighter gets the same LF text).
assert.deepEqual(codeLines(html('```ts\r\n// hi\r\nconst a = 1;\r\n```')), ['// hi', 'const a = 1;']);
assert.deepEqual(codeLines(html('```ts\r// hi\rconst a = 1;\r```')), ['// hi', 'const a = 1;']);
// A blank last line inside a closed fence stays (only the parser's own newline goes).
assert.deepEqual(codeLines(html(['```text', 'a', '', '```'].join('\n'))), ['a', '']);
assert.deepEqual(codeLines(html(['```text', 'a', '', '', '```'].join('\n'))), ['a', '', '']);
assert.deepEqual(codeLines(html(['```text', 'a', '```'].join('\n'))), ['a']);
// The same in a streaming (open) fence once the blank line has ended.
const openBlank = renderToStaticMarkup(<StreamingMarkdownContent content={'```text\na\n\n'} />);
assert.deepEqual(codeLines(openBlank), ['a', '']);
// Lines past 16 go into further groups without losing or duplicating any.
const many = Array.from({ length: 40 }, (_, i) => `line${i}`);
assert.deepEqual(codeLines(html(['```', ...many, '```'].join('\n'))), many);
assert.equal([...html(['```', ...many, '```'].join('\n')).matchAll(/class="code-lines"/g)].length, 3, '40 lines: 3 groups');
const blankAtBoundary = [...Array.from({ length: 15 }, (_, i) => `l${i}`), '', 'after'];
const blankMarkup = html(['```', ...blankAtBoundary, '```'].join('\n'));
assert.deepEqual(codeLines(blankMarkup), blankAtBoundary);
assert.match(blankMarkup, /<span class="code-lines">l0\n[^<]*l14\n<br\/><\/span><span class="code-lines">after<\/span>/);

// Inline code stays inline.
const inline = html('Use `npm test` here.');
assert.match(inline, /<p>Use <code>npm test<\/code> here\.<\/p>/);
assert.doesNotMatch(inline, /code-block/);

// Mermaid fences become diagram frames (the diagram itself draws in the browser).
const diagram = html(['```mermaid', 'flowchart LR', '  A --> B', '```'].join('\n'));
assert.match(diagram, /class="code-block markdown-diagram-frame"/);
assert.match(diagram, /class="markdown-diagram"/);

// Streaming content renders the same blocks (including open trailing code fences and transition to closed).
const streaming = renderToStaticMarkup(<StreamingMarkdownContent content={'Intro\n\n```py\nprint(1)\n'} />);
assert.match(streaming, /<p>Intro<\/p>/);
assert.match(streaming, /class="code-block-header" data-label="py"/);
assert.match(streaming, /print\(1\)/);
const streamingClosed = renderToStaticMarkup(<StreamingMarkdownContent content={'Intro\n\n```py\nprint(1)\n```\n\nDone.'} />);
assert.match(streamingClosed, /<p>Intro<\/p>/);
assert.match(streamingClosed, /class="code-block-header" data-label="py"/);
assert.match(streamingClosed, /<p>Done\.<\/p>/);

// Top-level indented (1..3 spaces) open trailing fence strips up to fenceIndent leading spaces per CommonMark.
const indentedOpen = renderToStaticMarkup(<StreamingMarkdownContent content={'Intro\n\n  ```ts\n  const x = 1;\n    const y = 2;\n'} />);
assert.match(indentedOpen, /class="code-block-header" data-label="ts"/);
assert.deepEqual(codeLines(indentedOpen), ['const x = 1;', '  const y = 2;']);

// Long prose (> 3,000 char STREAMING_FREEZE_THRESHOLD) followed by a GFM table or blockquote freezes prose and renders intact.
const longIntro = 'Paragraph sentence with enough words to cross the streaming freeze threshold. '.repeat(45);
assert.ok(longIntro.length > 3_000);
const streamingTable = renderToStaticMarkup(
  <StreamingMarkdownContent content={`${longIntro}\n\n| Col A | Col B |\n|---|---|\n| 1 | 2 |\n| 3 | 4 |`} />
);
assert.match(streamingTable, /<div class="markdown-table"><table>/);
assert.match(streamingTable, /<td>4<\/td>/);
const streamingQuote = renderToStaticMarkup(
  <StreamingMarkdownContent content={`${longIntro}\n\n> Quoted line one\n> Quoted line two\n`} />
);
assert.match(streamingQuote, /<blockquote>/);
assert.match(streamingQuote, /Quoted line two/);

// Auto-numbered loose ordered lists (> 3,000 chars, `1. ...`) keep continuous numbering without splitting mid-list.
const looseOrdered = Array.from({ length: 65 }, (_, i) => `1. Ordered item number ${i + 1} with extra detail to grow past threshold.`).join('\n\n');
assert.ok(looseOrdered.length > 4_096);
const streamingOrdered = renderToStaticMarkup(<StreamingMarkdownContent content={looseOrdered} />);
assert.equal([...streamingOrdered.matchAll(/<ol>/g)].length, 1, 'loose ordered list stays a single <ol> to preserve auto-numbering');

// Long loose unordered lists (> 4 KiB) split cleanly at column-0 bullets without losing items.
const looseUnordered = Array.from({ length: 70 }, (_, i) => `- Unordered item number ${i + 1} with enough detail to exceed four kilobytes.`).join('\n\n');
assert.ok(looseUnordered.length > 4_096);
const streamingUnordered = renderToStaticMarkup(<StreamingMarkdownContent content={looseUnordered} />);
assert.equal([...streamingUnordered.matchAll(/<li>/g)].length, 70);

// 2-space list continuations and multiple indented fences inside a list stay inside <li> past the freeze threshold.
const listWithCont = `${longIntro}\n\n- List item with long continuation.\n\n  Second paragraph inside the list item.\n\n  \`\`\`ts\n  const first = 1;\n  \`\`\`\n\n  \`\`\`ts\n  const second = 2;\n`;
const streamingListWithCont = renderToStaticMarkup(<StreamingMarkdownContent content={listWithCont} />);
assert.match(streamingListWithCont, /<li>[\s\S]*Second paragraph inside the list item\.[\s\S]*const first = 1;[\s\S]*const second = 2;[\s\S]*<\/li>/);

// Diagrams draw only complete lines while streaming.
assert.equal(streamingDiagramSource('flowchart LR\n  A --> B\n  B --> C'), 'flowchart LR\n  A --> B\n');
assert.equal(streamingDiagramSource('flowchart LR\n  A -'), '');

// Fence words.
assert.equal(fenceLanguage('language-TS'), 'ts');
assert.equal(fenceLanguage(undefined), '');

console.log('markdown blocks: ok');
