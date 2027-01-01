// Integration test for the remote-control engine (src/main/remote-control.js):
// spawns a HOST and a CONTROLLER as separate node processes (each with its own
// stubbed electron userData, so each mints its own machine identity), then
// drives the full flow over real TCP: pairing (good + wrong code + wrong
// account), session establishment, snapshot/thread fetch, runTurn round-trip
// through the host's renderer-command bridge, and revocation.
//
//   node scripts/test-remote-control.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const selfPath = fileURLToPath(import.meta.url);
const role = process.env.ORION_REMOTE_TEST_ROLE;
const candidatePort = () => crypto.randomInt(10_000, 30_000);

// ---------------------------------------------------------------------------
// Child roles

if (
  role === 'host' ||
  role === 'controller' ||
  role === 'account-expiry' ||
  role === 'shutdown-race' ||
  role === 'persistence-unavailable' ||
    role === 'persistence-corrupt' ||
    role === 'persistence-race' ||
    role === 'persistence-drain' ||
    role === 'outbound-disable-race' ||
    role === 'established-disable-race' ||
    role === 'pairing-disable-race' ||
    role === 'pairing-retry-race' ||
    role === 'firewall-and-identity' ||
    role === 'pq-security-suite' ||
    role === 'packaged-plaintext-migrate'
) {
  const { register } = await import('node:module');
  register('./remote-control-loader.mjs', import.meta.url);
  const engine = await import('../src/main/remote-control.js');
  // The engine requires a nonzero port. Bind directly instead of probing
  // and releasing a port that another process could take before configure.
  const startTestHost = async () => {
    let port = Number(process.env.ORION_REMOTE_TEST_PORT);
    for (let attempt = 1; ; attempt++) {
      await engine.configureRemoteControl({ enabled: true, allowIncoming: true, port });
      const { host } = engine.getRemoteControlState();
      if (host?.listening) return host.port;
      if (attempt >= 8 || !host?.error?.includes('EADDRINUSE')) {
        assert.fail(`host should be listening on ${port}: ${host?.error ?? 'unknown error'}`);
      }
      port = candidatePort();
    }
  };

  // remote:event broadcasts this process received (a controller's view).
  const remoteEventsSeen = [];

  const userId = process.env.ORION_REMOTE_TEST_USER ?? 'user_test_1';
  const testSessionToken = `test-token:${userId}`;
  const remoteAccountProofDeps = {
    createRemotePairingProof: async ({ token, challenge, machineId }) => {
      const proofUserId = String(token).startsWith('test-token:') ? String(token).slice(11) : '';
      if (!proofUserId) throw new Error('Invalid test account session.');
      return Buffer.from(JSON.stringify({ userId: proofUserId, challenge, machineId })).toString('base64url');
    },
    verifyRemotePairingProof: async ({ proof, challenge, machineId }) => {
      try {
        const payload = JSON.parse(Buffer.from(proof, 'base64url').toString('utf-8'));
        return payload.challenge === challenge && payload.machineId === machineId ? payload.userId : null;
      } catch {
        return null;
      }
    },
  };
  const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);
  let releaseBlockedPairingSave = null;

  if (role === 'host' && process.env.ORION_REMOTE_TEST_BLOCK_HOST_SAVE === '1') {
    const userData = process.env.ORION_TEST_USERDATA;
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(
      path.join(userData, 'orion-remote-control.json'),
      `${JSON.stringify({
        version: 1,
        machineId: 'pairing-save-race-host',
        machineName: 'Pairing save race host',
        hostDevices: [],
        remoteMachines: [],
      }, null, 2)}\n`
    );
    const fsPromises = (await import('node:fs/promises')).default;
    const originalRename = fsPromises.rename;
    let blocked = false;
    fsPromises.rename = async (...args) => {
      if (!blocked) {
        blocked = true;
        send({ kind: 'hostPairingSaveStarted' });
        await new Promise((resolve) => {
          releaseBlockedPairingSave = resolve;
        });
      }
      return originalRename(...args);
    };
  }

  if (role === 'packaged-plaintext-migrate') {
    const userData = process.env.ORION_TEST_USERDATA;
    const stateFile = path.join(userData, 'orion-remote-control.json');
    fs.mkdirSync(userData, { recursive: true });
    const rawSecret = crypto.randomBytes(32).toString('base64');
    fs.writeFileSync(
      stateFile,
      `${JSON.stringify({
        version: 1,
        machineId: 'packaged-migrate-host',
        machineName: 'Packaged migrate host',
        hostDevices: [
          {
            id: 'dev-plain',
            name: 'Plain device',
            userId,
            secret: { encrypted: false, value: rawSecret },
            pairedAt: '2026-08-01T00:00:00.000Z',
            lastSeenAt: null,
          },
        ],
        remoteMachines: [
          {
            id: 'mach-plain',
            name: 'Plain machine',
            host: '127.0.0.1',
            port: 47615,
            relay: false,
            userId,
            secret: { encrypted: false, value: rawSecret },
            pairedAt: '2026-08-01T00:00:00.000Z',
          },
        ],
      }, null, 2)}\n`
    );
    const { safeStorage } = await import('electron');
    if (process.env.ORION_TEST_SAFE_STORAGE === '1') {
      safeStorage.encryptString = (plain) => Buffer.from(`enc:${plain}`, 'utf8');
      safeStorage.decryptString = (buf) => {
        const s = buf.toString('utf8');
        if (!s.startsWith('enc:')) throw new Error('corrupt ciphertext');
        return s.slice(4);
      };
    }
    await engine.initRemoteControl({
      readSession: async () => ({ token: testSessionToken, user: { id: userId } }),
      readStoreState: async () => ({}),
      readThreadsFile: async () => ({ threads: [] }),
      broadcast: () => 0,
      dispatchRendererCommand: () => 0,
      ...remoteAccountProofDeps,
      getAppVersion: () => '0.0.0-test',
    });
    const state = engine.getRemoteControlState();
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    engine.shutdownRemoteControl();
    send({ kind: 'packagedMigrateResult', state, persisted, rawSecret });
    process.exit(0);
  }

  if (role === 'pq-security-suite') {
    const net = await import('node:net');
    const cryptoMod = await import('../src/main/remote-crypto.js');
    const stateMod = await import('../src/main/remote/state.js');
    const hostMod = await import('../src/main/remote/host-server.js');
    const uploadsMod = await import('../src/main/remote/host-uploads.js');

    const userData = process.env.ORION_TEST_USERDATA;
    fs.mkdirSync(userData, { recursive: true });
    const verifyTokensSeen = [];
    const stopTurnCalls = [];
    const dispatchedCommands = [];
    const hopRestrictionCalls = [];
    let flushRendererThreadsCount = 0;
    let rendererOpen = true;
    let rejectNextSteer = false;
    let verifyPairingDelayMs = 0;
    let verifyPairingCallCount = 0;
    let diskFreeOverride = 2 * 1024 * 1024 * 1024;
    let holdClaimedRun = false;
    let resolveHeldRun = null;

    const suiteThreads = [
      {
        id: 't-ro',
        projectId: 'p1',
        title: 'Read-only thread',
        status: 'idle',
        accessMode: 'read-only',
        modelId: 'claude:sonnet',
        createdAt: '2026-08-01T10:00:00.000Z',
        messages: [],
      },
      {
        id: 't-auto',
        projectId: 'p1',
        title: 'Auto thread',
        status: 'idle',
        accessMode: 'auto',
        modelId: 'claude:sonnet',
        createdAt: '2026-08-01T10:00:00.000Z',
        messages: [],
      },
      {
        id: 't-unknown',
        projectId: 'p1',
        title: 'Unknown mode thread',
        status: 'idle',
        accessMode: 'custom-sandbox-mode',
        modelId: 'claude:sonnet',
        createdAt: '2026-08-01T10:00:00.000Z',
        messages: [],
      },
      {
        id: 't-fa',
        projectId: 'p1',
        title: 'Full-access thread',
        status: 'running',
        accessMode: 'full-access',
        modelId: 'claude:sonnet',
        createdAt: '2026-08-01T10:00:00.000Z',
        messages: [],
      },
    ];

    await engine.initRemoteControl({
      readSession: async () => ({ token: testSessionToken, user: { id: userId } }),
      readStoreState: async () => ({ projects: [{ id: 'p1', name: 'orion', path: '/tmp/orion' }] }),
      readThreadsFile: async () => ({ threads: suiteThreads }),
      readThreadsIndex: async () => ({
        entries: suiteThreads.map((t) => ({ id: t.id, hash: `h-${t.id}`, shell: t, summary: null })),
      }),
      readThreadById: async (id) => suiteThreads.find((t) => t.id === id) ?? null,
      broadcast: () => (rendererOpen ? 1 : 0),
      flushRendererThreads: () => {
        flushRendererThreadsCount += 1;
      },
      applyRemoteHopRestriction: (threadId, info) => {
        hopRestrictionCalls.push({ threadId, ...info });
      },
      stopTurn: (info) => {
        stopTurnCalls.push(info);
      },
      dispatchRendererCommand: (payload) => {
        if (!rendererOpen) return 0;
        dispatchedCommands.push(payload.command);
        const { commandId, command } = payload;
        if (command.kind === 'runTurn' && holdClaimedRun) {
          engine.claimRemoteCommand({ commandId, threadId: command.threadId ?? 't-active-revoked' });
          resolveHeldRun = (ok) => engine.resolveRemoteCommand({ commandId, ok, threadId: command.threadId ?? 't-active-revoked' });
          return 1;
        }
        if (command.kind === 'runTurn') {
          engine.resolveRemoteCommand({ commandId, ok: true, threadId: command.threadId ?? 't-new' });
        } else if (command.kind === 'steerTurn') {
          if (rejectNextSteer) {
            rejectNextSteer = false;
            engine.resolveRemoteCommand({ commandId, ok: false, error: 'Cannot steer right now.' });
            return 1;
          }
          const claim = engine.claimRemoteCommand({ commandId, threadId: command.threadId });
          if (claim.ok) engine.resolveRemoteCommand({ commandId, ok: true, threadId: command.threadId });
        } else if (command.kind === 'btw' || command.kind === 'stopTurn' || command.kind === 'retryTurn' || command.kind === 'userAction') {
          const claim = engine.claimRemoteCommand({ commandId, threadId: command.threadId });
          if (claim.ok) engine.resolveRemoteCommand({ commandId, ok: true, threadId: command.threadId });
        }
        return 1;
      },
      createRemotePairingProof: remoteAccountProofDeps.createRemotePairingProof,
      verifyRemotePairingProof: async (args) => {
        verifyPairingCallCount += 1;
        verifyTokensSeen.push(args.token ?? null);
        if (verifyPairingDelayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, verifyPairingDelayMs));
        }
        return remoteAccountProofDeps.verifyRemotePairingProof(args);
      },
      getAttachmentDirectoryPath: () => path.join(userData, 'attachments'),
      getRemoteAttachmentCacheDir: () => path.join(userData, 'remote-cache'),
      freeDiskBytes: async () => diskFreeOverride,
      getAppVersion: () => '0.0.0-test',
    });

    const suitePort = await startTestHost();

    // A. MITM server-first confirm oracle check: fake MITM host sends wrong serverConfirm;
    // controller must abort WITHOUT sending any client confirm MAC!
    {
      let mitmSawClientConfirm = false;
      const mitmServer = net.createServer((socket) => {
        const ch = new cryptoMod.SecureChannel(socket, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
        const eph = cryptoMod.createEphemeralKeyPair();
        ch.onMessage((msg) => {
          if (msg.t === 'hello') {
            const enc = cryptoMod.mlKemEncapsulate(Buffer.from(msg.pqPub, 'base64'));
            ch.send({
              t: 'helloAck',
              v: 2,
              pub: eph.publicDer.toString('base64'),
              pqCt: enc.cipherText.toString('base64'),
              nonce: crypto.randomBytes(16).toString('base64'),
            });
            // MITM guesses wrong code -> sends bogus serverConfirm.
            ch.send({ t: 'confirm', mac: crypto.randomBytes(32).toString('base64') });
            return;
          }
          if (msg.t === 'confirm') mitmSawClientConfirm = true;
        });
      });
      await new Promise((resolve) => mitmServer.listen(0, '127.0.0.1', resolve));
      const mitmRes = await engine.pairWithRemoteHost({
        host: '127.0.0.1',
        port: mitmServer.address().port,
        code: 'ABCD-EFGH-JKMN',
      });
      await new Promise((resolve) => mitmServer.close(resolve));
      assert.equal(mitmRes.ok, false);
      assert.equal(mitmSawClientConfirm, false, 'controller must send ZERO confirm MACs to MITM without the code');
    }

    // B. Mutual account proof check: fake v2 host that omits hostAccountProof is rejected by controller.
    {
      const code = 'PQMN-RSTV-WXYZ';
      const psk = cryptoMod.pairingCodeToPskV2(code);
      const fakeHost = net.createServer((socket) => {
        const ch = new cryptoMod.SecureChannel(socket, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
        const eph = cryptoMod.createEphemeralKeyPair();
        let keys = null;
        let transcript = null;
        let stage = 'hello';
        ch.onMessage((msg, raw) => {
          if (stage === 'hello') {
            const enc = cryptoMod.mlKemEncapsulate(Buffer.from(msg.pqPub, 'base64'));
            const ackRaw = ch.send({
              t: 'helloAck',
              v: 2,
              pub: eph.publicDer.toString('base64'),
              pqCt: enc.cipherText.toString('base64'),
              nonce: crypto.randomBytes(16).toString('base64'),
            });
            transcript = cryptoMod.handshakeTranscriptV2(raw, ackRaw);
            keys = cryptoMod.deriveHandshakeKeysV2({
              privateKey: eph.privateKey,
              peerPublicDer: Buffer.from(msg.pub, 'base64'),
              mlKemSharedSecret: enc.sharedSecret,
              psk,
              transcript,
              isClient: false,
            });
            ch.send({ t: 'confirm', mac: cryptoMod.confirmationMac(keys.macKey, 'server', transcript).toString('base64') });
            stage = 'confirm';
            return;
          }
          if (stage === 'confirm') {
            ch.enableEncryption({ ...keys, version: 2, isClient: false });
            ch.setMaxFrame(cryptoMod.MAX_FRAME_BYTES);
            ch.send({
              t: 'pairChallenge',
              host: { id: 'fake-no-proof-host', name: 'No Proof Host' },
              challenge: crypto.randomBytes(32).toString('base64url'),
            });
            stage = 'pair';
            return;
          }
          if (stage === 'pair' && msg.t === 'pair') {
            assert.ok(typeof msg.controllerChallenge === 'string' && msg.controllerChallenge.length >= 32);
            // Omit hostAccountProof on v2!
            ch.send({
              t: 'res',
              reqId: msg.reqId,
              ok: true,
              host: { id: 'fake-no-proof-host', name: 'No Proof Host' },
              userId,
              secret: crypto.randomBytes(32).toString('base64'),
            });
            ch.close();
          }
        });
      });
      await new Promise((resolve) => fakeHost.listen(0, '127.0.0.1', resolve));
      const noProofRes = await engine.pairWithRemoteHost({
        host: '127.0.0.1',
        port: fakeHost.address().port,
        code,
      });
      await new Promise((resolve) => fakeHost.close(resolve));
      assert.equal(noProofRes.ok, false, 'v2 controller must reject host omitting hostAccountProof');
      assert.match(noProofRes.error, /account proof/i);
    }

    // C. Legacy v1 peer interop (unpinned controller connects to a v1-only host)
    //    AND anti-downgrade pinning (pinned v2 machine refuses v1-only host).
    {
      const v1Secret = crypto.randomBytes(32);
      const startV1Server = async (hostId) => {
        const srv = net.createServer((socket) => {
          const ch = new cryptoMod.SecureChannel(socket, { maxFrame: 4096 });
          const eph = cryptoMod.createEphemeralKeyPair();
          let stage = 'hello';
          let transcript = null;
          let keys = null;
          ch.onMessage((msg, raw) => {
            if (stage === 'hello') {
              if (msg.v !== 1) {
                ch.destroy();
                return;
              }
              const ackRaw = ch.send({
                t: 'helloAck',
                v: 1,
                pub: eph.publicDer.toString('base64'),
                nonce: crypto.randomBytes(16).toString('base64'),
              });
              transcript = cryptoMod.handshakeTranscript(raw, ackRaw);
              keys = cryptoMod.deriveHandshakeKeys({
                privateKey: eph.privateKey,
                peerPublicDer: Buffer.from(msg.pub, 'base64'),
                psk: v1Secret,
                transcript,
                isClient: false,
              });
              stage = 'confirm';
              return;
            }
            if (stage === 'confirm') {
              ch.send({ t: 'confirm', mac: cryptoMod.confirmationMac(keys.macKey, 'server', transcript).toString('base64') });
              ch.enableEncryption({ ...keys, version: 1, isClient: false });
              ch.setMaxFrame(cryptoMod.MAX_FRAME_BYTES);
              ch.send({ t: 'welcome', machine: { id: hostId, name: 'Legacy V1 Host' }, userId, features: [] });
              stage = 'ready';
              return;
            }
            if (stage === 'ready' && msg.t === 'ping') {
              ch.send({ t: 'res', reqId: msg.reqId, ok: true });
            }
          });
        });
        await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
        return srv;
      };

      const v1Srv = await startV1Server('legacy-v1-host');
      const v1Port = v1Srv.address().port;
      stateMod.remoteState.remoteMachines.push({
        id: 'legacy-v1-host',
        name: 'Legacy V1 Host',
        host: '127.0.0.1',
        port: v1Port,
        relay: false,
        lan: null,
        userId,
        secret: v1Secret.toString('base64'),
        pairedAt: new Date().toISOString(),
        minProtocolVersion: 1,
      });
      const v1Connect = await engine.connectRemoteMachine({ machineId: 'legacy-v1-host' });
      assert.equal(v1Connect.ok, true, `unpinned v1 fallback failed: ${v1Connect.error}`);
      const v1Entry = engine.getRemoteControlState().machines.find((m) => m.id === 'legacy-v1-host');
      assert.equal(v1Entry.protocolVersion, 1);
      assert.equal(v1Entry.pqSuite, null);
      engine.disconnectRemoteMachine({ machineId: 'legacy-v1-host' });

      // Now pin minProtocolVersion = 2 on the same machine: controller MUST refuse v1 fallback!
      const pinnedMachine = stateMod.remoteState.remoteMachines.find((m) => m.id === 'legacy-v1-host');
      pinnedMachine.minProtocolVersion = 2;
      const pinnedConnect = await engine.connectRemoteMachine({ machineId: 'legacy-v1-host' });
      assert.equal(pinnedConnect.ok, false, 'pinned v2 controller must refuse v1 fallback');
      await new Promise((resolve) => v1Srv.close(resolve));
    }

    // D. Host-side anti-downgrade pinning, runTurn read-only escalation refusal,
    //    steerTurn callerAccessMode enforcement, hopDepth/remoteOriginChain propagation,
    //    and freeDiskBytes === null fail-closed.
    {
      const devSecret = crypto.randomBytes(32);
      stateMod.remoteState.hostDevices.push({
        id: 'pinned-v2-dev',
        name: 'Pinned V2 Dev',
        userId,
        secret: devSecret.toString('base64'),
        pairedAt: new Date().toISOString(),
        lastSeenAt: null,
        minProtocolVersion: 2,
      });

      // Attempt v1 downgrade against host for pinned-v2-dev -> host must NOT
      // leak pinned status via an early hello-stage close (L1), and MUST fail
      // identically at confirm even when client proves with the real device secret!
      const downSock = net.connect(suitePort, '127.0.0.1');
      await new Promise((resolve) => downSock.on('connect', resolve));
      const downCh = new cryptoMod.SecureChannel(downSock, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
      const downEph = cryptoMod.createEphemeralKeyPair();
      let downHelloRaw = null;
      let sawHelloAck = false;
      const downOutcome = await new Promise((resolve) => {
        downCh.onMessage((m, raw) => {
          if (m.t === 'helloAck') {
            sawHelloAck = true;
            const tr = cryptoMod.handshakeTranscript(downHelloRaw, raw);
            const keys = cryptoMod.deriveHandshakeKeys({
              privateKey: downEph.privateKey,
              peerPublicDer: Buffer.from(m.pub, 'base64'),
              psk: devSecret,
              transcript: tr,
              isClient: true,
            });
            downCh.send({
              t: 'confirm',
              mac: cryptoMod.confirmationMac(keys.macKey, 'client', tr).toString('base64'),
            });
            return;
          }
          if (m.t === 'confirm') resolve('confirmed');
        });
        downCh.onClose(() => resolve('closed'));
        downHelloRaw = downCh.send({
          t: 'hello',
          v: 1,
          mode: 'session',
          deviceId: 'pinned-v2-dev',
          pub: downEph.publicDer.toString('base64'),
          nonce: crypto.randomBytes(16).toString('base64'),
        });
        setTimeout(() => resolve('timeout'), 2000);
      });
      assert.equal(sawHelloAck, true, 'v1 downgrade for pinned device should reply with helloAck to avoid deviceId enumeration');
      assert.equal(downOutcome, 'closed', 'host must reject v1 downgrade at confirm even with valid secret');

      // Connect properly on v2 as pinned-v2-dev.
      const openV2Session = async (deviceId, secretBuf, { relay = false } = {}) => {
        let clientCh;
        if (relay) {
          // In-memory duplex transport with ip: RELAY_SOURCE!
          let hostOnData = null;
          let hostOnClose = null;
          let clientOnData = null;
          let clientOnClose = null;
          const hostTransport = {
            kind: 'relay',
            socket: null,
            pendingWriteBytes: 0,
            onData: (h) => {
              hostOnData = h;
            },
            onClose: (h) => {
              hostOnClose = h;
            },
            write: (buf) => {
              queueMicrotask(() => clientOnData?.(Buffer.from(buf)));
              return true;
            },
            close: () => queueMicrotask(() => { hostOnClose?.(); clientOnClose?.(); }),
            destroy: (e) => queueMicrotask(() => { hostOnClose?.(e); clientOnClose?.(e); }),
          };
          const clientTransport = {
            kind: 'relay',
            socket: null,
            pendingWriteBytes: 0,
            onOpen: (h) => queueMicrotask(h),
            onData: (h) => {
              clientOnData = h;
            },
            onClose: (h) => {
              clientOnClose = h;
            },
            write: (buf) => {
              queueMicrotask(() => hostOnData?.(Buffer.from(buf)));
              return true;
            },
            close: () => queueMicrotask(() => { clientOnClose?.(); hostOnClose?.(); }),
            destroy: (e) => queueMicrotask(() => { clientOnClose?.(e); hostOnClose?.(e); }),
          };
          hostMod.handleInboundConnection(hostTransport, { ip: stateMod.RELAY_SOURCE });
          clientCh = new cryptoMod.SecureChannel(clientTransport, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
        } else {
          const sock = net.connect(suitePort, '127.0.0.1');
          await new Promise((resolve) => sock.on('connect', resolve));
          clientCh = new cryptoMod.SecureChannel(sock, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
        }
        const inbox = [];
        const waiters = [];
        const eph = cryptoMod.createEphemeralKeyPair();
        const pq = cryptoMod.createEphemeralPqKeyPair();
        let helloRaw = null;
        let keys = null;
        let transcript = null;
        let stage = 'helloAck';
        const pushMsg = (entry) => {
          const w = waiters.shift();
          if (w) w(entry);
          else inbox.push(entry);
        };
        const nextMsg = () =>
          inbox.length > 0 ? Promise.resolve(inbox.shift()) : new Promise((resolve) => waiters.push(resolve));
        clientCh.onMessage((message, raw) => {
          if (stage === 'helloAck') {
            assert.equal(message.t, 'helloAck');
            const ss = cryptoMod.mlKemDecapsulate(Buffer.from(message.pqCt, 'base64'), pq.secretKey);
            transcript = cryptoMod.handshakeTranscriptV2(helloRaw, raw);
            keys = cryptoMod.deriveHandshakeKeysV2({
              privateKey: eph.privateKey,
              peerPublicDer: Buffer.from(message.pub, 'base64'),
              mlKemSharedSecret: ss,
              psk: secretBuf,
              transcript,
              isClient: true,
            });
            clientCh.send({
              t: 'confirm',
              mac: cryptoMod.confirmationMac(keys.macKey, 'client', transcript).toString('base64'),
            });
            stage = 'confirm';
            return;
          }
          if (stage === 'confirm') {
            assert.equal(message.t, 'confirm');
            clientCh.enableEncryption({ ...keys, version: 2, isClient: true });
            clientCh.setMaxFrame(cryptoMod.MAX_FRAME_BYTES);
            stage = 'ready';
            return;
          }
          pushMsg({ message, raw });
        });
        helloRaw = clientCh.send({
          t: 'hello',
          v: 2,
          mode: 'session',
          deviceId,
          pub: eph.publicDer.toString('base64'),
          pqPub: pq.publicKey.toString('base64'),
          nonce: crypto.randomBytes(16).toString('base64'),
        });
        const welcome = (await nextMsg()).message;
        assert.equal(welcome.t, 'welcome');
        const rpc = async (msg) => {
          const reqId = crypto.randomUUID();
          clientCh.send({ ...msg, reqId });
          for (;;) {
            const { message } = await nextMsg();
            if (message.t === 'res' && message.reqId === reqId) return message;
          }
        };
        return { channel: clientCh, rpc };
      };

      const { channel: ch, rpc } = await openV2Session('pinned-v2-dev', devSecret);

      // 1. runTurn read-only escalation refusal
      const escalated = await rpc({
        t: 'runTurn',
        threadId: 't-ro',
        prompt: 'escalate me',
        accessMode: 'full-access',
      });
      assert.equal(escalated.ok, false, 'runTurn must refuse escalating read-only thread to full-access');
      assert.match(escalated.error, /escalate/i);

      const sameMode = await rpc({
        t: 'runTurn',
        threadId: 't-ro',
        prompt: 'stay read-only',
        accessMode: 'read-only',
        hopDepth: 2,
        remoteOriginChain: ['machine-a', 'machine-b'],
      });
      assert.equal(sameMode.ok, true);
      const lastRunCmd = dispatchedCommands.at(-1);
      assert.equal(lastRunCmd.hopDepth, 2);
      assert.deepEqual(lastRunCmd.remoteOriginChain, ['machine-a', 'machine-b', 'pinned-v2-dev']);

      // H3: fromAgent: true with omitted/0 hopDepth enforces hopDepth >= 1 & appends authenticated deviceId!
      const agentRun = await rpc({
        t: 'runTurn',
        threadId: 't-ro',
        prompt: 'agent delegated without hopDepth',
        fromAgent: true,
        hopDepth: 0,
      });
      assert.equal(agentRun.ok, true);
      const lastAgentRunCmd = dispatchedCommands.at(-1);
      assert.equal(lastAgentRunCmd.hopDepth, 1);
      assert.deepEqual(lastAgentRunCmd.remoteOriginChain, ['pinned-v2-dev']);

      // H4: legacy 'auto' thread normalizes to 'workspace-write' (refuses 'full-access', allows 'workspace-write'),
      // and unknown non-empty thread accessMode fails closed to 'read-only' on runTurn!
      const autoEscalate = await rpc({
        t: 'runTurn',
        threadId: 't-auto',
        prompt: 'escalate auto to full',
        accessMode: 'full-access',
      });
      assert.equal(autoEscalate.ok, false, 'runTurn must refuse escalating legacy auto thread to full-access');
      const autoSame = await rpc({
        t: 'runTurn',
        threadId: 't-auto',
        prompt: 'keep workspace-write on auto',
        accessMode: 'workspace-write',
      });
      assert.equal(autoSame.ok, true);
      const unknownEscalate = await rpc({
        t: 'runTurn',
        threadId: 't-unknown',
        prompt: 'escalate unknown mode',
        accessMode: 'workspace-write',
      });
      assert.equal(unknownEscalate.ok, false, 'unknown non-empty thread accessMode must fail closed to read-only');

      // 2. steerTurn callerAccessMode enforcement & H3/H4 claim-gated hop restriction
      const badSteer = await rpc({
        t: 'steerTurn',
        threadId: 't-fa',
        prompt: 'steer higher privilege thread',
        callerAccessMode: 'read-only',
      });
      assert.equal(badSteer.ok, false, 'steerTurn must refuse steering thread with higher accessMode than caller');
      assert.match(badSteer.error, /higher access/i);

      // H4: steering unknown-mode thread with non-full-access caller must fail closed!
      const unknownSteer = await rpc({
        t: 'steerTurn',
        threadId: 't-unknown',
        prompt: 'steer unknown mode thread',
        callerAccessMode: 'workspace-write',
      });
      assert.equal(unknownSteer.ok, false, 'steerTurn on unknown-mode thread must fail closed for non-full-access caller');

      // H3: failed/rejected steerTurn MUST NOT call applyRemoteHopRestriction!
      hopRestrictionCalls.length = 0;
      rejectNextSteer = true;
      const rejectedSteer = await rpc({
        t: 'steerTurn',
        threadId: 't-ro',
        prompt: 'will fail claim',
        fromAgent: true,
        hopDepth: 2,
        remoteOriginChain: ['machine-x'],
      });
      assert.equal(rejectedSteer.ok, false);
      assert.equal(hopRestrictionCalls.length, 0, 'failed steerTurn must not mutate applyRemoteHopRestriction');

      const goodSteer = await rpc({
        t: 'steerTurn',
        threadId: 't-ro',
        prompt: 'steer read-only thread',
        clientUserMessageId: '9b13e0eb-f110-42f4-b7e8-0767e7e32f1c',
        callerAccessMode: 'workspace-write',
        hopDepth: 1,
        remoteOriginChain: ['machine-a'],
      });
      assert.equal(goodSteer.ok, true);
      const lastSteerCmd = dispatchedCommands.at(-1);
      assert.equal(lastSteerCmd.clientUserMessageId, '9b13e0eb-f110-42f4-b7e8-0767e7e32f1c');
      assert.equal(lastSteerCmd.hopDepth, 1);
      assert.deepEqual(lastSteerCmd.remoteOriginChain, ['machine-a', 'pinned-v2-dev']);
      assert.equal(hopRestrictionCalls.length, 1, 'claimed steerTurn must invoke applyRemoteHopRestriction');
      assert.equal(hopRestrictionCalls[0].threadId, 't-ro');
      assert.deepEqual(hopRestrictionCalls[0].remoteOriginChain, ['machine-a', 'pinned-v2-dev']);

      // H3: steerTurn with fromAgent: true (omitting hopDepth) enforces hopDepth = 1 & appends deviceId!
      const agentSteer = await rpc({
        t: 'steerTurn',
        threadId: 't-ro',
        prompt: 'agent steer',
        fromAgent: true,
      });
      assert.equal(agentSteer.ok, true);
      const lastAgentSteerCmd = dispatchedCommands.at(-1);
      assert.equal(lastAgentSteerCmd.hopDepth, 1);
      assert.deepEqual(lastAgentSteerCmd.remoteOriginChain, ['pinned-v2-dev']);

      // 3. freeDiskBytes === null must fail closed on uploadOpen
      diskFreeOverride = null;
      const openFail = await rpc({
        t: 'uploadOpen',
        name: 'test.bin',
        mimeType: 'application/octet-stream',
        size: 1024,
      });
      assert.equal(openFail.ok, false, 'uploadOpen must fail closed when freeDiskBytes returns null');
      assert.match(openFail.error, /disk space/i);
      diskFreeOverride = 2 * 1024 * 1024 * 1024;

      // 4. Device revocation stops active turns & discards claimed uploads immediately!
      const opened = await rpc({
        t: 'uploadOpen',
        name: 'revoked-upload.txt',
        mimeType: 'text/plain',
        size: 5,
      });
      assert.equal(opened.ok, true);
      const chunked = await rpc({
        t: 'uploadChunk',
        uploadId: opened.uploadId,
        offset: 0,
        data: Buffer.from('hello').toString('base64'),
      });
      assert.equal(chunked.ok, true);
      assert.equal(chunked.done, true);
      const uploadedFilePath = chunked.path;
      assert.equal(fs.existsSync(uploadedFilePath), true);

      holdClaimedRun = true;
      dispatchedCommands.length = 0;
      stopTurnCalls.length = 0;
      const runReqId = crypto.randomUUID();
      ch.send({
        t: 'runTurn',
        reqId: runReqId,
        projectId: 'p1',
        prompt: 'active turn to revoke',
        attachments: [{ uploadId: opened.uploadId, name: 'revoked-upload.txt' }],
      });
      // Wait for command to be claimed.
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.equal(typeof resolveHeldRun, 'function');

      const revRes = await engine.revokeRemoteDevice({ deviceId: 'pinned-v2-dev' });
      assert.equal(revRes.ok, true);
      await new Promise((resolve) => setTimeout(resolve, 60));
      assert.ok(
        stopTurnCalls.some((c) => c.threadId === 't-active-revoked' && c.deviceId === 'pinned-v2-dev'),
        'revoking device must call deps.stopTurn for active threads initiated by that device'
      );
      assert.ok(
        dispatchedCommands.some((c) => c.kind === 'stopTurn' && c.threadId === 't-active-revoked'),
        'revoking device must dispatch renderer stopTurn for active threads'
      );
      // Claimed upload must be discarded immediately on failed settle after revocation!
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(fs.existsSync(uploadedFilePath), false, 'claimed upload must be deleted immediately on revocation');
      ch.destroy();

      // 5. Relay per-deviceId rate-limit isolation & >6 authenticated relay sessions!
      const goodRelaySecret = crypto.randomBytes(32);
      stateMod.remoteState.hostDevices.push({
        id: 'good-relay-device',
        name: 'Good Relay',
        userId,
        secret: goodRelaySecret.toString('base64'),
        pairedAt: new Date().toISOString(),
        lastSeenAt: null,
        minProtocolVersion: 2,
      });
      // Cause 12 failed handshakes for bad-relay-device over RELAY_SOURCE.
      for (let i = 0; i < 12; i += 1) {
        let hostOnData = null;
        const tHost = {
          kind: 'relay',
          socket: null,
          onData: (h) => { hostOnData = h; },
          onClose: () => {},
          write: () => true,
          close: () => {},
          destroy: () => {},
        };
        hostMod.handleInboundConnection(tHost, { ip: stateMod.RELAY_SOURCE });
        const eph = cryptoMod.createEphemeralKeyPair();
        const pq = cryptoMod.createEphemeralPqKeyPair();
        const helloPayload = Buffer.from(
          JSON.stringify({
            t: 'hello',
            v: 2,
            mode: 'session',
            deviceId: 'bad-relay-device',
            pub: eph.publicDer.toString('base64'),
            pqPub: pq.publicKey.toString('base64'),
            nonce: crypto.randomBytes(16).toString('base64'),
          }),
          'utf8'
        );
        const h1 = Buffer.alloc(4);
        h1.writeUInt32BE(helloPayload.length);
        hostOnData(Buffer.concat([h1, helloPayload]));
        const confirmPayload = Buffer.from(JSON.stringify({ t: 'confirm', mac: crypto.randomBytes(32).toString('base64') }), 'utf8');
        const h2 = Buffer.alloc(4);
        h2.writeUInt32BE(confirmPayload.length);
        hostOnData(Buffer.concat([h2, confirmPayload]));
      }
      // good-relay-device MUST still be able to open 7 concurrent relay sessions (not blocked by bad-relay-device or pre-auth cap of 6)!
      const goodSessions = [];
      for (let i = 0; i < 6; i += 1) {
        goodSessions.push(await openV2Session('good-relay-device', goodRelaySecret, { relay: true }));
      }
      // Also a 2nd legitimate relay device can connect while 6 sessions of good-relay-device are active!
      const secondRelaySecret = crypto.randomBytes(32);
      stateMod.remoteState.hostDevices.push({
        id: 'good-relay-device-2',
        name: 'Good Relay 2',
        userId,
        secret: secondRelaySecret.toString('base64'),
        pairedAt: new Date().toISOString(),
        lastSeenAt: null,
        minProtocolVersion: 2,
      });
      const seventh = await openV2Session('good-relay-device-2', secondRelaySecret, { relay: true });
      assert.equal((await seventh.rpc({ t: 'ping' })).ok, true);
      for (const s of [...goodSessions, seventh]) s.channel.destroy();
    }

    // E. threadResponseFitsFrame & fitSnapshot bounds checks.
    {
      const maxFrame = cryptoMod.MAX_FRAME_BYTES;
      const hugeThread = { id: 't-big', body: 'x'.repeat(maxFrame - 200) };
      const bigDirectPayload = {
        ok: true,
        thread: hugeThread,
        pendingUserActions: [{ id: 'a1', action: 'y'.repeat(500) }],
        sidebarState: { settledAt: null, snoozedAt: null, pinnedAt: null },
        storedVersion: 'v1',
      };
      assert.equal(
        hostMod.threadResponseFitsFrame('req-1', bigDirectPayload),
        false,
        'threadResponseFitsFrame must account for full directPayload envelope + GCM overhead'
      );
      const smallDirectPayload = {
        ok: true,
        thread: { id: 't-small', body: 'ok' },
        pendingUserActions: [],
        sidebarState: { settledAt: null, snoozedAt: null, pinnedAt: null },
      };
      assert.equal(hostMod.threadResponseFitsFrame('req-1', smallDirectPayload), true);

      // Massive snapshot must fit strictly under MAX_FRAME_BYTES - ENCRYPTED_FRAME_OVERHEAD_BYTES.
      const hugeSnapshot = {
        machine: { id: 'm1', name: 'Host' },
        capturedAt: new Date().toISOString(),
        projects: [{ id: 'p1', name: 'proj', path: '/tmp/proj', repoId: null }],
        threads: Array.from({ length: 1200 }, (_, i) => ({
          id: `t-${i}`,
          projectId: 'p1',
          parentThreadId: null,
          subagent: false,
          title: `Thread ${i} ${'T'.repeat(500)}`,
          status: 'idle',
          modelId: 'claude:sonnet',
          createdAt: '2026-08-01T00:00:00.000Z',
          updatedAt: `2026-08-01T00:${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}.000Z`,
          messageCount: i,
          summary: { text: 'S'.repeat(8000) },
          settings: { accessMode: 'full-access' },
        })),
      };
      const fitted = hostMod.fitSnapshot(hugeSnapshot, { reqId: 'snap-1', maxBytes: 128 * 1024 });
      const fittedBytes = Buffer.byteLength(
        JSON.stringify({ t: 'res', reqId: 'snap-1', ok: true, snapshot: fitted }),
        'utf8'
      );
      assert.ok(fittedBytes <= 128 * 1024, `fitSnapshot must fit within limit, got ${fittedBytes}`);
      assert.ok(fitted.threads.length > 0 && fitted.threads.length < hugeSnapshot.threads.length);
    }

    // F. handleRemoteControlSystemResume: calls reconnectNow, clears failure caches, probes & closes dead sessions.
    {
      let reconnectNowCalled = 0;
      stateMod.remoteState.relayListener = {
        reconnectNow: () => {
          reconnectNowCalled += 1;
        },
        stop: () => {},
      };
      stateMod.remoteState.lanFailures.set('m1', Date.now());
      stateMod.remoteState.directFailures.set('m1', Date.now());
      let deadDestroyed = false;
      const deadSession = {
        key: 'dead-machine',
        transfer: false,
        machineId: 'dead-machine',
        route: 'direct',
        ready: true,
        pending: new Map(),
        channel: {
          closed: false,
          send: () => {}, // blackholed: never answers ping!
          destroy: () => {
            deadDestroyed = true;
          },
        },
        abortController: new AbortController(),
      };
      stateMod.remoteState.clientSessions.set('dead-machine', deadSession);
      stateMod.remoteState.deps.resumePingTimeoutMs = 40;
      engine.handleRemoteControlSystemSuspend();
      engine.handleRemoteControlSystemResume();
      assert.equal(reconnectNowCalled, 1, 'resume must call relayListener.reconnectNow()');
      assert.equal(stateMod.remoteState.lanFailures.size, 0, 'resume must clear lanFailures');
      assert.equal(stateMod.remoteState.directFailures.size, 0, 'resume must clear directFailures');
      await new Promise((resolve) => setTimeout(resolve, 100));
      assert.equal(deadDestroyed, true, 'resume must close sessions whose ping times out');
      assert.equal(stateMod.remoteState.clientSessions.has('dead-machine'), false);
      stateMod.remoteState.relayListener = null;
    }

    // Verify removeUnusedUploadFilesSync closes open file handles before rmSync.
    {
      const tmpUploadFile = path.join(userData, 'open-handle-orphan.bin');
      const fsPromises = await import('node:fs/promises');
      const handle = await fsPromises.open(tmpUploadFile, 'w');
      stateMod.remoteState.deviceUploads.set(
        'dev-cleanup',
        new Map([['u1', { id: 'u1', deviceId: 'dev-cleanup', used: false, claimed: false, handle, path: tmpUploadFile }]])
      );
      uploadsMod.removeUnusedUploadFilesSync();
      assert.equal(fs.existsSync(tmpUploadFile), false, 'removeUnusedUploadFilesSync must close handle and remove file');
    }

    // G. C1: On-path MitM cannot relay v2 accountProof OR hostAccountProof between two handshakes with different transcripts!
    {
      const pairing = engine.startRemotePairing();
      assert.equal(pairing.ok, true);
      const psk = cryptoMod.pairingCodeToPskV2(pairing.code);
      // Active MitM terminates a v2 channel with the controller (transcript T_cm)
      // and a separate v2 channel with the real host (transcript T_mh != T_cm),
      // then relays pairChallenge and pair/accountProof across the two channels.
      const mitmProxy = net.createServer((clientSock) => {
        const hostSock = net.connect(suitePort, '127.0.0.1');
        const cCh = new cryptoMod.SecureChannel(clientSock, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
        const hCh = new cryptoMod.SecureChannel(hostSock, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
        const cEph = cryptoMod.createEphemeralKeyPair();
        const hEph = cryptoMod.createEphemeralKeyPair();
        const hPq = cryptoMod.createEphemeralPqKeyPair();
        let cKeys = null;
        let cTranscript = null;
        let cStage = 'hello';
        let hHelloRaw = null;
        let hKeys = null;
        let hTranscript = null;
        let hStage = 'helloAck';
        let cReady = false;
        let hReady = false;
        const fromHostQueue = [];
        const fromClientQueue = [];

        const flushRelay = () => {
          if (!cReady || !hReady) return;
          while (fromHostQueue.length > 0) cCh.send(fromHostQueue.shift());
          while (fromClientQueue.length > 0) hCh.send(fromClientQueue.shift());
        };

        hostSock.on('connect', () => {
          hHelloRaw = hCh.send({
            t: 'hello',
            v: 2,
            mode: 'pair',
            pub: hEph.publicDer.toString('base64'),
            pqPub: hPq.publicKey.toString('base64'),
            nonce: crypto.randomBytes(16).toString('base64'),
          });
        });

        hCh.onMessage((msg, raw) => {
          if (hStage === 'helloAck') {
            const ss = cryptoMod.mlKemDecapsulate(Buffer.from(msg.pqCt, 'base64'), hPq.secretKey);
            hTranscript = cryptoMod.handshakeTranscriptV2(hHelloRaw, raw);
            hKeys = cryptoMod.deriveHandshakeKeysV2({
              privateKey: hEph.privateKey,
              peerPublicDer: Buffer.from(msg.pub, 'base64'),
              mlKemSharedSecret: ss,
              psk,
              transcript: hTranscript,
              isClient: true,
            });
            hStage = 'confirm';
            return;
          }
          if (hStage === 'confirm') {
            hCh.send({
              t: 'confirm',
              mac: cryptoMod.confirmationMac(hKeys.macKey, 'client', hTranscript).toString('base64'),
            });
            hCh.enableEncryption({ ...hKeys, version: 2, isClient: true });
            hCh.setMaxFrame(cryptoMod.MAX_FRAME_BYTES);
            hStage = 'ready';
            hReady = true;
            flushRelay();
            return;
          }
          if (cReady) cCh.send(msg);
          else fromHostQueue.push(msg);
        });

        cCh.onMessage((msg, raw) => {
          if (cStage === 'hello') {
            const enc = cryptoMod.mlKemEncapsulate(Buffer.from(msg.pqPub, 'base64'));
            const ackRaw = cCh.send({
              t: 'helloAck',
              v: 2,
              pub: cEph.publicDer.toString('base64'),
              pqCt: enc.cipherText.toString('base64'),
              nonce: crypto.randomBytes(16).toString('base64'),
            });
            cTranscript = cryptoMod.handshakeTranscriptV2(raw, ackRaw);
            cKeys = cryptoMod.deriveHandshakeKeysV2({
              privateKey: cEph.privateKey,
              peerPublicDer: Buffer.from(msg.pub, 'base64'),
              mlKemSharedSecret: enc.sharedSecret,
              psk,
              transcript: cTranscript,
              isClient: false,
            });
            cCh.send({
              t: 'confirm',
              mac: cryptoMod.confirmationMac(cKeys.macKey, 'server', cTranscript).toString('base64'),
            });
            cStage = 'confirm';
            return;
          }
          if (cStage === 'confirm') {
            cCh.enableEncryption({ ...cKeys, version: 2, isClient: false });
            cCh.setMaxFrame(cryptoMod.MAX_FRAME_BYTES);
            cStage = 'ready';
            cReady = true;
            flushRelay();
            return;
          }
          if (hReady) hCh.send(msg);
          else fromClientQueue.push(msg);
        });
        cCh.onClose(() => hCh.destroy());
        hCh.onClose(() => cCh.destroy());
      });
      await new Promise((resolve) => mitmProxy.listen(0, '127.0.0.1', resolve));
      // Victim controller (distinct deviceId from host) performs a genuine v2
      // handshake with the MitM (transcript T_cm), mints its channel-bound
      // accountProof against T_cm, and sends `pair`; MitM relays it to the real
      // host (transcript T_mh != T_cm), which MUST reject the proof!
      const victimSock = net.connect(mitmProxy.address().port, '127.0.0.1');
      await new Promise((resolve) => victimSock.on('connect', resolve));
      const victimCh = new cryptoMod.SecureChannel(victimSock, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
      const vEph = cryptoMod.createEphemeralKeyPair();
      const vPq = cryptoMod.createEphemeralPqKeyPair();
      let vHelloRaw = null;
      let vTr = null;
      let vKeys = null;
      let vStage = 'helloAck';
      const mitmPairRes = await new Promise((resolve) => {
        victimCh.onMessage(async (msg, raw) => {
          if (vStage === 'helloAck') {
            const ss = cryptoMod.mlKemDecapsulate(Buffer.from(msg.pqCt, 'base64'), vPq.secretKey);
            vTr = cryptoMod.handshakeTranscriptV2(vHelloRaw, raw);
            vKeys = cryptoMod.deriveHandshakeKeysV2({
              privateKey: vEph.privateKey,
              peerPublicDer: Buffer.from(msg.pub, 'base64'),
              mlKemSharedSecret: ss,
              psk,
              transcript: vTr,
              isClient: true,
            });
            vStage = 'confirm';
            return;
          }
          if (vStage === 'confirm') {
            assert.equal(msg.t, 'confirm');
            victimCh.send({
              t: 'confirm',
              mac: cryptoMod.confirmationMac(vKeys.macKey, 'client', vTr).toString('base64'),
            });
            victimCh.enableEncryption({ ...vKeys, version: 2, isClient: true });
            victimCh.setMaxFrame(cryptoMod.MAX_FRAME_BYTES);
            vStage = 'pair';
            return;
          }
          if (msg.t === 'pairChallenge') {
            const boundChallenge = cryptoMod.derivePairingProofChallengeV2('controller', vTr, msg.challenge);
            const accountProof = await remoteAccountProofDeps.createRemotePairingProof({
              token: testSessionToken,
              challenge: boundChallenge,
              machineId: msg.host.id,
            });
            victimCh.send({
              t: 'pair',
              reqId: 'mitm-pair-1',
              device: { id: 'mitm-victim-controller', name: 'Victim Controller' },
              accountProof,
              controllerChallenge: crypto.randomBytes(32).toString('base64url'),
            });
            return;
          }
          if (msg.t === 'res') {
            resolve(msg);
          }
        });
        victimCh.onClose(() => resolve({ ok: false, error: 'closed' }));
        vHelloRaw = victimCh.send({
          t: 'hello',
          v: 2,
          mode: 'pair',
          pub: vEph.publicDer.toString('base64'),
          pqPub: vPq.publicKey.toString('base64'),
          nonce: crypto.randomBytes(16).toString('base64'),
        });
      });
      victimCh.destroy();
      await new Promise((resolve) => mitmProxy.close(resolve));
      engine.cancelRemotePairing();
      assert.equal(mitmPairRes.ok, false, 'host must reject v2 accountProof relayed across mismatched transcripts');
      assert.match(mitmPairRes.error, /same Durango account/i);

      // Reverse C1 + M2 + L7: fake v2 host sending unbound hostAccountProof, malformed secret, or non-confirm msg!
      const runFakeV2Host = async (mode) => {
        const code = 'PQMN-RSTV-WXY2';
        const fakePsk = cryptoMod.pairingCodeToPskV2(code);
        const srv = net.createServer((socket) => {
          const ch = new cryptoMod.SecureChannel(socket, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
          const eph = cryptoMod.createEphemeralKeyPair();
          let keys = null;
          let transcript = null;
          let stage = 'hello';
          ch.onMessage(async (msg, raw) => {
            if (stage === 'hello') {
              const enc = cryptoMod.mlKemEncapsulate(Buffer.from(msg.pqPub, 'base64'));
              const ackRaw = ch.send({
                t: 'helloAck',
                v: 2,
                pub: eph.publicDer.toString('base64'),
                pqCt: enc.cipherText.toString('base64'),
                nonce: crypto.randomBytes(16).toString('base64'),
              });
              transcript = cryptoMod.handshakeTranscriptV2(raw, ackRaw);
              keys = cryptoMod.deriveHandshakeKeysV2({
                privateKey: eph.privateKey,
                peerPublicDer: Buffer.from(msg.pub, 'base64'),
                mlKemSharedSecret: enc.sharedSecret,
                psk: fakePsk,
                transcript,
                isClient: false,
              });
              ch.send({
                t: mode === 'bad-confirm-type' ? 'notConfirm' : 'confirm',
                mac: cryptoMod.confirmationMac(keys.macKey, 'server', transcript).toString('base64'),
              });
              stage = 'confirm';
              return;
            }
            if (stage === 'confirm') {
              ch.enableEncryption({ ...keys, version: 2, isClient: false });
              ch.setMaxFrame(cryptoMod.MAX_FRAME_BYTES);
              ch.send({
                t: 'pairChallenge',
                host: { id: `fake-host-${mode}`, name: 'Fake Host' },
                challenge: crypto.randomBytes(32).toString('base64url'),
              });
              stage = 'pair';
              return;
            }
            if (stage === 'pair' && msg.t === 'pair') {
              const hostProofChallenge =
                mode === 'unbound-host-proof'
                  ? msg.controllerChallenge // raw challenge instead of transcript-bound!
                  : cryptoMod.derivePairingProofChallengeV2('host', transcript, msg.controllerChallenge);
              const hostAccountProof = await remoteAccountProofDeps.createRemotePairingProof({
                token: testSessionToken,
                challenge: hostProofChallenge,
                machineId: msg.device.id,
              });
              ch.send({
                t: 'res',
                reqId: msg.reqId,
                ok: true,
                host: { id: `fake-host-${mode}`, name: 'Fake Host' },
                userId,
                secret: mode === 'bad-secret' ? 'not-32-bytes!' : crypto.randomBytes(32).toString('base64'),
                hostAccountProof,
              });
              ch.close();
            }
          });
        });
        await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
        const res = await engine.pairWithRemoteHost({ host: '127.0.0.1', port: srv.address().port, code });
        await new Promise((resolve) => srv.close(resolve));
        return res;
      };
      const unboundHostRes = await runFakeV2Host('unbound-host-proof');
      assert.equal(unboundHostRes.ok, false, 'v2 controller must reject unbound hostAccountProof');
      const badSecretRes = await runFakeV2Host('bad-secret');
      assert.equal(badSecretRes.ok, false, 'controller must reject malformed/non-32B secret');
      const badConfirmTypeRes = await runFakeV2Host('bad-confirm-type');
      assert.equal(badConfirmTypeRes.ok, false, 'client confirm handler must require t === "confirm"');
    }

    // H. H10: handleAttachmentRead rejects UNC/device paths, symlink escape, serves symlinked dir alias, slices bytesRead.
    {
      const attachDir = path.join(userData, 'attachments');
      const outsideDir = path.join(userData, 'outside');
      fs.mkdirSync(attachDir, { recursive: true });
      fs.mkdirSync(outsideDir, { recursive: true });
      const goodFile = path.join(attachDir, 'hello.txt');
      fs.writeFileSync(goodFile, 'abcde');
      const outsideFile = path.join(outsideDir, 'secret.txt');
      fs.writeFileSync(outsideFile, 'top-secret');
      const escapeLink = path.join(attachDir, 'escape-link.txt');
      fs.symlinkSync(outsideFile, escapeLink);
      const aliasDir = path.join(userData, 'attachments-alias');
      fs.symlinkSync(attachDir, aliasDir);

      for (const badPath of [
        '\\\\server\\share\\file.txt',
        '//server/share/file.txt',
        '\\\\?\\C:\\Windows\\win.ini',
        '\\\\.\\pipe\\test',
        escapeLink,
      ]) {
        const res = await uploadsMod.handleAttachmentRead({ path: badPath, offset: 0 });
        assert.equal(res.ok, false, `handleAttachmentRead must reject ${badPath}`);
      }
      // Symlinked parent alias (like macOS /var -> /private/var) MUST succeed!
      const aliasRes = await uploadsMod.handleAttachmentRead({
        path: path.join(aliasDir, 'hello.txt'),
        offset: 0,
      });
      assert.equal(aliasRes.ok, true, `symlinked attachment dir alias should succeed: ${aliasRes.error}`);
      assert.equal(Buffer.from(aliasRes.data, 'base64').toString('utf8'), 'abcde');
      assert.equal(aliasRes.nextOffset, null);
    }

    // I. H5 (headless stopTurn on retryTurn + userAction reply), H14 (unfollow resets streamSeqs & pendingChunks),
    //    M13 (user-input flushes renderer threads), and M11 (fetchRemoteLinkedFile forwards scope on chunk 2+).
    {
      const dev2Secret = crypto.randomBytes(32);
      stateMod.remoteState.hostDevices.push({
        id: 'track-turn-dev',
        name: 'Track Turn Dev',
        userId,
        secret: dev2Secret.toString('base64'),
        pairedAt: new Date().toISOString(),
        lastSeenAt: null,
        minProtocolVersion: 2,
      });
      const sock = net.connect(suitePort, '127.0.0.1');
      await new Promise((resolve) => sock.on('connect', resolve));
      const ch = new cryptoMod.SecureChannel(sock, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
      const eph = cryptoMod.createEphemeralKeyPair();
      const pq = cryptoMod.createEphemeralPqKeyPair();
      let helloRaw = null;
      let keys = null;
      let transcript = null;
      let stage = 'helloAck';
      const receivedEvents = [];
      const resWaiters = new Map();
      ch.onMessage((msg, raw) => {
        if (stage === 'helloAck') {
          const ss = cryptoMod.mlKemDecapsulate(Buffer.from(msg.pqCt, 'base64'), pq.secretKey);
          transcript = cryptoMod.handshakeTranscriptV2(helloRaw, raw);
          keys = cryptoMod.deriveHandshakeKeysV2({
            privateKey: eph.privateKey,
            peerPublicDer: Buffer.from(msg.pub, 'base64'),
            mlKemSharedSecret: ss,
            psk: dev2Secret,
            transcript,
            isClient: true,
          });
          ch.send({ t: 'confirm', mac: cryptoMod.confirmationMac(keys.macKey, 'client', transcript).toString('base64') });
          stage = 'confirm';
          return;
        }
        if (stage === 'confirm') {
          ch.enableEncryption({ ...keys, version: 2, isClient: true });
          ch.setMaxFrame(cryptoMod.MAX_FRAME_BYTES);
          stage = 'ready';
          return;
        }
        if (msg.t === 'res' && resWaiters.has(msg.reqId)) {
          const r = resWaiters.get(msg.reqId);
          resWaiters.delete(msg.reqId);
          r(msg);
        } else if (msg.t === 'event') {
          receivedEvents.push(msg);
        } else if (msg.t === 'welcome' && resWaiters.has('welcome')) {
          const r = resWaiters.get('welcome');
          resWaiters.delete('welcome');
          r(msg);
        }
      });
      const welcomeP = new Promise((resolve) => resWaiters.set('welcome', resolve));
      helloRaw = ch.send({
        t: 'hello',
        v: 2,
        mode: 'session',
        deviceId: 'track-turn-dev',
        pub: eph.publicDer.toString('base64'),
        pqPub: pq.publicKey.toString('base64'),
        nonce: crypto.randomBytes(16).toString('base64'),
      });
      await welcomeP;
      const rpc = (msg) =>
        new Promise((resolve) => {
          const reqId = crypto.randomUUID();
          resWaiters.set(reqId, resolve);
          ch.send({ ...msg, reqId });
        });

      // H14: follow -> chunk 0 (seq 0) -> unfollow -> chunk 1 (dropped & resets streamSeqs) -> re-follow -> chunk 2 (seq 2!)
      assert.equal((await rpc({ t: 'follow', threadIds: ['t-ro'] })).ok, true);
      engine.noteAgentRunOutputMessage('run-h14', 'msg-h14', 't-ro');
      engine.forwardAgentEventToRemote({ runId: 'run-h14', threadId: 't-ro', type: 'chunk', chunk: 'c0' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal((await rpc({ t: 'follow', threadIds: [] })).ok, true);
      engine.forwardAgentEventToRemote({ runId: 'run-h14', threadId: 't-ro', type: 'chunk', chunk: 'c1-unfollowed' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal((await rpc({ t: 'follow', threadIds: ['t-ro'] })).ok, true);
      engine.forwardAgentEventToRemote({ runId: 'run-h14', threadId: 't-ro', type: 'chunk', chunk: 'c2-refollowed' });
      await new Promise((resolve) => setTimeout(resolve, 30));
      const h14Seqs = receivedEvents
        .filter((e) => e.kind === 'turnEvent' && e.payload?.runId === 'run-h14')
        .map((e) => e.payload.streamSeq);
      assert.deepEqual(h14Seqs, [0, 2], 're-following after unfollow must expose gap (seq 2, not 1)');

      // M13: user-input event triggers flushRendererThreads!
      const flushesBefore = flushRendererThreadsCount;
      engine.forwardAgentEventToRemote({ runId: 'run-h14', threadId: 't-ro', type: 'user-input' });
      assert.equal(flushRendererThreadsCount, flushesBefore + 1, 'user-input event must flush renderer threads');

      // H5: retryTurn and userAction(reply) track active turns; revocation calls deps.stopTurn even with no renderer window!
      assert.equal(
        (await rpc({ t: 'retryTurn', threadId: 't-auto', messageId: 'm1', mode: 'retry' })).ok,
        true
      );
      assert.equal(
        (await rpc({ t: 'userAction', threadId: 't-unknown', actionId: 'ua1', op: 'reply', reply: 'go' })).ok,
        true
      );
      // /btw runs alongside the tracked turn, with no controller-selected
      // session, access mode or run id. Only an exchange can be dismissed.
      const btw = { t: 'btw', threadId: 't-auto', action: 'ask', question: '  Progress?  ',
        modelId: 'claude:sonnet', reasoningEffort: 'high', claudeContextWindow: '1m',
        accessMode: 'full-access', resumeSessionId: 'wrong', runId: 'main', codexServiceTier: 'bad', grokServiceTier: 'bad' };
      const beforeBtw = dispatchedCommands.length;
      for (const invalid of [{ question: ' ' }, { threadId: '' }, { action: 'dismiss' }, { action: 'stop' }]) {
        assert.equal((await rpc({ ...btw, ...invalid })).ok, false);
      }
      assert.equal(dispatchedCommands.length, beforeBtw);
      assert.equal((await rpc(btw)).ok, true);
      const asked = dispatchedCommands.at(-1);
      assert.equal(asked.kind, 'btw');
      assert.equal(asked.threadId, 't-auto');
      assert.deepEqual(asked.btw, { action: 'ask', question: 'Progress?', modelId: 'claude:sonnet',
        reasoningEffort: 'high', claudeContextWindow: '1m', codexServiceTier: undefined, grokServiceTier: undefined });
      assert.equal(asked.accessMode, undefined);
      assert.equal(asked.runId, undefined);
      assert.equal((await rpc({ t: 'follow', threadIds: ['t-auto'] })).ok, true);
      for (const action of ['reply', 'branch']) {
        assert.equal((await rpc({ ...btw, action })).ok, false);
        assert.equal((await rpc({ ...btw, action, exchangeId: 'a' })).ok, true);
        assert.deepEqual(dispatchedCommands.at(-1).btw, {
          action, exchangeId: 'a', ...(action === 'reply' ? { question: 'Progress?' } : {}),
        });
      }
      engine.noteAgentRunOutputMessage('aside', undefined, 't-auto', true);
      const beforeCompletion = flushRendererThreadsCount;
      for (const type of ['started', 'session', 'chunk', 'done']) {
        engine.forwardAgentEventToRemote({ runId: 'aside', threadId: 't-auto', type });
      }
      assert.equal(flushRendererThreadsCount, beforeCompletion + 1);
      assert.equal((await rpc({ ...btw, action: 'dismiss', exchangeId: 'aside-id' })).ok, true);
      assert.deepEqual(dispatchedCommands.at(-1).btw, { action: 'dismiss', exchangeId: 'aside-id' });
      assert.ok(!receivedEvents.some((e) => e.payload?.runId === 'aside'), 'fork events must stay out of the turn stream');
      // Revoking this controller below must still stop its foreground turn.
      stopTurnCalls.length = 0;
      rendererOpen = false;
      const rev2 = await engine.revokeRemoteDevice({ deviceId: 'track-turn-dev' });
      rendererOpen = true;
      assert.equal(rev2.ok, true);
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.ok(
        stopTurnCalls.some((c) => c.threadId === 't-auto' && c.deviceId === 'track-turn-dev'),
        'revocation must call deps.stopTurn for active retryTurn even when renderer is closed'
      );
      assert.ok(
        stopTurnCalls.some((c) => c.threadId === 't-unknown' && c.deviceId === 'track-turn-dev'),
        'revocation must call deps.stopTurn for active userAction reply even when renderer is closed'
      );
      ch.destroy();

      // M11: fetchRemoteLinkedFile forwards threadId, projectId, baseDirs on chunk 2+!
      const transfer = await import('../src/main/remote/thread-transfer.js');
      const session = {};
      const started = [];
      let release;
      const wait = new Promise((resolve) => { release = resolve; });
      const pulls = ['a', 'a', 'b', 'c'].map((id) =>
        transfer.withThreadTransfer(session, id, async () => {
          started.push(id);
          await wait;
          if (id === 'b') throw new Error('Interrupted');
        })
      );
      await Promise.resolve();
      assert.deepEqual(started, ['a', 'b'], 'two distinct threads at a time');
      release();
      const settled = await Promise.allSettled(pulls);
      assert.equal(settled[2].status, 'rejected');
      assert.deepEqual(started, ['a', 'b', 'a', 'c']);
      const chunk = Buffer.alloc(stateMod.THREAD_CHUNK_BYTES, 123);
      transfer.rememberThreadPrefix(session, 'a', [chunk, Buffer.from('old')]);
      const prefix = transfer.threadPrefix(session, 'a');
      assert.equal(transfer.threadPrefix({}, 'a'), undefined, 'old sessions do not share prefixes');
      const grown = Buffer.concat([chunk, Buffer.from('new')]);
      assert.equal(transfer.matchingThreadOffset(grown, prefix.hashes), chunk.length);
      assert.equal(transfer.matchingThreadOffset(chunk, prefix.hashes), 0, 'always send the last chunk');
      grown[0] = 0;
      assert.equal(transfer.matchingThreadOffset(grown, prefix.hashes), 0, 'early edits invalidate the prefix');
      transfer.clearThreadPrefixes(session);
      assert.equal(transfer.threadPrefix(session, 'a'), undefined);

      const controllerUploadsMod = await import('../src/main/remote/controller-uploads.js');
      const oversizeBatch = Array.from({ length: 33 }, (_, id) => ({ uploadId: String(id) }));
      await assert.rejects(controllerUploadsMod.uploadAttachmentsToHost('host', oversizeBatch), /at most 32/);
      const fullBatch = { uploads: new Map(oversizeBatch.map(({ uploadId }) => [
        uploadId, { id: uploadId, done: true, name: 'file.txt', path: 'file.txt' },
      ])) };
      assert.throws(() => uploadsMod.resolveUploadedAttachments(fullBatch, oversizeBatch), /at most 32/);
      assert.equal(uploadsMod.resolveUploadedAttachments(fullBatch, oversizeBatch.slice(0, 32)).length, 32);
      const linkedReqs = [];
      const fullText = 'A'.repeat(16);
      controllerUploadsMod.bindControllerUploadTransport({
        ensureClientSession: async () => ({}),
        clientRequest: async (_mid, req) => {
          linkedReqs.push(req);
          if (req.offset === 0) {
            return {
              ok: true,
              path: '/tmp/proj/notes.md',
              size: fullText.length,
              offset: 0,
              data: Buffer.from(fullText.slice(0, 8)).toString('base64'),
              nextOffset: 8,
              preview: false,
            };
          }
          return {
            ok: true,
            path: '/tmp/proj/notes.md',
            size: fullText.length,
            offset: 8,
            data: Buffer.from(fullText.slice(8)).toString('base64'),
            nextOffset: null,
            preview: false,
          };
        },
      });
      const linkedRes = await controllerUploadsMod.fetchRemoteLinkedFile({
        machineId: 'm-linked',
        href: 'notes.md',
        threadId: 't-linked-1',
        projectId: 'p-linked-1',
        baseDirs: ['/tmp/proj'],
      });
      assert.equal(linkedRes.ok, true);
      assert.equal(linkedRes.content, fullText);
      assert.equal(linkedReqs.length, 2);
      assert.equal(linkedReqs[1].threadId, 't-linked-1', 'chunk 2 must forward threadId');
      assert.equal(linkedReqs[1].projectId, 'p-linked-1', 'chunk 2 must forward projectId');
      assert.deepEqual(linkedReqs[1].baseDirs, ['/tmp/proj'], 'chunk 2 must forward baseDirs');
    }

    // J. M1 + L7: activeV2Sessions protects attempt #5 from late attempt #4 disconnect,
    //    v2 confirm disconnect charges rate limit, parked v1 confirm rejected after 5 attempts,
    //    and concurrent pair requests are blocked by pairingInFlight guard!
    {
      stateMod.remoteState.handshakeFailures.clear();
      const pairing = engine.startRemotePairing();
      assert.equal(pairing.ok, true);
      const pskV2 = cryptoMod.pairingCodeToPskV2(pairing.code);
      const pskV1 = cryptoMod.pairingCodeToPsk(pairing.code);

      const openV2PairToConfirm = async () => {
        const s = net.connect(suitePort, '127.0.0.1');
        await new Promise((resolve) => s.on('connect', resolve));
        const ch = new cryptoMod.SecureChannel(s, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
        const eph = cryptoMod.createEphemeralKeyPair();
        const pq = cryptoMod.createEphemeralPqKeyPair();
        let hRaw = null;
        let tr = null;
        let keys = null;
        const serverConfirmSeen = new Promise((resolve) => {
          ch.onMessage((msg, raw) => {
            if (msg.t === 'helloAck') {
              const ss = cryptoMod.mlKemDecapsulate(Buffer.from(msg.pqCt, 'base64'), pq.secretKey);
              tr = cryptoMod.handshakeTranscriptV2(hRaw, raw);
              keys = cryptoMod.deriveHandshakeKeysV2({
                privateKey: eph.privateKey,
                peerPublicDer: Buffer.from(msg.pub, 'base64'),
                mlKemSharedSecret: ss,
                psk: pskV2,
                transcript: tr,
                isClient: true,
              });
            } else if (msg.t === 'confirm') {
              resolve({ ch, tr, keys });
            }
          });
        });
        hRaw = ch.send({
          t: 'hello',
          v: 2,
          mode: 'pair',
          pub: eph.publicDer.toString('base64'),
          pqPub: pq.publicKey.toString('base64'),
          nonce: crypto.randomBytes(16).toString('base64'),
        });
        return await serverConfirmSeen;
      };

      // Park a v1 pair socket BEFORE attempts reach 5.
      const parkedV1Sock = net.connect(suitePort, '127.0.0.1');
      await new Promise((resolve) => parkedV1Sock.on('connect', resolve));
      const parkedV1Ch = new cryptoMod.SecureChannel(parkedV1Sock, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
      const parkedV1Eph = cryptoMod.createEphemeralKeyPair();
      let parkedV1HelloRaw = null;
      const parkedV1Ready = new Promise((resolve) => {
        parkedV1Ch.onMessage((msg, raw) => {
          if (msg.t === 'helloAck') {
            const tr = cryptoMod.handshakeTranscript(parkedV1HelloRaw, raw);
            const keys = cryptoMod.deriveHandshakeKeys({
              privateKey: parkedV1Eph.privateKey,
              peerPublicDer: Buffer.from(msg.pub, 'base64'),
              psk: pskV1,
              transcript: tr,
              isClient: true,
            });
            resolve({ tr, keys });
          }
        });
      });
      parkedV1HelloRaw = parkedV1Ch.send({
        t: 'hello',
        v: 1,
        mode: 'pair',
        pub: parkedV1Eph.publicDer.toString('base64'),
        nonce: crypto.randomBytes(16).toString('base64'),
      });
      const parkedV1 = await parkedV1Ready;

      // Burn attempts 1, 2, 3 by disconnecting at confirm -> each must charge handshakeFailures!
      for (let i = 0; i < 3; i += 1) {
        const attempt = await openV2PairToConfirm();
        attempt.ch.destroy();
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      const failCountAfter3 = [...stateMod.remoteState.handshakeFailures.values()].reduce(
        (sum, entry) => sum + entry.count,
        0
      );
      assert.ok(failCountAfter3 >= 3, `v2 confirm disconnects must charge handshakeFailures, got ${failCountAfter3}`);

      // Open attempt #4 and attempt #5 concurrently!
      const attempt4 = await openV2PairToConfirm();
      const attempt5 = await openV2PairToConfirm();
      assert.equal(stateMod.remoteState.pairing.attempts, 5);

      // Parked v1 confirm MUST be rejected once attempts >= 5!
      const parkedV1Closed = new Promise((resolve) => parkedV1Ch.onClose(() => resolve(true)));
      parkedV1Ch.send({
        t: 'confirm',
        mac: cryptoMod.confirmationMac(parkedV1.keys.macKey, 'client', parkedV1.tr).toString('base64'),
      });
      assert.equal(await parkedV1Closed, true, 'parked v1 confirm must be rejected when attempts >= 5');

      // Disconnect attempt #4 late: attempt #5 is still active so pairing MUST NOT be cancelled!
      attempt4.ch.destroy();
      await new Promise((resolve) => setTimeout(resolve, 35));
      assert.ok(stateMod.remoteState.pairing !== null, 'late attempt #4 disconnect must not cancel in-flight attempt #5');

      // L7: On attempt #5, complete confirm and send TWO concurrent `pair` frames while verifyRemotePairingProof awaits!
      verifyPairingDelayMs = 60;
      verifyPairingCallCount = 0;
      const attempt5Res = new Promise((resolve) => {
        attempt5.ch.onMessage(async (msg) => {
          if (msg.t === 'pairChallenge') {
            const proofChallenge = cryptoMod.derivePairingProofChallengeV2('controller', attempt5.tr, msg.challenge);
            const proof = await remoteAccountProofDeps.createRemotePairingProof({
              token: testSessionToken,
              challenge: proofChallenge,
              machineId: msg.host.id,
            });
            const ctrlChallenge = crypto.randomBytes(32).toString('base64url');
            attempt5.ch.send({
              t: 'pair',
              reqId: 'pair-1',
              device: { id: 'attempt-5-dev', name: 'Attempt 5 Dev' },
              accountProof: proof,
              controllerChallenge: ctrlChallenge,
            });
            // Re-entrant duplicate pair message while first is awaiting proof verification!
            attempt5.ch.send({
              t: 'pair',
              reqId: 'pair-2',
              device: { id: 'attempt-5-dev', name: 'Attempt 5 Dev' },
              accountProof: proof,
              controllerChallenge: ctrlChallenge,
            });
          } else if (msg.t === 'res') {
            resolve(msg);
          }
        });
      });
      attempt5.ch.send({
        t: 'confirm',
        mac: cryptoMod.confirmationMac(attempt5.keys.macKey, 'client', attempt5.tr).toString('base64'),
      });
      attempt5.ch.enableEncryption({ ...attempt5.keys, version: 2, isClient: true });
      attempt5.ch.setMaxFrame(cryptoMod.MAX_FRAME_BYTES);
      const res5 = await attempt5Res;
      verifyPairingDelayMs = 0;
      assert.equal(res5.ok, true, `attempt #5 must succeed despite late #4 disconnect: ${res5.error}`);
      assert.equal(verifyPairingCallCount, 1, 'pairingInFlight guard must ignore concurrent duplicate pair frame');
      attempt5.ch.destroy();
    }

    // K. H12 (v1FallbackCache skips v2 probe on 2nd reconnect for unpinned v1 host, ignored when pinned v2)
    //    & H13 (heartbeat skips active transfer session with pending chunks).
    {
      const v1CacheSecret = crypto.randomBytes(32);
      let v2HellosSeen = 0;
      let v1HellosSeen = 0;
      const v1CacheSrv = net.createServer((socket) => {
        const ch = new cryptoMod.SecureChannel(socket, { maxFrame: 4096 });
        const eph = cryptoMod.createEphemeralKeyPair();
        let stage = 'hello';
        let tr = null;
        let keys = null;
        ch.onMessage((msg, raw) => {
          if (stage === 'hello') {
            if (msg.v !== 1) {
              v2HellosSeen += 1;
              ch.destroy();
              return;
            }
            v1HellosSeen += 1;
            const ackRaw = ch.send({
              t: 'helloAck',
              v: 1,
              pub: eph.publicDer.toString('base64'),
              nonce: crypto.randomBytes(16).toString('base64'),
            });
            tr = cryptoMod.handshakeTranscript(raw, ackRaw);
            keys = cryptoMod.deriveHandshakeKeys({
              privateKey: eph.privateKey,
              peerPublicDer: Buffer.from(msg.pub, 'base64'),
              psk: v1CacheSecret,
              transcript: tr,
              isClient: false,
            });
            stage = 'confirm';
            return;
          }
          if (stage === 'confirm') {
            ch.send({ t: 'confirm', mac: cryptoMod.confirmationMac(keys.macKey, 'server', tr).toString('base64') });
            ch.enableEncryption({ ...keys, version: 1, isClient: false });
            ch.setMaxFrame(cryptoMod.MAX_FRAME_BYTES);
            ch.send({ t: 'welcome', machine: { id: 'cached-v1-host', name: 'Cached V1 Host' }, userId, features: [] });
            stage = 'ready';
          }
        });
      });
      await new Promise((resolve) => v1CacheSrv.listen(0, '127.0.0.1', resolve));
      stateMod.remoteState.remoteMachines.push({
        id: 'cached-v1-host',
        name: 'Cached V1 Host',
        host: '127.0.0.1',
        port: v1CacheSrv.address().port,
        relay: false,
        lan: null,
        userId,
        secret: v1CacheSecret.toString('base64'),
        pairedAt: new Date().toISOString(),
        minProtocolVersion: 1,
      });
      assert.equal((await engine.connectRemoteMachine({ machineId: 'cached-v1-host' })).ok, true);
      assert.equal(v2HellosSeen, 1);
      assert.equal(v1HellosSeen, 1);
      engine.disconnectRemoteMachine({ machineId: 'cached-v1-host' });
      // Second connect hits v1FallbackCache -> ZERO additional v2 hellos!
      assert.equal((await engine.connectRemoteMachine({ machineId: 'cached-v1-host' })).ok, true);
      assert.equal(v2HellosSeen, 1, 'v1FallbackCache should avoid re-probing v2 on immediate reconnect');
      assert.equal(v1HellosSeen, 2);
      engine.disconnectRemoteMachine({ machineId: 'cached-v1-host' });

      // Pin minProtocolVersion = 2: cache MUST be strictly ignored!
      stateMod.remoteState.remoteMachines.find((m) => m.id === 'cached-v1-host').minProtocolVersion = 2;
      assert.equal((await engine.connectRemoteMachine({ machineId: 'cached-v1-host' })).ok, false);
      assert.equal(v2HellosSeen, 2, 'v2-pinned machine must ignore v1FallbackCache');
      assert.equal(v1HellosSeen, 2);
      await new Promise((resolve) => v1CacheSrv.close(resolve));

      // H13: active transfer session with pending upload chunk must NOT be killed by idle heartbeat!
      stateMod.remoteState.deps.clientHeartbeatIdleMs = 25;
      stateMod.remoteState.deps.clientHeartbeatTimeoutMs = 15;
      const transferKey = stateMod.transferSessionKey('busy-upload-host');
      const busyTransferSession = {
        key: transferKey,
        transfer: true,
        machineId: 'busy-upload-host',
        route: 'direct',
        ready: true,
        heartbeatTimer: null,
        heartbeatInFlight: false,
        pending: new Map([['chunk-1', { resolve: () => {}, reject: () => {}, timer: null }]]),
        channel: {
          closed: false,
          send: () => {
            throw new Error('heartbeat must not send ping on busy transfer session');
          },
          destroy: () => {
            throw new Error('heartbeat must not destroy busy transfer session');
          },
        },
        abortController: new AbortController(),
      };
      stateMod.remoteState.clientSessions.set(transferKey, busyTransferSession);
      // Connect a real transfer session or verify via ensureClientSession? Test real transfer session against host!
      stateMod.remoteState.clientSessions.delete(transferKey);
      const tSecret = crypto.randomBytes(32);
      stateMod.remoteState.hostDevices.push({
        id: stateMod.remoteState.identity.machineId,
        name: 'Self Test Controller',
        userId,
        secret: tSecret.toString('base64'),
        pairedAt: new Date().toISOString(),
        lastSeenAt: null,
        minProtocolVersion: 2,
      });
      stateMod.remoteState.remoteMachines.push({
        id: 'h13-host',
        name: 'H13 Host',
        host: '127.0.0.1',
        port: suitePort,
        relay: false,
        lan: null,
        userId,
        secret: tSecret.toString('base64'),
        pairedAt: new Date().toISOString(),
        minProtocolVersion: 2,
      });
      // Establish a real transfer session against a local mock host that ignores pings while upload is pending!
      let h13PingsSeen = 0;
      const h13Srv = net.createServer((socket) => {
        const ch = new cryptoMod.SecureChannel(socket, { maxFrame: cryptoMod.HANDSHAKE_FRAME_BYTES });
        const eph = cryptoMod.createEphemeralKeyPair();
        let stage = 'hello';
        let tr = null;
        let keys = null;
        ch.onMessage((msg, raw) => {
          if (stage === 'hello') {
            const enc = cryptoMod.mlKemEncapsulate(Buffer.from(msg.pqPub, 'base64'));
            const ackRaw = ch.send({
              t: 'helloAck',
              v: 2,
              pub: eph.publicDer.toString('base64'),
              pqCt: enc.cipherText.toString('base64'),
              nonce: crypto.randomBytes(16).toString('base64'),
            });
            tr = cryptoMod.handshakeTranscriptV2(raw, ackRaw);
            keys = cryptoMod.deriveHandshakeKeysV2({
              privateKey: eph.privateKey,
              peerPublicDer: Buffer.from(msg.pub, 'base64'),
              mlKemSharedSecret: enc.sharedSecret,
              psk: tSecret,
              transcript: tr,
              isClient: false,
            });
            stage = 'confirm';
            return;
          }
          if (stage === 'confirm') {
            ch.send({ t: 'confirm', mac: cryptoMod.confirmationMac(keys.macKey, 'server', tr).toString('base64') });
            ch.enableEncryption({ ...keys, version: 2, isClient: false });
            ch.setMaxFrame(cryptoMod.MAX_FRAME_BYTES);
            ch.send({ t: 'welcome', machine: { id: 'h13-host', name: 'H13 Host' }, userId, features: ['uploads2'] });
            stage = 'ready';
            return;
          }
          if (msg.t === 'ping') h13PingsSeen += 1;
        });
      });
      await new Promise((resolve) => h13Srv.listen(0, '127.0.0.1', resolve));
      stateMod.remoteState.remoteMachines.find((m) => m.id === 'h13-host').port = h13Srv.address().port;
      const ctrlMod = await import('../src/main/remote/controller-client.js');
      const transferSess = await ctrlMod.ensureClientSession('h13-host', { transfer: true });
      // Simulate an in-flight upload chunk in pending map: heartbeat must skip probing!
      transferSess.pending.set('slow-chunk', { resolve: () => {}, reject: () => {}, timer: null });
      await new Promise((resolve) => setTimeout(resolve, 90));
      assert.equal(h13PingsSeen, 0, 'heartbeat must skip probing transfer session with pending upload requests');
      assert.equal(transferSess.ready, true, 'busy transfer session must stay alive');
      transferSess.pending.clear();
      engine.disconnectRemoteMachine({ machineId: 'h13-host' });
      await new Promise((resolve) => h13Srv.close(resolve));
      delete stateMod.remoteState.deps.clientHeartbeatIdleMs;
      delete stateMod.remoteState.deps.clientHeartbeatTimeoutMs;
    }

    engine.shutdownRemoteControl();
    send({ kind: 'pqSecuritySuiteOk' });
    process.exit(0);
  }

  if (role === 'persistence-race') {
    const userData = process.env.ORION_TEST_USERDATA;
    const statePath = path.join(userData, 'orion-remote-control.json');
    fs.mkdirSync(userData, { recursive: true });
    const device = (id) => ({
      id,
      name: id,
      userId,
      secret: { encrypted: false, value: crypto.randomBytes(32).toString('base64') },
      pairedAt: '2026-08-01T00:00:00.000Z',
      lastSeenAt: null,
    });
    fs.writeFileSync(
      statePath,
      `${JSON.stringify({
        version: 1,
        machineId: 'persistence-race-host',
        machineName: 'Persistence race host',
        hostDevices: [device('device-a'), device('device-b')],
        remoteMachines: [],
      }, null, 2)}\n`
    );
    const fsPromises = (await import('node:fs/promises')).default;
    const originalRename = fsPromises.rename;
    let releaseFirstRename;
    const firstRenameBlocked = new Promise((resolve) => {
      releaseFirstRename = resolve;
    });
    let markFirstRenameStarted;
    const firstRenameStarted = new Promise((resolve) => {
      markFirstRenameStarted = resolve;
    });
    let renameCalls = 0;
    fsPromises.rename = async (...args) => {
      renameCalls += 1;
      if (renameCalls === 1) {
        markFirstRenameStarted();
        await firstRenameBlocked;
        const error = new Error('simulated transient rename failure');
        error.code = 'EIO';
        throw error;
      }
      return originalRename(...args);
    };
    try {
      await engine.initRemoteControl({
        readSession: async () => ({ token: testSessionToken, user: { id: userId } }),
        readStoreState: async () => ({}),
        readThreadsFile: async () => ({ threads: [] }),
        broadcast: () => 0,
        dispatchRendererCommand: () => 0,
        ...remoteAccountProofDeps,
        getAppVersion: () => '0.0.0-test',
      });
      const first = engine.revokeRemoteDevice({ deviceId: 'device-a' });
      await firstRenameStarted;
      const second = engine.revokeRemoteDevice({ deviceId: 'device-b' });
      releaseFirstRename();
      const [firstResult, secondResult] = await Promise.all([first, second]);
      const state = engine.getRemoteControlState();
      const persisted = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
      send({ kind: 'persistenceRace', firstResult, secondResult, state, persisted });
    } finally {
      fsPromises.rename = originalRename;
    }
    process.exit(0);
  }

  if (role === 'persistence-drain') {
    const userData = process.env.ORION_TEST_USERDATA;
    const statePath = path.join(userData, 'orion-remote-control.json');
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(
      statePath,
      `${JSON.stringify({
        version: 1,
        machineId: 'persistence-drain-host',
        machineName: 'Persistence drain host',
        hostDevices: ['device-a', 'device-b'].map((id) => ({
          id,
          name: id,
          userId,
          secret: { encrypted: false, value: crypto.randomBytes(32).toString('base64') },
          pairedAt: '2026-08-03T00:00:00.000Z',
          lastSeenAt: null,
        })),
        remoteMachines: [{
          id: 'machine-a',
          name: 'Machine A',
          host: '127.0.0.1',
          port: 47902,
          userId,
          secret: { encrypted: false, value: crypto.randomBytes(32).toString('base64') },
          pairedAt: '2026-08-03T00:00:00.000Z',
        }],
      }, null, 2)}\n`
    );
    const fsPromises = (await import('node:fs/promises')).default;
    const originalRename = fsPromises.rename;
    let releaseRename;
    let markRenameStarted;
    const renameStarted = new Promise((resolve) => {
      markRenameStarted = resolve;
    });
    fsPromises.rename = async (...args) => {
      markRenameStarted();
      await new Promise((resolve) => {
        releaseRename = resolve;
      });
      return originalRename(...args);
    };
    try {
      await engine.initRemoteControl({
        readSession: async () => ({ token: testSessionToken, user: { id: userId } }),
        readStoreState: async () => ({}),
        readThreadsFile: async () => ({ threads: [] }),
        broadcast: () => 0,
        dispatchRendererCommand: () => 0,
        ...remoteAccountProofDeps,
        getAppVersion: () => '0.0.0-test',
      });
      const revoke = engine.revokeRemoteDevice({ deviceId: 'device-a' });
      await renameStarted;
      engine.shutdownRemoteControl();
      let drained = false;
      const drain = engine.waitForRemoteControlPersistence().then(() => {
        drained = true;
      });
      const lateRevoke = engine.revokeRemoteDevice({ deviceId: 'device-b' });
      const lateRemove = engine.removeRemoteMachine({ machineId: 'machine-a' });
      await new Promise((resolve) => setTimeout(resolve, 20));
      const drainedBeforeWrite = drained;
      releaseRename();
      const [revokeResult, lateRevokeResult, lateRemoveResult] = await Promise.all([
        revoke,
        lateRevoke,
        lateRemove,
        drain,
      ]);
      const persisted = JSON.parse(fs.readFileSync(statePath, 'utf-8'));
      send({
        kind: 'persistenceDrain',
        drainedBeforeWrite,
        revokeResult,
        lateRevokeResult,
        lateRemoveResult,
        persisted,
      });
    } finally {
      fsPromises.rename = originalRename;
    }
    process.exit(0);
  }

  if (role === 'firewall-and-identity') {
    // 1. Linux ufw rule check (ufwBlocksPort).
    const enabled = 'ENABLED=yes\nLOGLEVEL=low\n';
    const dropDefaults = 'DEFAULT_INPUT_POLICY="DROP"\nDEFAULT_OUTPUT_POLICY="ACCEPT"\n';
    const omarchyRules = [
      '### tuple ### allow udp 53317 0.0.0.0/0 any 0.0.0.0/0 in',
      '-A ufw-user-input -p udp --dport 53317 -j ACCEPT',
      '### tuple ### allow tcp 53317 0.0.0.0/0 any 0.0.0.0/0 in',
      '-A ufw-user-input -p tcp --dport 53317 -j ACCEPT',
      '### tuple ### allow udp 53 172.17.0.1 any 172.16.0.0/12 in comment=616c6c6f772d646f636b65722d646e73',
    ].join('\n');
    assert.equal(engine.ufwBlocksPort({ conf: enabled, rules: omarchyRules, defaults: dropDefaults }, 47615), true, 'Omarchy defaults drop the port');
    assert.equal(engine.ufwBlocksPort({ conf: 'ENABLED=no\n', rules: omarchyRules, defaults: dropDefaults }, 47615), false, 'ufw off');
    assert.equal(
      engine.ufwBlocksPort({ conf: enabled, rules: omarchyRules, defaults: 'DEFAULT_INPUT_POLICY="ACCEPT"\n' }, 47615),
      false,
      'incoming accepted by default'
    );
    const allowRule = (tuple) => `${omarchyRules}\n### tuple ### ${tuple}\n`;
    for (const tuple of [
      'allow tcp 47615 0.0.0.0/0 any 0.0.0.0/0 in',
      'allow any 47615 0.0.0.0/0 any 0.0.0.0/0 in',
      'allow tcp 47000:48000 0.0.0.0/0 any 0.0.0.0/0 in',
      'allow tcp 22,47615 0.0.0.0/0 any 0.0.0.0/0 in',
      'allow any any 0.0.0.0/0 any 192.168.1.0/24 in',
    ]) {
      assert.equal(engine.ufwBlocksPort({ conf: enabled, rules: allowRule(tuple), defaults: dropDefaults }, 47615), false, tuple);
    }
    for (const tuple of [
      'deny tcp 47615 0.0.0.0/0 any 0.0.0.0/0 in',
      'allow udp 47615 0.0.0.0/0 any 0.0.0.0/0 in',
      'allow tcp 47615 0.0.0.0/0 any 0.0.0.0/0 out',
    ]) {
      assert.equal(engine.ufwBlocksPort({ conf: enabled, rules: allowRule(tuple), defaults: dropDefaults }, 47615), true, tuple);
    }

    // 2. Identity cutover: migrateRemoteControlUserId keeps stored pairings across Clerk id change.
    const userData = process.env.ORION_TEST_USERDATA;
    fs.mkdirSync(userData, { recursive: true });
    const stateFile = path.join(userData, 'orion-remote-control.json');
    const makeSecret = () => ({ encrypted: false, value: crypto.randomBytes(32).toString('base64') });
    fs.writeFileSync(
      stateFile,
      `${JSON.stringify({
        version: 1,
        machineId: 'identity-host',
        machineName: 'Identity host',
        hostDevices: [
          { id: 'controller-old', name: 'Laptop', userId: 'user_old', secret: makeSecret(), pairedAt: null, lastSeenAt: null },
          { id: 'controller-other', name: 'Other', userId: 'user_other', secret: makeSecret(), pairedAt: null, lastSeenAt: null },
        ],
        remoteMachines: [
          { id: 'machine-old', name: 'Desktop', host: null, port: null, relay: true, userId: 'user_old', secret: makeSecret(), pairedAt: null },
          { id: 'machine-lan', name: 'Studio', host: '10.0.0.2', port: 47615, relay: false, userId: 'user_old', secret: makeSecret(), pairedAt: null },
        ],
      }, null, 2)}\n`
    );
    const before = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const readState = () => JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    let session = { token: 'desktop-session', user: { id: 'user_new' }, expiresAt: null };
    try {
      const deferred = await engine.migrateRemoteControlUserId({ fromUserId: 'user_old', toUserId: 'user_new' });
      assert.equal(deferred.deferred, true);
      await engine.initRemoteControl({ readSession: async () => session, readStoreState: async () => null, broadcast: () => {} });
      await engine.waitForRemoteControlPersistence();
      let state = readState();
      assert.deepEqual(state.hostDevices.map((d) => [d.id, d.userId]), [
        ['controller-old', 'user_new'],
        ['controller-other', 'user_other'],
      ]);
      assert.deepEqual(state.remoteMachines.map((m) => [m.id, m.userId]), [
        ['machine-old', 'user_new'],
        ['machine-lan', 'user_new'],
      ]);
      assert.equal(state.machineId, 'identity-host');
      assert.deepEqual(state.hostDevices.map((d) => d.secret), before.hostDevices.map((d) => d.secret));
      assert.deepEqual(state.remoteMachines.map((m) => m.secret), before.remoteMachines.map((m) => m.secret));
      assert.equal(state.remoteMachines[1].host, '10.0.0.2');
      assert.equal(engine.getRemoteControlState().machines.length, 2);

      session = { ...session, user: { id: 'user_newer' } };
      const live = await engine.migrateRemoteControlUserId({ fromUserId: 'user_new', toUserId: 'user_newer' });
      assert.equal(live.migrated, 3);
      state = readState();
      assert.equal(state.hostDevices.filter((d) => d.userId === 'user_newer').length, 1);
      assert.equal(state.remoteMachines.filter((m) => m.userId === 'user_newer').length, 2);
      assert.equal(state.hostDevices.find((d) => d.id === 'controller-other').userId, 'user_other');

      assert.equal((await engine.migrateRemoteControlUserId({ fromUserId: 'x', toUserId: 'x' })).migrated, 0);
      assert.equal((await engine.migrateRemoteControlUserId({ fromUserId: null, toUserId: 'x' })).migrated, 0);
      assert.equal((await engine.migrateRemoteControlUserId({ fromUserId: 'nobody', toUserId: 'x' })).migrated, 0);
      assert.deepEqual(readState(), state);
      send({ kind: 'firewallAndIdentityOk' });
    } finally {
      engine.shutdownRemoteControl();
    }
    process.exit(0);
  }

  if (role === 'account-expiry') {
    const expiresAt = new Date(Date.now() + 200).toISOString();
    await engine.initRemoteControl({
      readSession: async () => ({ token: testSessionToken, user: { id: userId }, expiresAt }),
      readStoreState: async () => ({}),
      readThreadsFile: async () => ({ threads: [] }),
      broadcast: () => 0,
      dispatchRendererCommand: () => 0,
      ...remoteAccountProofDeps,
      getAppVersion: () => '0.0.0-test',
    });
    await startTestHost();
    const before = engine.getRemoteControlState();
    const deadline = Date.now() + 3000;
    let after = engine.getRemoteControlState();
    while ((after.authenticated || after.host.listening) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 15));
      after = engine.getRemoteControlState();
    }
    engine.shutdownRemoteControl();
    send({ kind: 'accountExpiry', before, after });
    process.exit(0);
  }

  if (role === 'shutdown-race') {
    let sessionReadCount = 0;
    let releaseRefresh;
    const refreshStarted = new Promise((resolve) => {
      releaseRefresh = () => resolve({ token: testSessionToken, user: { id: userId } });
    });
    let markRefreshStarted;
    const refreshIsPending = new Promise((resolve) => {
      markRefreshStarted = resolve;
    });
    await engine.initRemoteControl({
      readSession: async () => {
        sessionReadCount += 1;
        if (sessionReadCount === 1) return { token: testSessionToken, user: { id: userId } };
        markRefreshStarted();
        return refreshStarted;
      },
      readStoreState: async () => ({}),
      readThreadsFile: async () => ({ threads: [] }),
      broadcast: () => {},
      dispatchRendererCommand: () => 0,
      ...remoteAccountProofDeps,
      getAppVersion: () => '0.0.0-test',
    });
    const configuring = engine.configureRemoteControl({
      enabled: true,
      allowIncoming: true,
      port: Number(process.env.ORION_REMOTE_TEST_PORT),
    });
    await refreshIsPending;
    engine.shutdownRemoteControl();
    releaseRefresh();
    await configuring;
    send({ kind: 'shutdownRace', state: engine.getRemoteControlState() });
    process.exit(0);
  }

  if (role === 'persistence-unavailable') {
    const userData = process.env.ORION_TEST_USERDATA;
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(
      path.join(userData, 'orion-remote-control.json'),
      `${JSON.stringify({
        version: 1,
        machineId: 'packaged-machine',
        machineName: 'Packaged machine',
        hostDevices: [{
          id: 'controller-1',
          name: 'Controller',
          userId,
          secret: { encrypted: false, value: crypto.randomBytes(32).toString('base64') },
          pairedAt: '2026-08-01T00:00:00.000Z',
          lastSeenAt: null,
        }],
        remoteMachines: [{
          id: 'host-1',
          name: 'Host',
          host: '127.0.0.1',
          port: 47615,
          userId,
          secret: { encrypted: false, value: crypto.randomBytes(32).toString('base64') },
          pairedAt: '2026-08-01T00:00:00.000Z',
        }],
      }, null, 2)}\n`
    );
    await engine.initRemoteControl({
      readSession: async () => ({ token: testSessionToken, user: { id: userId } }),
      readStoreState: async () => ({}),
      readThreadsFile: async () => ({ threads: [] }),
      broadcast: () => {},
      dispatchRendererCommand: () => 0,
      ...remoteAccountProofDeps,
      getAppVersion: () => '0.0.0-test',
    });
    const before = fs.readFileSync(path.join(userData, 'orion-remote-control.json'), 'utf-8');
    const revoke = await engine.revokeRemoteDevice({ deviceId: 'controller-1' });
    const remove = await engine.removeRemoteMachine({ machineId: 'host-1' });
    const after = fs.readFileSync(path.join(userData, 'orion-remote-control.json'), 'utf-8');
    send({
      kind: 'persistenceUnavailable',
      state: engine.getRemoteControlState(),
      revoke,
      remove,
      fileUnchanged: before === after,
    });
    process.exit(0);
  }

  if (role === 'persistence-corrupt') {
    const userData = process.env.ORION_TEST_USERDATA;
    const statePath = path.join(userData, 'orion-remote-control.json');
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(
      statePath,
      `${JSON.stringify({
        version: 1,
        machineId: 'corrupt-pairing-host',
        machineName: 'Corrupt pairing host',
        hostDevices: [{
          id: 'controller-corrupt',
          name: 'Controller with corrupt secret',
          userId,
          secret: { encrypted: true, value: 'not-decryptable' },
          pairedAt: '2026-08-01T00:00:00.000Z',
          lastSeenAt: null,
        }],
        remoteMachines: [],
      }, null, 2)}\n`
    );
    const before = fs.readFileSync(statePath, 'utf-8');
    await engine.initRemoteControl({
      readSession: async () => ({ token: testSessionToken, user: { id: userId } }),
      readStoreState: async () => ({}),
      readThreadsFile: async () => ({ threads: [] }),
      broadcast: () => 0,
      dispatchRendererCommand: () => 0,
      ...remoteAccountProofDeps,
      getAppVersion: () => '0.0.0-test',
    });
    const revoke = await engine.revokeRemoteDevice({ deviceId: 'controller-corrupt' });
    const after = fs.readFileSync(statePath, 'utf-8');
    send({
      kind: 'persistenceCorrupt',
      state: engine.getRemoteControlState(),
      revoke,
      fileUnchanged: before === after,
    });
    process.exit(0);
  }

  if (role === 'outbound-disable-race') {
    const userData = process.env.ORION_TEST_USERDATA;
    const hostId = process.env.ORION_REMOTE_TEST_HOST_ID;
    const secret = process.env.ORION_REMOTE_TEST_SECRET;
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(
      path.join(userData, 'orion-remote-control.json'),
      `${JSON.stringify({
        version: 1,
        machineId: 'race-controller',
        machineName: 'Race controller',
        hostDevices: [],
        remoteMachines: [{
          id: hostId,
          name: 'Slow host',
          host: '127.0.0.1',
          port: Number(process.env.ORION_REMOTE_TEST_PORT),
          userId,
          secret: { encrypted: false, value: secret },
          pairedAt: '2026-08-01T00:00:00.000Z',
        }],
      }, null, 2)}\n`
    );
    await engine.initRemoteControl({
      readSession: async () => ({ token: testSessionToken, user: { id: userId } }),
      readStoreState: async () => ({}),
      readThreadsFile: async () => ({ threads: [] }),
      broadcast: () => {},
      dispatchRendererCommand: () => 0,
      ...remoteAccountProofDeps,
      getAppVersion: () => '0.0.0-test',
    });
    await engine.configureRemoteControl({ enabled: true, allowIncoming: false, port: 47901 });
    let request = null;
    let disabled = false;
    process.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim() !== 'disable' || disabled) continue;
        disabled = true;
        void engine.configureRemoteControl({ enabled: false, allowIncoming: false, port: 47901 }).then(async (result) => {
          send({ kind: 'disabled', result });
          send({ kind: 'outboundResult', result: await request });
          process.exit(0);
        });
      }
    });
    request = engine.runRemoteTurn({ machineId: hostId, projectId: 'p1', prompt: 'must not send' });
    send({ kind: 'outboundStarted' });
    await new Promise(() => {});
  }

  if (role === 'established-disable-race') {
    const userData = process.env.ORION_TEST_USERDATA;
    const hostId = process.env.ORION_REMOTE_TEST_HOST_ID;
    const secret = process.env.ORION_REMOTE_TEST_SECRET;
    fs.mkdirSync(userData, { recursive: true });
    fs.writeFileSync(
      path.join(userData, 'orion-remote-control.json'),
      `${JSON.stringify({
        version: 1,
        machineId: 'established-race-controller',
        machineName: 'Established race controller',
        hostDevices: [],
        remoteMachines: [{
          id: hostId,
          name: 'Established host',
          host: '127.0.0.1',
          port: Number(process.env.ORION_REMOTE_TEST_PORT),
          userId,
          secret: { encrypted: false, value: secret },
          pairedAt: '2026-08-01T00:00:00.000Z',
        }],
      }, null, 2)}\n`
    );
    let blockAccountRead = false;
    let releaseAccountRead = null;
    await engine.initRemoteControl({
      readSession: async () => {
        if (blockAccountRead) {
          send({ kind: 'accountReadPending' });
          await new Promise((resolve) => {
            releaseAccountRead = resolve;
          });
        }
        return { token: testSessionToken, user: { id: userId } };
      },
      readStoreState: async () => ({}),
      readThreadsFile: async () => ({ threads: [] }),
      broadcast: () => {},
      dispatchRendererCommand: () => 0,
      ...remoteAccountProofDeps,
      getAppVersion: () => '0.0.0-test',
    });
    await engine.configureRemoteControl({ enabled: true, allowIncoming: false, port: 47_901 });
    process.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim() === 'disable') {
          blockAccountRead = true;
          const configuring = engine.configureRemoteControl({
            enabled: false,
            allowIncoming: false,
            port: 47_901,
          });
          send({ kind: 'disableStarted', state: engine.getRemoteControlState() });
          void configuring.then((result) => send({ kind: 'disabled', result }));
        }
        if (line.trim() === 'release-account-read') {
          blockAccountRead = false;
          releaseAccountRead?.();
          releaseAccountRead = null;
        }
      }
    });
    const request = engine.runRemoteTurn({
      machineId: hostId,
      projectId: 'p1',
      prompt: 'must be cancelled before claim',
    });
    send({ kind: 'outboundStarted' });
    void request.then((result) => send({ kind: 'outboundResult', result }));
    await new Promise(() => {});
  }

  if (role === 'pairing-disable-race') {
    await engine.initRemoteControl({
      readSession: async () => ({ token: testSessionToken, user: { id: userId } }),
      readStoreState: async () => ({}),
      readThreadsFile: async () => ({ threads: [] }),
      broadcast: () => 0,
      dispatchRendererCommand: () => 0,
      createRemotePairingProof: async ({ token, challenge, machineId, signal }) => {
        const proofUserId = String(token).startsWith('test-token:') ? String(token).slice(11) : '';
        send({ kind: 'pairingProofStarted' });
        return new Promise((resolve, reject) => {
          const cancel = () => {
            send({ kind: 'pairingProofAborted' });
            reject(signal?.reason ?? new Error('pairing proof cancelled'));
          };
          if (signal?.aborted) cancel();
          else signal?.addEventListener('abort', cancel, { once: true });
        });
      },
      verifyRemotePairingProof: remoteAccountProofDeps.verifyRemotePairingProof,
      getAppVersion: () => '0.0.0-test',
    });
    const pairArgs = {
      host: '127.0.0.1',
      port: Number(process.env.ORION_REMOTE_TEST_PORT),
      code: process.env.ORION_REMOTE_TEST_CODE,
    };
    const disabledAtEntry = await engine.pairWithRemoteHost(pairArgs);
    await engine.configureRemoteControl({ enabled: true, allowIncoming: false, port: 47_901 });
    const pendingPairing = engine.pairWithRemoteHost(pairArgs);
    process.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim() !== 'disable') continue;
        void engine.configureRemoteControl({ enabled: false, allowIncoming: false, port: 47_901 }).then(async () => {
          const result = await pendingPairing;
          const persisted = JSON.parse(
            fs.readFileSync(path.join(process.env.ORION_TEST_USERDATA, 'orion-remote-control.json'), 'utf-8')
          );
          send({
            kind: 'pairingDisabled',
            disabledAtEntry,
            result,
            state: engine.getRemoteControlState(),
            persistedMachines: persisted.remoteMachines,
          });
          process.exit(0);
        });
      }
    });
    await new Promise(() => {});
  }

  if (role === 'pairing-retry-race') {
    let proofCalls = 0;
    let markFirstProofStarted;
    const firstProofStarted = new Promise((resolve) => {
      markFirstProofStarted = resolve;
    });
    let firstProofAborted = false;
    await engine.initRemoteControl({
      readSession: async () => ({ token: testSessionToken, user: { id: userId } }),
      readStoreState: async () => ({}),
      readThreadsFile: async () => ({ threads: [] }),
      broadcast: () => 0,
      dispatchRendererCommand: () => 0,
      createRemotePairingProof: async ({ token, challenge, machineId, signal }) => {
        proofCalls += 1;
        if (proofCalls === 1) {
          markFirstProofStarted();
          return new Promise((resolve, reject) => {
            const cancel = () => {
              firstProofAborted = true;
              reject(signal?.reason ?? new Error('pairing proof cancelled'));
            };
            if (signal?.aborted) cancel();
            else signal?.addEventListener('abort', cancel, { once: true });
          });
        }
        return remoteAccountProofDeps.createRemotePairingProof({ token, challenge, machineId });
      },
      verifyRemotePairingProof: remoteAccountProofDeps.verifyRemotePairingProof,
      getAppVersion: () => '0.0.0-test',
    });
    await engine.configureRemoteControl({ enabled: true, allowIncoming: false, port: 47_901 });
    const pairArgs = {
      host: '127.0.0.1',
      port: Number(process.env.ORION_REMOTE_TEST_PORT),
      code: process.env.ORION_REMOTE_TEST_CODE,
    };
    const first = engine.pairWithRemoteHost(pairArgs);
    await firstProofStarted;
    const second = engine.pairWithRemoteHost(pairArgs);
    const [firstResult, secondResult] = await Promise.all([first, second]);
    send({ kind: 'pairingRetried', firstProofAborted, firstResult, secondResult });
    process.exit(0);
  }

  const fixtureThreads = [
    {
      id: 't-no-project',
      projectId: 'orion:no-project',
      title: 'Plain chat',
      status: 'idle',
      modelId: 'claude:sonnet',
      createdAt: '2026-08-01T10:00:00.000Z',
      messages: [],
    },
    {
      id: 't1',
      projectId: 'p1',
      title: 'Fix the flaky test',
      status: 'idle',
      modelId: 'claude:sonnet',
      createdAt: '2026-08-01T10:00:00.000Z',
      snoozedAt: '2026-08-01T11:00:00.000Z',
      messages: [
        { id: 'm1', role: 'user', content: 'hello from the host', ts: '2026-08-01T10:00:01.000Z' },
        { id: 'm2', role: 'agent', content: 'done', ts: '2026-08-01T10:00:05.000Z', kind: 'agent-run', status: 'done' },
      ],
    },
  ];
  if (process.env.ORION_REMOTE_TEST_LARGE_THREAD === '1') {
    fixtureThreads.push({
      id: 't-large',
      projectId: 'p1',
      title: 'Large transcript',
      status: 'idle',
      modelId: 'claude:sonnet',
      createdAt: '2026-08-01T10:00:00.000Z',
      messages: [
        {
          id: 'm-large',
          role: 'agent',
          content: 'x'.repeat(9 * 1024 * 1024),
          ts: '2026-08-01T10:00:05.000Z',
          kind: 'agent-run',
          status: 'done',
        },
      ],
    });
  }

  let rendererAvailable = true;
  let activeSessionUserId = userId;
  let blockedSessionRead = null;
  let releasePairingProof = null;
  let delayedRendererCommandId = null;
  let snapshotReadFailure = null;
  const hostPairingProofDeps =
    role === 'host' && process.env.ORION_REMOTE_TEST_BLOCK_HOST_PROOF === '1'
      ? {
          ...remoteAccountProofDeps,
          verifyRemotePairingProof: async (input) => {
            send({ kind: 'hostPairingProofStarted' });
            return new Promise((resolve, reject) => {
              let settled = false;
              const cancel = () => {
                if (settled) return;
                settled = true;
                send({ kind: 'hostPairingProofAborted' });
                reject(input.signal?.reason ?? new Error('host pairing proof cancelled'));
              };
              if (input.signal?.aborted) cancel();
              else input.signal?.addEventListener('abort', cancel, { once: true });
              releasePairingProof = async () => {
                if (settled) return;
                settled = true;
                input.signal?.removeEventListener('abort', cancel);
                resolve(await remoteAccountProofDeps.verifyRemotePairingProof(input));
              };
            });
          },
        }
      : remoteAccountProofDeps;
  let hostAntigravityHealth = process.env.ORION_REMOTE_TEST_ANTIGRAVITY_HEALTH
    ? JSON.parse(process.env.ORION_REMOTE_TEST_ANTIGRAVITY_HEALTH)
    : undefined;
  let largeThreadMutated = false;
  await engine.initRemoteControl({
    readSession: async () => {
      const sessionUserId = activeSessionUserId;
      if (blockedSessionRead) {
        send({ kind: 'accountReadPending' });
        await blockedSessionRead.promise;
      }
      if (!sessionUserId) return null;
      return {
        token: `test-token:${sessionUserId}`,
        user: { id: sessionUserId },
      };
    },
    readStoreState: async () => {
      if (snapshotReadFailure === 'store') throw new Error('Test store snapshot read failed.');
      return {
        projects: [{ id: 'p1', name: 'orion', path: '/tmp/orion' }],
        noProject: { id: 'orion:no-project', name: 'No project', path: '/tmp/orion-chats' },
        // Left behind by builds that had Epics; the host must not expose it.
        epics: [{ id: 'e1', name: 'Retired epic', description: '', createdAt: '2026-08-01T09:00:00.000Z' }],
      };
    },
    readThreadsFile: async ({ threadId } = {}) => {
      if (snapshotReadFailure === 'threads') throw new Error('Test transcript snapshot read failed.');
      if (
        process.env.ORION_REMOTE_TEST_MUTATE_LARGE_THREAD_DURING_FETCH === '1' &&
        threadId === 't-large' &&
        !largeThreadMutated
      ) {
        // Snapshot the transcript returned for the first large-thread chunk,
        // then simulate the normal live transcript saver changing the source
        // before the controller asks for chunk two.
        const capturedThreads = structuredClone(fixtureThreads);
        fixtureThreads.find((thread) => thread.id === 't-large')?.messages.push({
          id: 'm-live-update',
          role: 'agent',
          content: 'new output saved while the transfer is in progress',
          ts: '2026-08-01T10:00:06.000Z',
          kind: 'agent-run',
          status: 'running',
        });
        largeThreadMutated = true;
        send({ kind: 'largeThreadMutated' });
        return { threads: capturedThreads };
      }
      return { threads: fixtureThreads };
    },
    // The terminal pseudo-model must be filtered out on the host, and the
    // internal `command` field must never reach the wire.
    listAgentModels: async () => [
      {
        id: 'claude:claude-opus-5',
        providerId: 'claude',
        providerLabel: 'Claude',
        label: 'Claude Opus 5',
        slug: 'claude-opus-5',
        shortcut: '⌘2',
        favorite: true,
        available: true,
      },
      {
        id: 'grok:grok-4.5',
        providerId: 'grok',
        providerLabel: 'Grok',
        label: 'Grok 4.5',
        slug: 'grok-4.5',
        available: false,
        unavailableReason: 'Install or authenticate grok on PATH.',
        command: 'grok',
      },
      {
        id: 'claude:claude-code-cli',
        providerId: 'claude',
        providerLabel: 'Claude',
        label: 'Claude Code CLI',
        slug: 'claude-code-cli',
        available: true,
      },
    ],
    broadcast: (channel, payload) => {
      if (channel === 'remote:event') {
        remoteEventsSeen.push(payload);
        send({ kind: 'remoteEvent', event: payload });
      }
      return rendererAvailable ? 1 : 0;
    },
    // Host side: stand in for a renderer only after its command listener has
    // announced readiness. Turning this off simulates startup/reload/crash.
    dispatchRendererCommand: (payload) => {
      if (!rendererAvailable) return 0;
      const { commandId, command, expiresAt } = payload;
      if (
        process.env.ORION_REMOTE_TEST_DELAY_CLAIMED_STOP === '1' &&
        command.kind === 'stopTurn' &&
        delayedRendererCommandId === null
      ) {
        delayedRendererCommandId = commandId;
        send({ kind: 'stopCommandSeen', commandId, expiresAt, command });
        setTimeout(() => {
          const result = engine.claimRemoteCommand({ commandId });
          send({ kind: 'claimedStop', result });
          if (!result.ok) return;
          setTimeout(() => {
            engine.resolveRemoteCommand({ commandId, ok: true, threadId: command.threadId });
          }, Number(process.env.ORION_REMOTE_TEST_COMPLETION_DELAY_MS));
        }, Number(process.env.ORION_REMOTE_TEST_CLAIM_DELAY_MS));
        return 1;
      }
      if (
        process.env.ORION_REMOTE_TEST_DELAY_FIRST_RUN === '1' &&
        command.kind === 'runTurn' &&
        delayedRendererCommandId === null
      ) {
        delayedRendererCommandId = commandId;
        send({ kind: 'commandSeen', commandId, expiresAt, command });
        return 1;
      }
      if (
        process.env.ORION_REMOTE_TEST_DELAY_STOP === '1' &&
        command.kind === 'stopTurn' &&
        delayedRendererCommandId === null
      ) {
        delayedRendererCommandId = commandId;
        send({ kind: 'stopCommandSeen', commandId, expiresAt, command });
        return 1;
      }
      if (command.kind === 'btw') {
        const claim = engine.claimRemoteCommand({ commandId });
        engine.resolveRemoteCommand({ commandId, ok: claim.ok, threadId: command.threadId });
        send({ kind: 'btwSeen', command });
        return 1;
      }
      if (command.kind === 'threadState') {
        engine.resolveRemoteCommand({ commandId, ok: true, threadId: command.threadId });
        send({ kind: 'threadStateSeen', command });
        return 1;
      }
      if (command.kind === 'runTurn') {
        const threadId = command.threadId ?? 't-new';
        if (command.prompt === 'build the thing') {
          // The renderer claims the start naming the turn's thread, then the
          // run streams into its message before the start completes.
          engine.claimRemoteCommand({ commandId, threadId });
          engine.noteAgentRunOutputMessage('run-stream', 'msg-stream', threadId);
          engine.forwardAgentEventToRemote({ runId: 'run-stream', threadId, type: 'chunk', chunk: 'hello' });
          // Another thread's event on the same run: not numbered with this message.
          engine.forwardAgentEventToRemote({ runId: 'run-stream', threadId: 't-unfollowed', type: 'chunk', chunk: 'x' });
          engine.forwardAgentEventToRemote({ runId: 'run-stream', threadId, type: 'chunk', chunk: ' world' });
        }
        engine.resolveRemoteCommand({ commandId, ok: true, threadId });
      } else if (command.kind === 'stopTurn') {
        engine.resolveRemoteCommand({ commandId, ok: true, threadId: command.threadId });
      }
      send({ kind: 'commandSeen', commandId, expiresAt, command });
      return 1;
    },
    ...hostPairingProofDeps,
    getAppVersion: () => '0.0.0-test',
    ...(hostAntigravityHealth !== undefined
      ? { getAntigravityHealth: () => hostAntigravityHealth }
      : {}),
    ...(process.env.ORION_REMOTE_TEST_RUN_TIMEOUT_MS
      ? { runTurnTimeoutMs: Number(process.env.ORION_REMOTE_TEST_RUN_TIMEOUT_MS) }
      : {}),
    ...(process.env.ORION_REMOTE_TEST_REQUEST_TIMEOUT_MS
      ? { requestTimeoutMs: Number(process.env.ORION_REMOTE_TEST_REQUEST_TIMEOUT_MS) }
      : {}),
    ...(process.env.ORION_REMOTE_TEST_COMPLETION_TIMEOUT_MS
      ? { rendererCommandCompletionTimeoutMs: Number(process.env.ORION_REMOTE_TEST_COMPLETION_TIMEOUT_MS) }
      : {}),
    ...(process.env.ORION_REMOTE_TEST_RESPONSE_GRACE_MS
      ? { clientResponseGraceMs: Number(process.env.ORION_REMOTE_TEST_RESPONSE_GRACE_MS) }
      : {}),
  });

  if (role === 'host') {
    const port = await startTestHost();
    const pairing = engine.startRemotePairing();
    assert.equal(pairing.ok, true, `pairing should start: ${pairing.error}`);
    send({ kind: 'ready', code: pairing.code, port });
    process.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim() === 'state') send({ kind: 'state', state: engine.getRemoteControlState() });
        if (line.trim() === 'pair-again') {
          const next = engine.startRemotePairing();
          send({ kind: 'ready', code: next.code, port });
        }
        if (line.trim() === 'cancel-pairing') {
          engine.cancelRemotePairing();
          send({ kind: 'pairingCancelled' });
        }
        if (line.trim() === 'renderer-off') {
          rendererAvailable = false;
          engine.notifyRemoteCommandRendererLost();
          send({ kind: 'rendererState', available: false });
        }
        if (line.trim() === 'renderer-on') {
          rendererAvailable = true;
          send({ kind: 'rendererState', available: true });
        }
        if (line.trim().startsWith('snapshot-read-failure ')) {
          snapshotReadFailure = line.trim().slice('snapshot-read-failure '.length);
          send({ kind: 'snapshotReadFailureMode', mode: snapshotReadFailure });
        }
        if (line.trim() === 'snapshot-read-restore') {
          snapshotReadFailure = null;
          send({ kind: 'snapshotReadFailureMode', mode: null });
        }
        if (line.trim() === 'release-pairing-proof') {
          releasePairingProof?.();
          releasePairingProof = null;
          send({ kind: 'hostPairingProofReleased' });
        }
        if (line.trim() === 'release-pairing-save') {
          releaseBlockedPairingSave?.();
          releaseBlockedPairingSave = null;
          setTimeout(() => {
            const persisted = JSON.parse(
              fs.readFileSync(path.join(process.env.ORION_TEST_USERDATA, 'orion-remote-control.json'), 'utf-8')
            );
            send({ kind: 'hostPairingSaveReleased', state: engine.getRemoteControlState(), persisted });
          }, 150);
        }
        if (line.trim().startsWith('revoke ')) {
          void engine.revokeRemoteDevice({ deviceId: line.trim().slice(7) }).then((result) => {
            send({ kind: 'revoked', result });
          });
        }
        if (line.trim() === 'disable-incoming-slow') {
          let release;
          const promise = new Promise((resolve) => {
            release = resolve;
          });
          blockedSessionRead = { promise, release };
          const configuring = engine.configureRemoteControl({
            enabled: true,
            allowIncoming: false,
            port,
          });
          send({ kind: 'incomingDisabledImmediate', state: engine.getRemoteControlState() });
          void configuring.then(() => send({ kind: 'incomingDisabledComplete' }));
        }
        if (line.trim() === 'release-account-read') {
          const blocked = blockedSessionRead;
          blockedSessionRead = null;
          blocked?.release();
          setTimeout(() => send({ kind: 'accountReadReleased', state: engine.getRemoteControlState() }), 25);
        }
        if (line.trim() === 'enable-incoming') {
          void engine
            .configureRemoteControl({ enabled: true, allowIncoming: true, port })
            .then(() => send({ kind: 'incomingEnabled', state: engine.getRemoteControlState() }));
        }
        if (line.trim().startsWith('switch-account ')) {
          activeSessionUserId = line.trim().slice('switch-account '.length);
          engine.notifyRemoteControlAccountChanged();
          void engine
            .configureRemoteControl({ enabled: true, allowIncoming: true, port })
            .then(() => send({ kind: 'accountSwitched', state: engine.getRemoteControlState() }));
        }
        if (line.trim() === 'sign-out-slow') {
          let release;
          const promise = new Promise((resolve) => {
            release = resolve;
          });
          blockedSessionRead = { promise, release };
          // Start a read that captures the old session, then sign out while it
          // is blocked. Its eventual result must not resurrect authorization.
          engine.notifyRemoteControlAccountChanged();
          setImmediate(() => {
            activeSessionUserId = null;
            engine.notifyRemoteControlAccountChanged(null, { reconcile: false });
            send({ kind: 'signedOutImmediate', state: engine.getRemoteControlState() });
          });
        }
        if (line.trim().startsWith('claim ')) {
          const commandId = line.trim().slice('claim '.length);
          send({ kind: 'claimResult', result: engine.claimRemoteCommand({ commandId }) });
        }
        if (line.trim().startsWith('update-antigravity-health ')) {
          hostAntigravityHealth = JSON.parse(line.trim().slice('update-antigravity-health '.length));
          engine.notifyRemoteAntigravityHealthChanged(hostAntigravityHealth);
          send({ kind: 'antigravityHealthUpdated', state: engine.getRemoteControlState() });
        }
        if (line.trim() === 'exit') process.exit(0);
      }
    });
  } else {
    await engine.configureRemoteControl({ enabled: true, allowIncoming: false, port: 47901 });
    const hostPort = Number(process.env.ORION_REMOTE_TEST_PORT);
    const code = process.env.ORION_REMOTE_TEST_CODE;
    const results = {};

    // Wrong code first (also consumes one pairing attempt on the host).
    results.wrongCode = await engine.pairWithRemoteHost({
      host: '127.0.0.1',
      port: hostPort,
      code: 'AAAA-BBBB-CCCC-DDDD',
    });

    results.pair = await engine.pairWithRemoteHost({ host: '127.0.0.1', port: hostPort, code });
    results.snapshot = await engine.fetchRemoteSnapshot({ machineId: results.pair.machine?.id });
    results.thread = await engine.fetchRemoteThread({ machineId: results.pair.machine?.id, threadId: 't1' });
    if (process.env.ORION_REMOTE_TEST_LARGE_THREAD === '1') {
      const largeThread = await engine.fetchRemoteThread({
        machineId: results.pair.machine?.id,
        threadId: 't-large',
      });
      const updated = await engine.fetchRemoteThread({
        machineId: results.pair.machine?.id,
        threadId: 't-large',
      });
      results.largeThread = {
        refreshed: updated.thread?.messages?.at(-1)?.id,
        ok: largeThread.ok,
        error: largeThread.error,
        contentLength: largeThread.thread?.messages?.[0]?.content?.length ?? 0,
      };
    }
    results.missingThread = await engine.fetchRemoteThread({
      machineId: results.pair.machine?.id,
      threadId: 'nope',
    });
    // Following nothing: only lifecycle events, and the thread a turn claims.
    await engine.followRemoteThreads({ machineId: results.pair.machine?.id, threadIds: [] });
    results.runTurn = await engine.runRemoteTurn({
      machineId: results.pair.machine?.id,
      projectId: 'p1',
      turnKey: 'turn-key-1',
      prompt: 'build the thing',
      suppressPromptSuggestions: true,
      context: '[Thread mentions from another machine]\nnewest page',
      fromAgent: true,
    });
    results.runTurnEvents = remoteEventsSeen.splice(0);
    results.continueTurn = await engine.runRemoteTurn({
      machineId: results.pair.machine?.id,
      threadId: 't1',
      prompt: 'keep going',
    });
    results.stopTurn = await engine.stopRemoteTurn({ machineId: results.pair.machine?.id, threadId: 't1' });
    results.btw = await engine.remoteBtw({
      machineId: results.pair.machine?.id, threadId: 't1', action: 'ask', question: 'What changed?',
    });
    results.threadState = await engine.setRemoteThreadState({
      machineId: results.pair.machine?.id,
      threadId: 't1',
      state: { settledAt: '2026-08-02T09:00:00.000Z', snoozedAt: null, ignored: 'x' },
    });
    results.badThreadState = await engine.setRemoteThreadState({
      machineId: results.pair.machine?.id,
      threadId: 't1',
      state: { settledAt: 'not a time' },
    });
    results.emptyPrompt = await engine.runRemoteTurn({ machineId: results.pair.machine?.id, prompt: '   ' });
    // Shell commands on the host (the machine_exec agent tool). Only where
    // they are checked: they take a few seconds, which timing checks of other
    // runs would count.
    if (process.env.ORION_REMOTE_TEST_EXEC === '1') {
      const stopped = new AbortController();
      stopped.abort();
      const cancel = new AbortController();
      setTimeout(() => cancel.abort(), 150);
      [
        results.exec,
        results.execStdin,
        results.execTimeout,
        results.execMissingProject,
        results.execStoppedFirst,
        results.execCancelled,
      ] = await Promise.all([
        engine.execOnRemoteMachine({
          machineId: results.pair.machine?.id,
          command: 'printf "%s|%s" "$PWD" "$DURANGO_REMOTE_MACHINE"; echo oops >&2; exit 3',
          cwd: os.tmpdir(),
        }),
        engine.execOnRemoteMachine({
          machineId: results.pair.machine?.id,
          command: 'cat',
          stdin: 'hello from the controller',
        }),
        engine.execOnRemoteMachine({
          machineId: results.pair.machine?.id,
          command: 'sleep 20',
          timeoutMs: 1000,
        }),
        engine.execOnRemoteMachine({
          machineId: results.pair.machine?.id,
          command: 'true',
          projectId: 'no-such-project',
        }),
        engine.execOnRemoteMachine({
          machineId: results.pair.machine?.id,
          command: 'true',
          signal: stopped.signal,
        }),
        engine.execOnRemoteMachine({
          machineId: results.pair.machine?.id,
          command: 'sleep 20',
          signal: cancel.signal,
        }),
      ]);
      // Requests that arrive together (each awaiting its project lookup) still
      // share the 16-command limit.
      results.execBurst = await Promise.all(
        Array.from({ length: 20 }, () =>
          engine.execOnRemoteMachine({
            machineId: results.pair.machine?.id,
            command: 'sleep 0.35',
            projectId: 'p1',
            cwd: os.tmpdir(),
          })
        )
      );
    }
    results.state = engine.getRemoteControlState();
    send({ kind: 'results', results });
    if (process.env.ORION_REMOTE_TEST_STAY_CONNECTED !== '1') process.exit(0);
    process.stdin.on('data', (chunk) => {
      for (const line of String(chunk).split('\n')) {
        if (line.trim() === 'snapshot') {
          void engine
            .fetchRemoteSnapshot({ machineId: results.pair.machine?.id })
            .then((result) => send({ kind: 'snapshotResult', result }));
        }
        if (line.trim() === 'state') send({ kind: 'state', state: engine.getRemoteControlState() });
        if (line.trim() === 'exit') process.exit(0);
      }
    });
    await new Promise(() => {});
  }
} else {
  // -------------------------------------------------------------------------
  // Parent orchestrator

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orion-remote-test-'));

  // A child that outlives a failed run keeps its port bound and breaks every
  // later run with a confusing "enable incoming control first".
  const children = new Set();
  const killChildren = () => {
    for (const child of children) {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
    children.clear();
  };
  process.on('exit', killChildren);
  for (const signal of ['SIGINT', 'SIGTERM']) {
    process.on(signal, () => {
      killChildren();
      process.exit(1);
    });
  }
  process.on('uncaughtException', (error) => {
    killChildren();
    console.error(error);
    process.exit(1);
  });

  const spawnRole = (childRole, extraEnv) => {
    const child = spawn(process.execPath, [selfPath], {
      env: {
        ...process.env,
        ORION_REMOTE_TEST_ROLE: childRole,
        ORION_TEST_USERDATA: path.join(tmpRoot, childRole + (extraEnv?.ORION_REMOTE_TEST_USER ?? '')),
        ORION_REMOTE_TEST_PORT: String(candidatePort()),
        ...extraEnv,
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
    children.add(child);
    child.on('exit', () => children.delete(child));
    const name = path.basename(extraEnv?.ORION_TEST_USERDATA ?? childRole);
    const waiters = new Set();
    let failure;
    const failWaiters = (reason) => {
      failure ??= reason;
      for (const waiter of waiters) {
        clearTimeout(waiter.timer);
        waiter.reject(new Error(`${name} ${failure} while waiting for ${waiter.kind}`));
      }
      waiters.clear();
    };
    child.once('error', (error) => failWaiters(error.message));
    // 'close' follows the last stdout data, even when 'exit' arrives first.
    child.once('close', (code, signal) => failWaiters(`exited (${signal ?? code})`));
    let buffer = '';
    child.stdout.on('data', (chunk) => {
      buffer += String(chunk);
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (!line.trim()) continue;
        const message = JSON.parse(line);
        for (const waiter of waiters) {
          if (message.kind !== waiter.kind) continue;
          clearTimeout(waiter.timer);
          waiters.delete(waiter);
          waiter.resolve(message);
        }
      }
    });
    const waitFor = (kind, timeoutMs = 15_000) =>
      new Promise((resolve, reject) => {
        if (failure) return reject(new Error(`${name} ${failure} while waiting for ${kind}`));
        const waiter = { kind, resolve, reject };
        waiter.timer = setTimeout(() => {
          waiters.delete(waiter);
          reject(new Error(`${name} timed out waiting for ${kind}`));
        }, timeoutMs);
        waiters.add(waiter);
      });
    return { child, waitFor, send: (line) => child.stdin.write(`${line}\n`) };
  };

  const runConcurrent = async (limit, tasks) => {
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
      while (next < tasks.length) {
        const index = next++;
        await tasks[index]();
      }
    });
    await Promise.all(workers);
  };

  // Independent child-process scenarios each use their own userData directory
  // and port, so they can run in small parallel batches.
  await runConcurrent(4, [
  // A packaged build without OS-backed safeStorage must fail closed. In
  // particular, revocation/removal may not report success while leaving the
  // old credential on disk to return after restart.
  async () => {
    const unavailable = spawnRole('persistence-unavailable', {
      ORION_TEST_PACKAGED: '1',
    });
    const result = await unavailable.waitFor('persistenceUnavailable');
    assert.equal(result.state.available, false);
    assert.match(result.state.error, /secure storage/i);
    assert.equal(result.revoke.ok, false);
    assert.equal(result.remove.ok, false);
    assert.equal(result.fileUnchanged, true);
    console.log('ok  unavailable secure storage fails pairing mutations closed');
  },

  // Electron reports encryption as available for Linux's basic_text backend,
  // but that backend uses a fixed plaintext password and must not hold remote
  // control credentials.
  async () => {
    const basicText = spawnRole('persistence-unavailable', {
      ORION_TEST_USERDATA: path.join(tmpRoot, 'persistence-basic-text'),
      ORION_TEST_PACKAGED: '1',
      ORION_TEST_SAFE_STORAGE: '1',
      ORION_TEST_STORAGE_BACKEND: 'basic_text',
    });
    const result = await basicText.waitFor('persistenceUnavailable');
    assert.equal(result.state.available, false);
    assert.match(result.state.error, /basic-text/i);
    assert.equal(result.revoke.ok, false);
    assert.equal(result.remove.ok, false);
    assert.equal(result.fileUnchanged, true);
    console.log('ok  Linux basic-text credential storage fails pairing mutations closed');
  },

  // If even one saved secret cannot decrypt, the complete credential file is
  // held read-only. Silently dropping that entry would let the next ordinary
  // pairing mutation permanently rewrite the file without it.
  async () => {
    const corrupt = spawnRole('persistence-corrupt', {
      ORION_TEST_PACKAGED: '1',
      ORION_TEST_SAFE_STORAGE: '1',
      ORION_TEST_STORAGE_BACKEND: 'kwallet',
    });
    const result = await corrupt.waitFor('persistenceCorrupt');
    assert.equal(result.state.available, false);
    assert.match(result.state.error, /pairing file/i);
    assert.equal(result.revoke.ok, false);
    assert.equal(result.fileUnchanged, true);
    console.log('ok  undecryptable persisted secrets fail closed without rewriting pairings');
  },

  // A failed persistence write must roll back only its own mutation before a
  // later revoke snapshots state. Otherwise memory can resurrect both devices
  // after the second revoke has durably removed them.
  async () => {
    const persistenceRace = spawnRole('persistence-race');
    const result = await persistenceRace.waitFor('persistenceRace');
    assert.equal(result.firstResult.ok, false, 'the simulated failed revoke must report failure');
    assert.equal(result.secondResult.ok, true, 'the later revoke should still succeed');
    assert.deepEqual(result.state.host.devices.map((device) => device.id), ['device-a']);
    assert.deepEqual(result.persisted.hostDevices.map((device) => device.id), ['device-a']);
    console.log('ok  persisted credential mutations serialize through rollback');
  },

  async () => {
    const persistenceDrain = spawnRole('persistence-drain');
    const result = await persistenceDrain.waitFor('persistenceDrain');
    assert.equal(result.drainedBeforeWrite, false, 'the persistence drain must wait for the pending rename');
    assert.equal(result.revokeResult.ok, true);
    assert.equal(result.lateRevokeResult.ok, false);
    assert.match(result.lateRevokeResult.error, /shutting down/i);
    assert.equal(result.lateRemoveResult.ok, false);
    assert.match(result.lateRemoveResult.error, /shutting down/i);
    assert.deepEqual(result.persisted.hostDevices.map((device) => device.id), ['device-b']);
    assert.deepEqual(result.persisted.remoteMachines.map((machine) => machine.id), ['machine-a']);
    console.log('ok  shutdown drains in-flight persistence and rejects later credential mutations');
  },

  // will-quit can race an account refresh already queued by configure. Once
  // shutdown begins, that reconciliation must not start the listener after
  // its await resumes.
  async () => {
    const shutdownRace = spawnRole('shutdown-race');
    const result = await shutdownRace.waitFor('shutdownRace');
    assert.equal(result.state.host.listening, false);
    assert.equal(result.state.host.enabled, true, 'settings remain enabled while lifecycle is terminal');
    console.log('ok  shutdown prevents awaited reconciliation from reopening the listener');
  },

  // Linux ufw rule parsing and identity-cutover pairing migration.
  async () => {
    const child = spawnRole('firewall-and-identity');
    await child.waitFor('firewallAndIdentityOk');
    console.log('ok  ufw check and remote-control identity migration passed');
  },

  // Remote authorization must end at the persisted account-session expiry,
  // even if no renderer asks the global account manager to verify it.
  async () => {
    const expiring = spawnRole('account-expiry');
    const result = await expiring.waitFor('accountExpiry');
    assert.equal(result.before.authenticated, true);
    assert.equal(result.before.host.listening, true);
    assert.equal(result.after.authenticated, false);
    assert.equal(result.after.host.listening, false);
    console.log('ok  account expiry automatically stops incoming remote control');
  },

  // A renderer that finishes preparation after the host's startup deadline may
  // not claim the command and begin work after the controller saw a timeout.
  async () => {
    const timeoutHost = spawnRole('host', {
      ORION_REMOTE_TEST_DELAY_FIRST_RUN: '1',
      ORION_REMOTE_TEST_RUN_TIMEOUT_MS: '50',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'renderer-timeout-host'),
    });
    const timeoutReady = await timeoutHost.waitFor('ready');
    const delayedCommand = timeoutHost.waitFor('commandSeen');
    const timeoutController = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(timeoutReady.port),
      ORION_REMOTE_TEST_CODE: timeoutReady.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'renderer-timeout-controller'),
    });
    const seen = await delayedCommand;
    const timeoutResults = await timeoutController.waitFor('results', 30_000);
    assert.equal(timeoutResults.results.runTurn.ok, false);
    assert.match(timeoutResults.results.runTurn.error, /did not respond in time/i);
    assert.ok(seen.expiresAt > 0, 'renderer commands carry an absolute startup deadline');
    const claimResult = timeoutHost.waitFor('claimResult');
    timeoutHost.send(`claim ${seen.commandId}`);
    assert.equal((await claimResult).result.ok, false, 'an expired command must not be reclaimable');
    timeoutHost.send('exit');
    console.log('ok  timed-out renderer commands cannot claim ownership and start later');
  },

  // A renderer reload/crash after delivery must release unclaimed controller
  // work immediately. The replacement renderer never receives the old event.
  async () => {
    const lossHost = spawnRole('host', {
      ORION_REMOTE_TEST_DELAY_FIRST_RUN: '1',
      ORION_REMOTE_TEST_RUN_TIMEOUT_MS: '5000',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'renderer-loss-host'),
    });
    const lossReady = await lossHost.waitFor('ready');
    const delayedCommand = lossHost.waitFor('commandSeen');
    const lossController = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(lossReady.port),
      ORION_REMOTE_TEST_CODE: lossReady.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'renderer-loss-controller'),
    });
    const seen = await delayedCommand;
    const lostAt = Date.now();
    const rendererState = lossHost.waitFor('rendererState');
    lossHost.send('renderer-off');
    await rendererState;
    const lossResults = await lossController.waitFor('results', 30_000);
    assert.equal(lossResults.results.runTurn.ok, false);
    assert.match(lossResults.results.runTurn.error, /Open a Durango Code window/i);
    assert.ok(Date.now() - lostAt < 2000, 'renderer loss should not wait for the 5-second run timeout');
    const claimResult = lossHost.waitFor('claimResult');
    lossHost.send(`claim ${seen.commandId}`);
    assert.equal((await claimResult).result.ok, false, 'a renderer-lost command must not remain claimable');
    lossHost.send('exit');
    console.log('ok  renderer loss immediately settles unclaimed remote commands');
  },

  // Claiming transfers a renderer command from its startup budget to a fresh,
  // bounded completion budget. The controller must observe that transition or
  // it can report failure while the host still applies the command.
  async () => {
    const timingEnv = {
      ORION_REMOTE_TEST_REQUEST_TIMEOUT_MS: '350',
      ORION_REMOTE_TEST_COMPLETION_TIMEOUT_MS: '600',
      ORION_REMOTE_TEST_RESPONSE_GRACE_MS: '150',
    };
    const claimedHost = spawnRole('host', {
      ...timingEnv,
      ORION_REMOTE_TEST_DELAY_CLAIMED_STOP: '1',
      ORION_REMOTE_TEST_CLAIM_DELAY_MS: '200',
      ORION_REMOTE_TEST_COMPLETION_DELAY_MS: '400',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'claimed-deadline-host'),
    });
    const claimedReady = await claimedHost.waitFor('ready');
    const claimedController = spawnRole('controller', {
      ...timingEnv,
      ORION_REMOTE_TEST_PORT: String(claimedReady.port),
      ORION_REMOTE_TEST_CODE: claimedReady.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'claimed-deadline-controller'),
    });
    const claimed = await claimedHost.waitFor('claimedStop');
    assert.equal(claimed.result.ok, true);
    const claimedResults = await claimedController.waitFor('results', 30_000);
    assert.equal(claimedResults.results.stopTurn.ok, true, claimedResults.results.stopTurn.error);
    claimedHost.send('exit');
    console.log('ok  claimed commands extend the controller completion deadline');
  },

  // Delivery to the renderer is not authorization forever. Revoking the
  // source device before claim must cancel the queued command and make the
  // command id permanently unclaimable.
  async () => {
    const revokeHost = spawnRole('host', {
      ORION_REMOTE_TEST_DELAY_FIRST_RUN: '1',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'queued-revoke-host'),
    });
    const revokeReady = await revokeHost.waitFor('ready');
    const delayedCommand = revokeHost.waitFor('commandSeen');
    const revokeController = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(revokeReady.port),
      ORION_REMOTE_TEST_CODE: revokeReady.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'queued-revoke-controller'),
    });
    const seen = await delayedCommand;
    const revoked = revokeHost.waitFor('revoked');
    revokeHost.send(`revoke ${seen.command.source.machineId}`);
    assert.equal((await revoked).result.ok, true);
    const claimResult = revokeHost.waitFor('claimResult');
    revokeHost.send(`claim ${seen.commandId}`);
    assert.equal((await claimResult).result.ok, false);
    revokeController.child.kill();
    revokeHost.child.kill();
    console.log('ok  revocation cancels unclaimed renderer commands from that device');
  },

  // Incoming-control opt-out invalidates the whole host authorization
  // generation synchronously, before the account refresh inside configure can
  // complete.
  async () => {
    const optOutHost = spawnRole('host', {
      ORION_REMOTE_TEST_DELAY_FIRST_RUN: '1',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'queued-opt-out-host'),
    });
    const optOutReady = await optOutHost.waitFor('ready');
    const delayedCommand = optOutHost.waitFor('commandSeen');
    const optOutController = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(optOutReady.port),
      ORION_REMOTE_TEST_CODE: optOutReady.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'queued-opt-out-controller'),
    });
    const seen = await delayedCommand;
    const disabled = optOutHost.waitFor('incomingDisabledImmediate');
    optOutHost.send('disable-incoming-slow');
    assert.equal((await disabled).state.host.enabled, false);
    const claimResult = optOutHost.waitFor('claimResult');
    optOutHost.send(`claim ${seen.commandId}`);
    assert.equal((await claimResult).result.ok, false);
    optOutController.child.kill();
    optOutHost.child.kill();
    console.log('ok  incoming opt-out cancels unclaimed renderer commands immediately');
  },

  // Stop is a mutating renderer command too. If account authorization ends
  // while its event is queued, main must reject the later atomic claim.
  async () => {
    const stopHost = spawnRole('host', {
      ORION_REMOTE_TEST_DELAY_STOP: '1',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'queued-stop-host'),
    });
    const stopReady = await stopHost.waitFor('ready');
    const delayedStop = stopHost.waitFor('stopCommandSeen');
    const stopController = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(stopReady.port),
      ORION_REMOTE_TEST_CODE: stopReady.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'queued-stop-controller'),
    });
    const seen = await delayedStop;
    const signedOut = stopHost.waitFor('signedOutImmediate');
    stopHost.send('sign-out-slow');
    await signedOut;
    const claimResult = stopHost.waitFor('claimResult');
    stopHost.send(`claim ${seen.commandId}`);
    assert.equal((await claimResult).result.ok, false);
    stopController.child.kill();
    stopHost.child.kill();
    console.log('ok  queued remote Stop cannot claim after account authorization ends');
  },

  // Invalid hello frames are failed handshakes too. After the per-IP budget is
  // spent, a well-formed follow-up must be refused before handshake work.
  async () => {
    const net = await import('node:net');
    const {
      HANDSHAKE_FRAME_BYTES,
      REMOTE_PROTOCOL_VERSION,
      SecureChannel,
      createEphemeralKeyPair,
      createEphemeralPqKeyPair,
    } = await import('../src/main/remote-crypto.js');
    const malformedHost = spawnRole('host', {
      ORION_TEST_USERDATA: path.join(tmpRoot, 'malformed-host'),
    });
    const { port: malformedPort } = await malformedHost.waitFor('ready');
    for (let index = 0; index < 10; index += 1) {
      const socket = net.connect(malformedPort, '127.0.0.1');
      socket.on('error', () => {});
      await new Promise((resolve) => socket.on('connect', resolve));
      const channel = new SecureChannel(socket, { maxFrame: HANDSHAKE_FRAME_BYTES });
      const closed = new Promise((resolve) => channel.onClose(() => resolve('closed')));
      channel.send({ t: 'invalidHello' });
      const outcome = await Promise.race([
        closed,
        new Promise((resolve) => setTimeout(() => resolve('timeout'), 2000)),
      ]);
      assert.equal(outcome, 'closed', `malformed handshake ${index + 1} should be closed`);
    }

    const socket = net.connect(malformedPort, '127.0.0.1');
    socket.on('error', () => {});
    await new Promise((resolve) => socket.on('connect', resolve));
    const channel = new SecureChannel(socket, { maxFrame: HANDSHAKE_FRAME_BYTES });
    const eph = createEphemeralKeyPair();
    const pq = createEphemeralPqKeyPair();
    const outcome = await new Promise((resolve) => {
      channel.onMessage((message) => {
        if (message.t === 'helloAck') resolve('ack');
      });
      channel.onClose(() => resolve('closed'));
      channel.send({
        t: 'hello',
        v: REMOTE_PROTOCOL_VERSION,
        mode: 'pair',
        pub: eph.publicDer.toString('base64'),
        pqPub: pq.publicKey.toString('base64'),
        nonce: crypto.randomBytes(16).toString('base64'),
      });
      setTimeout(() => resolve('timeout'), 2000);
    });
    assert.equal(outcome, 'closed', 'rate-limited IP must be refused before helloAck');
    malformedHost.send('exit');
    console.log('ok  malformed hellos consume the failed-handshake rate limit');
  },

  // Disabling remote control while openChannel is awaiting the host's confirm
  // used to remove the map entry before the channel was attached. Once the slow
  // host resumed, that orphan could still be promoted and dispatch runTurn.
  async () => {
    const net = await import('node:net');
    const {
      HANDSHAKE_FRAME_BYTES,
      REMOTE_PROTOCOL_VERSION,
      SecureChannel,
      confirmationMac,
      createEphemeralKeyPair,
      deriveHandshakeKeysV2,
      handshakeTranscriptV2,
      macsEqual,
      mlKemEncapsulate,
    } = await import('../src/main/remote-crypto.js');
    const fakeHostId = 'slow-host';
    const secret = crypto.randomBytes(32);
    let releaseHost = null;
    let requestSeen = false;
    let markClientConfirmed;
    const clientConfirmed = new Promise((resolve) => {
      markClientConfirmed = resolve;
    });
    const fakeServer = net.createServer((socket) => {
      const channel = new SecureChannel(socket, { maxFrame: HANDSHAKE_FRAME_BYTES });
      const eph = createEphemeralKeyPair();
      let stage = 'hello';
      let transcript = null;
      let keys = null;
      channel.onMessage((message, raw) => {
        if (stage === 'hello') {
          assert.equal(message.t, 'hello');
          assert.equal(message.v, REMOTE_PROTOCOL_VERSION);
          const pqEnc = mlKemEncapsulate(Buffer.from(message.pqPub, 'base64'));
          const ackRaw = channel.send({
            t: 'helloAck',
            v: REMOTE_PROTOCOL_VERSION,
            pub: eph.publicDer.toString('base64'),
            pqCt: pqEnc.cipherText.toString('base64'),
            nonce: crypto.randomBytes(16).toString('base64'),
          });
          transcript = handshakeTranscriptV2(raw, ackRaw);
          keys = deriveHandshakeKeysV2({
            privateKey: eph.privateKey,
            peerPublicDer: Buffer.from(message.pub, 'base64'),
            mlKemSharedSecret: pqEnc.sharedSecret,
            psk: secret,
            transcript,
            isClient: false,
          });
          stage = 'confirm';
          return;
        }
        if (stage === 'confirm') {
          const received = Buffer.from(String(message.mac ?? ''), 'base64');
          assert.ok(macsEqual(confirmationMac(keys.macKey, 'client', transcript), received));
          stage = 'waiting';
          releaseHost = () => {
            channel.send({
              t: 'confirm',
              mac: confirmationMac(keys.macKey, 'server', transcript).toString('base64'),
            });
            channel.enableEncryption({ ...keys, version: 2, isClient: false });
            channel.setMaxFrame(8 * 1024 * 1024);
            channel.send({
              t: 'welcome',
              machine: { id: fakeHostId, name: 'Slow host' },
              userId: 'user_test_1',
              appVersion: '0.0.0-test',
            });
            stage = 'ready';
          };
          markClientConfirmed();
          return;
        }
        if (stage === 'ready' && message.t === 'runTurn') {
          requestSeen = true;
          channel.send({ t: 'res', reqId: message.reqId, ok: true, threadId: 'should-not-run' });
        }
      });
    });
    await new Promise((resolve, reject) => {
      fakeServer.once('error', reject);
      fakeServer.listen(0, '127.0.0.1', resolve);
    });
    const raceController = spawnRole('outbound-disable-race', {
      ORION_REMOTE_TEST_PORT: String(fakeServer.address().port),
      ORION_REMOTE_TEST_HOST_ID: fakeHostId,
      ORION_REMOTE_TEST_SECRET: secret.toString('base64'),
    });
    await raceController.waitFor('outboundStarted');
    await clientConfirmed;
    const disabled = raceController.waitFor('disabled');
    const outcome = raceController.waitFor('outboundResult');
    raceController.send('disable');
    await disabled;
    releaseHost();
    const { result } = await outcome;
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(result.ok, false, 'the pending request must fail when remote control is disabled');
    assert.equal(requestSeen, false, 'the orphaned handshake must not dispatch runTurn');
    await new Promise((resolve) => fakeServer.close(resolve));
    console.log('ok  disabling remote control aborts an outbound handshake before dispatch');
  },

  // The master switch must also close an already-established outbound
  // session before configure awaits its account refresh. Otherwise a runTurn
  // already waiting on the host renderer remains claimable while Settings
  // visibly says Remote Control is off.
  async () => {
    const net = await import('node:net');
    const {
      HANDSHAKE_FRAME_BYTES,
      REMOTE_PROTOCOL_VERSION,
      SecureChannel,
      confirmationMac,
      createEphemeralKeyPair,
      deriveHandshakeKeysV2,
      handshakeTranscriptV2,
      macsEqual,
      mlKemEncapsulate,
    } = await import('../src/main/remote-crypto.js');
    const fakeHostId = 'established-host';
    const secret = crypto.randomBytes(32);
    let markRequestSeen;
    const requestSeen = new Promise((resolve) => {
      markRequestSeen = resolve;
    });
    let markSessionClosed;
    const sessionClosed = new Promise((resolve) => {
      markSessionClosed = resolve;
    });
    const fakeServer = net.createServer((socket) => {
      const channel = new SecureChannel(socket, { maxFrame: HANDSHAKE_FRAME_BYTES });
      const eph = createEphemeralKeyPair();
      let stage = 'hello';
      let transcript = null;
      let keys = null;
      channel.onClose(() => markSessionClosed());
      channel.onMessage((message, raw) => {
        if (stage === 'hello') {
          assert.equal(message.t, 'hello');
          assert.equal(message.v, REMOTE_PROTOCOL_VERSION);
          const pqEnc = mlKemEncapsulate(Buffer.from(message.pqPub, 'base64'));
          const ackRaw = channel.send({
            t: 'helloAck',
            v: REMOTE_PROTOCOL_VERSION,
            pub: eph.publicDer.toString('base64'),
            pqCt: pqEnc.cipherText.toString('base64'),
            nonce: crypto.randomBytes(16).toString('base64'),
          });
          transcript = handshakeTranscriptV2(raw, ackRaw);
          keys = deriveHandshakeKeysV2({
            privateKey: eph.privateKey,
            peerPublicDer: Buffer.from(message.pub, 'base64'),
            mlKemSharedSecret: pqEnc.sharedSecret,
            psk: secret,
            transcript,
            isClient: false,
          });
          stage = 'confirm';
          return;
        }
        if (stage === 'confirm') {
          assert.ok(
            macsEqual(
              confirmationMac(keys.macKey, 'client', transcript),
              Buffer.from(String(message.mac ?? ''), 'base64')
            )
          );
          channel.send({
            t: 'confirm',
            mac: confirmationMac(keys.macKey, 'server', transcript).toString('base64'),
          });
          channel.enableEncryption({ ...keys, version: 2, isClient: false });
          channel.setMaxFrame(8 * 1024 * 1024);
          channel.send({
            t: 'welcome',
            machine: { id: fakeHostId, name: 'Established host' },
            userId: 'user_test_1',
            appVersion: '0.0.0-test',
          });
          stage = 'ready';
          return;
        }
        if (stage === 'ready' && message.t === 'runTurn') {
          markRequestSeen();
          // Deliberately leave the command unclaimed and unanswered.
        }
      });
    });
    await new Promise((resolve, reject) => {
      fakeServer.once('error', reject);
      fakeServer.listen(0, '127.0.0.1', resolve);
    });
    const raceController = spawnRole('established-disable-race', {
      ORION_REMOTE_TEST_PORT: String(fakeServer.address().port),
      ORION_REMOTE_TEST_HOST_ID: fakeHostId,
      ORION_REMOTE_TEST_SECRET: secret.toString('base64'),
    });
    await raceController.waitFor('outboundStarted');
    await requestSeen;
    const accountReadPending = raceController.waitFor('accountReadPending');
    const disableStarted = raceController.waitFor('disableStarted');
    const outcome = raceController.waitFor('outboundResult');
    raceController.send('disable');
    assert.equal((await disableStarted).state.host.enabled, false);
    await accountReadPending;
    await sessionClosed;
    assert.equal(
      (await outcome).result.ok,
      false,
      'the pending command must fail before the blocked reconciliation read is released'
    );
    const disabled = raceController.waitFor('disabled');
    raceController.send('release-account-read');
    await disabled;
    raceController.child.kill();
    await new Promise((resolve) => fakeServer.close(resolve));
    console.log('ok  disabling remote control closes established outbound sessions before account refresh');
  },

  // Inbound authorization ends synchronously at the opt-out boundary, even
  // while account reconciliation is blocked. A direct A -> B account change
  // also drops A's established controller before the listener is re-armed.
  async () => {
    const lifecycleHost = spawnRole('host', {
      ORION_TEST_USERDATA: path.join(tmpRoot, 'lifecycle-host'),
    });
    const lifecycleReady = await lifecycleHost.waitFor('ready');
    const lifecycleController = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(lifecycleReady.port),
      ORION_REMOTE_TEST_CODE: lifecycleReady.code,
      ORION_REMOTE_TEST_STAY_CONNECTED: '1',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'lifecycle-controller'),
    });
    const lifecycleResults = await lifecycleController.waitFor('results', 30_000);
    assert.equal(lifecycleResults.results.snapshot.ok, true);

    lifecycleHost.send('state');
    const connected = await lifecycleHost.waitFor('state');
    assert.equal(connected.state.host.devices[0]?.connected, true);

    const accountReadPending = lifecycleHost.waitFor('accountReadPending');
    const disabledImmediate = lifecycleHost.waitFor('incomingDisabledImmediate');
    lifecycleHost.send('disable-incoming-slow');
    await accountReadPending;
    const disabled = await disabledImmediate;
    assert.equal(disabled.state.host.enabled, false);
    assert.equal(disabled.state.host.listening, false);
    assert.equal(disabled.state.host.devices[0]?.connected, false);
    lifecycleController.send('snapshot');
    const disabledSnapshot = await lifecycleController.waitFor('snapshotResult');
    assert.equal(disabledSnapshot.result.ok, false);
    const disableComplete = lifecycleHost.waitFor('incomingDisabledComplete');
    lifecycleHost.send('release-account-read');
    await disableComplete;
    console.log('ok  inbound opt-out closes established access before account refresh completes');

    const enabled = lifecycleHost.waitFor('incomingEnabled');
    lifecycleHost.send('enable-incoming');
    assert.equal((await enabled).state.host.listening, true);
    const reconnectedSnapshot = lifecycleController.waitFor('snapshotResult');
    lifecycleController.send('snapshot');
    assert.equal((await reconnectedSnapshot).result.ok, true);

    const signOutReadPending = lifecycleHost.waitFor('accountReadPending');
    const signedOutImmediate = lifecycleHost.waitFor('signedOutImmediate');
    lifecycleHost.send('sign-out-slow');
    await signOutReadPending;
    const signedOut = await signedOutImmediate;
    assert.equal(signedOut.state.authenticated, false);
    assert.equal(signedOut.state.host.listening, false);
    assert.equal(signedOut.state.host.devices[0]?.connected, false);
    const signedOutSnapshot = lifecycleController.waitFor('snapshotResult');
    lifecycleController.send('snapshot');
    assert.equal((await signedOutSnapshot).result.ok, false);
    const accountReadReleased = lifecycleHost.waitFor('accountReadReleased');
    lifecycleHost.send('release-account-read');
    const afterStaleRead = await accountReadReleased;
    assert.equal(afterStaleRead.state.authenticated, false);
    assert.equal(afterStaleRead.state.host.listening, false);
    const signedBackIn = lifecycleHost.waitFor('accountSwitched');
    lifecycleHost.send('switch-account user_test_1');
    assert.equal((await signedBackIn).state.host.listening, true);
    const restoredSnapshot = lifecycleController.waitFor('snapshotResult');
    lifecycleController.send('snapshot');
    assert.equal((await restoredSnapshot).result.ok, true);
    console.log('ok  sign-out synchronously closes established remote authorization');

    const accountSwitched = lifecycleHost.waitFor('accountSwitched');
    lifecycleHost.send('switch-account user_test_2');
    const switched = await accountSwitched;
    assert.equal(switched.state.authenticated, true);
    assert.equal(switched.state.host.listening, true);
    assert.equal(switched.state.host.devices[0]?.connected, false);
    const oldAccountSnapshot = lifecycleController.waitFor('snapshotResult');
    lifecycleController.send('snapshot');
    assert.equal((await oldAccountSnapshot).result.ok, false);
    console.log('ok  account identity changes close sessions owned by the previous user');

    lifecycleController.send('exit');
    lifecycleHost.send('exit');
  },

  // Closing the authenticated channel while host-side proof verification is
  // pending must leave neither an authorized device nor a consumed code.
  async () => {
    const closeRaceHost = spawnRole('host', {
      ORION_REMOTE_TEST_BLOCK_HOST_PROOF: '1',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'pairing-close-host'),
    });
    const closeRaceReady = await closeRaceHost.waitFor('ready');
    const closeRaceController = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(closeRaceReady.port),
      ORION_REMOTE_TEST_CODE: closeRaceReady.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'pairing-close-controller'),
    });
    await closeRaceHost.waitFor('hostPairingProofStarted');
    const proofAborted = closeRaceHost.waitFor('hostPairingProofAborted');
    closeRaceController.child.kill('SIGKILL');
    if (closeRaceController.child.exitCode === null) {
      await new Promise((resolve) => closeRaceController.child.once('exit', resolve));
    }
    await proofAborted;
    await new Promise((resolve) => setTimeout(resolve, 40));
    closeRaceHost.send('state');
    const afterClose = await closeRaceHost.waitFor('state');
    assert.equal(afterClose.state.host.devices.length, 0, 'closed pairing must not authorize the controller');
    assert.equal(afterClose.state.host.pairing?.code, closeRaceReady.code, 'the unused code should remain active');
    closeRaceHost.send('exit');
    console.log('ok  pairing aborts when its authenticated channel closes');
  },

  // Replacing a live code owns the same host-side proof lifecycle even while
  // the authenticated controller remains connected.
  async () => {
    const retryHost = spawnRole('host', {
      ORION_REMOTE_TEST_BLOCK_HOST_PROOF: '1',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'pairing-retry-host'),
    });
    const retryReady = await retryHost.waitFor('ready');
    const retryController = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(retryReady.port),
      ORION_REMOTE_TEST_CODE: retryReady.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'pairing-retry-controller'),
    });
    await retryHost.waitFor('hostPairingProofStarted');
    const retryOutcome = Promise.all([
      retryHost.waitFor('hostPairingProofAborted'),
      retryHost.waitFor('ready'),
    ]);
    retryHost.send('pair-again');
    const [proofAborted, replacement] = await retryOutcome;
    assert.equal(proofAborted.kind, 'hostPairingProofAborted');
    assert.notEqual(replacement.code, retryReady.code);
    retryHost.send('state');
    const afterRetry = await retryHost.waitFor('state');
    assert.equal(afterRetry.state.host.devices.length, 0);
    assert.equal(afterRetry.state.host.pairing?.code, replacement.code);
    retryController.child.kill('SIGKILL');
    retryHost.send('exit');
    console.log('ok  replacing a pairing code aborts stale host proof verification');
  },

  // A second controller submission supersedes an older POST immediately and
  // can use the still-live host code itself.
  async () => {
    const retryHost = spawnRole('host', {
      ORION_TEST_USERDATA: path.join(tmpRoot, 'controller-retry-host'),
    });
    const retryReady = await retryHost.waitFor('ready');
    const retryController = spawnRole('pairing-retry-race', {
      ORION_REMOTE_TEST_PORT: String(retryReady.port),
      ORION_REMOTE_TEST_CODE: retryReady.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'controller-retry-controller'),
    });
    const retried = await retryController.waitFor('pairingRetried');
    assert.equal(retried.firstProofAborted, true);
    assert.equal(retried.firstResult.ok, false);
    assert.match(retried.firstResult.error, /newer pairing attempt/i);
    assert.equal(retried.secondResult.ok, true, retried.secondResult.error);
    retryHost.send('exit');
    console.log('ok  retrying pairing aborts the superseded controller proof request');
  },

  // The same ownership rule applies on the far side of the durable write. If
  // the channel closes while rename is pending, the just-written credential
  // must be removed again before the operation releases the persistence queue.
  async () => {
    const saveRaceHost = spawnRole('host', {
      ORION_REMOTE_TEST_BLOCK_HOST_SAVE: '1',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'pairing-save-host'),
    });
    const saveRaceReady = await saveRaceHost.waitFor('ready');
    const saveRaceController = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(saveRaceReady.port),
      ORION_REMOTE_TEST_CODE: saveRaceReady.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'pairing-save-controller'),
    });
    await saveRaceHost.waitFor('hostPairingSaveStarted');
    saveRaceController.child.kill('SIGKILL');
    if (saveRaceController.child.exitCode === null) {
      await new Promise((resolve) => saveRaceController.child.once('exit', resolve));
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
    saveRaceHost.send('release-pairing-save');
    const afterSaveClose = await saveRaceHost.waitFor('hostPairingSaveReleased');
    assert.equal(afterSaveClose.state.host.devices.length, 0, 'closed pairing must roll back host authorization');
    assert.equal(afterSaveClose.persisted.hostDevices.length, 0, 'closed pairing must roll back the persisted secret');
    assert.equal(afterSaveClose.state.host.pairing?.code, saveRaceReady.code, 'the unused code should remain active');
    saveRaceHost.send('exit');
    console.log('ok  pairing disconnect during persistence rolls back durably');
  },

  // Remote Antigravity health travels in `welcome` and updates live via `hostHealth`
  // events, with extra/sensitive fields stripped before reaching the controller.
  async () => {
    const initialHealth = {
      installed: true,
      cliVersion: '1.5.12',
      commandPath: '/secret/home/.local/bin/agy',
      planTier: { name: 'Pro', id: 'pro', email: 'secret@example.com' },
      storage: {
        totalBytes: Math.round(1.25 * 1024 ** 3),
        conversationCount: 171,
        backupBytes: 10 * 1024 ** 2,
        thresholdBytes: 1024 ** 3,
        status: 'warning',
        conversations: [{ id: 'c1', title: 'Private conversation title' }],
      },
      checkedAt: '2026-11-30T06:00:00.000Z',
    };
    const healthHost = spawnRole('host', {
      ORION_REMOTE_TEST_ANTIGRAVITY_HEALTH: JSON.stringify(initialHealth),
      ORION_TEST_USERDATA: path.join(tmpRoot, 'agy-health-host'),
    });
    const healthReady = await healthHost.waitFor('ready');
    const healthController = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(healthReady.port),
      ORION_REMOTE_TEST_CODE: healthReady.code,
      ORION_REMOTE_TEST_STAY_CONNECTED: '1',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'agy-health-controller'),
    });
    const { results } = await healthController.waitFor('results', 20_000);
    assert.equal(results.pair.ok, true);
    const initialMachine = results.state.machines[0];
    assert.equal(initialMachine.status, 'connected');
    assert.deepEqual(initialMachine.antigravity, {
      installed: true,
      cliVersion: '1.5.12',
      planTier: { name: 'Google AI Pro' },
      storage: {
        totalBytes: Math.round(1.25 * 1024 ** 3),
        conversationCount: 171,
        backupBytes: 10 * 1024 ** 2,
        thresholdBytes: 1024 ** 3,
        status: 'warning',
      },
      checkedAt: '2026-11-30T06:00:00.000Z',
    });
    assert.ok(!JSON.stringify(initialMachine.antigravity).includes('Private conversation title'));
    assert.ok(!JSON.stringify(initialMachine.antigravity).includes('secret@example.com'));

    // Host pushes an updated Antigravity health snapshot over the live session.
    const updatedHealth = {
      installed: true,
      cliVersion: '1.5.20',
      planTier: { name: 'Google AI Ultra' },
      storage: {
        totalBytes: 256 * 1024 ** 2,
        conversationCount: 42,
        backupBytes: null,
        thresholdBytes: 1024 ** 3,
        status: 'ok',
      },
      checkedAt: '2026-11-30T06:05:00.000Z',
    };
    healthHost.send(`update-antigravity-health ${JSON.stringify(updatedHealth)}`);
    await healthHost.waitFor('antigravityHealthUpdated');

    let updatedMachine = null;
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      healthController.send('state');
      const { state } = await healthController.waitFor('state');
      updatedMachine = state.machines[0];
      if (updatedMachine?.antigravity?.cliVersion === '1.5.20') break;
      await new Promise((resolve) => setTimeout(resolve, 40));
    }
    assert.deepEqual(updatedMachine?.antigravity, updatedHealth);

    healthController.send('exit');
    healthHost.send('exit');
    console.log('ok  remote Antigravity health travels in welcome and live hostHealth events');
  },
  ]);

  const host = spawnRole('host', {
    ORION_REMOTE_TEST_LARGE_THREAD: '1',
    ORION_REMOTE_TEST_MUTATE_LARGE_THREAD_DURING_FETCH: '1',
  });
  const ready = await host.waitFor('ready');
  const { port } = ready;
  assert.match(ready.code, /^[A-Z2-9]{4}-[A-Z2-9]{4}-[A-Z2-9]{4}$/);

  // Pairing is not a reusable client session, but the master switch still
  // owns it. Disable while the Orion account proof is pending and ensure the
  // channel closes without saving the host credential.
  {
    const pairingRace = spawnRole('pairing-disable-race', {
      ORION_REMOTE_TEST_PORT: String(ready.port),
      ORION_REMOTE_TEST_CODE: ready.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'pairing-disable-race'),
    });
    await pairingRace.waitFor('pairingProofStarted');
    const pairingOutcome = Promise.all([
      pairingRace.waitFor('pairingProofAborted'),
      pairingRace.waitFor('pairingDisabled'),
    ]);
    pairingRace.send('disable');
    const [proofAborted, outcome] = await pairingOutcome;
    assert.equal(proofAborted.kind, 'pairingProofAborted');
    assert.equal(outcome.disabledAtEntry.ok, false, 'pairing must be gated while Remote Control is off');
    assert.match(outcome.disabledAtEntry.error, /disabled/i);
    assert.equal(outcome.result.ok, false, 'pending pairing must fail when Remote Control is disabled');
    assert.match(outcome.result.error, /off|disabled/i);
    assert.equal(outcome.state.machines.length, 0);
    assert.equal(outcome.persistedMachines.length, 0, 'cancelled pairing must not be persisted');
    console.log('ok  disabling remote control aborts and does not persist pairing');
  }

  // Wrong account: pairing must be refused even with the correct code.
  {
    const wrongUser = spawnRole('controller', {
      ORION_REMOTE_TEST_USER: 'user_other',
      ORION_REMOTE_TEST_PORT: String(ready.port),
      ORION_REMOTE_TEST_CODE: ready.code,
    });
    const { results } = await wrongUser.waitFor('results');
    assert.equal(results.pair.ok, false, 'pairing must fail across accounts');
    assert.match(results.pair.error, /same Durango account/i);
    wrongUser.child.kill();
    console.log('ok  cross-account pairing refused');
  }

  // The wrong-account pairing attempt consumed the single-use code state —
  // mint a fresh code for the real controller.
  host.send('pair-again');
  const ready2 = await host.waitFor('ready');

  let establishedController = null;
  {
    const largeThreadMutated = host.waitFor('largeThreadMutated');
    const controller = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(ready2.port),
      ORION_REMOTE_TEST_CODE: ready2.code,
      ORION_REMOTE_TEST_STAY_CONNECTED: '1',
      ORION_REMOTE_TEST_LARGE_THREAD: '1',
      ORION_REMOTE_TEST_EXEC: '1',
    });
    establishedController = controller;
    const commandSeen = host.waitFor('commandSeen');
    const threadStateSeen = host.waitFor('threadStateSeen');
    const btwSeen = host.waitFor('btwSeen');
    const { results } = await controller.waitFor('results', 30_000);
    await largeThreadMutated;

    assert.equal(results.wrongCode.ok, false, 'wrong pairing code must fail');
    assert.equal(results.pair.ok, true, `pairing failed: ${results.pair.error}`);
    assert.equal(
      results.state.machines[0].antigravity,
      undefined,
      'older peers that omit Antigravity health must stay backwards-compatible'
    );
    assert.equal(results.snapshot.ok, true, `snapshot failed: ${results.snapshot.error}`);
    assert.equal(results.snapshot.snapshot.projects.length, 2);
    const noProject = results.snapshot.snapshot.projects.find((project) => project.id === 'orion:no-project');
    assert.deepEqual(noProject, { id: 'orion:no-project', name: 'No project', path: '/tmp/orion-chats', repoId: null });
    assert.equal(
      results.snapshot.snapshot.threads.filter((thread) => thread.projectId === noProject.id).length,
      1,
      'The remote project groups must expose No project chats'
    );
    assert.equal(results.snapshot.snapshot.epics, undefined, 'Retired Epics must not reach controllers');
    assert.equal(results.snapshot.snapshot.threads.length, 3);
    assert.equal(results.thread.ok, true);
    assert.equal(results.thread.thread.messages.length, 2);
    assert.equal(results.largeThread.ok, true, `large thread failed: ${results.largeThread.error}`);
    assert.equal(results.largeThread.contentLength, 9 * 1024 * 1024);
    assert.equal(results.largeThread.refreshed, 'm-live-update');
    assert.equal(results.missingThread.ok, false);
    assert.equal(results.runTurn.ok, true, `runTurn failed: ${results.runTurn.error}`);
    assert.equal(results.runTurn.threadId, 't-new');
    {
      const claimed = results.runTurnEvents.find((event) => event.kind === 'turnClaimed');
      assert.deepEqual(claimed?.payload, { turnKey: 'turn-key-1', threadId: 't-new' }, 'the claim names the new thread');
      const streamed = results.runTurnEvents.filter((event) => event.kind === 'turnEvent');
      assert.equal(streamed.length, 2, 'only the claimed thread streams to a controller following nothing');
      assert.equal(streamed[0].payload.threadId, 't-new');
      assert.equal(streamed[0].payload.outputMessageId, 'msg-stream', 'events name the message the run writes to');
      assert.deepEqual(
        streamed.map((event) => event.payload.streamSeq),
        [0, 1],
        'streamed events are numbered from the start of the message, without other threads’ events'
      );
    }
    assert.equal(results.btw.ok, true, `remote /btw failed: ${results.btw.error}`);
    const asideCommand = (await btwSeen).command;
    assert.equal(asideCommand.threadId, 't1');
    assert.deepEqual(asideCommand.btw, { action: 'ask', question: 'What changed?' });
    assert.equal(results.continueTurn.ok, true);
    assert.equal(results.continueTurn.threadId, 't1');
    assert.equal(results.stopTurn.ok, true, `stopTurn failed: ${results.stopTurn.error}`);
    {
      const t1 = results.snapshot.snapshot.threads.find((thread) => thread.id === 't1');
      assert.equal(t1.snoozedAt, '2026-08-01T11:00:00.000Z', 'the snapshot says where a thread sits in the sidebar');
      assert.equal(t1.settledAt, null);
      assert.equal(t1.pinnedAt, null);
      assert.deepEqual(
        results.thread.sidebarState,
        { settledAt: null, snoozedAt: '2026-08-01T11:00:00.000Z', pinnedAt: null },
        'a thread refresh says where it sits as of that read'
      );
      assert.equal(results.threadState.ok, true, `threadState failed: ${results.threadState.error}`);
      const { command } = await threadStateSeen;
      assert.equal(command.threadId, 't1');
      assert.deepEqual(command.sidebarState, { settledAt: '2026-08-02T09:00:00.000Z', snoozedAt: null }, 'only known keys, as sent');
      assert.equal(results.badThreadState.ok, false, 'an invalid time is refused before it is sent');
      console.log('ok  settling or snoozing a mirror reaches the host renderer');
    }
    assert.equal(results.emptyPrompt.ok, false);
    assert.equal(results.exec.ok, true, `exec failed: ${results.exec.error}`);
    assert.equal(results.exec.exitCode, 3);
    {
      const [cwd, sender] = results.exec.stdout.split('|');
      assert.equal(fs.realpathSync(cwd), fs.realpathSync(os.tmpdir()), 'the command runs in the requested folder');
      assert.ok(sender, 'the command learns which machine sent it');
    }
    assert.equal(results.exec.stderr.trim(), 'oops');
    assert.equal(results.execStdin.ok, true);
    assert.equal(results.execStdin.stdout, 'hello from the controller');
    assert.equal(results.execTimeout.ok, true);
    assert.equal(results.execTimeout.timedOut, true);
    assert.ok(results.execTimeout.durationMs < 10_000, 'a timed-out command is stopped promptly');
    assert.equal(results.execMissingProject.ok, false);
    assert.match(results.execMissingProject.error, /Project not found/);
    assert.equal(results.execBurst.filter((result) => result.ok).length, 16, 'the limit holds for a burst');
    assert.ok(
      results.execBurst.filter((result) => !result.ok).every((result) => /already running/.test(result.error)),
      'the rest are refused'
    );
    assert.equal(results.execStoppedFirst.ok, false);
    assert.match(results.execStoppedFirst.error, /Cancelled before it started/);
    assert.equal(results.execCancelled.ok, true);
    assert.equal(results.execCancelled.cancelled, true);
    console.log('ok  exec runs shell commands on the host (exit code, stderr, stdin, timeout, cancel)');
    assert.equal(results.state.machines.length, 1);
    assert.equal(results.state.machines[0].status, 'connected');
    const seen = await commandSeen;
    assert.equal(seen.command.kind, 'runTurn');
    assert.equal(seen.command.prompt, 'build the thing');
    assert.equal(seen.command.suppressPromptSuggestions, true, 'controller opt-out reaches the host renderer');
    assert.equal(seen.command.context, '[Thread mentions from another machine]\nnewest page', 'hidden context reaches the host renderer');
    assert.equal(seen.command.fromAgent, true, 'a turn an agent sent (machine_run_agent) is marked on the host');
    console.log('ok  live large-thread transfer uses one stable snapshot across chunks');

    for (const [mode, errorPattern] of [
      ['store', /store snapshot read failed/i],
      ['threads', /transcript snapshot read failed/i],
    ]) {
      const modeChanged = host.waitFor('snapshotReadFailureMode');
      host.send(`snapshot-read-failure ${mode}`);
      assert.equal((await modeChanged).mode, mode);
      const failedSnapshot = controller.waitFor('snapshotResult');
      controller.send('snapshot');
      const failed = await failedSnapshot;
      assert.equal(failed.result.ok, false);
      assert.match(failed.result.error, errorPattern);
    }
    const readsRestored = host.waitFor('snapshotReadFailureMode');
    host.send('snapshot-read-restore');
    assert.equal((await readsRestored).mode, null);
    const restoredSnapshot = controller.waitFor('snapshotResult');
    controller.send('snapshot');
    assert.equal((await restoredSnapshot).result.ok, true);
    console.log('ok  snapshot source read failures reach the controller without empty replacement data');
  }

  // Pairing the same controller identity again rotates its device secret. The
  // durable replacement must close sessions authenticated with the old secret,
  // even though the device id and account remain unchanged.
  {
    host.send('pair-again');
    const rotationReady = await host.waitFor('ready');
    const replacementController = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(rotationReady.port),
      ORION_REMOTE_TEST_CODE: rotationReady.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'controller'),
    });
    const replacement = await replacementController.waitFor('results', 30_000);
    assert.equal(replacement.results.pair.ok, true, `re-pairing failed: ${replacement.results.pair.error}`);
    const oldState = establishedController.waitFor('state');
    establishedController.send('state');
    const { state: retiredState } = await oldState;
    assert.equal(retiredState.machines[0].status, 'offline');
    establishedController.child.kill();
    establishedController = null;
    console.log('ok  rotating a device secret terminates sessions using the old credential');
  }

  // Host state must show the paired device.
  host.send('state');
  const { state } = await host.waitFor('state');
  assert.equal(state.host.devices.length, 1);
  assert.equal(state.host.listening, true);
  console.log('ok  host records the paired device');

  // Established-session request dispatch: the `models` catalog request, the
  // runTurn accessMode field (valid passed through, unknown dropped), and the
  // catch-all "Unsupported request." answer that keeps unknown types
  // forward-compatible. Uses a raw session client so arbitrary wire messages
  // can be sent with the paired device's credential.
  {
    const net = await import('node:net');
    const {
      HANDSHAKE_FRAME_BYTES,
      REMOTE_PROTOCOL_VERSION,
      SecureChannel,
      confirmationMac,
      createEphemeralKeyPair,
      createEphemeralPqKeyPair,
      deriveHandshakeKeysV2,
      handshakeTranscriptV2,
      macsEqual,
      mlKemDecapsulate,
    } = await import('../src/main/remote-crypto.js');
    const persisted = JSON.parse(
      fs.readFileSync(path.join(tmpRoot, 'host', 'orion-remote-control.json'), 'utf-8')
    );
    const device = persisted.hostDevices[0];

    const socket = net.connect(port, '127.0.0.1');
    await new Promise((resolve) => socket.on('connect', resolve));
    const channel = new SecureChannel(socket, { maxFrame: HANDSHAKE_FRAME_BYTES });
    const eph = createEphemeralKeyPair();
    const pq = createEphemeralPqKeyPair();
    const inbox = [];
    const waiters = [];
    channel.onMessage((message, raw) => {
      const entry = { message, raw };
      const waiter = waiters.shift();
      if (waiter) waiter(entry);
      else inbox.push(entry);
    });
    const nextMessage = () =>
      inbox.length > 0
        ? Promise.resolve(inbox.shift())
        : new Promise((resolve) => waiters.push(resolve));

    const helloRaw = channel.send({
      t: 'hello',
      v: REMOTE_PROTOCOL_VERSION,
      mode: 'session',
      deviceId: device.id,
      pub: eph.publicDer.toString('base64'),
      pqPub: pq.publicKey.toString('base64'),
      nonce: crypto.randomBytes(16).toString('base64'),
    });
    const ack = await nextMessage();
    assert.equal(ack.message.t, 'helloAck');
    assert.equal(ack.message.v, REMOTE_PROTOCOL_VERSION);
    const mlKemSharedSecret = mlKemDecapsulate(Buffer.from(ack.message.pqCt, 'base64'), pq.secretKey);
    const transcript = handshakeTranscriptV2(helloRaw, ack.raw);
    const keys = deriveHandshakeKeysV2({
      privateKey: eph.privateKey,
      peerPublicDer: Buffer.from(ack.message.pub, 'base64'),
      mlKemSharedSecret,
      psk: Buffer.from(device.secret.value, 'base64'),
      transcript,
      isClient: true,
    });
    channel.send({ t: 'confirm', mac: confirmationMac(keys.macKey, 'client', transcript).toString('base64') });
    const confirm = await nextMessage();
    assert.ok(
      macsEqual(
        confirmationMac(keys.macKey, 'server', transcript),
        Buffer.from(String(confirm.message.mac ?? ''), 'base64')
      )
    );
    channel.enableEncryption({ ...keys, version: 2, isClient: true });
    channel.setMaxFrame(8 * 1024 * 1024);
    const welcomeMsg = (await nextMessage()).message;
    assert.equal(welcomeMsg.t, 'welcome');
    assert.equal(welcomeMsg.protocolVersion, 2);
    assert.equal(welcomeMsg.pqSuite, 'X25519+ML-KEM-1024');

    channel.send({ t: 'models', reqId: 'models-1' });
    const models = (await nextMessage()).message;
    assert.equal(models.t, 'res');
    assert.equal(models.reqId, 'models-1');
    assert.equal(models.ok, true, `models request failed: ${models.error}`);
    // Exact shapes: the terminal pseudo-model is filtered out and the grok
    // entry's internal `command` field does not leak.
    assert.deepEqual(models.models, [
      {
        id: 'claude:claude-opus-5',
        providerId: 'claude',
        providerLabel: 'Claude',
        label: 'Claude Opus 5',
        slug: 'claude-opus-5',
        shortcut: '⌘2',
        favorite: true,
        available: true,
      },
      {
        id: 'grok:grok-4.5',
        providerId: 'grok',
        providerLabel: 'Grok',
        label: 'Grok 4.5',
        slug: 'grok-4.5',
        available: false,
        unavailableReason: 'Install or authenticate grok on PATH.',
      },
    ]);
    console.log('ok  models request returns the sanitized catalog without the terminal pseudo-model');

    const validAccessSeen = host.waitFor('commandSeen');
    channel.send({
      t: 'runTurn',
      reqId: 'access-1',
      projectId: 'p1',
      prompt: 'run with workspace access',
      accessMode: 'workspace-write',
    });
    assert.equal((await nextMessage()).message.ok, true);
    assert.equal((await validAccessSeen).command.accessMode, 'workspace-write');
    const invalidAccessSeen = host.waitFor('commandSeen');
    channel.send({
      t: 'runTurn',
      reqId: 'access-2',
      projectId: 'p1',
      prompt: 'run with unknown access',
      accessMode: 'root-of-all-evil',
    });
    assert.equal((await nextMessage()).message.ok, true, 'an unknown accessMode must not fail the turn');
    assert.equal((await invalidAccessSeen).command.accessMode, undefined);
    console.log('ok  runTurn passes valid accessMode through and drops unknown values');

    const validEffortSeen = host.waitFor('commandSeen');
    channel.send({
      t: 'runTurn',
      reqId: 'effort-1',
      projectId: 'p1',
      prompt: 'run with high reasoning',
      reasoningEffort: 'high',
      codexServiceTier: 'priority',
      grokServiceTier: 'fast',
      claudeContextWindow: '1m',
    });
    assert.equal((await nextMessage()).message.ok, true);
    const validEffortCommand = (await validEffortSeen).command;
    assert.equal(validEffortCommand.reasoningEffort, 'high');
    assert.equal(validEffortCommand.codexServiceTier, 'priority');
    assert.equal(validEffortCommand.grokServiceTier, 'fast');
    assert.equal(validEffortCommand.claudeContextWindow, '1m');
    const invalidEffortSeen = host.waitFor('commandSeen');
    channel.send({
      t: 'runTurn',
      reqId: 'effort-2',
      projectId: 'p1',
      prompt: 'run with unknown effort',
      reasoningEffort: 'ludicrous',
      suppressPromptSuggestions: 'true',
      codexServiceTier: 'turbo',
      grokServiceTier: 'turbo',
      claudeContextWindow: '10m',
    });
    assert.equal((await nextMessage()).message.ok, true, 'unknown effort fields must not fail the turn');
    const invalidEffortCommand = (await invalidEffortSeen).command;
    assert.equal(invalidEffortCommand.reasoningEffort, undefined);
    assert.equal(invalidEffortCommand.suppressPromptSuggestions, undefined);
    assert.equal(invalidEffortCommand.codexServiceTier, undefined);
    assert.equal(invalidEffortCommand.grokServiceTier, undefined);
    assert.equal(invalidEffortCommand.claudeContextWindow, undefined);
    console.log('ok  runTurn passes valid reasoning/tier/context through and drops unknown values');

    channel.send({ t: 'definitely-not-a-request', reqId: 'unknown-1' });
    const unknown = (await nextMessage()).message;
    assert.equal(unknown.t, 'res');
    assert.equal(unknown.reqId, 'unknown-1');
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error, 'Unsupported request.');
    console.log('ok  genuinely unknown request types still answer "Unsupported request."');

    socket.destroy();
  }

  // macOS keeps the listener alive after the final renderer closes. Reads can
  // continue, but renderer-owned commands must fail immediately and clearly.
  {
    host.send('renderer-off');
    const rendererState = await host.waitFor('rendererState');
    assert.equal(rendererState.available, false);
    host.send('pair-again');
    const noRendererPairing = await host.waitFor('ready');
    const controller = spawnRole('controller', {
      ORION_REMOTE_TEST_PORT: String(noRendererPairing.port),
      ORION_REMOTE_TEST_CODE: noRendererPairing.code,
      ORION_TEST_USERDATA: path.join(tmpRoot, 'controller-no-renderer'),
    });
    const { results } = await controller.waitFor('results', 30_000);
    assert.equal(results.snapshot.ok, true, 'read-only snapshots should remain available');
    for (const result of [results.runTurn, results.continueTurn, results.stopTurn]) {
      assert.equal(result.ok, false);
      assert.match(result.error, /Open a Durango Code window/i);
    }
    host.send('renderer-on');
    const restored = await host.waitFor('rendererState');
    assert.equal(restored.available, true);
    controller.child.kill();
    console.log('ok  renderer-owned commands reject immediately when no host window exists');
  }

  // A socket authenticated with code A must not become a pairing session after
  // the user replaces it with code B. Otherwise it can submit `pair`, cancel B,
  // and gain control with a retired code.
  {
    const net = await import('node:net');
    const {
      HANDSHAKE_FRAME_BYTES,
      REMOTE_PROTOCOL_VERSION,
      SecureChannel,
      confirmationMac,
      createEphemeralKeyPair,
      createEphemeralPqKeyPair,
      deriveHandshakeKeysV2,
      handshakeTranscriptV2,
      mlKemDecapsulate,
      pairingCodeToPskV2,
    } = await import('../src/main/remote-crypto.js');
    host.send('pair-again');
    const challenged = await host.waitFor('ready');
    const socket = net.connect(port, '127.0.0.1');
    socket.on('error', () => {});
    await new Promise((resolve) => socket.on('connect', resolve));
    const channel = new SecureChannel(socket, { maxFrame: HANDSHAKE_FRAME_BYTES });
    const eph = createEphemeralKeyPair();
    const pq = createEphemeralPqKeyPair();
    const closed = new Promise((resolve) => channel.onClose(() => resolve('closed')));
    let markChallenged;
    const gotPairChallenge = new Promise((resolve) => {
      markChallenged = () => resolve('pairChallenge');
    });
    const helloRaw = channel.send({
      t: 'hello',
      v: REMOTE_PROTOCOL_VERSION,
      mode: 'pair',
      pub: eph.publicDer.toString('base64'),
      pqPub: pq.publicKey.toString('base64'),
      nonce: crypto.randomBytes(16).toString('base64'),
    });
    const ack = await new Promise((resolve) => {
      channel.onMessage((message, raw) => {
        if (message.t === 'helloAck') resolve({ message, raw });
        if (message.t === 'pairChallenge') markChallenged();
      });
      setTimeout(() => resolve(null), 3000);
    });
    assert.ok(ack, 'host should challenge the live pairing code');
    const mlKemSharedSecret = mlKemDecapsulate(Buffer.from(ack.message.pqCt, 'base64'), pq.secretKey);
    const transcript = handshakeTranscriptV2(helloRaw, ack.raw);
    const keys = deriveHandshakeKeysV2({
      privateKey: eph.privateKey,
      peerPublicDer: Buffer.from(ack.message.pub, 'base64'),
      mlKemSharedSecret,
      psk: pairingCodeToPskV2(challenged.code),
      transcript,
      isClient: true,
    });

    host.send('pair-again');
    const replacement = await host.waitFor('ready');
    channel.send({
      t: 'confirm',
      mac: confirmationMac(keys.macKey, 'client', transcript).toString('base64'),
    });
    const outcome = await Promise.race([
      closed,
      gotPairChallenge,
      new Promise((resolve) => setTimeout(() => resolve('survived'), 2500)),
    ]);
    assert.equal(outcome, 'closed', 'a retired pairing code must not be confirmed');
    host.send('state');
    const { state: afterReplacement } = await host.waitFor('state');
    assert.equal(afterReplacement.host.pairing?.code, replacement.code, 'code B must remain active');
    console.log('ok  pairing confirmation is bound to the challenged code');
  }

  // Revocation must reach a connection parked between hello and confirm: the
  // attacker holds a valid device secret and only completes the handshake
  // after the user revokes it.
  {
    const {
      HANDSHAKE_FRAME_BYTES,
      REMOTE_PROTOCOL_VERSION,
      SecureChannel,
      confirmationMac,
      createEphemeralKeyPair,
      createEphemeralPqKeyPair,
      deriveHandshakeKeysV2,
      handshakeTranscriptV2,
      mlKemDecapsulate,
    } = await import('../src/main/remote-crypto.js');
    const net = await import('node:net');

    // Recover the paired device's secret from the host's on-disk state.
    const hostStateFile = path.join(tmpRoot, 'host', 'orion-remote-control.json');
    const persisted = JSON.parse(fs.readFileSync(hostStateFile, 'utf-8'));
    const device = persisted.hostDevices[0];
    const psk = Buffer.from(device.secret.value, 'base64');

    const socket = net.connect(port, '127.0.0.1');
    await new Promise((resolve) => socket.on('connect', resolve));
    const channel = new SecureChannel(socket, { maxFrame: HANDSHAKE_FRAME_BYTES });
    const eph = createEphemeralKeyPair();
    const pq = createEphemeralPqKeyPair();
    const closed = new Promise((resolve) => channel.onClose(() => resolve('closed')));
    let welcomed = null;

    const helloRaw = channel.send({
      t: 'hello',
      v: REMOTE_PROTOCOL_VERSION,
      mode: 'session',
      deviceId: device.id,
      pub: eph.publicDer.toString('base64'),
      pqPub: pq.publicKey.toString('base64'),
      nonce: crypto.randomBytes(16).toString('base64'),
    });
    const ack = await new Promise((resolve) => {
      channel.onMessage((message, raw) => {
        if (message.t === 'helloAck') resolve({ message, raw });
        if (message.t === 'welcome') welcomed = message;
      });
      setTimeout(() => resolve(null), 5000);
    });
    assert.ok(ack, 'host should answer hello');
    const mlKemSharedSecret = mlKemDecapsulate(Buffer.from(ack.message.pqCt, 'base64'), pq.secretKey);
    const transcript = handshakeTranscriptV2(helloRaw, ack.raw);
    const keys = deriveHandshakeKeysV2({
      privateKey: eph.privateKey,
      peerPublicDer: Buffer.from(ack.message.pub, 'base64'),
      mlKemSharedSecret,
      psk,
      transcript,
      isClient: true,
    });

    // Park here: revoke the device, THEN complete the handshake.
    host.send(`revoke ${device.id}`);
    await host.waitFor('revoked');
    channel.send({ t: 'confirm', mac: confirmationMac(keys.macKey, 'client', transcript).toString('base64') });

    const outcome = await Promise.race([
      closed,
      new Promise((resolve) => setTimeout(() => resolve('survived'), 2500)),
    ]);
    assert.equal(outcome, 'closed', 'a parked connection must not survive revocation');
    assert.equal(welcomed, null, 'a revoked device must never receive a welcome');
    console.log('ok  revocation kills a connection parked before confirm');
  }

  // Anonymous v1 probes (which receive no serverConfirm) do not burn the
  // pairing code; v2 probes (which receive serverConfirm immediately to close
  // the MITM oracle) DO burn attempts and retire the code after 5 probes.
  {
    const net = await import('node:net');
    const {
      HANDSHAKE_FRAME_BYTES,
      REMOTE_PROTOCOL_VERSION,
      SecureChannel,
      createEphemeralKeyPair,
      createEphemeralPqKeyPair,
    } = await import('../src/main/remote-crypto.js');
    host.send('pair-again');
    const fresh = await host.waitFor('ready');
    await Promise.all(
      Array.from({ length: 8 }, async () => {
        const socket = net.connect(port, '127.0.0.1');
        socket.on('error', () => {});
        await new Promise((resolve) => socket.on('connect', resolve));
        const channel = new SecureChannel(socket, { maxFrame: HANDSHAKE_FRAME_BYTES });
        const acked = new Promise((resolve) => {
          channel.onMessage((message) => {
            if (message.t === 'helloAck') resolve();
          });
          channel.onClose(() => resolve());
          setTimeout(resolve, 1000);
        });
        const eph = createEphemeralKeyPair();
        channel.send({
          t: 'hello',
          v: 1,
          mode: 'pair',
          pub: eph.publicDer.toString('base64'),
          nonce: crypto.randomBytes(16).toString('base64'),
        });
        await acked;
        socket.destroy();
      })
    );
    host.send('state');
    const { state: after } = await host.waitFor('state');
    assert.ok(after.host.pairing, 'anonymous v1 probes must not destroy the pairing code');
    assert.equal(after.host.pairing.code, fresh.code);
    console.log('ok  anonymous v1 probes cannot burn the pairing code');

    // On v2, serverConfirm is sent before client confirm, so 5 v2 pair probes
    // that disconnect immediately MUST burn all 5 attempts and retire the code!
    for (let i = 0; i < 5; i += 1) {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      await new Promise((resolve) => socket.on('connect', resolve));
      const channel = new SecureChannel(socket, { maxFrame: HANDSHAKE_FRAME_BYTES });
      const sawServerConfirm = new Promise((resolve) => {
        channel.onMessage((message) => {
          if (message.t === 'confirm') resolve(true);
        });
        channel.onClose(() => resolve(false));
        setTimeout(() => resolve(false), 1000);
      });
      const eph = createEphemeralKeyPair();
      const pq = createEphemeralPqKeyPair();
      channel.send({
        t: 'hello',
        v: REMOTE_PROTOCOL_VERSION,
        mode: 'pair',
        pub: eph.publicDer.toString('base64'),
        pqPub: pq.publicKey.toString('base64'),
        nonce: crypto.randomBytes(16).toString('base64'),
      });
      assert.equal(await sawServerConfirm, true, 'v2 pair host must send serverConfirm first');
      socket.destroy();
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    host.send('state');
    const { state: afterV2Probes } = await host.waitFor('state');
    assert.equal(afterV2Probes.host.pairing, null, '5 v2 pair probes receiving serverConfirm must retire the code');
    console.log('ok  v2 server-first confirm burns attempt budget even on immediate disconnect');
  }

  // Sockets parked BEFORE a code exists must not be able to burn it either:
  // they complete a handshake with a garbage MAC the instant one is minted.
  // Only guesses against a live code may count against the attempt cap.
  {
    const net = await import('node:net');
    const {
      HANDSHAKE_FRAME_BYTES,
      REMOTE_PROTOCOL_VERSION,
      SecureChannel,
      createEphemeralKeyPair,
      createEphemeralPqKeyPair,
    } = await import('../src/main/remote-crypto.js');
    // Retire the current code so these connections say hello with none active
    // — that is the case the attempt cap must not charge them for.
    host.send('cancel-pairing');
    await host.waitFor('pairingCancelled');
    const parked = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const socket = net.connect(port, '127.0.0.1');
        socket.on('error', () => {});
        await new Promise((resolve) => socket.on('connect', resolve));
        const channel = new SecureChannel(socket, { maxFrame: HANDSHAKE_FRAME_BYTES });
        let resolveAck;
        let resolveClosed;
        const closed = new Promise((resolve) => {
          resolveClosed = resolve;
        });
        const acked = new Promise((resolve) => {
          resolveAck = resolve;
        });
        const ackTimer = setTimeout(resolveAck, 1000);
        let closeTimer = null;
        channel.onMessage((message) => {
          if (message.t === 'helloAck') {
            clearTimeout(ackTimer);
            resolveAck();
          }
        });
        channel.onClose(() => {
          clearTimeout(ackTimer);
          clearTimeout(closeTimer);
          resolveAck();
          resolveClosed();
        });
        const eph = createEphemeralKeyPair();
        const pq = createEphemeralPqKeyPair();
        channel.send({
          t: 'hello',
          v: REMOTE_PROTOCOL_VERSION,
          mode: 'pair',
          pub: eph.publicDer.toString('base64'),
          pqPub: pq.publicKey.toString('base64'),
          nonce: crypto.randomBytes(16).toString('base64'),
        });
        await acked;
        return {
          channel,
          waitClosed: () => {
            closeTimer = setTimeout(resolveClosed, 1000);
            return closed;
          },
        };
      })
    );

    host.send('pair-again');
    const minted = await host.waitFor('ready');
    for (const { channel } of parked) {
      channel.send({ t: 'confirm', mac: crypto.randomBytes(32).toString('base64') });
    }
    await Promise.all(parked.map(({ waitClosed }) => waitClosed()));

    host.send('state');
    const { state: survived } = await host.waitFor('state');
    assert.ok(survived.host.pairing, 'a code must survive confirms from sockets parked before it existed');
    assert.equal(survived.host.pairing.code, minted.code);
    console.log('ok  pre-parked sockets cannot burn a freshly generated code');
  }

  // ...nor may a guess against an OLD code be charged to its replacement: the
  // attempt cap must follow the code that was actually challenged.
  {
    const net = await import('node:net');
    const {
      HANDSHAKE_FRAME_BYTES,
      REMOTE_PROTOCOL_VERSION,
      SecureChannel,
      createEphemeralKeyPair,
      createEphemeralPqKeyPair,
    } = await import('../src/main/remote-crypto.js');
    // A code is live now (previous block). Hello against it, then regenerate.
    const stale = await Promise.all(
      Array.from({ length: 5 }, async () => {
        const socket = net.connect(port, '127.0.0.1');
        socket.on('error', () => {});
        await new Promise((resolve) => socket.on('connect', resolve));
        const channel = new SecureChannel(socket, { maxFrame: HANDSHAKE_FRAME_BYTES });
        let resolveAck;
        let resolveClosed;
        const closed = new Promise((resolve) => {
          resolveClosed = resolve;
        });
        const acked = new Promise((resolve) => {
          resolveAck = resolve;
        });
        const ackTimer = setTimeout(resolveAck, 1000);
        let closeTimer = null;
        channel.onMessage((message) => {
          if (message.t === 'helloAck') {
            clearTimeout(ackTimer);
            resolveAck();
          }
        });
        channel.onClose(() => {
          clearTimeout(ackTimer);
          clearTimeout(closeTimer);
          resolveAck();
          resolveClosed();
        });
        const eph = createEphemeralKeyPair();
        const pq = createEphemeralPqKeyPair();
        channel.send({
          t: 'hello',
          v: REMOTE_PROTOCOL_VERSION,
          mode: 'pair',
          pub: eph.publicDer.toString('base64'),
          pqPub: pq.publicKey.toString('base64'),
          nonce: crypto.randomBytes(16).toString('base64'),
        });
        await acked;
        return {
          channel,
          waitClosed: () => {
            closeTimer = setTimeout(resolveClosed, 1000);
            return closed;
          },
        };
      })
    );

    host.send('pair-again');
    const replacement = await host.waitFor('ready');
    for (const { channel } of stale) {
      channel.send({ t: 'confirm', mac: crypto.randomBytes(32).toString('base64') });
    }
    await Promise.all(stale.map(({ waitClosed }) => waitClosed()));

    host.send('state');
    const { state: kept } = await host.waitFor('state');
    assert.ok(kept.host.pairing, 'guesses against a retired code must not burn its replacement');
    assert.equal(kept.host.pairing.code, replacement.code);
    console.log('ok  guesses against a retired code do not burn its replacement');
  }

  // ...but a genuine wrong guess against the LIVE code still trips the cap.
  // This runs against its own host: the tests above deliberately generate
  // handshake failures, and by now this IP has spent its rate-limit budget on
  // the shared host — new connections there are refused before the handshake.
  {
    const net = await import('node:net');
    const {
      HANDSHAKE_FRAME_BYTES,
      REMOTE_PROTOCOL_VERSION,
      SecureChannel,
      confirmationMac,
      createEphemeralKeyPair,
      createEphemeralPqKeyPair,
      deriveHandshakeKeysV2,
      handshakeTranscriptV2,
      mlKemDecapsulate,
      pairingCodeToPskV2,
    } = await import('../src/main/remote-crypto.js');

    // 'guess-host' names the data directory only; the child runs as a host.
    const guessHost = spawnRole('guess-host', {
      ORION_REMOTE_TEST_ROLE: 'host',
      ORION_REMOTE_TEST_PORT: String(port), // Exercise a collision with the still-running host.
    });
    const { port: guessPort } = await guessHost.waitFor('ready');
    assert.notEqual(guessPort, port);
    const wrongPsk = pairingCodeToPskV2('WRON-GCOD-EWRO');
    for (let index = 0; index < 5; index += 1) {
      const socket = net.connect(guessPort, '127.0.0.1');
      socket.on('error', () => {});
      await new Promise((resolve) => socket.on('connect', resolve));
      const channel = new SecureChannel(socket, { maxFrame: HANDSHAKE_FRAME_BYTES });
      const closed = new Promise((resolve) => {
        channel.onClose(() => resolve());
        setTimeout(resolve, 1000);
      });
      const eph = createEphemeralKeyPair();
      const pq = createEphemeralPqKeyPair();
      const helloRaw = channel.send({
        t: 'hello',
        v: REMOTE_PROTOCOL_VERSION,
        mode: 'pair',
        pub: eph.publicDer.toString('base64'),
        pqPub: pq.publicKey.toString('base64'),
        nonce: crypto.randomBytes(16).toString('base64'),
      });
      // A real guess: a well-formed confirm derived from the WRONG code.
      const ack = await new Promise((resolve) => {
        channel.onMessage((message, raw) => {
          if (message.t === 'helloAck') resolve({ message, raw });
        });
        setTimeout(() => resolve(null), 3000);
      });
      if (!ack) break;
      const mlKemSharedSecret = mlKemDecapsulate(Buffer.from(ack.message.pqCt, 'base64'), pq.secretKey);
      const transcript = handshakeTranscriptV2(helloRaw, ack.raw);
      const keys = deriveHandshakeKeysV2({
        privateKey: eph.privateKey,
        peerPublicDer: Buffer.from(ack.message.pub, 'base64'),
        mlKemSharedSecret,
        psk: wrongPsk,
        transcript,
        isClient: true,
      });
      channel.send({ t: 'confirm', mac: confirmationMac(keys.macKey, 'client', transcript).toString('base64') });
      await closed;
    }
    guessHost.send('state');
    const { state: burned } = await guessHost.waitFor('state');
    assert.equal(burned.host.pairing, null, 'repeated wrong guesses at the live code must retire it');
    // A child that exits before the expected message must release its waiter.
    const pendingReady = guessHost.waitFor('ready');
    guessHost.send('exit');
    await assert.rejects(pendingReady, /guess-host exited \(0\) while waiting for ready/);
    console.log('ok  repeated wrong guesses still retire the live code');
  }

  // Unauthenticated connections must not be able to make the host buffer
  // unbounded data: pre-handshake frames are capped well below the 8 MB
  // post-auth budget, and concurrent connections are capped per IP.
  {
    const net = await import('node:net');
    const sockets = [];
    const closedAll = [];
    for (let index = 0; index < 40; index += 1) {
      const socket = net.connect(port, '127.0.0.1');
      socket.on('error', () => {});
      closedAll.push(
        new Promise((resolve) => {
          socket.on('close', resolve);
          setTimeout(resolve, 250);
        })
      );
      sockets.push(
        new Promise((resolve) => {
          socket.on('connect', () => {
            // Declare a max-size frame, then dribble payload without ever
            // authenticating.
            const header = Buffer.alloc(4);
            header.writeUInt32BE(8 * 1024 * 1024);
            socket.write(header);
            socket.write(Buffer.alloc(512 * 1024));
            resolve(socket);
          });
          socket.on('close', () => resolve(socket));
          setTimeout(() => resolve(socket), 2000);
        })
      );
    }
    await Promise.all(sockets);
    await Promise.all(closedAll);
    host.send('state');
    const { state: stillUp } = await host.waitFor('state');
    assert.equal(stillUp.host.listening, true, 'host must survive an anonymous flood');
    console.log('ok  anonymous flood rejected without taking down the host');
    for (const socket of await Promise.all(sockets)) socket.destroy();
  }

  // Legacy handleAttachmentUpload serializes pipelined chunks per upload so
  // concurrent duplicate-offset chunks cannot both append and corrupt writes.
  {
    const { register } = await import('node:module');
    register('./remote-control-loader.mjs', import.meta.url);
    const { handleAttachmentUpload } = await import('../src/main/remote-control.js');
    const uploadDir = path.join(tmpRoot, 'pipelined-uploads');
    const session = { uploads: new Map() };
    const uploadDeps = { getAttachmentDirectoryPath: () => uploadDir };
    const first = await handleAttachmentUpload(
      session,
      {
        name: 'demo.txt',
        mimeType: 'text/plain',
        size: 10,
        offset: 0,
        data: Buffer.from('hello').toString('base64'),
      },
      uploadDeps
    );
    assert.equal(first.ok, true);
    assert.equal(first.received, 5);
    const [r1, r2] = await Promise.all([
      handleAttachmentUpload(
        session,
        { uploadId: first.uploadId, offset: 5, data: Buffer.from('world').toString('base64') },
        uploadDeps
      ),
      handleAttachmentUpload(
        session,
        { uploadId: first.uploadId, offset: 5, data: Buffer.from('XXXXX').toString('base64') },
        uploadDeps
      ),
    ]);
    assert.equal([r1.ok, r2.ok].filter(Boolean).length, 1, 'only one pipelined chunk at offset 5 may succeed');
    const okResult = r1.ok ? r1 : r2;
    assert.equal(okResult.done, true);
    const written = fs.readFileSync(okResult.path, 'utf8');
    assert.equal(written.length, 10, 'duplicate-offset chunk must not corrupt file size');
    assert.equal(written, 'helloworld');
    console.log('ok  pipelined duplicate-offset legacy attachment chunks are serialized cleanly');
  }

  // Packaged plaintext secret migration & fail-closed rejection, plus PQ/auth/revocation/frame/resume suite.
  {
    const failClosedPackaged = spawnRole('packaged-plaintext-migrate', {
      ORION_TEST_PACKAGED: '1',
      ORION_TEST_SAFE_STORAGE: '0',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'packaged-plain-fail'),
    });
    const failRes = await failClosedPackaged.waitFor('packagedMigrateResult', 15_000);
    assert.equal(failRes.state.available, false, 'packaged build without safeStorage must refuse plaintext secrets');
    assert.equal(failRes.persisted.hostDevices[0].secret.encrypted, false, 'failed load must not corrupt file');

    const migratePackaged = spawnRole('packaged-plaintext-migrate', {
      ORION_TEST_PACKAGED: '1',
      ORION_TEST_SAFE_STORAGE: '1',
      ORION_TEST_STORAGE_BACKEND: 'gnome_libsecret',
      ORION_TEST_USERDATA: path.join(tmpRoot, 'packaged-plain-ok'),
    });
    const migRes = await migratePackaged.waitFor('packagedMigrateResult', 15_000);
    assert.equal(migRes.state.available, true, 'packaged build with safeStorage must auto-migrate plaintext secrets');
    assert.equal(migRes.persisted.hostDevices[0].secret.encrypted, true, 'host device secret must be re-encrypted on disk');
    assert.equal(migRes.persisted.remoteMachines[0].secret.encrypted, true, 'remote machine secret must be re-encrypted on disk');
    console.log('ok  packaged builds auto-migrate plaintext secrets with safeStorage and fail closed without it');

    const suite = spawnRole('pq-security-suite', {
      ORION_TEST_USERDATA: path.join(tmpRoot, 'pq-security-suite'),
    });
    const suiteRes = await suite.waitFor('pqSecuritySuiteOk', 30_000);
    assert.equal(suiteRes.kind, 'pqSecuritySuiteOk');
    console.log('ok  PQ MITM closure, mutual account proof, anti-downgrade, access guards, revocation stop, relay isolation, frame bounds, and resume probe');
  }

  host.send('exit');
  fs.rmSync(tmpRoot, { recursive: true, force: true });
  console.log('All remote-control integration tests passed.');
  process.exit(0);
}
