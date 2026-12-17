// Unit + round-trip tests for on-demand remote linked file reading
// (src/main/remote/host-linked-files.js + fetchRemoteLinkedFile in controller-uploads.js).
//
//   node --no-warnings scripts/test-remote-linked-files.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';

register('./remote-control-loader.mjs', import.meta.url);

const tmpRoot = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'orion-remote-linked-files-')));
process.env.ORION_TEST_USERDATA = path.join(tmpRoot, 'userdata');
process.env.ANTIGRAVITY_CLI_HOME = path.join(tmpRoot, 'agy-home');

const { remoteState, ATTACHMENT_CHUNK_BYTES } = await import('../src/main/remote/state.js');
const { handleLinkedFileRead, readLinkedFileChunk, resolveHostLinkedFileBaseDirs } = await import(
  '../src/main/remote/host-linked-files.js'
);
const {
  bindControllerUploadTransport,
  cancelHostUploadTransfers,
  fetchRemoteLinkedFile,
  fetchRemoteLinkedMedia,
} = await import('../src/main/remote/controller-uploads.js');
const { createAttachmentProtocolHandler, preserveReplyImages, replyImagePathFor } = await import(
  '../src/main/attachment-protocol.js'
);

try {
  const projectDir = path.join(tmpRoot, 'repo');
  const workspaceDir = path.join(tmpRoot, 'ws');
  const nestedDir = path.join(workspaceDir, 'docs');
  const agySessionDir = path.join(process.env.ANTIGRAVITY_CLI_HOME, 'brain', 'conv-123');
  const cacheDir = path.join(tmpRoot, 'remote-cache');

  await Promise.all([
    fs.mkdir(projectDir, { recursive: true }),
    fs.mkdir(nestedDir, { recursive: true }),
    fs.mkdir(agySessionDir, { recursive: true }),
    fs.mkdir(cacheDir, { recursive: true }),
  ]);

  await fs.writeFile(path.join(projectDir, 'build_improvement_audit.md'), '# Project copy\n', 'utf-8');
  await fs.writeFile(path.join(workspaceDir, 'build_improvement_audit.md'), '# Workspace copy\n', 'utf-8');
  await fs.writeFile(path.join(projectDir, 'only-in-project.md'), '# Project only\n', 'utf-8');
  await fs.writeFile(path.join(nestedDir, 'child.md'), '# Nested child\n', 'utf-8');
  await fs.writeFile(path.join(agySessionDir, 'artifact_report.md'), '# Antigravity artifact\n', 'utf-8');

  const largeTextPath = path.join(workspaceDir, 'large_report.md');
  const largeTextContent = `${'A'.repeat(ATTACHMENT_CHUNK_BYTES + 12345)}\n# End of large report\n`;
  await fs.writeFile(largeTextPath, largeTextContent, 'utf-8');

  const pdfPath = path.join(workspaceDir, 'design.pdf');
  const pdfBytesV1 = Buffer.from('%PDF-1.4\nhello remote preview v1\n', 'utf-8');
  await fs.writeFile(pdfPath, pdfBytesV1);

  remoteState.deps = {
    readThreadsIndex: async () => ({
      entries: [
        {
          id: 'host-thread-1',
          shell: {
            id: 'host-thread-1',
            projectId: 'proj-1',
            durangoWorkspace: { workingDir: workspaceDir, path: workspaceDir },
            agentSessionIds: { antigravity: 'conv-123' },
          },
        },
      ],
    }),
    readStoreState: async () => ({
      projects: [{ id: 'proj-1', path: projectDir }],
    }),
    getRemoteAttachmentCacheDir: () => cacheDir,
  };

  // 1. Base-dir ordering: explicit baseDirs -> workspace -> project -> antigravity brain
  const dirs = await resolveHostLinkedFileBaseDirs({
    threadId: 'host-thread-1',
    baseDirs: [nestedDir],
  });
  assert.equal(dirs[0], nestedDir);
  assert.equal(dirs[1], workspaceDir);
  assert.equal(dirs[2], projectDir);
  assert.equal(dirs[3], agySessionDir);

  // 2. Host resolves relative markdown link against workspace before project
  const wsRes = await handleLinkedFileRead({
    href: 'build_improvement_audit.md',
    threadId: 'host-thread-1',
  });
  assert.equal(wsRes.ok, true);
  assert.equal(wsRes.path, path.join(workspaceDir, 'build_improvement_audit.md'));
  assert.equal(wsRes.preview, false);
  assert.equal(Buffer.from(wsRes.data, 'base64').toString('utf-8'), '# Workspace copy\n');
  assert.equal(wsRes.nextOffset, null);

  // 3. Host falls back to projectId when thread isn't saved on disk yet
  const projOnlyRes = await handleLinkedFileRead({
    href: 'only-in-project.md',
    threadId: 'unsaved-thread',
    projectId: 'proj-1',
  });
  assert.equal(projOnlyRes.ok, true);
  assert.equal(projOnlyRes.path, path.join(projectDir, 'only-in-project.md'));
  assert.equal(Buffer.from(projOnlyRes.data, 'base64').toString('utf-8'), '# Project only\n');

  // 4. Host resolves relative link inside Antigravity brain session dir
  const agyRes = await handleLinkedFileRead({
    href: 'artifact_report.md',
    threadId: 'host-thread-1',
  });
  assert.equal(agyRes.ok, true);
  assert.equal(agyRes.path, path.join(agySessionDir, 'artifact_report.md'));
  assert.equal(Buffer.from(agyRes.data, 'base64').toString('utf-8'), '# Antigravity artifact\n');

  // 5. Host resolves file:// URL with source line fragment
  const absRes = await handleLinkedFileRead({
    href: `file://${path.join(workspaceDir, 'build_improvement_audit.md')}#L1-L2`,
    threadId: 'host-thread-1',
  });
  assert.equal(absRes.ok, true);
  assert.equal(absRes.path, path.join(workspaceDir, 'build_improvement_audit.md'));

  // 6. Directories and missing files fail cleanly
  const dirRes = await handleLinkedFileRead({ href: nestedDir, threadId: 'host-thread-1' });
  assert.equal(dirRes.ok, false);
  const missingRes = await handleLinkedFileRead({ href: 'does-not-exist.md', threadId: 'host-thread-1' });
  assert.equal(missingRes.ok, false);

  // 7. Controller end-to-end fetch (single-chunk, multi-chunk, binary preview cache, unsupported host)
  let rpcCount = 0;
  let simulateUnsupported = false;
  bindControllerUploadTransport({
    ensureClientSession: async () => {
      throw new Error('not used');
    },
    clientRequest: async (_machineId, message) => {
      rpcCount += 1;
      if (simulateUnsupported) return { ok: false, error: 'Unsupported request.' };
      assert.equal(message.t, 'linkedFileRead');
      return await handleLinkedFileRead(message);
    },
  });

  // 7a. Relative link inside already-open remote file (explicit baseDirs)
  const childFetched = await fetchRemoteLinkedFile({
    machineId: 'machine-omarchy',
    href: 'child.md',
    baseDirs: [nestedDir],
  });
  assert.equal(childFetched.ok, true);
  assert.equal(childFetched.path, path.join(nestedDir, 'child.md'));
  assert.equal(childFetched.content, '# Nested child\n');
  assert.equal(childFetched.preview, false);

  // 7b. Multi-chunk text file (> 3 MiB) reassembles cleanly across 2 RPCs
  rpcCount = 0;
  const largeFetched = await fetchRemoteLinkedFile({
    machineId: 'machine-omarchy',
    href: 'large_report.md',
    threadId: 'host-thread-1',
  });
  assert.equal(largeFetched.ok, true);
  assert.equal(largeFetched.path, largeTextPath);
  assert.equal(largeFetched.content, largeTextContent);
  assert.equal(rpcCount, 2);

  // 7c. Binary preview file (PDF) caches locally and invalidates when modified
  const pdfFetched1 = await fetchRemoteLinkedFile({
    machineId: 'machine-omarchy',
    href: 'design.pdf',
    threadId: 'host-thread-1',
  });
  assert.equal(pdfFetched1.ok, true);
  assert.equal(pdfFetched1.preview, true);
  assert.equal(pdfFetched1.content, '');
  assert.ok(pdfFetched1.localPreviewPath);
  assert.deepEqual(await fs.readFile(pdfFetched1.localPreviewPath), pdfBytesV1);

  const pdfFetched2 = await fetchRemoteLinkedFile({
    machineId: 'machine-omarchy',
    href: 'design.pdf',
    threadId: 'host-thread-1',
  });
  assert.equal(pdfFetched2.ok, true);
  assert.equal(pdfFetched2.localPreviewPath, pdfFetched1.localPreviewPath);

  const pdfBytesV2 = Buffer.from('%PDF-1.4\nupdated remote preview v2 with new bytes\n', 'utf-8');
  await fs.writeFile(pdfPath, pdfBytesV2);
  const pdfFetched3 = await fetchRemoteLinkedFile({
    machineId: 'machine-omarchy',
    href: 'design.pdf',
    threadId: 'host-thread-1',
  });
  assert.equal(pdfFetched3.ok, true);
  assert.notEqual(pdfFetched3.localPreviewPath, pdfFetched1.localPreviewPath);
  assert.deepEqual(await fs.readFile(pdfFetched3.localPreviewPath), pdfBytesV2);

  // 7d. Older host without linkedFileRead returns helpful upgrade message
  simulateUnsupported = true;
  const oldHostRes = await fetchRemoteLinkedFile({
    machineId: 'machine-old',
    href: 'build_improvement_audit.md',
    threadId: 'host-thread-1',
  });
  assert.equal(oldHostRes.ok, false);
  assert.match(oldHostRes.error, /Update Durango Code on it/i);
  simulateUnsupported = false;

  // 8. Remote inline media (`media: true`, older-host fallback, caching, Range, security)
  const pngPath = path.join(workspaceDir, 'sidebar shot.png');
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03]);
  await fs.writeFile(pngPath, pngBytes);
  const svgPath = path.join(workspaceDir, 'diagram.svg');
  await fs.writeFile(svgPath, '<svg xmlns="http://www.w3.org/2000/svg"></svg>', 'utf-8');
  const videoPath = path.join(workspaceDir, 'demo.mp4');
  const videoBytes = Buffer.from('0123456789abcdef', 'utf-8');
  await fs.writeFile(videoPath, videoBytes);
  const secretPath = path.join(workspaceDir, 'secret.txt');
  await fs.writeFile(secretPath, 'top-secret', 'utf-8');
  const sneakyLinkPath = path.join(workspaceDir, 'sneaky.png');
  await fs.symlink(secretPath, sneakyLinkPath);

  // Code links preserve image bytes without requiring the inline media flag.
  assert.equal((await handleLinkedFileRead({ href: pngPath })).preview, true);
  const pngFile = await fetchRemoteLinkedFile({ machineId: 'machine-code', href: pngPath });
  assert.equal(pngFile.preview, true);
  assert.equal(pngFile.content, '');
  assert.deepEqual(await fs.readFile(pngFile.localPreviewPath), pngBytes);
  const svgFile = await fetchRemoteLinkedFile({ machineId: 'machine-omarchy', href: svgPath });
  assert.equal(svgFile.preview, false);
  assert.equal(svgFile.content, await fs.readFile(svgPath, 'utf-8'));

  // 8a. Host enforces media-only extensions and realpath symlink safety when media: true
  const mediaPngRes = await handleLinkedFileRead({
    href: 'sidebar%20shot.png',
    threadId: 'host-thread-1',
    media: true,
  });
  assert.equal(mediaPngRes.ok, true);
  assert.equal(mediaPngRes.path, pngPath);
  assert.deepEqual(Buffer.from(mediaPngRes.data, 'base64'), pngBytes);

  const mediaRejectedText = await handleLinkedFileRead({
    href: 'build_improvement_audit.md',
    threadId: 'host-thread-1',
    media: true,
  });
  assert.equal(mediaRejectedText.ok, false);

  const mediaRejectedSymlink = await handleLinkedFileRead({
    href: sneakyLinkPath,
    threadId: 'host-thread-1',
    media: true,
  });
  assert.equal(mediaRejectedSymlink.ok, false);

  // 8b. Older host (ignores `media: true`, returns preview: false for .png) still caches binary bytes intact
  let simulateLegacyHost = true;
  let simulateOffline = false;
  let slowDelayMs = 0;
  bindControllerUploadTransport({
    ensureClientSession: async () => {
      throw new Error('not used');
    },
    clientRequest: async (_machineId, message) => {
      rpcCount += 1;
      if (slowDelayMs > 0) await new Promise((resolve) => setTimeout(resolve, slowDelayMs));
      if (simulateOffline) throw new Error('Machine is offline.');
      if (simulateLegacyHost) {
        const { media: _ignored, ...legacyMsg } = message;
        return { ...(await handleLinkedFileRead(legacyMsg)), preview: false };
      }
      return await handleLinkedFileRead(message);
    },
  });

  rpcCount = 0;
  const legacyJpegPath = path.join(workspaceDir, 'play.JPG');
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
  await fs.writeFile(legacyJpegPath, jpegBytes);
  const legacyJpeg = await fetchRemoteLinkedFile({ machineId: 'machine-omarchy', href: legacyJpegPath });
  assert.equal(legacyJpeg.content, '');
  assert.deepEqual(await fs.readFile(legacyJpeg.localPreviewPath), jpegBytes);

  const legacyPng = await fetchRemoteLinkedFile({
    machineId: 'machine-omarchy',
    href: pngPath,
    threadId: 'host-thread-1',
    media: true,
  });
  assert.equal(legacyPng.ok, true);
  assert.equal(legacyPng.preview, true);
  assert.ok(legacyPng.localPreviewPath);
  assert.deepEqual(await fs.readFile(legacyPng.localPreviewPath), pngBytes);

  // Controller also blocks non-media files returned by an older host when media: true
  const legacyBlockedText = await fetchRemoteLinkedFile({
    machineId: 'machine-omarchy',
    href: secretPath,
    threadId: 'host-thread-1',
    media: true,
  });
  assert.equal(legacyBlockedText.ok, false);
  simulateLegacyHost = false;

  // 8c. fetchRemoteLinkedMedia: in-flight dedupe, warm cache hit, Range stale hit, offline fallback, delete eviction
  rpcCount = 0;
  slowDelayMs = 20;
  const [dedupeA, dedupeB] = await Promise.all([
    fetchRemoteLinkedMedia({ machineId: 'machine-omarchy', href: pngPath, threadId: 'host-thread-1' }),
    fetchRemoteLinkedMedia({ machineId: 'machine-omarchy', href: pngPath, threadId: 'host-thread-1' }),
  ]);
  slowDelayMs = 0;
  assert.equal(dedupeA.ok, true);
  assert.equal(dedupeB.ok, true);
  assert.equal(dedupeA.localPath, dedupeB.localPath);
  assert.equal(rpcCount, 1);

  // Warm cache hit makes 0 RPCs
  const warmHit = await fetchRemoteLinkedMedia({
    machineId: 'machine-omarchy',
    href: pngPath,
    threadId: 'host-thread-1',
  });
  assert.equal(warmHit.ok, true);
  assert.equal(rpcCount, 1);

  // Range request (allowStaleCache) reuses cache even when TTL expired
  const staleHit = await fetchRemoteLinkedMedia({
    machineId: 'machine-omarchy',
    href: pngPath,
    threadId: 'host-thread-1',
    allowStaleCache: true,
    cacheTtlMs: 0,
  });
  assert.equal(staleHit.ok, true);
  assert.equal(rpcCount, 1);

  // Offline fallback serves previously cached local file when TTL expired and transport fails
  simulateOffline = true;
  const offlineFallback = await fetchRemoteLinkedMedia({
    machineId: 'machine-omarchy',
    href: pngPath,
    threadId: 'host-thread-1',
    cacheTtlMs: 0,
  });
  assert.equal(offlineFallback.ok, true);
  assert.equal(offlineFallback.localPath, dedupeA.localPath);
  assert.equal(rpcCount, 2);
  simulateOffline = false;

  // Authoritative host deletion evicts cache and returns ok: false
  const tempShotPath = path.join(workspaceDir, 'ephemeral.png');
  await fs.writeFile(tempShotPath, pngBytes);
  const firstEphemeral = await fetchRemoteLinkedMedia({
    machineId: 'machine-omarchy',
    href: tempShotPath,
    threadId: 'host-thread-1',
  });
  assert.equal(firstEphemeral.ok, true);
  await fs.rm(tempShotPath);
  const deletedEphemeral = await fetchRemoteLinkedMedia({
    machineId: 'machine-omarchy',
    href: tempShotPath,
    threadId: 'host-thread-1',
    cacheTtlMs: 0,
  });
  assert.equal(deletedEphemeral.ok, false);

  // Removing the machine clears its media cache entries
  cancelHostUploadTransfers('Machine removed', 'machine-omarchy');
  rpcCount = 0;
  const refetchedAfterCancel = await fetchRemoteLinkedMedia({
    machineId: 'machine-omarchy',
    href: pngPath,
    threadId: 'host-thread-1',
  });
  assert.equal(refetchedAfterCancel.ok, true);
  assert.equal(rpcCount, 1);

  // 8d. Attachment protocol handler serves remote PNG, Range video, and blocks framed SVG
  const attachmentHandler = createAttachmentProtocolHandler({
    getAttachmentDirectoryPath: () => path.join(tmpRoot, 'attachments'),
    getRemoteAttachmentCacheDir: () => cacheDir,
    resolveRemoteMedia: (input) => fetchRemoteLinkedMedia(input),
  });

  const pngUrl = `orion-attachment://remote/media?machineId=machine-omarchy&href=${encodeURIComponent(pngPath)}&threadId=host-thread-1`;
  const pngResp = await attachmentHandler(new Request(pngUrl));
  assert.equal(pngResp.status, 200);
  assert.equal(pngResp.headers.get('content-type'), 'image/png');
  assert.equal(pngResp.headers.get('x-content-type-options'), 'nosniff');
  assert.deepEqual(Buffer.from(await pngResp.arrayBuffer()), pngBytes);

  const svgUrl = `orion-attachment://remote/media?machineId=machine-omarchy&href=${encodeURIComponent(svgPath)}&threadId=host-thread-1`;
  const svgFrameResp = await attachmentHandler(
    new Request(svgUrl, { headers: { 'sec-fetch-dest': 'iframe' } })
  );
  assert.equal(svgFrameResp.status, 403);

  const videoUrl = `orion-attachment://remote/media?machineId=machine-omarchy&href=${encodeURIComponent(videoPath)}&threadId=host-thread-1`;
  const videoRangeResp = await attachmentHandler(
    new Request(videoUrl, { headers: { range: 'bytes=2-5' } })
  );
  assert.equal(videoRangeResp.status, 206);
  assert.equal(videoRangeResp.headers.get('content-type'), 'video/mp4');
  assert.equal(videoRangeResp.headers.get('content-range'), `bytes 2-5/${videoBytes.length}`);
  assert.equal(await videoRangeResp.text(), '2345');

  const secretUrl = `orion-attachment://remote/media?machineId=machine-omarchy&href=${encodeURIComponent(secretPath)}&threadId=host-thread-1`;
  const secretResp = await attachmentHandler(new Request(secretUrl));
  assert.equal(secretResp.status, 404);

  // 9. Strict canonical root containment & fail-closed security checks
  const outsideDir = path.join(tmpRoot, 'outside');
  const attachDir = path.join(tmpRoot, 'host-attachments');
  await Promise.all([
    fs.mkdir(outsideDir, { recursive: true }),
    fs.mkdir(attachDir, { recursive: true }),
  ]);
  const outsideSecret = path.join(outsideDir, 'credentials.txt');
  const outsidePng = path.join(outsideDir, 'private.png');
  const attachedNote = path.join(attachDir, 'attached.md');
  await fs.writeFile(outsideSecret, 'DO_NOT_LEAK', 'utf-8');
  await fs.writeFile(outsidePng, pngBytes);
  await fs.writeFile(attachedNote, '# Attached note\n', 'utf-8');

  const escapeTextLink = path.join(workspaceDir, 'escape-doc.md');
  const escapeMediaLink = path.join(workspaceDir, 'escape-img.png');
  await fs.symlink(outsideSecret, escapeTextLink);
  await fs.symlink(outsidePng, escapeMediaLink);

  // 9a. Path traversal (../) outside workspace/project roots is blocked
  const traversalRes = await handleLinkedFileRead({
    href: '../outside/credentials.txt',
    threadId: 'host-thread-1',
  });
  assert.equal(traversalRes.ok, false, 'relative ../ traversal outside allowed roots must be blocked');

  // 9b. Arbitrary absolute path & file:// URL outside allowed roots are blocked
  const absOutsideRes = await handleLinkedFileRead({
    href: outsideSecret,
    threadId: 'host-thread-1',
  });
  assert.equal(absOutsideRes.ok, false, 'arbitrary absolute path outside allowed roots must be blocked');

  const fileUrlOutsideRes = await handleLinkedFileRead({
    href: `file://${outsideSecret}`,
    threadId: 'host-thread-1',
  });
  assert.equal(fileUrlOutsideRes.ok, false, 'file:// URL outside allowed roots must be blocked');

  const etcPasswdRes = await handleLinkedFileRead({
    href: '/etc/passwd',
    threadId: 'host-thread-1',
  });
  assert.equal(etcPasswdRes.ok, false, '/etc/passwd must be blocked');

  // 9c. Caller-supplied baseDirs outside host-authoritative roots are ignored
  const filteredDirs = await resolveHostLinkedFileBaseDirs({
    threadId: 'host-thread-1',
    baseDirs: [outsideDir, '/etc', nestedDir],
  });
  assert.ok(!filteredDirs.includes(outsideDir), 'untrusted outsideDir must be stripped from baseDirs');
  assert.ok(!filteredDirs.includes('/etc'), 'untrusted /etc must be stripped from baseDirs');
  assert.equal(filteredDirs[0], nestedDir, 'authorized nestedDir remains prioritized');

  const untrustedBaseDirRes = await handleLinkedFileRead({
    href: 'credentials.txt',
    threadId: 'host-thread-1',
    baseDirs: [outsideDir],
  });
  assert.equal(untrustedBaseDirRes.ok, false, 'untrusted caller baseDirs must not allow reading outside files');

  // 9d. Symlinks inside workspace pointing outside allowed roots are blocked (both text & media)
  const symlinkEscapeTextRes = await handleLinkedFileRead({
    href: 'escape-doc.md',
    threadId: 'host-thread-1',
  });
  assert.equal(symlinkEscapeTextRes.ok, false, 'symlink escaping workspace to outside text file must be blocked');

  const symlinkEscapeMediaRes = await handleLinkedFileRead({
    href: 'escape-img.png',
    threadId: 'host-thread-1',
    media: true,
  });
  assert.equal(symlinkEscapeMediaRes.ok, false, 'symlink escaping workspace to outside image must be blocked');

  // 9e. Attachment dir returned by getAttachmentDirectoryPath is allowed when configured
  const savedDeps = remoteState.deps;
  remoteState.deps = { ...savedDeps, getAttachmentDirectoryPath: () => attachDir };
  const attachedRes = await handleLinkedFileRead({
    href: attachedNote,
    threadId: 'host-thread-1',
  });
  assert.equal(attachedRes.ok, true);
  assert.equal(Buffer.from(attachedRes.data, 'base64').toString('utf-8'), '# Attached note\n');

  // 9f. Fail closed when host has NO allowed canonical roots
  remoteState.deps = {};
  const emptyRootsDirs = await resolveHostLinkedFileBaseDirs({
    threadId: 'host-thread-1',
    baseDirs: [workspaceDir, outsideDir],
  });
  assert.deepEqual(emptyRootsDirs, [], 'no allowed roots must fail closed with empty baseDirs');
  const failClosedRes = await handleLinkedFileRead({
    href: 'build_improvement_audit.md',
    threadId: 'host-thread-1',
    baseDirs: [workspaceDir],
  });
  assert.equal(failClosedRes.ok, false, 'no allowed roots must refuse all reads');
  remoteState.deps = savedDeps;

  // 10. Windows UNC & device path rejection before path.resolve / fs.realpath
  for (const unsafeHref of [
    '\\\\server\\share\\secret.txt',
    '//server/share/secret.txt',
    '\\\\?\\C:\\Windows\\win.ini',
    '\\\\.\\pipe\\docker_engine',
    '//?/C:/Windows/win.ini',
    '//./pipe/docker_engine',
    'file://server/share/secret.txt',
    'file:////server/share/secret.txt',
    '%5C%5Cserver%5Cshare%5Csecret.txt',
  ]) {
    const res = await handleLinkedFileRead({
      href: unsafeHref,
      threadId: 'host-thread-1',
    });
    assert.equal(res.ok, false, `unsafe Windows UNC/device href must be rejected: ${unsafeHref}`);
  }

  const uncFilteredDirs = await resolveHostLinkedFileBaseDirs({
    threadId: 'host-thread-1',
    baseDirs: ['\\\\server\\share', '//server/share', '\\\\?\\C:\\dir', nestedDir],
  });
  assert.equal(uncFilteredDirs[0], nestedDir, 'UNC/device baseDirs must be stripped before resolution');
  assert.ok(!uncFilteredDirs.some((d) => d.includes('server') || d.includes('?')));

  // 11. GROK_HOME environment override is honored for Grok session allowed roots
  const prevGrokHome = process.env.GROK_HOME;
  const customGrokHome = path.join(tmpRoot, 'custom-grok-home');
  const grokSessionDir = path.join(
    customGrokHome,
    'sessions',
    encodeURIComponent(workspaceDir),
    'grok-sess-42'
  );
  await fs.mkdir(grokSessionDir, { recursive: true });
  await fs.writeFile(path.join(grokSessionDir, 'grok-artifact.md'), '# From GROK_HOME\n', 'utf-8');
  process.env.GROK_HOME = customGrokHome;
  remoteState.deps = {
    ...savedDeps,
    readThreadsIndex: async () => ({
      entries: [
        {
          id: 'host-thread-grok',
          shell: {
            id: 'host-thread-grok',
            projectId: 'proj-1',
            durangoWorkspace: { workingDir: workspaceDir, path: workspaceDir },
            agentSessionIds: { grok: 'grok-sess-42' },
          },
        },
      ],
    }),
  };
  try {
    const grokBaseDirs = await resolveHostLinkedFileBaseDirs({ threadId: 'host-thread-grok' });
    assert.ok(grokBaseDirs.includes(grokSessionDir), 'GROK_HOME session dir must be included in allowed baseDirs');
    const grokRead = await handleLinkedFileRead({
      href: 'grok-artifact.md',
      threadId: 'host-thread-grok',
    });
    assert.equal(grokRead.ok, true, 'linked file inside GROK_HOME session dir must be readable');
    assert.equal(grokRead.path, path.join(grokSessionDir, 'grok-artifact.md'));
    assert.equal(Buffer.from(grokRead.data, 'base64').toString('utf-8'), '# From GROK_HOME\n');
  } finally {
    if (prevGrokHome === undefined) delete process.env.GROK_HOME;
    else process.env.GROK_HOME = prevGrokHome;
    remoteState.deps = savedDeps;
  }

  // 12. bytesRead truncation safety (never zero-pad shrunk files; compute nextOffset from bytesRead)
  {
    const shrunkHandle = {
      read: async (buf) => {
        const content = Buffer.from('short-data', 'utf-8');
        content.copy(buf, 0);
        return { bytesRead: content.length };
      },
    };
    const partial = await readLinkedFileChunk(shrunkHandle, { size: 100, offset: 0, chunkBytes: 100 });
    assert.equal(partial.bytesRead, 10);
    assert.equal(partial.slice.length, 10, 'buffer must be sliced to actual bytesRead (no zero padding)');
    assert.equal(partial.slice.toString('utf-8'), 'short-data');
    assert.equal(partial.nextOffset, 10, 'nextOffset must be computed from bytesRead');

    const eofHandle = {
      read: async () => ({ bytesRead: 0 }),
    };
    const eofChunk = await readLinkedFileChunk(eofHandle, { size: 100, offset: 10, chunkBytes: 90 });
    assert.equal(eofChunk.bytesRead, 0);
    assert.equal(eofChunk.slice.length, 0);
    assert.equal(eofChunk.nextOffset, null, '0 bytesRead must terminate pagination (no infinite loop)');

    const fullHandle = {
      read: async (buf, _bufOff, len) => {
        buf.fill(0x41, 0, len);
        return { bytesRead: len };
      },
    };
    const midChunk = await readLinkedFileChunk(fullHandle, { size: 100, offset: 0, chunkBytes: 40 });
    assert.equal(midChunk.slice.length, 40);
    assert.equal(midChunk.nextOffset, 40);
    const lastChunk = await readLinkedFileChunk(fullHandle, { size: 100, offset: 60, chunkBytes: 40 });
    assert.equal(lastChunk.slice.length, 40);
    assert.equal(lastChunk.nextOffset, null);
  }

  // 13. O_NOFOLLOW + lstat dev/ino verification present in host-linked-files.js
  const hostLinkedSource = await fs.readFile(
    new URL('../src/main/remote/host-linked-files.js', import.meta.url),
    'utf-8'
  );
  assert.match(hostLinkedSource, /O_NOFOLLOW/);
  assert.match(hostLinkedSource, /stats\.dev !== lstats\.dev \|\|[\s\n]*stats\.ino !== lstats\.ino/);

  // 14. Remote reply screenshots: host snapshots, browser/device screenshot dirs,
  //     host-verified reply-referenced images (e.g. /tmp), and controller-side preservation
  {
    const hostAttachDir = path.join(tmpRoot, 'host-reply-attachments');
    const controllerAttachDir = path.join(tmpRoot, 'controller-reply-attachments');
    const browserShotsDir = path.join(tmpRoot, 'browser-shots');
    const deviceShotsDir = path.join(tmpRoot, 'device-shots');
    const tmpShotsDir = path.join(tmpRoot, 'tmp-picker-shots');
    await Promise.all([
      fs.mkdir(hostAttachDir, { recursive: true }),
      fs.mkdir(controllerAttachDir, { recursive: true }),
      fs.mkdir(browserShotsDir, { recursive: true }),
      fs.mkdir(deviceShotsDir, { recursive: true }),
      fs.mkdir(tmpShotsDir, { recursive: true }),
    ]);

    const browserShot = path.join(browserShotsDir, 't15.jpg');
    const browserShotBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02, 0xff, 0xd9]);
    const browserNote = path.join(browserShotsDir, 'note.txt');
    const deviceShot = path.join(deviceShotsDir, 'ios.png');
    const tmpCreamShot = path.join(tmpShotsDir, 'cream.jpg');
    const tmpCreamBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0xaa, 0xbb, 0xff, 0xd9]);
    const tmpUnreferencedShot = path.join(tmpShotsDir, 'other.jpg');
    const tmpSymlinkShot = path.join(tmpShotsDir, 'symlink.jpg');
    await Promise.all([
      fs.writeFile(browserShot, browserShotBytes),
      fs.writeFile(browserNote, 'not-media', 'utf-8'),
      fs.writeFile(deviceShot, pngBytes),
      fs.writeFile(tmpCreamShot, tmpCreamBytes),
      fs.writeFile(tmpUnreferencedShot, tmpCreamBytes),
    ]);
    await fs.symlink(tmpUnreferencedShot, tmpSymlinkShot);

    // Preserved snapshot on host survives workspace file deletion
    const vanishedWsShot = path.join(workspaceDir, 'vanished-ws.png');
    const vanishedBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xde, 0xad]);
    const hostSnapshotPath = replyImagePathFor(hostAttachDir, 'msg-vanished', vanishedWsShot);
    await fs.writeFile(hostSnapshotPath, vanishedBytes);

    remoteState.deps = {
      ...savedDeps,
      getAttachmentDirectoryPath: () => hostAttachDir,
      getBrowserScreenshotsDirectory: () => browserShotsDir,
      getDeviceScreenshotsDirectory: () => deviceShotsDir,
      readThreadById: async (id) =>
        id === 'host-thread-1'
          ? {
              id: 'host-thread-1',
              projectId: 'proj-1',
              messages: [
                {
                  id: 'msg-picker',
                  role: 'agent',
                  content: `### Cream\n![Redesigned](${tmpCreamShot})\n![Link](${tmpSymlinkShot})`,
                },
              ],
            }
          : null,
    };

    // 14a. Host serves browser-shots and device-shots for media: true, never text files
    const browserRes = await handleLinkedFileRead({
      href: browserShot,
      threadId: 'host-thread-1',
      media: true,
    });
    assert.equal(browserRes.ok, true);
    assert.deepEqual(Buffer.from(browserRes.data, 'base64'), browserShotBytes);

    const browserTextBlocked = await handleLinkedFileRead({
      href: browserNote,
      threadId: 'host-thread-1',
      media: false,
    });
    assert.equal(browserTextBlocked.ok, false, 'non-media text in browser-shots must stay blocked');

    const deviceRes = await handleLinkedFileRead({
      href: deviceShot,
      threadId: 'host-thread-1',
      media: true,
    });
    assert.equal(deviceRes.ok, true);
    assert.deepEqual(Buffer.from(deviceRes.data, 'base64'), pngBytes);

    // 14b. Host serves preserved reply snapshot after workspace file no longer exists
    const vanishedRes = await handleLinkedFileRead({
      href: vanishedWsShot,
      threadId: 'host-thread-1',
      messageId: 'msg-vanished',
      source: vanishedWsShot,
      media: true,
    });
    assert.equal(vanishedRes.ok, true);
    assert.deepEqual(Buffer.from(vanishedRes.data, 'base64'), vanishedBytes);

    // 14c. Host-verified reply-referenced image outside workspace roots (e.g. /tmp/...)
    const tmpWithoutMsg = await handleLinkedFileRead({
      href: tmpCreamShot,
      threadId: 'host-thread-1',
      media: true,
    });
    assert.equal(tmpWithoutMsg.ok, false, 'outside image without messageId must stay blocked');

    const tmpUnreferenced = await handleLinkedFileRead({
      href: tmpUnreferencedShot,
      threadId: 'host-thread-1',
      messageId: 'msg-picker',
      source: tmpUnreferencedShot,
      media: true,
    });
    assert.equal(tmpUnreferenced.ok, false, 'unreferenced outside image must stay blocked');

    const tmpSymlinkRes = await handleLinkedFileRead({
      href: tmpSymlinkShot,
      threadId: 'host-thread-1',
      messageId: 'msg-picker',
      source: tmpSymlinkShot,
      media: true,
    });
    assert.equal(tmpSymlinkRes.ok, false, 'leaf symlink outside roots must stay blocked even if referenced');

    const tmpAllowedRes = await handleLinkedFileRead({
      href: tmpCreamShot,
      threadId: 'host-thread-1',
      messageId: 'msg-picker',
      source: tmpCreamShot,
      media: true,
    });
    assert.equal(tmpAllowedRes.ok, true);
    assert.deepEqual(Buffer.from(tmpAllowedRes.data, 'base64'), tmpCreamBytes);

    // 14d. Controller preserves remote reply image locally and serves it after host deletes file & goes offline
    const remoteReplyUrl = `orion-attachment://remote/media?${new URLSearchParams({
      machineId: 'machine-omarchy',
      href: tmpCreamShot,
      threadId: 'host-thread-1',
      message: 'msg-picker',
      source: tmpCreamShot,
    }).toString()}`;
    await preserveReplyImages(controllerAttachDir, [remoteReplyUrl], {
      getRemoteAttachmentCacheDir: () => cacheDir,
      resolveRemoteMedia: (input) => fetchRemoteLinkedMedia(input),
    });
    await fs.rm(tmpCreamShot);
    simulateOffline = true;
    const offlineHandler = createAttachmentProtocolHandler({
      getAttachmentDirectoryPath: () => controllerAttachDir,
      getRemoteAttachmentCacheDir: () => cacheDir,
      resolveRemoteMedia: async () => ({ ok: false, error: 'offline' }),
    });
    const preservedRemoteResp = await offlineHandler(new Request(remoteReplyUrl));
    assert.equal(preservedRemoteResp.status, 200);
    assert.deepEqual(Buffer.from(await preservedRemoteResp.arrayBuffer()), tmpCreamBytes);
    simulateOffline = false;
    remoteState.deps = savedDeps;
  }

  console.log('✓ remote linked files tests passed');
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
