// The card shown while hovering a link: what a hover may load, what it reads
// from a page or file, and where the card goes.
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  fileExcerpt,
  isPublicAddress,
  linkedLines,
  parsePagePreview,
  previewLinkedFile,
  previewWebLink,
  previewableUrl,
  publicLookup,
  readHead,
} from '../src/main/link-preview.js';
import { placeLinkPreview, titleFromPath } from '../src/app/linkPreview';

// ---- A hover never reaches private addresses or spends one-time links

for (const address of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1', '64:ff9b::7f00:1', 'nonsense']) {
  assert.equal(isPublicAddress(address), false, address);
}
for (const address of ['1.1.1.1', '172.32.0.1', '2606:4700::1111']) assert.equal(isPublicAddress(address), true, address);

for (const url of [
  'http://localhost:3000/', 'http://127.0.0.1/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::1]/', 'http://router/', 'http://nas.local/',
  'https://user:pass@example.com/', 'file:///etc/passwd', 'javascript:alert(1)',
  'https://example.com/cb?code=abc', 'https://example.com/a?access_token=1', 'https://s3.amazonaws.com/x?X-Amz-Signature=1',
  'https://example.com/verify/8f3a9c2b71de4f', 'https://example.com/unsubscribe/abc123def456',
]) {
  assert.equal(previewableUrl(url), null, url);
}
assert.equal(previewableUrl('https://example.com/docs/verify/getting-started#part')?.href, 'https://example.com/docs/verify/getting-started');
assert.ok(previewableUrl('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));

const lookupWith = (addresses: { address: string; family: number }[]) =>
  new Promise<string>((resolve) =>
    publicLookup('x.test', { all: true }, (error: Error | null, found: unknown) => resolve(error ? 'refused' : JSON.stringify(found)), ((_host: string, _options: unknown, done: (error: null, list: unknown) => void) => done(null, addresses)) as never)
  );
assert.equal(await lookupWith([{ address: '1.1.1.1', family: 4 }, { address: '10.0.0.1', family: 4 }]), 'refused');
assert.match(await lookupWith([{ address: '1.1.1.1', family: 4 }]), /1\.1\.1\.1/);

const page = (html: string, type = 'text/html; charset=utf-8') => new Response(html, { headers: { 'content-type': type } });
const redirect = (location: string) => new Response(null, { status: 302, headers: { location } });
const serve = (routes: Record<string, () => Response>) => {
  const asked: string[] = [];
  return { asked, fetchImpl: async (url: string) => (asked.push(url), routes[url]?.() ?? new Response('', { status: 404 })) };
};

const inward = serve({ 'https://a.example.org/': () => redirect('http://169.254.169.254/latest/meta-data') });
assert.equal((await previewWebLink('https://a.example.org/', inward)).ok, false);
assert.deepEqual(inward.asked, ['https://a.example.org/'], 'a redirect to a private address is not followed');

const login = serve({
  'https://docs.example.org/private': () => redirect('https://accounts.example.org/ServiceLogin'),
  'https://accounts.example.org/ServiceLogin': () => page('<title>Sign in</title>'),
});
assert.deepEqual(await previewWebLink('https://docs.example.org/private', login), { ok: false, icon: 'https://docs.example.org/favicon.ico' });

const moved = serve({ 'https://b.example.org/old': () => redirect('/new'), 'https://b.example.org/new': () => page('<title>New home</title>') });
assert.equal((await previewWebLink('https://b.example.org/old', moved) as { title: string }).title, 'New home');
assert.equal((await previewWebLink('https://b.example.org/gone', moved)).ok, false);
assert.equal((await previewWebLink('https://c.example.org/x.zip', serve({ 'https://c.example.org/x.zip': () => page('PK', 'application/zip') }))).ok, false);

// ---- Reading a page

const base = new URL('https://site.example.org/docs/page');
assert.deepEqual(
  parsePagePreview(
    `<!-- <title>No</title> --><head><script>var a = "<meta property='og:title' content='No'>"</script>
     <title>Fallback</title><meta content="Tables &amp; rows | Site" property=og:title>
     <meta name="description" content='It&#39;s  "quoted" > fine'><meta property="og:site_name" content="Site">
     <meta property="og:image" content="/card.png"><link rel="icon" href="/a.ico"><link rel="icon" type="image/svg+xml" href="/a.svg"></head>
     <body><meta property="og:title" content="Late">`,
    base
  ),
  { title: 'Tables & rows', description: 'It\'s "quoted" > fine', image: 'https://site.example.org/card.png', icon: 'https://site.example.org/a.svg' }
);
const named = (title: string) => parsePagePreview(`<meta property="og:site_name" content="GitHub"><title>${title}</title>`, base).title;
assert.equal(named('GitHub - owner/repo: things'), 'owner/repo: things');
assert.equal(named('Using GitHub'), 'Using GitHub');
assert.equal(named('GitHub'), 'GitHub');
const unsafe = parsePagePreview('<title>a\u202Eb</title><meta property="og:image" content="https://192.168.0.1/x.png">', base);
assert.equal(unsafe.title, 'a b');
assert.equal(unsafe.image, null);

// Hostile markup costs its size, not its square.
const started = performance.now();
readHead('<meta "'.repeat(140_000));
readHead('<script>'.repeat(120_000));
readHead('<meta a="'.repeat(110_000));
assert.ok(performance.now() - started < 1_500, 'reading a head is linear');

// ---- Files

assert.deepEqual(linkedLines('src/a.ts:42'), { from: 42, to: 42, suffix: ':42' });
assert.deepEqual(linkedLines('src/a.ts:42:7-48:2'), { from: 42, to: 48, suffix: ':42:7-48:2' });
assert.deepEqual(linkedLines('src/a.ts#L14-L18'), { from: 14, to: 18, suffix: '#L14-L18' });
assert.equal(linkedLines('src/a.ts'), null);

const content = Array.from({ length: 40 }, (_, index) => `    line ${index + 1}`).join('\n');
const middle = fileExcerpt(content, { from: 20, to: 20 });
assert.equal(middle.startLine, 16);
assert.equal(middle.lines.length, 9);
assert.equal(middle.lines[4], 'line 20', 'shared indentation is dropped');
assert.equal(fileExcerpt(content, { from: 40, to: 40 }).startLine, 32, 'the last lines still fill the card');
assert.equal(fileExcerpt(content, { from: 99, to: 99 }).focus, null, 'a line past the end points nowhere');

const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'link-preview-'));
try {
  await fs.mkdir(path.join(dir, 'src'));
  await fs.writeFile(path.join(dir, 'src', 'a.ts'), content);
  await fs.writeFile(path.join(dir, 'src', 'blob.bin'), Buffer.from([0, 1, 2]));
  const file = await previewLinkedFile({ href: 'src/a.ts:20', baseDirs: [dir] });
  assert.ok(file.ok && file.kind === 'text' && file.displayPath === path.join('src', 'a.ts') && file.excerpt?.focus?.from === 20);
  assert.equal((await previewLinkedFile({ href: 'src/blob.bin', baseDirs: [dir] }) as { kind: string }).kind, 'file');
  assert.deepEqual(await previewLinkedFile({ href: 'src/none.ts', baseDirs: [dir] }), { ok: false });
} finally {
  await fs.rm(dir, { recursive: true });
}

// ---- The card

assert.equal(titleFromPath('/docs/address-lookup-tables'), 'Address lookup tables');
assert.equal(titleFromPath('/a/8f3a-9c2b-71de'), '');
assert.equal(titleFromPath('/pricing'), '');

const viewport = { width: 1200, height: 800 };
const size = { width: 340, height: 320 };
const at = (left: number, top: number, right = left + 80) => ({ rect: { left, right, top, bottom: top + 20 }, pointerX: left + 10 });
assert.equal(placeLinkPreview(at(300, 500), size, viewport).side, 'above');
assert.equal(placeLinkPreview(at(300, 100), size, viewport).side, 'below');
assert.equal(placeLinkPreview(at(300, 500), size, viewport).left, 286, 'lines up with a short link');
assert.equal(placeLinkPreview(at(1150, 500, 1190), size, viewport).left, 850, 'stays in the window');
assert.equal(placeLinkPreview({ ...at(100, 500, 1100), pointerX: 700 }, size, viewport).left, 530, 'follows the pointer along a long link');

console.log('link preview: ok');
