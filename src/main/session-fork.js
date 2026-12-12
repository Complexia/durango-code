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

// Grok sessions live at ~/.grok/sessions/<urlencoded-cwd>/<sessionId>/ as a
// directory of jsonl/json files; `session/load` accepts a copied directory
// under a fresh uuid (verified live on grok 0.2.93).
export const forkGrokSessionDir = async (sessionId) => {
  const sessionsRoot = path.join(app.getPath('home'), '.grok', 'sessions');
  for (const encodedCwd of await fs.readdir(sessionsRoot)) {
    const sourceDir = path.join(sessionsRoot, encodedCwd, sessionId);
    const isSessionDir = await fs
      .stat(sourceDir)
      .then((stat) => stat.isDirectory())
      .catch(() => false);
    if (!isSessionDir) continue;

    const newId = crypto.randomUUID();
    await fs.cp(sourceDir, path.join(sessionsRoot, encodedCwd, newId), { recursive: true });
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
