import http from 'node:http';
import path from 'node:path';
import fs from 'node:fs/promises';
import { randomBytes } from 'node:crypto';
import { privateDir, save, load, serialize } from './storage.js';
import { MiB } from './policy.js';

// Serve only local command-line clients. Browser origins, proxy traffic and
// redirects have no role here. Each enablement rotates its private capability.
export async function serveFleet(directory, handle, preferences) {
  const token = randomBytes(32).toString('hex');
  const file = path.join(await privateDir(directory), 'desktop.json');
  const persist = serialize();
  let closed = false;
  const server = http.createServer(async (req, res) => {
    const reply = (value, status = 200) => {
      res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
      res.end(JSON.stringify(value));
    };
    if (closed || req.method !== 'POST' || req.url !== '/fleet' || req.headers.origin ||
        req.headers.authorization !== 'Bearer ' + token || req.headers['content-type'] !== 'application/json') {
      return reply({ ok: false, error: 'Unauthorized Fleet request.' }, 403);
    }
    try {
      const chunks = [];
      let bytes = 0;
      for await (const chunk of req) {
        bytes += chunk.length;
        if (bytes > MiB) return reply({ ok: false, error: 'Fleet request too large.' }, 413);
        chunks.push(chunk);
      }
      const input = JSON.parse(Buffer.concat(chunks).toString());
      if (closed) throw new Error('Fleet is off.');
      reply(await handle(input));
    } catch (error) {
      reply({ ok: false, error: String(error.message).slice(0, 1000),
        ...(error.code === 'fleet_tree_changed' ? { code: error.code } : {}) });
    }
  });
  server.requestTimeout = 15_000;
  server.maxConnections = 64;
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  server.unref();
  const port = server.address().port;
  const update = () => persist(async () => {
    if (!closed) await save(file, { token, port, pid: process.pid, autoChecks: preferences().autoChecks });
  });
  try { await update(); } catch (error) { server.close(); throw error; }
  return {
    update,
    close() {
      closed = true;
      server.close();
      server.closeAllConnections();
      return persist(async () => {
        const current = await load(file).catch(() => null);
        if (current?.token === token) await fs.rm(file, { force: true });
      });
    },
  };
}
