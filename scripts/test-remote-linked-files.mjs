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

const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-remote-linked-files-'));
process.env.ORION_TEST_USERDATA = path.join(tmpRoot, 'userdata');
process.env.ANTIGRAVITY_CLI_HOME = path.join(tmpRoot, 'agy-home');

const { remoteState, ATTACHMENT_CHUNK_BYTES } = await import('../src/main/remote/state.js');
const { handleLinkedFileRead, resolveHostLinkedFileBaseDirs } = await import(
  '../src/main/remote/host-linked-files.js'
);
const {
  bindControllerUploadTransport,
  cancelHostUploadTransfers,
  fetchRemoteLinkedFile,
  fetchRemoteLinkedMedia,
} = await import('../src/main/remote/controller-uploads.js');
const { createAttachmentProtocolHandler } = await import('../src/main/attachment-protocol.js');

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
        return await handleLinkedFileRead(legacyMsg);
      }
      return await handleLinkedFileRead(message);
    },
  });

  rpcCount = 0;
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

  console.log('✓ remote linked files tests passed');
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
