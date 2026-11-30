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
const { bindControllerUploadTransport, fetchRemoteLinkedFile } = await import(
  '../src/main/remote/controller-uploads.js'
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

  console.log('✓ remote linked files tests passed');
} finally {
  await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
}
