// Exercises the remote-control wire protocol end to end over real sockets:
// v2 post-quantum X25519+ML-KEM-1024 handshake, v1 legacy interop, length-
// prefixed transcript, scrypt pairing PSK, 12-char pairing code, GCM AAD
// tamper rejection, deterministic HKDF rekeying, replay rejection, and O(1)
// chunk-queue fragmentation/coalescing. Run with: node scripts/test-remote-crypto.mjs
import net from 'node:net';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import {
  HANDSHAKE_FRAME_BYTES,
  PAIRING_CODE_LENGTH,
  PQ_SUITE_V2,
  REKEY_MAX_BYTES,
  REKEY_MAX_FRAMES,
  REMOTE_PROTOCOL_VERSION,
  SecureChannel,
  confirmationMac,
  createEphemeralKeyPair,
  createEphemeralPqKeyPair,
  decodeStrictBase64,
  deriveHandshakeKeys,
  deriveHandshakeKeysV2,
  derivePairingProofChallengeV2,
  generatePairingCode,
  handshakeTranscript,
  handshakeTranscriptV2,
  macsEqual,
  mlKemDecapsulate,
  mlKemEncapsulate,
  normalizePairingCode,
  pairingCodeToPsk,
  pairingCodeToPskV2,
} from '../src/main/remote-crypto.js';

assert.equal(REMOTE_PROTOCOL_VERSION, 2);
assert.equal(PQ_SUITE_V2, 'X25519+ML-KEM-1024');
assert.equal(HANDSHAKE_FRAME_BYTES, 8192);
assert.equal(PAIRING_CODE_LENGTH, 12);
assert.equal(REKEY_MAX_BYTES, 512 * 1024 * 1024);
assert.equal(REKEY_MAX_FRAMES, 1 << 20);

const socketPair = () =>
  new Promise((resolve) => {
    const server = net.createServer((serverSocket) => {
      server.close();
      resolve({ serverSocket, clientSocket });
    });
    let clientSocket;
    server.listen(0, '127.0.0.1', () => {
      clientSocket = net.connect(server.address().port, '127.0.0.1');
    });
  });

/** Full client/server handshake over a real socket pair; returns both channels. */
const handshake = async ({
  clientPsk,
  serverPsk,
  version = REMOTE_PROTOCOL_VERSION,
  rekeyMaxFrames,
  rekeyMaxBytes,
}) => {
  const { serverSocket, clientSocket } = await socketPair();
  const client = new SecureChannel(clientSocket);
  const server = new SecureChannel(serverSocket);

  const result = await new Promise((resolve) => {
    let clientKeys = null;
    let serverKeys = null;
    let clientTranscript = null;
    let serverTranscript = null;
    let helloRaw = null;
    const clientEph = createEphemeralKeyPair();
    const serverEph = createEphemeralKeyPair();
    const clientPq = version === 2 ? createEphemeralPqKeyPair() : null;
    const done = { clientOk: false, serverOk: false };
    const finish = (failure) => resolve(failure ?? (done.clientOk && done.serverOk ? null : 'incomplete'));

    server.onMessage((message, raw) => {
      if (message.t === 'hello') {
        if (version === 2) {
          const enc = mlKemEncapsulate(Buffer.from(message.pqPub, 'base64'));
          const ackRaw = server.send({
            t: 'helloAck',
            v: 2,
            pub: serverEph.publicDer.toString('base64'),
            pqCt: enc.cipherText.toString('base64'),
            nonce: crypto.randomBytes(16).toString('base64'),
          });
          serverTranscript = handshakeTranscriptV2(raw, ackRaw);
          serverKeys = deriveHandshakeKeysV2({
            privateKey: serverEph.privateKey,
            peerPublicDer: Buffer.from(message.pub, 'base64'),
            mlKemSharedSecret: enc.sharedSecret,
            psk: serverPsk,
            transcript: serverTranscript,
            isClient: false,
          });
        } else {
          const ackRaw = server.send({
            t: 'helloAck',
            v: 1,
            pub: serverEph.publicDer.toString('base64'),
            nonce: crypto.randomBytes(16).toString('base64'),
          });
          serverTranscript = handshakeTranscript(raw, ackRaw);
          serverKeys = deriveHandshakeKeys({
            privateKey: serverEph.privateKey,
            peerPublicDer: Buffer.from(message.pub, 'base64'),
            psk: serverPsk,
            transcript: serverTranscript,
            isClient: false,
          });
        }
        return;
      }
      if (message.t === 'confirm') {
        const expected = confirmationMac(serverKeys.macKey, 'client', serverTranscript);
        if (!macsEqual(expected, Buffer.from(message.mac, 'base64'))) {
          finish('server-rejected-client');
          return;
        }
        server.send({
          t: 'confirm',
          mac: confirmationMac(serverKeys.macKey, 'server', serverTranscript).toString('base64'),
        });
        server.enableEncryption({
          ...serverKeys,
          version,
          isClient: false,
          ...(rekeyMaxFrames ? { rekeyMaxFrames } : {}),
          ...(rekeyMaxBytes ? { rekeyMaxBytes } : {}),
        });
        done.serverOk = true;
        if (done.clientOk) finish();
      }
    });

    client.onMessage((message, raw) => {
      if (message.t === 'helloAck') {
        if (version === 2) {
          const ss = mlKemDecapsulate(Buffer.from(message.pqCt, 'base64'), clientPq.secretKey);
          clientTranscript = handshakeTranscriptV2(helloRaw, raw);
          clientKeys = deriveHandshakeKeysV2({
            privateKey: clientEph.privateKey,
            peerPublicDer: Buffer.from(message.pub, 'base64'),
            mlKemSharedSecret: ss,
            psk: clientPsk,
            transcript: clientTranscript,
            isClient: true,
          });
        } else {
          clientTranscript = handshakeTranscript(helloRaw, raw);
          clientKeys = deriveHandshakeKeys({
            privateKey: clientEph.privateKey,
            peerPublicDer: Buffer.from(message.pub, 'base64'),
            psk: clientPsk,
            transcript: clientTranscript,
            isClient: true,
          });
        }
        client.send({
          t: 'confirm',
          mac: confirmationMac(clientKeys.macKey, 'client', clientTranscript).toString('base64'),
        });
        return;
      }
      if (message.t === 'confirm') {
        const expected = confirmationMac(clientKeys.macKey, 'server', clientTranscript);
        if (!macsEqual(expected, Buffer.from(message.mac, 'base64'))) {
          finish('client-rejected-server');
          return;
        }
        client.enableEncryption({
          ...clientKeys,
          version,
          isClient: true,
          ...(rekeyMaxFrames ? { rekeyMaxFrames } : {}),
          ...(rekeyMaxBytes ? { rekeyMaxBytes } : {}),
        });
        done.clientOk = true;
        if (done.serverOk) finish();
      }
    });

    clientSocket.on('connect', () => {});
    helloRaw = client.send({
      t: 'hello',
      v: version,
      mode: 'session',
      deviceId: 'test-device',
      pub: clientEph.publicDer.toString('base64'),
      ...(clientPq ? { pqPub: clientPq.publicKey.toString('base64') } : {}),
      nonce: crypto.randomBytes(16).toString('base64'),
    });
    setTimeout(() => finish('timeout'), 3000);
  });

  return { client, server, failure: result };
};

// 1. Matching PSKs (v2 PQ X25519+ML-KEM-1024): handshake completes, encrypted frames flow both ways.
{
  const psk = crypto.randomBytes(32);
  const { client, server, failure } = await handshake({ clientPsk: psk, serverPsk: psk, version: 2 });
  assert.equal(failure, null, `v2 handshake should succeed, got ${failure}`);
  assert.equal(client.protocolVersion, 2);
  assert.equal(client.pqSuite, PQ_SUITE_V2);
  assert.equal(server.protocolVersion, 2);
  assert.equal(server.pqSuite, PQ_SUITE_V2);

  const received = new Promise((resolve) => server.onMessage((message) => resolve(message)));
  client.send({ t: 'ping', payload: 'x'.repeat(10_000) });
  const message = await received;
  assert.equal(message.t, 'ping');
  assert.equal(message.payload.length, 10_000);

  const echoed = new Promise((resolve) => client.onMessage((message2) => resolve(message2)));
  server.send({ t: 'pong' });
  assert.equal((await echoed).t, 'pong');
  client.destroy();
  server.destroy();
  console.log('ok  v2 PQ X25519+ML-KEM-1024 encrypted round trip');
}

// 1b. Legacy v1 handshake still works cleanly.
{
  const psk = crypto.randomBytes(32);
  const { client, server, failure } = await handshake({ clientPsk: psk, serverPsk: psk, version: 1 });
  assert.equal(failure, null, `v1 handshake should succeed, got ${failure}`);
  assert.equal(client.protocolVersion, 1);
  assert.equal(client.pqSuite, null);
  const received = new Promise((resolve) => server.onMessage((message) => resolve(message)));
  client.send({ t: 'v1-ping' });
  assert.equal((await received).t, 'v1-ping');
  client.destroy();
  server.destroy();
  console.log('ok  v1 legacy encrypted round trip');
}

// 2. ML-KEM-1024 key/ciphertext sizes & length-prefixed v2 transcript disambiguation.
{
  const pq = createEphemeralPqKeyPair();
  assert.equal(pq.publicKey.length, 1568);
  assert.equal(pq.secretKey.length, 3168);
  const enc = mlKemEncapsulate(pq.publicKey);
  assert.equal(enc.cipherText.length, 1568);
  assert.equal(enc.sharedSecret.length, 32);
  const dec = mlKemDecapsulate(enc.cipherText, pq.secretKey);
  assert.equal(dec.length, 32);
  assert.ok(macsEqual(enc.sharedSecret, dec));

  // Length-prefixed transcript prevents boundary ambiguity that v1 SHA-256 had.
  const t1 = handshakeTranscriptV2(Buffer.from('ab'), Buffer.from('c'));
  const t2 = handshakeTranscriptV2(Buffer.from('a'), Buffer.from('bc'));
  assert.equal(macsEqual(t1, t2), false, 'v2 transcript must be length-prefixed');
  console.log('ok  ML-KEM-1024 sizes and length-prefixed v2 transcript');
}

// 3. Mismatched PSKs (wrong pairing code with scrypt v2): server rejects client.
{
  const { client, server, failure } = await handshake({
    clientPsk: pairingCodeToPskV2('ABCD-EFGH-JKMN'),
    serverPsk: pairingCodeToPskV2('ABCD-EFGH-JKMX'),
    version: 2,
  });
  assert.equal(failure, 'server-rejected-client');
  client.destroy();
  server.destroy();
  console.log('ok  wrong scrypt v2 pairing code rejected');
}

// 4. Tampered ciphertext & AAD mismatch (wrong direction) kill the channel.
{
  const psk = crypto.randomBytes(32);
  const { client, server, failure } = await handshake({ clientPsk: psk, serverPsk: psk, version: 2 });
  assert.equal(failure, null);
  const closed = new Promise((resolve) => server.onClose((error) => resolve(error)));
  const bogus = Buffer.alloc(4 + 8 + 32 + 16);
  bogus.writeUInt32BE(8 + 32 + 16, 0);
  client.socket.write(bogus);
  const error = await closed;
  assert.ok(error, 'server should destroy the channel on tampered frames');
  client.destroy();
  server.destroy();

  // Cross-direction AAD check: a channel configured with mismatched isClient
  // on both ends shares keys if swapped manually, yet v2 AAD direction byte
  // (0x01 vs 0x02) must still reject decryption!
  const { serverSocket, clientSocket } = await socketPair();
  const a = new SecureChannel(clientSocket);
  const b = new SecureChannel(serverSocket);
  const k = crypto.randomBytes(32);
  a.enableEncryption({ sendKey: k, recvKey: k, version: 2, isClient: true });
  // Intentionally misconfigured as isClient: true so recvDirection expects 0x02 while sender used 0x01.
  b.enableEncryption({ sendKey: k, recvKey: k, version: 2, isClient: true });
  const aadRejected = new Promise((resolve) => b.onClose((err) => resolve(err)));
  a.send({ t: 'aad-direction-test' });
  const aadError = await aadRejected;
  assert.match(aadError?.message ?? '', /authentication failed/i);
  a.destroy();
  b.destroy();
  console.log('ok  tampered frame and v2 AAD mismatch rejected');
}

// 5. Replay rejection: duplicate an encrypted frame at the TCP level.
{
  const psk = crypto.randomBytes(32);
  const { client, server, failure } = await handshake({ clientPsk: psk, serverPsk: psk, version: 2 });
  assert.equal(failure, null);
  let firstFrame = null;
  const origWrite = client.socket.write.bind(client.socket);
  client.socket.write = (buf) => {
    if (!firstFrame) firstFrame = Buffer.from(buf);
    return origWrite(buf);
  };
  const got = new Promise((resolve) => server.onMessage((message) => resolve(message)));
  client.send({ t: 'ping' });
  await got;
  const closed = new Promise((resolve) => server.onClose(() => resolve(true)));
  origWrite(firstFrame);
  assert.ok(await closed, 'replayed frame must kill the channel');
  client.destroy();
  server.destroy();
  console.log('ok  replayed frame rejected');
}

// 6. Deterministic HKDF key ratcheting across multiple epochs (frames AND bytes).
{
  const psk = crypto.randomBytes(32);
  const { client, server, failure } = await handshake({
    clientPsk: psk,
    serverPsk: psk,
    version: 2,
    rekeyMaxFrames: 3,
    rekeyMaxBytes: 512,
  });
  assert.equal(failure, null);
  const initialSendKey = Buffer.from(client.sendKey);
  const received = [];
  const allReceived = new Promise((resolve) => {
    server.onMessage((msg) => {
      received.push(msg);
      if (received.length === 10) resolve();
    });
  });
  for (let i = 0; i < 10; i += 1) {
    // Mix small frames (triggering frame-count ratchet) and larger frames (triggering byte-count ratchet).
    client.send({ t: 'seq', i, pad: i % 2 === 0 ? 'a'.repeat(300) : 'b' });
  }
  await allReceived;
  assert.equal(received.length, 10);
  for (let i = 0; i < 10; i += 1) assert.equal(received[i].i, i);
  assert.ok(client.sendEpoch >= 3, `expected >= 3 rekey epochs, got ${client.sendEpoch}`);
  assert.equal(server.recvEpoch, client.sendEpoch, 'server recvEpoch must stay in lockstep with client sendEpoch');
  assert.equal(client.sendCounter, 10n, 'sendCounter must keep incrementing monotonically without reset');
  assert.equal(server.recvCounter, 10n, 'recvCounter must keep incrementing monotonically without reset');
  assert.equal(macsEqual(initialSendKey, client.sendKey), false, 'sendKey must rotate after rekey');
  assert.equal(server.sendEpoch, 0, 'reverse direction epoch is independent');

  // Reverse direction also ratchets independently.
  const backReceived = [];
  const allBack = new Promise((resolve) => {
    client.onMessage((msg) => {
      backReceived.push(msg);
      if (backReceived.length === 7) resolve();
    });
  });
  for (let i = 0; i < 7; i += 1) server.send({ t: 'back', i });
  await allBack;
  assert.equal(server.sendEpoch, 2);
  assert.equal(client.recvEpoch, 2);
  client.destroy();
  server.destroy();
  console.log('ok  v2 deterministic HKDF key ratcheting across multiple epochs');
}

// 7. O(1) chunk queue handles 1-byte fragmentation, split length headers, and multi-frame coalescing.
{
  let emitData;
  const written = [];
  const transport = {
    socket: null,
    onData: (handler) => {
      emitData = handler;
    },
    onClose: () => {},
    write: (buf) => {
      written.push(Buffer.from(buf));
    },
    destroy: () => {},
    close: () => {},
  };
  const sender = new SecureChannel(transport);
  const k1 = crypto.randomBytes(32);
  const k2 = crypto.randomBytes(32);
  sender.enableEncryption({ sendKey: k1, recvKey: k2, version: 2, isClient: true });
  sender.send({ t: 'frag', idx: 0, text: 'hello' });
  sender.send({ t: 'frag', idx: 1, text: 'world'.repeat(50) });
  sender.send({ t: 'frag', idx: 2, text: 'done' });
  const wireStream = Buffer.concat(written);

  const got = [];
  let receiverEmitData;
  const recvTransport = {
    socket: null,
    onData: (handler) => {
      receiverEmitData = handler;
    },
    onClose: () => {},
    write: () => {},
    destroy: (err) => {
      throw err ?? new Error('unexpected destroy');
    },
    close: () => {},
  };
  const receiver = new SecureChannel(recvTransport);
  receiver.enableEncryption({ sendKey: k2, recvKey: k1, version: 2, isClient: false });
  receiver.onMessage((msg) => got.push(msg));

  // Feed the first 10 bytes one byte at a time (splits the 4-byte length prefix!),
  // then irregular slices, then the remainder all at once (coalescing frame 2 & 3).
  for (let i = 0; i < 10; i += 1) {
    receiverEmitData(wireStream.subarray(i, i + 1));
  }
  receiverEmitData(wireStream.subarray(10, 27));
  receiverEmitData(wireStream.subarray(27));

  assert.equal(got.length, 3);
  assert.deepEqual(
    got.map((m) => m.idx),
    [0, 1, 2]
  );
  assert.equal(got[1].text, 'world'.repeat(50));
  assert.equal(typeof emitData, 'function');
  console.log('ok  SecureChannel O(1) chunk queue handles fragmentation and coalescing');
}

// 8. A close that lands between handshake completion and the caller's next
// handler registration must be replayed at that handoff.
{
  let emitClose;
  const transport = {
    socket: null,
    onData: () => {},
    onClose: (handler) => {
      emitClose = handler;
    },
    write: () => {},
    destroy: () => {},
    close: () => {},
  };
  const channel = new SecureChannel(transport);
  const closeError = new Error('closed during handler handoff');
  emitClose(closeError);
  let replayedError;
  channel.onClose((error) => {
    replayedError = error;
  });
  assert.equal(channel.closed, true);
  assert.equal(replayedError, closeError);
  console.log('ok  channel close replays to late subscribers');
}

// 9. Pairing code utilities (12-char XXXX-XXXX-XXXX + scrypt v2 + v1 compat).
{
  const code = generatePairingCode();
  assert.match(code, /^[A-HJKMNP-TV-Z2-9]{4}-[A-HJKMNP-TV-Z2-9]{4}-[A-HJKMNP-TV-Z2-9]{4}$/);
  assert.equal(normalizePairingCode(` ${code.toLowerCase().replace(/-/g, ' ')} `), code.replace(/-/g, ''));
  assert.ok(macsEqual(pairingCodeToPsk(code), pairingCodeToPsk(code.toLowerCase())));
  assert.ok(!macsEqual(pairingCodeToPsk(code), pairingCodeToPsk(generatePairingCode())));
  const pskV2a = pairingCodeToPskV2(code);
  const pskV2b = pairingCodeToPskV2(code.toLowerCase().replace(/-/g, ' '));
  assert.equal(pskV2a.length, 32);
  assert.ok(macsEqual(pskV2a, pskV2b));
  assert.equal(macsEqual(pskV2a, pairingCodeToPsk(code)), false, 'v2 scrypt PSK must differ from v1 SHA-256 PSK');
  console.log('ok  pairing code generation, normalization, and scrypt v2 PSK');
}

// 10. C1: derivePairingProofChallengeV2 channel-binding & input validation.
{
  const t1 = crypto.randomBytes(32);
  const t2 = crypto.randomBytes(32);
  const cController1 = derivePairingProofChallengeV2('controller', t1, 'raw-challenge-1');
  const cHost1 = derivePairingProofChallengeV2('host', t1, 'raw-challenge-1');
  const cController2 = derivePairingProofChallengeV2('controller', t2, 'raw-challenge-1');
  assert.equal(cController1.length, 43);
  assert.equal(cHost1.length, 43);
  assert.match(cController1, /^[A-Za-z0-9_-]{43}$/);
  assert.notEqual(cController1, cHost1, 'role must domain-separate proof challenges');
  assert.notEqual(cController1, cController2, 'different transcripts must yield different proof challenges');
  assert.equal(
    cController1,
    derivePairingProofChallengeV2('controller', t1, 'raw-challenge-1'),
    'derivation must be deterministic'
  );
  assert.throws(() => derivePairingProofChallengeV2('mitm', t1, 'abc'), /role/i);
  assert.throws(() => derivePairingProofChallengeV2('controller', Buffer.alloc(16), 'abc'), /transcript/i);
  assert.throws(() => derivePairingProofChallengeV2('controller', 'not-a-buffer', 'abc'), /transcript/i);
  assert.throws(() => derivePairingProofChallengeV2('controller', t1, ''), /challenge/i);
  console.log('ok  derivePairingProofChallengeV2 binds role, transcript, and challenge');
}

// 11. M2: decodeStrictBase64 & deriveHandshakeKeysV2 strict 32-byte PSK validation.
{
  const raw32 = crypto.randomBytes(32);
  const b64 = raw32.toString('base64');
  assert.ok(macsEqual(decodeStrictBase64(b64, 32), raw32));
  assert.equal(decodeStrictBase64(`${b64}\n`, 32), null, 'reject whitespace');
  assert.equal(decodeStrictBase64(b64.replace(/=+$/, ''), 32), null, 'reject missing padding');
  assert.equal(decodeStrictBase64('not!valid!base64!', 32), null, 'reject invalid chars');
  assert.equal(decodeStrictBase64(crypto.randomBytes(16).toString('base64'), 32), null, 'reject wrong length');
  // Non-canonical trailing unused bits in padded base64 (1 byte = 0x00 is 'AA==', 'AB==' has non-zero unused bits).
  assert.equal(decodeStrictBase64('AB==', 1), null, 'reject non-canonical trailing pad bits');

  const ephA = createEphemeralKeyPair();
  const ephB = createEphemeralKeyPair();
  const ss = crypto.randomBytes(32);
  const tr = crypto.randomBytes(32);
  assert.throws(
    () =>
      deriveHandshakeKeysV2({
        privateKey: ephA.privateKey,
        peerPublicDer: ephB.publicDer,
        mlKemSharedSecret: ss,
        psk: Buffer.alloc(16),
        transcript: tr,
        isClient: true,
      }),
    /Invalid PSK length/i
  );
  assert.throws(
    () =>
      deriveHandshakeKeysV2({
        privateKey: ephA.privateKey,
        peerPublicDer: ephB.publicDer,
        mlKemSharedSecret: ss,
        psk: 'not-valid-base64!!!',
        transcript: tr,
        isClient: true,
      }),
    /Invalid PSK length/i
  );
  console.log('ok  strict base64 decoding and 32-byte PSK enforcement');
}

// 12. L2: symmetric keys are zeroed on HKDF ratchet and on channel destroy/close.
{
  const psk = crypto.randomBytes(32);
  const { client, server, failure } = await handshake({
    clientPsk: psk,
    serverPsk: psk,
    version: 2,
    rekeyMaxFrames: 2,
  });
  assert.equal(failure, null);
  const oldClientSendKeyRef = client.sendKey;
  const oldServerRecvKeyRef = server.recvKey;
  assert.ok(oldClientSendKeyRef.some((b) => b !== 0));
  const got2 = new Promise((resolve) => {
    let count = 0;
    server.onMessage(() => {
      count += 1;
      if (count === 2) resolve();
    });
  });
  client.send({ t: 'k', n: 1 });
  client.send({ t: 'k', n: 2 });
  await got2;
  assert.equal(oldClientSendKeyRef.every((b) => b === 0), true, 'old sendKey must be zeroed on ratchet');
  assert.equal(oldServerRecvKeyRef.every((b) => b === 0), true, 'old recvKey must be zeroed on ratchet');
  const activeClientSendKeyRef = client.sendKey;
  const activeClientRecvKeyRef = client.recvKey;
  client.destroy();
  server.destroy();
  assert.equal(activeClientSendKeyRef.every((b) => b === 0), true, 'active sendKey must be zeroed on destroy');
  assert.equal(activeClientRecvKeyRef.every((b) => b === 0), true, 'active recvKey must be zeroed on destroy');
  assert.equal(client.sendKey, null);
  assert.equal(client.recvKey, null);
  console.log('ok  symmetric keys zeroed on HKDF ratchet and channel close');
}

// 13. L3: #chunkIndex cursor + compaction across >150 tiny fragmented chunks.
{
  const written = [];
  const sendTransport = {
    socket: null,
    onData: () => {},
    onClose: () => {},
    write: (buf) => written.push(Buffer.from(buf)),
    destroy: () => {},
    close: () => {},
  };
  const sender = new SecureChannel(sendTransport);
  const k1 = crypto.randomBytes(32);
  const k2 = crypto.randomBytes(32);
  sender.enableEncryption({ sendKey: k1, recvKey: k2, version: 2, isClient: true });
  for (let i = 0; i < 8; i += 1) {
    sender.send({ t: 'compact', i, data: 'x'.repeat(25) });
  }
  const stream = Buffer.concat(written);
  let feed;
  const recvTransport = {
    socket: null,
    onData: (h) => { feed = h; },
    onClose: () => {},
    write: () => {},
    destroy: (err) => { throw err ?? new Error('unexpected destroy'); },
    close: () => {},
  };
  const receiver = new SecureChannel(recvTransport);
  receiver.enableEncryption({ sendKey: k2, recvKey: k1, version: 2, isClient: false });
  const received = [];
  receiver.onMessage((msg) => received.push(msg));
  // Feed 1 byte at a time for >200 chunks to trigger multiple #chunkIndex compactions.
  for (let i = 0; i < stream.length; i += 1) {
    feed(stream.subarray(i, i + 1));
  }
  assert.equal(received.length, 8);
  assert.deepEqual(received.map((m) => m.i), [0, 1, 2, 3, 4, 5, 6, 7]);
  console.log('ok  SecureChannel cursor compaction handles >200 1-byte chunks');
}

console.log('All remote-crypto tests passed.');
process.exit(0);
