// Zero-dependency RFC 6455 loopback-only WebSocket server for the Durango
// Chrome Extension bridge. Eliminates Chrome Native Messaging's 1 MiB cap and
// the extra native-host + Unix socket hop for bulk trees, captures, and images.
// Pure Node (no Electron imports) so unit tests run directly under Node.
import crypto from 'node:crypto';
import http from 'node:http';

const WS_MAGIC_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD_BYTES = 32 * 1024 * 1024;
const PRE_AUTH_MAX_PAYLOAD_BYTES = 4096;
const MAX_PENDING_CLIENTS = 8;
const AUTH_TIMEOUT_MS = 5_000;

const OP_CONT = 0x0;
const OP_TEXT = 0x1;
const OP_BINARY = 0x2;
const OP_CLOSE = 0x8;
const OP_PING = 0x9;
const OP_PONG = 0xa;

const constantTimeEqual = (a, b) => {
  const bufA = Buffer.from(String(a ?? ''), 'utf8');
  const bufB = Buffer.from(String(b ?? ''), 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
};

const normalizeAllowedExtensionIds = (expectedExtensionId, expectedExtensionIds) => {
  const list = [];
  if (typeof expectedExtensionId === 'string' && expectedExtensionId.trim()) {
    list.push(expectedExtensionId.trim().toLowerCase());
  }
  if (Array.isArray(expectedExtensionIds) || expectedExtensionIds instanceof Set) {
    for (const id of expectedExtensionIds) {
      if (typeof id === 'string' && id.trim()) {
        list.push(id.trim().toLowerCase());
      }
    }
  }
  const unique = [...new Set(list)];
  return unique.length > 0 ? new Set(unique) : null;
};

const isAllowedOrigin = (originHeader, allowedExtensionIds) => {
  const raw = String(originHeader ?? '').trim();
  if (!raw) return true; // Missing Origin allowed only when ws_auth token validates.
  const lower = raw.toLowerCase();
  // Never allow web pages (prevents cross-site WebSocket hijacking from any site).
  if (lower.startsWith('http://') || lower.startsWith('https://')) return false;
  if (!lower.startsWith('chrome-extension://')) return false;
  if (!allowedExtensionIds || allowedExtensionIds.size === 0) return true;
  for (const id of allowedExtensionIds) {
    const expectedPrefix = `chrome-extension://${id}`;
    if (lower === expectedPrefix || lower === `${expectedPrefix}/`) return true;
  }
  return false;
};

const encodeFrame = (opcode, payload = Buffer.alloc(0)) => {
  const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = body.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len <= 0xffff) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return len === 0 ? header : Buffer.concat([header, body]);
};

const encodeCloseFrame = (code = 1000, reason = '') => {
  const reasonBuf = reason ? Buffer.from(String(reason), 'utf8').subarray(0, 123) : Buffer.alloc(0);
  const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
  payload.writeUInt16BE(code, 0);
  if (reasonBuf.length > 0) reasonBuf.copy(payload, 2);
  return encodeFrame(OP_CLOSE, payload);
};

const writeHttpError = (socket, statusLine) => {
  try {
    if (!socket.destroyed) {
      socket.end(`HTTP/1.1 ${statusLine}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    }
  } catch {}
  try {
    socket.destroy();
  } catch {}
};

export const createChromeWsServer = ({
  authToken,
  expectedExtensionId = null,
  expectedExtensionIds = null,
  onAuthenticated = null,
  onMessage = null,
  onClose = null,
  maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES,
  maxPendingClients = MAX_PENDING_CLIENTS,
  preAuthMaxPayloadBytes = PRE_AUTH_MAX_PAYLOAD_BYTES,
} = {}) => {
  let expectedToken = String(authToken ?? '').trim();
  const allowedExtensionIds = normalizeAllowedExtensionIds(expectedExtensionId, expectedExtensionIds);
  const maxBytes = Math.max(1024, Number(maxPayloadBytes) || DEFAULT_MAX_PAYLOAD_BYTES);
  const pendingLimit = Math.max(1, Number(maxPendingClients) || MAX_PENDING_CLIENTS);
  const preAuthMaxBytes = Math.min(maxBytes, Math.max(256, Number(preAuthMaxPayloadBytes) || PRE_AUTH_MAX_PAYLOAD_BYTES));

  let httpServer = null;
  let boundPort = null;
  let activeClient = null;
  const pendingClients = new Set();

  const closeClientSocket = (client, code = 1000, reason = '') => {
    if (!client || client.closed) return;
    client.closed = true;
    clearTimeout(client.authTimer);
    pendingClients.delete(client);
    const wasActive = activeClient === client;
    if (wasActive) activeClient = null;
    try {
      if (!client.socket.destroyed && client.socket.writable) {
        client.socket.write(encodeCloseFrame(code, reason));
        client.socket.end();
      }
    } catch {}
    try {
      client.socket.destroy();
    } catch {}
    if (wasActive) {
      onClose?.({ profileId: client.profileId, extensionId: client.extensionId, code, reason });
    }
  };

  const sendRawToClient = (client, payloadText) => {
    if (!client || client.closed || client.socket.destroyed || !client.socket.writable) return false;
    const buf = Buffer.from(payloadText, 'utf8');
    if (buf.length > maxBytes) {
      throw new Error(`WebSocket message exceeds max payload size (${maxBytes} bytes).`);
    }
    try {
      client.socket.write(encodeFrame(OP_TEXT, buf));
      return true;
    } catch {
      closeClientSocket(client, 1006, 'Write error');
      return false;
    }
  };

  const handleTextMessage = (client, text) => {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      if (!client.authenticated) closeClientSocket(client, 4001, 'Invalid auth payload');
      return;
    }
    if (!parsed || typeof parsed !== 'object') {
      if (!client.authenticated) closeClientSocket(client, 4001, 'Invalid auth payload');
      return;
    }

    if (!client.authenticated) {
      if (parsed.event !== 'ws_auth' || !constantTimeEqual(parsed.token, expectedToken)) {
        closeClientSocket(client, 4001, 'Unauthorized');
        return;
      }
      const incomingExtId = typeof parsed.extensionId === 'string' ? parsed.extensionId.trim().toLowerCase() : '';
      if (allowedExtensionIds && !allowedExtensionIds.has(incomingExtId)) {
        closeClientSocket(client, 4001, 'Unexpected extension ID');
        return;
      }
      const profileId =
        typeof parsed.profileId === 'string' && parsed.profileId.trim() ? parsed.profileId.trim() : null;

      clearTimeout(client.authTimer);
      client.profileId = profileId;
      client.extensionId = incomingExtId || null;

      if (typeof onAuthenticated === 'function') {
        const verdict = onAuthenticated({
          profileId: client.profileId,
          extensionId: client.extensionId,
          socket: client.socket,
        });
        if (verdict === false) {
          closeClientSocket(client, 4001, 'Rejected by bridge');
          return;
        }
      }

      // Replace any previous active WS connection without firing a disconnect
      // event for the newly promoted client.
      if (activeClient && activeClient !== client) {
        const stale = activeClient;
        activeClient = null;
        closeClientSocket(stale, 1000, 'Replaced by newer connection');
      }

      client.authenticated = true;
      pendingClients.delete(client);
      activeClient = client;
      sendRawToClient(client, JSON.stringify({ event: 'ws_auth_ack', ok: true }));
      return;
    }

    onMessage?.(parsed, client);
  };

  const attachClient = (socket, head) => {
    socket.setNoDelay?.(true);

    const client = {
      socket,
      authenticated: false,
      closed: false,
      profileId: null,
      extensionId: null,
      chunks: [],
      bufferedBytes: 0,
      fragments: [],
      fragmentBytes: 0,
      fragmentOpcode: null,
      authTimer: null,
    };
    pendingClients.add(client);

    client.authTimer = setTimeout(() => {
      if (!client.authenticated && !client.closed) {
        closeClientSocket(client, 4001, 'Authentication timeout');
      }
    }, AUTH_TIMEOUT_MS);
    client.authTimer.unref?.();

    const peekByte = (index) => {
      let pos = index;
      for (let i = 0; i < client.chunks.length; i += 1) {
        const c = client.chunks[i];
        if (pos < c.length) return c[pos];
        pos -= c.length;
      }
      return 0;
    };

    const peekBytes = (offset, length) => {
      const out = Buffer.allocUnsafe(length);
      let remaining = length;
      let skip = offset;
      let writePos = 0;
      for (let i = 0; i < client.chunks.length && remaining > 0; i += 1) {
        const c = client.chunks[i];
        if (skip >= c.length) {
          skip -= c.length;
          continue;
        }
        const take = Math.min(remaining, c.length - skip);
        c.copy(out, writePos, skip, skip + take);
        writePos += take;
        remaining -= take;
        skip = 0;
      }
      return out;
    };

    const consumeFrameBuffer = (totalLen) => {
      const flat =
        client.chunks.length === 1
          ? client.chunks[0]
          : Buffer.concat(client.chunks, client.bufferedBytes);
      const frame = flat.subarray(0, totalLen);
      const rest = flat.subarray(totalLen);
      client.chunks = rest.length > 0 ? [rest] : [];
      client.bufferedBytes = rest.length;
      return frame;
    };

    const drainFrames = () => {
      while (!client.closed && client.bufferedBytes >= 2) {
        const frameMaxBytes = client.authenticated ? maxBytes : preAuthMaxBytes;
        const b0 = peekByte(0);
        const b1 = peekByte(1);
        const fin = (b0 & 0x80) !== 0;
        const rsv = b0 & 0x70;
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let payloadLen = b1 & 0x7f;
        let offset = 2;

        if (rsv !== 0) {
          closeClientSocket(client, 1002, 'Unsupported RSV bits');
          return;
        }
        // RFC 6455 section 5.1: all frames from client to server MUST be masked.
        if (!masked) {
          closeClientSocket(client, 1002, 'Client frames must be masked');
          return;
        }

        if (payloadLen === 126) {
          if (client.bufferedBytes < offset + 2) return;
          payloadLen = peekBytes(offset, 2).readUInt16BE(0);
          offset += 2;
        } else if (payloadLen === 127) {
          if (client.bufferedBytes < offset + 8) return;
          const bigLen = peekBytes(offset, 8).readBigUInt64BE(0);
          offset += 8;
          if (bigLen > BigInt(frameMaxBytes)) {
            closeClientSocket(client, 1009, 'Payload too large');
            return;
          }
          payloadLen = Number(bigLen);
        }

        if (payloadLen > frameMaxBytes) {
          closeClientSocket(client, 1009, 'Payload too large');
          return;
        }

        const isControl = opcode >= 0x8;
        if (isControl && (!fin || payloadLen > 125)) {
          closeClientSocket(client, 1002, 'Invalid control frame');
          return;
        }

        const totalLen = offset + 4 + payloadLen;
        if (client.bufferedBytes < totalLen) {
          if (!client.authenticated && client.bufferedBytes > preAuthMaxBytes + 64) {
            closeClientSocket(client, 1009, 'Payload too large');
          }
          return;
        }

        const frame = consumeFrameBuffer(totalLen);
        const maskKey = frame.subarray(offset, offset + 4);
        const maskedPayload = frame.subarray(offset + 4, totalLen);
        const payload = Buffer.allocUnsafe(payloadLen);
        for (let i = 0; i < payloadLen; i += 1) {
          payload[i] = maskedPayload[i] ^ maskKey[i & 3];
        }

        if (opcode === OP_PING) {
          try {
            if (!socket.destroyed && socket.writable) {
              socket.write(encodeFrame(OP_PONG, payload));
            }
          } catch {}
          continue;
        }
        if (opcode === OP_PONG) {
          continue;
        }
        if (opcode === OP_CLOSE) {
          const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
          closeClientSocket(client, code, '');
          return;
        }

        if (opcode === OP_BINARY) {
          closeClientSocket(client, 1003, 'Binary frames not supported');
          return;
        }

        if (opcode === OP_TEXT) {
          if (client.fragmentOpcode !== null) {
            closeClientSocket(client, 1002, 'Unexpected text frame during fragmentation');
            return;
          }
          if (fin) {
            handleTextMessage(client, payload.toString('utf8'));
          } else {
            client.fragmentOpcode = OP_TEXT;
            client.fragments = [payload];
            client.fragmentBytes = payload.length;
          }
          continue;
        }

        if (opcode === OP_CONT) {
          if (client.fragmentOpcode === null) {
            closeClientSocket(client, 1002, 'Unexpected continuation frame');
            return;
          }
          client.fragmentBytes += payload.length;
          if (client.fragmentBytes > frameMaxBytes) {
            closeClientSocket(client, 1009, 'Fragmented message too large');
            return;
          }
          client.fragments.push(payload);
          if (fin) {
            const full = Buffer.concat(client.fragments, client.fragmentBytes);
            client.fragments = [];
            client.fragmentBytes = 0;
            client.fragmentOpcode = null;
            handleTextMessage(client, full.toString('utf8'));
          }
          continue;
        }

        closeClientSocket(client, 1002, `Unsupported opcode ${opcode}`);
        return;
      }
    };

    const onData = (chunk) => {
      if (client.closed || !chunk || chunk.length === 0) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      client.chunks.push(buf);
      client.bufferedBytes += buf.length;
      drainFrames();
    };

    const onEnd = () => {
      if (client.closed) return;
      client.closed = true;
      clearTimeout(client.authTimer);
      pendingClients.delete(client);
      const wasActive = activeClient === client;
      if (wasActive) activeClient = null;
      if (wasActive) {
        onClose?.({ profileId: client.profileId, extensionId: client.extensionId, code: 1006, reason: '' });
      }
    };

    socket.on('data', onData);
    socket.on('close', onEnd);
    socket.on('error', onEnd);

    if (head && head.length > 0) {
      onData(head);
    }
  };

  const handleUpgrade = (req, socket, head) => {
    const upgrade = String(req.headers.upgrade || '').toLowerCase();
    const wsKey = String(req.headers['sec-websocket-key'] || '').trim();
    if (upgrade !== 'websocket' || !wsKey) {
      writeHttpError(socket, '400 Bad Request');
      return;
    }
    if (!isAllowedOrigin(req.headers.origin, allowedExtensionIds)) {
      writeHttpError(socket, '403 Forbidden');
      return;
    }
    if (pendingClients.size >= pendingLimit) {
      writeHttpError(socket, '503 Service Unavailable');
      return;
    }

    const accept = crypto.createHash('sha1').update(`${wsKey}${WS_MAGIC_GUID}`).digest('base64');
    try {
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
    } catch {
      try {
        socket.destroy();
      } catch {}
      return;
    }
    attachClient(socket, head);
  };

  const start = async () => {
    if (httpServer) return { port: boundPort };
    const nextServer = http.createServer((_req, res) => {
      res.writeHead(404, { Connection: 'close' });
      res.end();
    });
    nextServer.on('upgrade', handleUpgrade);
    await new Promise((resolve, reject) => {
      const onError = (error) => reject(error);
      nextServer.once('error', onError);
      nextServer.listen(0, '127.0.0.1', () => {
        nextServer.off('error', onError);
        nextServer.on('error', (error) => console.error('Chrome WS server error:', error));
        const addr = nextServer.address();
        boundPort = typeof addr === 'object' && addr ? addr.port : null;
        resolve();
      });
    });
    httpServer = nextServer;
    return { port: boundPort };
  };

  const setAuthToken = (nextToken) => {
    expectedToken = String(nextToken ?? '').trim();
  };

  const dropClient = (code = 1000, reason = 'Disconnected') => {
    for (const client of [...pendingClients]) {
      closeClientSocket(client, code, reason);
    }
    if (activeClient) {
      closeClientSocket(activeClient, code, reason);
    }
  };

  const close = async () => {
    for (const client of [...pendingClients]) {
      closeClientSocket(client, 1001, 'Server shutting down');
    }
    if (activeClient) {
      const active = activeClient;
      activeClient = null;
      closeClientSocket(active, 1001, 'Server shutting down');
    }
    boundPort = null;
    if (httpServer) {
      const s = httpServer;
      httpServer = null;
      await new Promise((resolve) => s.close(() => resolve()));
    }
  };

  const send = (msg) => {
    if (!activeClient || !activeClient.authenticated || activeClient.closed || activeClient.socket.destroyed) {
      return false;
    }
    const text = typeof msg === 'string' ? msg : JSON.stringify(msg);
    return sendRawToClient(activeClient, text);
  };

  const isConnected = () =>
    Boolean(activeClient && activeClient.authenticated && !activeClient.closed && !activeClient.socket.destroyed);

  return {
    start,
    close,
    dropClient,
    setAuthToken,
    send,
    isConnected,
    get port() {
      return boundPort;
    },
  };
};
