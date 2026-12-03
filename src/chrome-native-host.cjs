#!/usr/bin/env node
// Durango Code Chrome Native Messaging host shim.
// Zero-dependency CommonJS process spawned by Chrome via Native Messaging
// (`com.complexia.orion.chrome_bridge`). Speaks Chrome's 4-byte little-endian
// length-prefixed JSON protocol on stdin/stdout and relays newline-delimited
// JSON (NDJSON) frames over Durango Code's local Unix socket / Windows named
// pipe.
'use strict';

const fs = require('node:fs');
const net = require('node:net');
const { StringDecoder } = require('node:string_decoder');

// Chrome allows up to 64 MiB from extension -> native host (we cap at 32 MiB),
// and strictly 1 MiB from native host -> extension.
const MAX_NATIVE_MESSAGE_BYTES = 32 * 1024 * 1024;
const MAX_HOST_TO_EXTENSION_BYTES = 1024 * 1024;
const MAX_NDJSON_LINE_CHARS = 2 * 1024 * 1024;

/**
 * Encodes a JS value as a Chrome Native Messaging frame:
 * 4-byte unsigned little-endian length prefix followed by UTF-8 JSON bytes.
 */
function encodeNativeMessage(message, { maxBytes = MAX_NATIVE_MESSAGE_BYTES } = {}) {
  const payload = Buffer.from(JSON.stringify(message), 'utf8');
  if (payload.length > maxBytes) {
    throw new Error(`Native message exceeds ${maxBytes} bytes (got ${payload.length}).`);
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

function parseFlagArg(argv, flagName) {
  const prefix = `${flagName}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === flagName && i + 1 < argv.length) return argv[i + 1];
    if (arg.startsWith(prefix)) return arg.slice(prefix.length);
  }
  return '';
}

function parseSocketArg(argv) {
  return parseFlagArg(argv, '--socket') || process.env.DURANGO_CHROME_BRIDGE_SOCKET || '';
}

function parseTokenFileArg(argv) {
  return parseFlagArg(argv, '--token-file') || process.env.DURANGO_CHROME_BRIDGE_TOKEN_FILE || '';
}

function loadAuthToken(argv, stderr) {
  const tokenFile = parseTokenFileArg(argv);
  if (tokenFile) {
    try {
      const value = fs.readFileSync(tokenFile, 'utf8').trim();
      if (!value) {
        stderr?.write(`durango chrome-native-host: empty auth token file: ${tokenFile}\n`);
        return { ok: false, token: '' };
      }
      return { ok: true, token: value };
    } catch (error) {
      stderr?.write(`durango chrome-native-host: could not read auth token file: ${error?.message || error}\n`);
      return { ok: false, token: '' };
    }
  }
  const envToken = (process.env.DURANGO_CHROME_BRIDGE_TOKEN || '').trim();
  return { ok: true, token: envToken };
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

  const auth = loadAuthToken(argv, stderr);
  if (!auth.ok) {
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
    if (auth.token && !socket.destroyed) {
      socket.write(`${JSON.stringify({ event: 'auth', token: auth.token })}\n`);
    }
    socketReady = true;
    flushPending();
  });

  const socketDecoder = new StringDecoder('utf8');
  let socketBuffer = '';

  const processSocketLines = () => {
    let newlineIndex = socketBuffer.indexOf('\n');
    while (newlineIndex !== -1) {
      const line = socketBuffer.slice(0, newlineIndex).trim();
      socketBuffer = socketBuffer.slice(newlineIndex + 1);
      if (line) {
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch (error) {
          stderr.write(`durango chrome-native-host: bad app JSON: ${error?.message || error}\n`);
          newlineIndex = socketBuffer.indexOf('\n');
          continue;
        }
        let frame;
        try {
          frame = encodeNativeMessage(parsed, { maxBytes: MAX_HOST_TO_EXTENSION_BYTES });
        } catch (error) {
          stderr.write(`durango chrome-native-host: outbound frame too large: ${error?.message || error}\n`);
          if (parsed && parsed.id !== undefined && !socket.destroyed) {
            socket.write(
              `${JSON.stringify({
                id: parsed.id,
                ok: false,
                error: `Message exceeds Chrome's ${MAX_HOST_TO_EXTENSION_BYTES}-byte native messaging limit.`,
              })}\n`
            );
          }
          newlineIndex = socketBuffer.indexOf('\n');
          continue;
        }
        stdout.write(frame);
      }
      newlineIndex = socketBuffer.indexOf('\n');
    }
    if (socketBuffer.length > MAX_NDJSON_LINE_CHARS) {
      stderr.write(`durango chrome-native-host: app NDJSON line exceeded ${MAX_NDJSON_LINE_CHARS} chars\n`);
      shutdown(1);
    }
  };

  socket.on('data', (chunk) => {
    socketBuffer += socketDecoder.write(chunk);
    processSocketLines();
  });

  socket.on('end', () => {
    const tail = socketDecoder.end();
    if (tail) {
      socketBuffer += tail;
      processSocketLines();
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
  MAX_HOST_TO_EXTENSION_BYTES,
  MAX_NDJSON_LINE_CHARS,
  encodeNativeMessage,
  createNativeMessageDecoder,
  parseSocketArg,
  parseTokenFileArg,
  startNativeHost,
};
