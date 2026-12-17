import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createAttachmentProtocolHandler, preserveReplyImages } from '../src/main/attachment-protocol.js';
import assert from 'node:assert/strict';
import { mock } from 'bun:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { create } from 'zustand';

mock.module('../src/store', () => ({ useOrionStore: create(() => ({ threads: [] })) }));
const {
  MarkdownBaseDirContext,
  MarkdownRemoteContext,
  MarkdownReplyContext,
  replyImageUrls,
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


// A background reply can finish without rendering. Load the actual Markdown
// URLs from a fresh protocol handler after landing removes the whole tree.
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'reply-images-'));
try {
  const workspace = path.join(tmp, 'workspace');
  const attachments = path.join(tmp, 'attachments');
  await fs.mkdir(workspace);
  const shot = path.join(workspace, 'desktop shot.jpg').replaceAll('\\', '/');
  const content = [
    `![Home](${shot})`,
    '![Detail](detail%20view.png)',
    '![missing](absent.png)',
    '![online](https://example.com/site.png)',
    '![video](screen.mp4)',
    '![source](/api/source/repos/org/repo/attachments/att_x)',
    '`![example](sample.jpg)`',
  ].join('\n\n');
  const preview = (id: string, dirs: string[]) => {
    const markup = renderToStaticMarkup(
      <MarkdownReplyContext.Provider value={{ id, running: false }}>
        <MarkdownBaseDirContext.Provider value={dirs}>
          <StreamingMarkdownContent content={content} refLinks />
        </MarkdownBaseDirContext.Provider>
      </MarkdownReplyContext.Provider>
    );
    return [...markup.matchAll(/<img[^>]+src="([^"]+)"/g)].map((m) => m[1].replaceAll('&amp;', '&'));
  };
  const serve = (url: string) =>
    createAttachmentProtocolHandler({ getAttachmentDirectoryPath: () => attachments })(new Request(url));

  await fs.writeFile(shot, 'original');
  await fs.writeFile(path.join(workspace, 'detail view.png'), 'detail');
  const urls = replyImageUrls(content, [workspace], 'first');
  assert.equal(urls.length, 3, 'only local images, including the missing one');
  assert.deepEqual(replyImageUrls(codeSafe, [workspace], 'first'), []);
  assert.deepEqual(
    replyImageUrls('![Detail][shot]\n\n[shot]: detail%20view.png\n[unused]: private.png', [workspace], 'first'),
    [urls[1]]
  );
  assert.deepEqual(replyImageUrls(`See \`${shot}\``, [], 'first'), [urls[0]]);
  assert.equal(await (await serve(urls[0])).text(), 'original', 'live before snapshot');
  await Promise.all([preserveReplyImages(attachments, urls), preserveReplyImages(attachments, urls)]);
  assert.equal((await fs.readdir(attachments)).length, 2);
  await fs.writeFile(shot, 'replacement');
  await preserveReplyImages(attachments, urls);
  await preserveReplyImages(attachments, replyImageUrls(content, [workspace], 'second'));
  await fs.rm(workspace, { recursive: true });

  const [home, detail, missing, online] = preview('first', []);
  assert.equal(await (await serve(home)).text(), 'original');
  assert.equal(await (await serve(detail)).text(), 'detail', 'relative target survives loss of base dirs');
  assert.equal((await serve(missing)).status, 404);
  assert.equal(online, 'https://example.com/site.png');
  assert.equal(await (await serve(preview('second', [tmp])[0])).text(), 'replacement');
  assert.equal((await serve(preview('unrelated', [tmp])[0])).status, 404);
  assert.equal((await serve(`orion-attachment://local/media?path=${encodeURIComponent(shot)}`)).status, 404);

  const disguised = path.join(tmp, 'fake.jpg');
  const secret = path.join(tmp, 'private.txt');
  await fs.writeFile(secret, 'private');
  await fs.symlink(secret, disguised);
  const unsafe = new URL(home);
  unsafe.searchParams.set('message', 'unsafe');
  unsafe.searchParams.set('path', disguised);
  await preserveReplyImages(attachments, [unsafe.href]);
  assert.equal((await serve(unsafe.href)).status, 404);
  assert.equal((await fs.readdir(attachments)).length, 4);

  // Remote agent replies carry message/source snapshot params and preserve locally;
  // remote file previews without MarkdownReplyContext keep live resolution.
  const remoteTarget = { machineId: 'omarchy-1', threadId: 'remote-thread-1', projectId: 'remote-proj-1' };
  const remoteShot = '/tmp/picker-refresh-shots/cream.jpg';
  const remoteUrls = replyImageUrls(`![Cream](${remoteShot})`, [], 'remote-msg-1', remoteTarget);
  assert.equal(remoteUrls.length, 1);
  const parsedRemoteUrl = new URL(remoteUrls[0]);
  assert.equal(parsedRemoteUrl.protocol, 'orion-attachment:');
  assert.equal(parsedRemoteUrl.hostname, 'remote');
  assert.equal(parsedRemoteUrl.searchParams.get('machineId'), 'omarchy-1');
  assert.equal(parsedRemoteUrl.searchParams.get('href'), remoteShot);
  assert.equal(parsedRemoteUrl.searchParams.get('message'), 'remote-msg-1');
  assert.equal(parsedRemoteUrl.searchParams.get('source'), remoteShot);

  const remoteReplyMarkup = renderToStaticMarkup(
    <MarkdownRemoteContext.Provider value={remoteTarget}>
      <MarkdownReplyContext.Provider value={{ id: 'remote-msg-1', running: false }}>
        <StreamingMarkdownContent content={`![Cream](${remoteShot})`} refLinks />
      </MarkdownReplyContext.Provider>
    </MarkdownRemoteContext.Provider>
  );
  const renderedRemoteReplySrc = remoteReplyMarkup.match(/<img[^>]+src="([^"]+)"/)?.[1]?.replaceAll('&amp;', '&');
  assert.equal(renderedRemoteReplySrc, remoteUrls[0]);

  const remotePreviewMarkup = renderToStaticMarkup(
    <MarkdownRemoteContext.Provider value={remoteTarget}>
      <StreamingMarkdownContent content={`![Cream](${remoteShot})`} refLinks />
    </MarkdownRemoteContext.Provider>
  );
  const renderedRemotePreviewSrc = remotePreviewMarkup.match(/<img[^>]+src="([^"]+)"/)?.[1]?.replaceAll('&amp;', '&');
  assert.ok(renderedRemotePreviewSrc);
  assert.equal(new URL(renderedRemotePreviewSrc).searchParams.get('message'), null);

  const remoteCache = path.join(tmp, 'remote-cache');
  await fs.mkdir(remoteCache, { recursive: true });
  const cachedRemoteFile = path.join(remoteCache, 'cached-cream.jpg');
  await fs.writeFile(cachedRemoteFile, 'remote-cream-bytes');
  await preserveReplyImages(attachments, remoteUrls, {
    getRemoteAttachmentCacheDir: () => remoteCache,
    resolveRemoteMedia: async () => ({ ok: true, localPath: cachedRemoteFile }),
  });
  await fs.rm(cachedRemoteFile);
  const remoteHandler = createAttachmentProtocolHandler({
    getAttachmentDirectoryPath: () => attachments,
    getRemoteAttachmentCacheDir: () => remoteCache,
    resolveRemoteMedia: async () => ({ ok: false, error: 'gone' }),
  });
  const servedRemoteReply = await remoteHandler(new Request(remoteUrls[0]));
  assert.equal(servedRemoteReply.status, 200);
  assert.equal(await servedRemoteReply.text(), 'remote-cream-bytes');
} finally {
  await fs.rm(tmp, { recursive: true, force: true });
}

console.log('media path preview tests passed');
