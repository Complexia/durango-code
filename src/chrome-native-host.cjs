#!/usr/bin/env node
// Durango Code Chrome Native Messaging host shim.
// Zero-dependency CommonJS process spawned by Chrome via Native Messaging
// (`com.complexia.orion.chrome_bridge`). Speaks Chrome's 4-byte little-endian
// length-prefixed JSON protocol on stdin/stdout and relays newline-delimited
// JSON (NDJSON) frames over Durango Code's local Unix socket / Windows named
// pipe.
'use strict';

const net = require('node:net');

const MAX_NATIVE_MESSAGE_BYTES = 32 * 1024 * 1024;

/**
 * Encodes a JS value as a Chrome Native Messaging frame:
 * 4-byte unsigned little-endian length prefix followed by UTF-8 JSON bytes.
 */
function encodeNativeMessage(message) {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  if (payload.length > MAX_NATIVE_MESSAGE_BYTES) {
    throw new Error(`Native message exceeds ${MAX_NATIVE_MESSAGE_BYTES} bytes.`);
  }
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(payload.length, 0);
  return Buffer.concat([header, payload]);
}

/**
 * Stateful decoder for Chrome's 4-byte LE length-prefixed JSON framing.
 * Calls `onMessage(parsed)` for each complete message and `onError(err)` on
 * malformed input.
 */
function createNativeMessageDecoder(onMessage, onError) {
  let buffer = Buffer.alloc(0);

  return function push(chunk) {
    if (!chunk || chunk.length === 0) return;
    buffer = buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([buffer, chunk]);

    while (buffer.length >= 4) {
      const length = buffer.readUInt32LE(0);
      if (length > MAX_NATIVE_MESSAGE_BYTES) {
        buffer = Buffer.alloc(0);
        onError?.(new Error(`Native message length ${length} exceeds limit.`));
        return;
      }
      if (buffer.length < 4 + length) return;
      const body = buffer.subarray(4, 4 + length).toString('utf8');
      buffer = buffer.subarray(4 + length);
      try {
        const parsed = JSON.parse(body);
        onMessage(parsed);
      } catch (error) {
        onError?.(error);
      }
    }
  };
}

function parseSocketArg(argv) {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--socket' && i + 1 < argv.length) return argv[i + 1];
    if (arg.startsWith('--socket=')) return arg.slice('--socket='.length);
  }
  return process.env.DURANGO_CHROME_BRIDGE_SOCKET || '';
}

function startNativeHost({
  argv = process.argv.slice(2),
  stdin = process.stdin,
  stdout = process.stdout,
  stderr = process.stderr,
  exit = (code) => process.exit(code),
} = {}) {
  const socketPath = parseSocketArg(argv);
  if (!socketPath) {
    stderr.write('durango chrome-native-host: missing --socket path\n');
    exit(1);
    return null;
  }

  let closed = false;
  let socketReady = false;
  const pendingToApp = [];

  const shutdown = (code = 0) => {
    if (closed) return;
    closed = true;
    try {
      socket.destroy();
    } catch {}
    exit(code);
  };

  const socket = net.createConnection(socketPath);

  const flushPending = () => {
    while (socketReady && pendingToApp.length > 0 && !socket.destroyed) {
      const line = pendingToApp.shift();
      socket.write(line);
    }
  };

  socket.on('connect', () => {
    socketReady = true;
    flushPending();
  });

  let socketBuffer = '';
  socket.on('data', (chunk) => {
    socketBuffer += chunk.toString('utf8');
    let newlineIndex = socketBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = socketBuffer.slice(0, newlineIndex).trim();
      socketBuffer = socketBuffer.slice(newlineIndex + 1);
      if (line) {
        try {
          const parsed = JSON.parse(line);
          const frame = encodeNativeMessage(parsed);
          stdout.write(frame);
        } catch (error) {
          stderr.write(`durango chrome-native-host: bad app frame: ${error?.message || error}\n`);
        }
      }
      newlineIndex = socketBuffer.indexOf('\n');
    }
  });

  socket.on('error', () => {
    // Durango Code is not running or closed the socket; exit cleanly so
    // Chrome's extension sees onDisconnect and retries with backoff.
    shutdown(0);
  });

  socket.on('close', () => {
    shutdown(0);
  });

  const decodeStdin = createNativeMessageDecoder(
    (message) => {
      const line = `${JSON.stringify(message)}\n`;
      if (socketReady && !socket.destroyed) {
        socket.write(line);
      } else if (pendingToApp.length < 256) {
        pendingToApp.push(line);
      }
    },
    (error) => {
      stderr.write(`durango chrome-native-host: bad stdin frame: ${error?.message || error}\n`);
      shutdown(1);
    }
  );

  stdin.on('data', decodeStdin);
  stdin.on('end', () => shutdown(0));
  stdin.on('error', () => shutdown(0));
  stdout.on('error', () => shutdown(0));

  return { socket, shutdown };
}

if (require.main === module) {
  startNativeHost();
}

module.exports = {
  MAX_NATIVE_MESSAGE_BYTES,
  encodeNativeMessage,
  createNativeMessageDecoder,
  parseSocketArg,
  startNativeHost,
};
