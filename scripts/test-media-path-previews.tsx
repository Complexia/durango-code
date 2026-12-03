import assert from 'node:assert/strict';
import { mock } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { create } from 'zustand';

mock.module('../src/store', () => ({ useOrionStore: create(() => ({ threads: [] })) }));
const {
  MarkdownBaseDirContext,
  MarkdownContent,
  StreamingMarkdownContent,
  normalizeMarkdownLocalTargets,
} = await import('../src/app/markdown');
const { mentionedMediaPaths } = await import('../src/main/bot-reply-extras.js');

const html = (content: string) => renderToStaticMarkup(<MarkdownContent content={content} />);
const previews = (markup: string) =>
  [...markup.matchAll(/<(?:img|video)[^>]*data-path-preview[^>]*>/g)].map((match) =>
    decodeURIComponent(/path=([^&"]+)/.exec(match[0])?.[1] ?? '')
  );

// The report from the thread that prompted this: paths in code spans.
const report = html(
  [
    '**Screenshots:**',
    '- Dark, top of the page: `/tmp/source-ui-shots/source-dark-top.jpg`',
    '- Light: `~/Desktop/Screenshot 2026-10-26 at 7.12.15 AM.png`',
  ].join('\n')
);
assert.deepEqual(previews(report), [
  '/tmp/source-ui-shots/source-dark-top.jpg',
  '~/Desktop/Screenshot 2026-10-26 at 7.12.15 AM.png',
]);
assert.match(report, /<code>\/tmp\/source-ui-shots\/source-dark-top\.jpg<\/code>/, 'the path itself stays visible');
assert.match(report, /alt="source-dark-top\.jpg"/);
assert.match(report, /data-lightbox=""/, 'previews open in the lightbox');

// Prose, links, file:// URLs, and videos; one preview per path.
const prose = html(
  [
    'Saved to /tmp/a.png. Also see [the recording](/tmp/run.mp4) and file:///tmp/b.webp, and /tmp/a.png again.',
    '',
    'Then (/tmp/c.gif)',
  ].join('\n')
);
assert.deepEqual(previews(prose), ['/tmp/a.png', '/tmp/run.mp4', '/tmp/b.webp', '/tmp/c.gif']);
assert.match(prose, /<video[^>]*data-path-preview/);

// Already-embedded images aren't shown twice; relative paths, URLs, other
// file types, and fenced code stay text.
const inert = html(
  [
    '![home](/tmp/home.png) is `/tmp/home.png`.',
    '',
    'Edit `assets/logo.png`, https://example.com/x.png, example.com/y.png, `/tmp/notes.txt`, /tmp/a.pngx.',
    '',
    '```',
    '/tmp/fenced.png',
    '```',
  ].join('\n')
);
assert.deepEqual(previews(inert), []);
assert.equal(inert.match(/<img/g)?.length, 1, 'only the embedded image');

const embeddedImgPaths = (markup: string) =>
  [...markup.matchAll(/<img[^>]*class="markdown-media"[^>]*>/g)].map((match) =>
    decodeURIComponent(/path=([^&"]+)/.exec(match[0])?.[1] ?? '')
  );

// Inline markdown image embeds whose local paths contain spaces (e.g. macOS
// `Application Support/Orion/devices/screenshots/...` and Desktop screenshots
// with spaces and U+202F narrow no-break spaces) must render as images rather
// than raw `![alt](path)` text, in both static and streaming markdown.
const deviceShot =
  '/Users/complexia/Library/Application Support/Orion/devices/screenshots/dc-2f3d135ae5bf/2026-12-03T22-52-43-113Z.png';
const desktopShot = '/Users/complexia/Desktop/Screenshot 2026-12-04 at 9.58.37\u202fAM.png';
const spaceEmbedsMd = [
  '### Screenshots',
  '',
  `![Signed-in Home composer — Dark Mode](${deviceShot})`,
  '',
  `![Desktop capture](${desktopShot})`,
].join('\n');

for (const markup of [
  html(spaceEmbedsMd),
  renderToStaticMarkup(<StreamingMarkdownContent content={spaceEmbedsMd} refLinks />),
]) {
  assert.deepEqual(embeddedImgPaths(markup), [deviceShot, desktopShot]);
  assert.match(markup, /alt="Signed-in Home composer — Dark Mode"/);
  assert.match(markup, /alt="Desktop capture"/);
  assert.doesNotMatch(markup, /!\[Signed-in Home/, 'raw markdown image syntax must not leak into output');
  assert.deepEqual(previews(markup), [], 'embedded images are not path previews');
}

// Embedding a spaced path AND mentioning it in a code span in the same message
// must not render a duplicate preview image.
const embedAndCode = html(`![Dark](${deviceShot}) saved at \`${deviceShot}\`.`);
assert.deepEqual(embeddedImgPaths(embedAndCode), [deviceShot]);
assert.deepEqual(previews(embedAndCode), []);

// Balanced parens, optional titles, file://, ~/..., relative paths, Windows
// backslash paths, nested alt brackets, linked images, and multiple per line.
const parenShot = '/Users/me/Desktop/Screenshot (1).png';
const fancy = renderToStaticMarkup(
  <MarkdownBaseDirContext.Provider value={['/Users/me/repo']}>
    <MarkdownContent
      content={[
        `![One](${parenShot} "Dark (Mode)") and ![Home [light]](~/Desktop/Light Mode.png 'Light')`,
        '',
        `![File URL](file://${deviceShot})`,
        '',
        '![Rel](./my shots/arch diagram.png) ![Bare](shots/dark mode.png)',
        '',
        '![Win](C:\\Users\\My Name\\_test\\shot.png)',
        '',
        `[![Linked](${deviceShot})](https://example.com)`,
      ].join('\n')}
    />
  </MarkdownBaseDirContext.Provider>
);
assert.deepEqual(embeddedImgPaths(fancy), [
  parenShot,
  '~/Desktop/Light Mode.png',
  deviceShot,
  '/Users/me/repo/./my shots/arch diagram.png',
  '/Users/me/repo/shots/dark mode.png',
  'C:/Users/My Name/_test/shot.png',
  deviceShot,
]);
assert.match(fancy, /title="Dark \(Mode\)"/);
assert.match(fancy, /title="Light"/);
assert.match(fancy, /alt="Home \[light\]"/);
assert.match(fancy, /<a href="https:\/\/example\.com"><img class="markdown-media"/);

// Local file links with spaces work too, while non-file parentheticals stay text.
const fileLinks = html(
  `Open [the spec](/Users/me/My Documents/spec.md#L10-L20) and [shot](${deviceShot}); leave [cmd](/help me) alone.`
);
assert.match(fileLinks, /<a href="\/Users\/me\/My%20Documents\/spec\.md#L10-L20">the spec<\/a>/);
assert.match(fileLinks, /<a href="\/Users\/complexia\/Library\/Application%20Support\/Orion\/devices\/screenshots\/dc-2f3d135ae5bf\/2026-12-03T22-52-43-113Z\.png">shot<\/a>/);
assert.deepEqual(previews(fileLinks), [deviceShot], 'linked media paths with spaces still get a preview');
assert.match(fileLinks, /\[cmd\]\(\/help me\)/, 'non-file text is untouched');

// Valid CommonMark titles without spaces in the destination and already
// angle-bracketed destinations pass through unchanged.
assert.equal(
  normalizeMarkdownLocalTargets('![a](/tmp/shot.png "My caption") ![b](https://example.com/a.png "Web") ![c](</tmp/my shot.png>)'),
  '![a](/tmp/shot.png "My caption") ![b](https://example.com/a.png "Web") ![c](</tmp/my shot.png>)'
);

// Code blocks (fenced, tilde, blockquoted) and inline code spans stay verbatim.
const codeSafe = [
  `Inline \`![shot](${deviceShot})\` and \`\`![shot](${deviceShot})\`\`.`,
  '',
  '```markdown',
  `![shot](${deviceShot})`,
  '```',
  '',
  '~~~',
  `![shot](${deviceShot})`,
  '~~~',
  '',
  '> ```md',
  `> ![shot](${deviceShot})`,
  '> ```',
].join('\n');
assert.equal(normalizeMarkdownLocalTargets(codeSafe), codeSafe);
assert.equal(html(codeSafe).match(/<img/g), null, 'code examples never render images');

// Bot reply media extraction handles embedded paths with spaces, angle brackets, parens, and titles.
const botMentioned = mentionedMediaPaths(
  [
    `![Dark](${deviceShot})`,
    `![Bracketed](<${desktopShot}>)`,
    `![Parens](${parenShot} "Caption")`,
  ].join('\n')
);
assert.deepEqual(botMentioned.paths, [deviceShot, desktopShot, parenShot]);

console.log('media path preview tests passed');
