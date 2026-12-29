import { app } from 'electron';
import path from 'node:path';
import fs from 'node:fs/promises';
import crypto from 'node:crypto';

// Codex, Claude and ACP providers can branch natively. Only providers
// without a native branch operation need to copy their on-disk records.
export const forkCursorChatDir = async (sessionId) => {
  // Chats live at ~/.cursor/chats/<workspace-hash>/<chatId>/; resume resolves
  // the chat by directory name.
  const chatsRoot = path.join(app.getPath('home'), '.cursor', 'chats');
  for (const workspaceHash of await fs.readdir(chatsRoot)) {
    const sourceDir = path.join(chatsRoot, workspaceHash, sessionId);
    const isChatDir = await fs
      .stat(sourceDir)
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    if (!isChatDir) continue;

    const newId = crypto.randomUUID();
    await fs.cp(sourceDir, path.join(chatsRoot, workspaceHash, newId), { recursive: true });
    return newId;
  }
  return null;
};

let sqliteModule;
const loadSqlite = async () => {
  if (sqliteModule === undefined) {
    try {
      sqliteModule = await import('node:sqlite');
    } catch {
      sqliteModule = null;
    }
  }
  return sqliteModule;
};

const rewriteJsonSessionId = async (filePath, newId) => {
  let raw;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch {
    return;
  }
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && typeof parsed.sessionId === 'string') {
      parsed.sessionId = newId;
      await fs.writeFile(filePath, JSON.stringify(parsed));
    }
  } catch {}
};

const SAFE_GROK_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const isDirectChildUnder = (rootDir, childName) => {
  if (!SAFE_GROK_SESSION_ID.test(childName)) return false;
  const resolvedRoot = path.resolve(rootDir);
  const resolvedChild = path.resolve(resolvedRoot, childName);
  return path.dirname(resolvedChild) === resolvedRoot;
};

const rewriteGrokAgentHostSqliteSessionId = async (sqlitePath, newId) => {
  const exists = await fs
    .stat(sqlitePath)
    .then((stat) => stat.isFile())
    .catch(() => false);
  if (!exists) return true;
  const sqlite = await loadSqlite();
  if (!sqlite?.DatabaseSync) return false;
  let db = null;
  let updated = false;
  try {
    db = new sqlite.DatabaseSync(sqlitePath);
    try {
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    } catch {}
    const row = db
      .prepare('SELECT value FROM ItemTable WHERE key = ?')
      .get('agentHost:sessionManifest');
    if (!row?.value) {
      updated = true;
    } else {
      const wasString = typeof row.value === 'string';
      const parsed = JSON.parse(wasString ? row.value : Buffer.from(row.value).toString('utf8'));
      if (parsed && typeof parsed === 'object') {
        parsed.sessionId = newId;
        const serialized = JSON.stringify(parsed);
        db.prepare('UPDATE ItemTable SET value = ? WHERE key = ?').run(
          wasString ? serialized : Buffer.from(serialized, 'utf8'),
          'agentHost:sessionManifest'
        );
        updated = true;
      }
    }
  } catch {
    updated = false;
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return updated;
};

// Grok 2.0 unified sessions live at `$GROK_HOME/agent-host/sessions/<sessionId>/`
// (meta.json + session.sqlite); legacy sessions live at
// `$GROK_HOME/sessions/<urlencoded-cwd>/<sessionId>/`. Copy whichever exists
// under a fresh UUID and rewrite its embedded sessionId metadata so the branch
// never mutates the parent session.
export const forkGrokSessionDir = async (
  sessionId,
  { env = process.env, home = app.getPath('home') } = {}
) => {
  if (typeof sessionId !== 'string' || !SAFE_GROK_SESSION_ID.test(sessionId)) return null;
  const grokHome = path.resolve(env.GROK_HOME || path.join(home, '.grok'));

  const agentHostRoot = path.join(grokHome, 'agent-host', 'sessions');
  if (isDirectChildUnder(agentHostRoot, sessionId)) {
    const agentHostSource = path.join(agentHostRoot, sessionId);
    const isAgentHostDir = await fs
      .lstat(agentHostSource)
      .then((stat) => stat.isDirectory() && !stat.isSymbolicLink())
      .catch(() => false);
    if (isAgentHostDir) {
      const newId = crypto.randomUUID();
      const targetDir = path.join(agentHostRoot, newId);
      await fs.cp(agentHostSource, targetDir, {
        recursive: true,
        filter: (src) => !src.endsWith('.lock') && !src.endsWith('-shm'),
      });
      const [, , sqliteOk] = await Promise.all([
        rewriteJsonSessionId(path.join(targetDir, 'meta.json'), newId),
        rewriteJsonSessionId(path.join(targetDir, 'usage.json'), newId),
        rewriteGrokAgentHostSqliteSessionId(path.join(targetDir, 'session.sqlite'), newId),
      ]);
      if (!sqliteOk) {
        await fs.rm(targetDir, { recursive: true, force: true }).catch(() => {});
        return null;
      }
      return newId;
    }
  }

  const sessionsRoot = path.join(grokHome, 'sessions');
  let encodedCwds = [];
  try {
    encodedCwds = await fs.readdir(sessionsRoot);
  } catch {
    return null;
  }
  for (const encodedCwd of encodedCwds) {
    const projectRoot = path.join(sessionsRoot, encodedCwd);
    if (!isDirectChildUnder(projectRoot, sessionId)) continue;
    const sourceDir = path.join(projectRoot, sessionId);
    const isSessionDir = await fs
      .lstat(sourceDir)
      .then((stat) => stat.isDirectory() && !stat.isSymbolicLink())
      .catch(() => false);
    if (!isSessionDir) continue;

    const newId = crypto.randomUUID();
    await fs.cp(sourceDir, path.join(projectRoot, newId), { recursive: true });
    return newId;
  }
  return null;
};

// Kimi sessions live at ~/.kimi-code/sessions/<wd-hash>/<sessionId>/ and are
// located through ~/.kimi-code/session_index.jsonl (append-only; last entry
// for an id wins). `session/load` accepts a copied directory registered under
// a fresh id (verified live on kimi-code 0.26.0).
export const kimiHomeDir = () =>
  process.env.KIMI_CODE_HOME || path.join(app.getPath('home'), '.kimi-code');

export const findKimiSessionIndexEntry = async (sessionId) => {
  const indexPath = path.join(kimiHomeDir(), 'session_index.jsonl');
  let content;
  try {
    content = await fs.readFile(indexPath, 'utf8');
  } catch {
    return null;
  }
  let entry = null;
  for (const line of content.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed?.sessionId === sessionId) entry = parsed;
    } catch {}
  }
  return entry;
};

export const forkKimiSessionDir = async (sessionId) => {
  const entry = await findKimiSessionIndexEntry(sessionId);
  if (!entry?.sessionDir) return null;
  const isSessionDir = await fs
    .stat(entry.sessionDir)
    .then((stat) => stat.isDirectory())
    .catch(() => false);
  if (!isSessionDir) return null;

  const newId = `session_${crypto.randomUUID()}`;
  const newDir = path.join(path.dirname(entry.sessionDir), newId);
  await fs.cp(entry.sessionDir, newDir, { recursive: true });
  // state.json embeds absolute per-agent homedirs under the old session dir;
  // repoint them at the copy so nothing in the fork references the parent.
  const statePath = path.join(newDir, 'state.json');
  try {
    const state = await fs.readFile(statePath, 'utf8');
    await fs.writeFile(statePath, state.split(sessionId).join(newId));
  } catch {}
  await fs.appendFile(
    path.join(kimiHomeDir(), 'session_index.jsonl'),
    `${JSON.stringify({ ...entry, sessionId: newId, sessionDir: newDir })}\n`
  );
  return newId;
};

// Muse sessions live at $XDG_DATA_HOME/muse/sessions/<yyyy>/<mm>/<dd>/<id>/
// with the event log in session.jsonl; `muse exec --session-id` resolves the
// id across the dated directories. Every log record embeds the session id in
// its stream field, so the copy's log is rewritten to the new id (verified
// live on muse 0.1.0: the copy resumes with full history, parent untouched).
export const forkMuseSessionDir = async (sessionId) => {
  const sessionsRoot = path.join(
    process.env.XDG_DATA_HOME || path.join(app.getPath('home'), '.local', 'share'),
    'muse',
    'sessions'
  );
  const entries = await fs.readdir(sessionsRoot, { recursive: true });
  const relativePath = entries.find(
    (entry) => entry === sessionId || entry.endsWith(`${path.sep}${sessionId}`)
  );
  if (!relativePath) return null;
  const sourceDir = path.join(sessionsRoot, relativePath);
  if (!(await fs.stat(sourceDir).then((stat) => stat.isDirectory()).catch(() => false))) {
    return null;
  }

  const newId = crypto.randomUUID();
  const newDir = path.join(path.dirname(sourceDir), newId);
  await fs.cp(sourceDir, newDir, { recursive: true });
  const logPath = path.join(newDir, 'session.jsonl');
  const log = await fs.readFile(logPath, 'utf8');
  await fs.writeFile(logPath, log.split(sessionId).join(newId));
  return newId;
};

export const forkSessionOnDisk = async (providerId, sessionId) => {
  try {
    if (providerId === 'cursor') return await forkCursorChatDir(sessionId);
    if (providerId === 'grok') return await forkGrokSessionDir(sessionId);
    if (providerId === 'kimi') return await forkKimiSessionDir(sessionId);
    if (providerId === 'muse') return await forkMuseSessionDir(sessionId);
  } catch (error) {
    console.error(`Failed to fork ${providerId} session ${sessionId}`, error);
  }
  return null;
};
