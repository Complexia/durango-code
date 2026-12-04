import crypto from 'node:crypto';
import { ml_kem1024 } from '@noble/post-quantum/ml-kem.js';
import { wrapTcpSocket } from './remote-transport.js';

// Wire protocol for Orion remote control (desktop ↔ desktop & web ↔ desktop).
//
// Security model
// - Protocol v2 (default): hybrid post-quantum key agreement using ephemeral
//   X25519 + ML-KEM-1024 (FIPS 203), mixed with the pre-shared key (scrypt-
//   hardened 12-char pairing code or 256-bit per-device secret) via HKDF-SHA256
//   bound to a length-prefixed transcript hash.
//   - Pairing (v2): the host sends its confirmation MAC first (and burns one
//     of the 5 allowed attempts before sending it), so a MITM without the code
//     never learns a client MAC (closing the offline pairing-code oracle). Both
//     sides also exchange fresh Durango account proofs bound to each other's
//     challenges.
//   - Sessions: ephemeral X25519 + ML-KEM-1024 keys give hybrid forward
//     secrecy; the transcript MAC authenticates both ends.
//   - Transport (v2): AES-256-GCM with independent keys per direction, strictly
//     incrementing counter nonces, 14-byte AAD binding (version, direction,
//     counter, plaintext length), and deterministic zero-RTT HKDF key
//     ratcheting every REKEY_MAX_FRAMES frames or REKEY_MAX_BYTES bytes.
// - Protocol v1 (legacy fallback for unpinned peers only): X25519 + SHA-256
//   pairing PSK + AES-256-GCM without AAD or rekeying. Once a peer pairs or
//   connects on v2, minProtocolVersion = 2 is pinned and v1 downgrades are
//   refused.
//
// The bytes below travel over a transport (remote-transport.js): a direct TCP
// socket, or a relay WebSocket. Which one is in use changes nothing here — an
// untrusted relay sees exactly what a passive network attacker on the LAN path
// sees, and gets exactly as far.

export const REMOTE_PROTOCOL_VERSION = 2;
export const PQ_SUITE_V2 = 'X25519+ML-KEM-1024';
export const HANDSHAKE_FRAME_BYTES = 8192;
export const MAX_FRAME_BYTES = 8 * 1024 * 1024;
export const REKEY_MAX_BYTES = 512 * 1024 * 1024;
export const REKEY_MAX_FRAMES = 1 << 20;

const HKDF_INFO_V1 = 'orion-remote-control-v1';
const HKDF_INFO_V2 = 'orion-remote-control-v2';
const HKDF_INFO_V2_REKEY = 'orion-remote-control-v2-rekey';
const GCM_TAG_BYTES = 16;
const COUNTER_BYTES = 8;
export const ML_KEM_1024_PUBLIC_KEY_BYTES = 1568;
export const ML_KEM_1024_SECRET_KEY_BYTES = 3168;
export const ML_KEM_1024_CIPHERTEXT_BYTES = 1568;
const ML_KEM_SHARED_SECRET_BYTES = 32;

const DIR_CLIENT_TO_SERVER = 0x01;
const DIR_SERVER_TO_CLIENT = 0x02;

export const createEphemeralKeyPair = () => {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  return {
    privateKey,
    publicDer: publicKey.export({ type: 'spki', format: 'der' }),
  };
};

export const createEphemeralPqKeyPair = () => {
  const { publicKey, secretKey } = ml_kem1024.keygen();
  return {
    publicKey: Buffer.from(publicKey),
    secretKey: Buffer.from(secretKey),
  };
};

export const mlKemEncapsulate = (publicKey) => {
  const pubBytes = Buffer.isBuffer(publicKey) ? publicKey : Buffer.from(publicKey);
  if (pubBytes.length !== ML_KEM_1024_PUBLIC_KEY_BYTES) {
    throw new Error('Invalid ML-KEM-1024 public key length.');
  }
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(
    new Uint8Array(pubBytes.buffer, pubBytes.byteOffset, pubBytes.byteLength)
  );
  return {
    cipherText: Buffer.from(cipherText),
    sharedSecret: Buffer.from(sharedSecret),
  };
};

export const mlKemDecapsulate = (cipherText, secretKey) => {
  const ctBytes = Buffer.isBuffer(cipherText) ? cipherText : Buffer.from(cipherText);
  const skBytes = Buffer.isBuffer(secretKey) ? secretKey : Buffer.from(secretKey);
  if (ctBytes.length !== ML_KEM_1024_CIPHERTEXT_BYTES) {
    throw new Error('Invalid ML-KEM-1024 ciphertext length.');
  }
  if (skBytes.length !== ML_KEM_1024_SECRET_KEY_BYTES) {
    throw new Error('Invalid ML-KEM-1024 secret key length.');
  }
  const sharedSecret = ml_kem1024.decapsulate(
    new Uint8Array(ctBytes.buffer, ctBytes.byteOffset, ctBytes.byteLength),
    new Uint8Array(skBytes.buffer, skBytes.byteOffset, skBytes.byteLength)
  );
  return Buffer.from(sharedSecret);
};

const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Decode canonical standard base64 strictly (rejecting whitespace, invalid
 * characters, bad padding, or non-zero trailing pad bits). Returns null when
 * invalid or when `expectedBytes` does not match.
 */
export const decodeStrictBase64 = (value, expectedBytes = null) => {
  if (typeof value !== 'string' || value.length === 0 || value.length % 4 !== 0) return null;
  if (!STRICT_BASE64_RE.test(value)) return null;
  const buf = Buffer.from(value, 'base64');
  if (buf.toString('base64') !== value) return null;
  if (expectedBytes !== null && buf.length !== expectedBytes) return null;
  return buf;
};

/**
 * Derive a channel-bound v2 pairing proof challenge that binds a role
 * ('controller' | 'host') and peer challenge to the 32-byte v2 handshake
 * transcript hash. Returns a 43-character base64url string.
 */
export const derivePairingProofChallengeV2 = (role, transcript, challenge) => {
  if (role !== 'controller' && role !== 'host') {
    throw new Error('Invalid pairing proof role.');
  }
  if (!Buffer.isBuffer(transcript) || transcript.length !== 32) {
    throw new Error('Invalid handshake transcript.');
  }
  if (typeof challenge !== 'string' || challenge.length === 0) {
    throw new Error('Invalid pairing challenge.');
  }
  return crypto
    .createHash('sha256')
    .update(
      Buffer.concat([
        Buffer.from(`orion-pairing-proof-v2:${role}:`, 'utf8'),
        transcript,
        Buffer.from(challenge, 'utf8'),
      ])
    )
    .digest('base64url');
};

export const handshakeTranscript = (helloRaw, helloAckRaw) =>
  crypto.createHash('sha256').update(helloRaw).update(helloAckRaw).digest();

export const handshakeTranscriptV2 = (helloRaw, helloAckRaw) => {
  const helloBuf = Buffer.isBuffer(helloRaw) ? helloRaw : Buffer.from(helloRaw);
  const ackBuf = Buffer.isBuffer(helloAckRaw) ? helloAckRaw : Buffer.from(helloAckRaw);
  const helloLen = Buffer.alloc(4);
  helloLen.writeUInt32BE(helloBuf.length, 0);
  const ackLen = Buffer.alloc(4);
  ackLen.writeUInt32BE(ackBuf.length, 0);
  return crypto
    .createHash('sha256')
    .update(helloLen)
    .update(helloBuf)
    .update(ackLen)
    .update(ackBuf)
    .digest();
};

/**
 * Legacy v1 key derivation (X25519 + PSK). Kept for unpinned v1 peer interop.
 */
export const deriveHandshakeKeys = ({ privateKey, peerPublicDer, psk, transcript, isClient }) => {
  const peerKey = crypto.createPublicKey({
    key: peerPublicDer,
    format: 'der',
    type: 'spki',
  });
  if (peerKey.asymmetricKeyType !== 'x25519') {
    throw new Error('Unexpected key type in handshake.');
  }
  const shared = crypto.diffieHellman({ privateKey, publicKey: peerKey });
  const ikm = Buffer.concat([shared, psk]);
  const okm = Buffer.from(crypto.hkdfSync('sha256', ikm, transcript, HKDF_INFO_V1, 96));
  shared.fill(0);
  ikm.fill(0);
  const keyClientToServer = okm.subarray(0, 32);
  const keyServerToClient = okm.subarray(32, 64);
  const macKey = okm.subarray(64, 96);
  return {
    sendKey: isClient ? keyClientToServer : keyServerToClient,
    recvKey: isClient ? keyServerToClient : keyClientToServer,
    macKey,
  };
};

/**
 * Hybrid post-quantum v2 key derivation (X25519 + ML-KEM-1024 + PSK).
 * IKM is 96 bytes: x25519Shared (32B) || mlKemSharedSecret (32B) || psk (32B).
 */
export const deriveHandshakeKeysV2 = ({
  privateKey,
  peerPublicDer,
  mlKemSharedSecret,
  psk,
  transcript,
  isClient,
}) => {
  const peerKey = crypto.createPublicKey({
    key: peerPublicDer,
    format: 'der',
    type: 'spki',
  });
  if (peerKey.asymmetricKeyType !== 'x25519') {
    throw new Error('Unexpected key type in handshake.');
  }
  const pqShared = Buffer.isBuffer(mlKemSharedSecret) ? mlKemSharedSecret : Buffer.from(mlKemSharedSecret);
  if (pqShared.length !== ML_KEM_SHARED_SECRET_BYTES) {
    throw new Error('Invalid ML-KEM shared secret length.');
  }
  let pskBuf;
  if (typeof psk === 'string') {
    pskBuf = decodeStrictBase64(psk, 32);
  } else if (Buffer.isBuffer(psk)) {
    pskBuf = psk;
  } else if (psk instanceof Uint8Array) {
    pskBuf = Buffer.from(psk.buffer, psk.byteOffset, psk.byteLength);
  } else {
    pskBuf = null;
  }
  if (!pskBuf || pskBuf.length !== 32) {
    throw new Error('Invalid PSK length.');
  }
  const x25519Shared = crypto.diffieHellman({ privateKey, publicKey: peerKey });
  const ikm = Buffer.concat([x25519Shared, pqShared, pskBuf]);
  const okm = Buffer.from(crypto.hkdfSync('sha256', ikm, transcript, HKDF_INFO_V2, 96));
  x25519Shared.fill(0);
  ikm.fill(0);
  const keyClientToServer = okm.subarray(0, 32);
  const keyServerToClient = okm.subarray(32, 64);
  const macKey = okm.subarray(64, 96);
  return {
    keyClientToServer,
    keyServerToClient,
    sendKey: isClient ? keyClientToServer : keyServerToClient,
    recvKey: isClient ? keyServerToClient : keyClientToServer,
    macKey,
  };
};

export const confirmationMac = (macKey, label, transcript) =>
  crypto.createHmac('sha256', macKey).update(label).update(transcript).digest();

export const macsEqual = (a, b) => {
  if (!Buffer.isBuffer(a) || !Buffer.isBuffer(b) || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
};

const nonceForCounter = (counter) => {
  const nonce = Buffer.alloc(12);
  nonce.writeBigUInt64BE(counter, 4);
  return nonce;
};

const aadForFrameV2 = (direction, counter, plaintextLength) => {
  const aad = Buffer.alloc(14);
  aad.writeUInt8(2, 0);
  aad.writeUInt8(direction, 1);
  aad.writeBigUInt64BE(counter, 2);
  aad.writeUInt32BE(plaintextLength, 10);
  return aad;
};

const ratchetKeyV2 = (key, nextEpoch, direction) => {
  const salt = Buffer.alloc(5);
  salt.writeUInt32BE(nextEpoch, 0);
  salt.writeUInt8(direction, 4);
  return Buffer.from(crypto.hkdfSync('sha256', key, salt, HKDF_INFO_V2_REKEY, 32));
};

/**
 * Length-prefixed JSON frames over a transport. Starts in plaintext (the two
 * handshake messages carry only ephemeral public keys and nonces); after
 * `enableEncryption` every frame is AES-256-GCM sealed with the direction's
 * key and a counter nonce, and the receive counter is enforced strictly.
 *
 * Handlers receive (message, rawPayload) — the raw bytes feed the handshake
 * transcript hash.
 *
 * Accepts either a transport from remote-transport.js or a bare net.Socket,
 * which is wrapped on the spot — every call site that used to pass a socket
 * keeps working, and `.socket` still exposes it.
 */
export class SecureChannel {
  #chunks = [];
  #chunkIndex = 0;
  #bufferedBytes = 0;
  #headOffset = 0;

  constructor(transport, { maxFrame = MAX_FRAME_BYTES } = {}) {
    this.transport = typeof transport?.onData === 'function' ? transport : wrapTcpSocket(transport);
    // Direct-TCP callers reach through to the raw socket (tests, diagnostics);
    // null on transports that have no socket of their own.
    this.socket = this.transport.socket ?? null;
    this.maxFrame = maxFrame;
    this.sendKey = null;
    this.recvKey = null;
    this.sendCounter = 0n;
    this.recvCounter = 0n;
    this.protocolVersion = null;
    this.pqSuite = null;
    this.isClient = true;
    this.rekeyMaxBytes = REKEY_MAX_BYTES;
    this.rekeyMaxFrames = REKEY_MAX_FRAMES;
    this.sendEpoch = 0;
    this.sendEpochBytes = 0;
    this.sendEpochFrames = 0;
    this.recvEpoch = 0;
    this.recvEpochBytes = 0;
    this.recvEpochFrames = 0;
    this.closed = false;
    this.closeError = null;
    this.messageHandler = null;
    this.closeHandler = null;

    this.transport.onData((chunk) => this.#onData(chunk));
    this.transport.onClose((error) => this.#onClose(error));
  }

  onMessage(handler) {
    this.messageHandler = handler;
  }

  onClose(handler) {
    this.closeHandler = handler;
    if (this.closed) handler(this.closeError);
  }

  get encrypted() {
    return this.sendKey !== null;
  }

  enableEncryption({
    sendKey,
    recvKey,
    version = 1,
    isClient = true,
    rekeyMaxBytes = REKEY_MAX_BYTES,
    rekeyMaxFrames = REKEY_MAX_FRAMES,
  }) {
    this.sendKey?.fill(0);
    this.recvKey?.fill(0);
    this.sendKey = Buffer.from(sendKey);
    this.recvKey = Buffer.from(recvKey);
    this.sendCounter = 0n;
    this.recvCounter = 0n;
    this.protocolVersion = version === 2 ? 2 : 1;
    this.pqSuite = this.protocolVersion === 2 ? PQ_SUITE_V2 : null;
    this.isClient = Boolean(isClient);
    this.rekeyMaxBytes = Number.isFinite(rekeyMaxBytes) && rekeyMaxBytes > 0 ? rekeyMaxBytes : REKEY_MAX_BYTES;
    this.rekeyMaxFrames = Number.isFinite(rekeyMaxFrames) && rekeyMaxFrames > 0 ? rekeyMaxFrames : REKEY_MAX_FRAMES;
    this.sendEpoch = 0;
    this.sendEpochBytes = 0;
    this.sendEpochFrames = 0;
    this.recvEpoch = 0;
    this.recvEpochBytes = 0;
    this.recvEpochFrames = 0;
  }

  /**
   * Raise (or lower) the frame budget. Callers keep this small until the peer
   * is authenticated, so an anonymous connection cannot make the process
   * buffer megabytes on demand.
   */
  setMaxFrame(bytes) {
    this.maxFrame = bytes;
  }

  /** Send a frame; returns the raw payload bytes (for the transcript hash). */
  send(message) {
    if (this.closed) return null;
    const json = Buffer.from(JSON.stringify(message), 'utf8');
    let payload = json;
    let shouldRatchetSend = false;
    const sendDirection = this.isClient ? DIR_CLIENT_TO_SERVER : DIR_SERVER_TO_CLIENT;
    if (this.sendKey) {
      const counter = this.sendCounter;
      this.sendCounter += 1n;
      const cipher = crypto.createCipheriv('aes-256-gcm', this.sendKey, nonceForCounter(counter));
      if (this.protocolVersion === 2) {
        cipher.setAAD(aadForFrameV2(sendDirection, counter, json.length));
      }
      const encrypted = Buffer.concat([cipher.update(json), cipher.final()]);
      const counterBuf = Buffer.alloc(COUNTER_BYTES);
      counterBuf.writeBigUInt64BE(counter);
      payload = Buffer.concat([counterBuf, encrypted, cipher.getAuthTag()]);
      if (this.protocolVersion === 2) {
        this.sendEpochFrames += 1;
        this.sendEpochBytes += json.length;
        if (this.sendEpochFrames >= this.rekeyMaxFrames || this.sendEpochBytes >= this.rekeyMaxBytes) {
          shouldRatchetSend = true;
        }
      }
    }
    if (payload.length > this.maxFrame) {
      this.destroy(new Error('Frame too large to send.'));
      return null;
    }
    const header = Buffer.alloc(4);
    header.writeUInt32BE(payload.length);
    this.transport.write(Buffer.concat([header, payload]));
    if (shouldRatchetSend && !this.closed && this.sendKey) {
      this.sendEpoch += 1;
      const previousSendKey = this.sendKey;
      this.sendKey = ratchetKeyV2(previousSendKey, this.sendEpoch, sendDirection);
      previousSendKey.fill(0);
      this.sendEpochBytes = 0;
      this.sendEpochFrames = 0;
    }
    return payload;
  }

  destroy(error) {
    if (this.closed) return;
    this.transport.destroy(error);
    this.#onClose(error);
  }

  close() {
    if (this.closed) return;
    this.transport.close();
  }

  #onClose(error) {
    if (this.closed) return;
    this.closed = true;
    this.closeError = error ?? null;
    if (this.sendKey) {
      this.sendKey.fill(0);
      this.sendKey = null;
    }
    if (this.recvKey) {
      this.recvKey.fill(0);
      this.recvKey = null;
    }
    this.#chunks.length = 0;
    this.#chunkIndex = 0;
    this.#bufferedBytes = 0;
    this.#headOffset = 0;
    this.closeHandler?.(this.closeError);
  }

  #advanceChunk() {
    this.#chunks[this.#chunkIndex] = undefined;
    this.#chunkIndex += 1;
    this.#headOffset = 0;
    if (this.#chunkIndex === this.#chunks.length) {
      this.#chunks.length = 0;
      this.#chunkIndex = 0;
    } else if (this.#chunkIndex > 64 && this.#chunkIndex * 2 >= this.#chunks.length) {
      this.#chunks = this.#chunks.slice(this.#chunkIndex);
      this.#chunkIndex = 0;
    }
  }

  #peekUInt32BE() {
    const first = this.#chunks[this.#chunkIndex];
    if (first.length - this.#headOffset >= 4) {
      return first.readUInt32BE(this.#headOffset);
    }
    const scratch = Buffer.allocUnsafe(4);
    let copied = 0;
    let chunkIndex = this.#chunkIndex;
    let offset = this.#headOffset;
    while (copied < 4) {
      const current = this.#chunks[chunkIndex];
      const take = Math.min(4 - copied, current.length - offset);
      current.copy(scratch, copied, offset, offset + take);
      copied += take;
      chunkIndex += 1;
      offset = 0;
    }
    return scratch.readUInt32BE(0);
  }

  #consumeBytes(count) {
    let remaining = count;
    while (remaining > 0) {
      const first = this.#chunks[this.#chunkIndex];
      const available = first.length - this.#headOffset;
      if (remaining < available) {
        this.#headOffset += remaining;
        this.#bufferedBytes -= remaining;
        return;
      }
      remaining -= available;
      this.#bufferedBytes -= available;
      this.#advanceChunk();
    }
  }

  #readBytes(count) {
    const first = this.#chunks[this.#chunkIndex];
    const available = first.length - this.#headOffset;
    if (count <= available) {
      const out = first.subarray(this.#headOffset, this.#headOffset + count);
      this.#bufferedBytes -= count;
      if (count === available) {
        this.#advanceChunk();
      } else {
        this.#headOffset += count;
      }
      return out;
    }
    const out = Buffer.allocUnsafe(count);
    let written = 0;
    while (written < count) {
      const current = this.#chunks[this.#chunkIndex];
      const avail = current.length - this.#headOffset;
      const take = Math.min(count - written, avail);
      current.copy(out, written, this.#headOffset, this.#headOffset + take);
      written += take;
      this.#bufferedBytes -= take;
      if (take === avail) {
        this.#advanceChunk();
      } else {
        this.#headOffset += take;
      }
    }
    return out;
  }

  #onData(chunk) {
    if (this.closed) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (buf.length === 0) return;
    this.#chunks.push(buf);
    this.#bufferedBytes += buf.length;
    while (!this.closed && this.#bufferedBytes >= 4) {
      const length = this.#peekUInt32BE();
      if (length === 0 || length > this.maxFrame) {
        this.destroy(new Error('Invalid frame length.'));
        return;
      }
      if (this.#bufferedBytes < 4 + length) return;
      this.#consumeBytes(4);
      const payload = this.#readBytes(length);
      this.#onFrame(payload);
    }
  }

  #onFrame(payload) {
    let json = payload;
    if (this.recvKey) {
      if (payload.length < COUNTER_BYTES + GCM_TAG_BYTES) {
        this.destroy(new Error('Frame too short.'));
        return;
      }
      const counter = payload.readBigUInt64BE(0);
      if (counter !== this.recvCounter) {
        // Replayed, dropped, or reordered frame — unrecoverable by design.
        this.destroy(new Error('Frame counter mismatch.'));
        return;
      }
      this.recvCounter += 1n;
      const ciphertext = payload.subarray(COUNTER_BYTES, payload.length - GCM_TAG_BYTES);
      const tag = payload.subarray(payload.length - GCM_TAG_BYTES);
      const recvDirection = this.isClient ? DIR_SERVER_TO_CLIENT : DIR_CLIENT_TO_SERVER;
      try {
        const decipher = crypto.createDecipheriv('aes-256-gcm', this.recvKey, nonceForCounter(counter));
        if (this.protocolVersion === 2) {
          decipher.setAAD(aadForFrameV2(recvDirection, counter, ciphertext.length));
        }
        decipher.setAuthTag(tag);
        json = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
      } catch {
        this.destroy(new Error('Frame authentication failed.'));
        return;
      }
      if (this.protocolVersion === 2) {
        this.recvEpochFrames += 1;
        this.recvEpochBytes += json.length;
        if (this.recvEpochFrames >= this.rekeyMaxFrames || this.recvEpochBytes >= this.rekeyMaxBytes) {
          this.recvEpoch += 1;
          const previousRecvKey = this.recvKey;
          this.recvKey = ratchetKeyV2(previousRecvKey, this.recvEpoch, recvDirection);
          previousRecvKey.fill(0);
          this.recvEpochBytes = 0;
          this.recvEpochFrames = 0;
        }
      }
    }
    let message;
    try {
      message = JSON.parse(json.toString('utf8'));
    } catch {
      this.destroy(new Error('Malformed frame.'));
      return;
    }
    if (!message || typeof message !== 'object') {
      this.destroy(new Error('Malformed frame.'));
      return;
    }
    try {
      this.messageHandler?.(message, payload);
    } catch (error) {
      this.destroy(error instanceof Error ? error : new Error(String(error)));
    }
  }
}

// Pairing codes avoid ambiguous characters (0/O, 1/I/L): 12 symbols over a
// 30-character alphabet (~59 bits), shown as three groups of four (XXXX-XXXX-XXXX)
// so they are easy to read out and type. The code is one factor of two: both
// sides also exchange fresh Durango account proofs, and the host caps attempts
// (PAIRING_MAX_ATTEMPTS) and expires the code after 10 minutes.
const PAIRING_ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789';
export const PAIRING_CODE_LENGTH = 12;
export const PAIRING_CODE_MIN_LENGTH = 8;

export const generatePairingCode = () => {
  let code = '';
  for (let index = 0; index < PAIRING_CODE_LENGTH; index += 1) {
    if (index > 0 && index % 4 === 0) code += '-';
    code += PAIRING_ALPHABET[crypto.randomInt(PAIRING_ALPHABET.length)];
  }
  return code;
};

export const normalizePairingCode = (value) =>
  String(value ?? '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '');

export const pairingCodeToPsk = (code) =>
  crypto.createHash('sha256').update(`orion-pairing:${normalizePairingCode(code)}`).digest();

export const pairingCodeToPskV2 = (code) =>
  Buffer.from(
    crypto.scryptSync(normalizePairingCode(code), 'orion-pairing-v2:', 32, {
      N: 32768,
      r: 8,
      p: 1,
      maxmem: 64 * 1024 * 1024,
    })
  );
