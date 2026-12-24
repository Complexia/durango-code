import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

const conversationId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

// Desktop keeps hosted conversations in a separate catalog. Only offer chats
// whose account and project are explicitly paired with a local Codex root.
// Neither database contains the hosted transcript.
const readRows = async (file, query) => {
  await fs.access(file);
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 25');
    return db.prepare(query).all();
  } finally {
    db.close();
  }
};

export const listChatGptSessions = async (codexHome) => {
  try {
    const roots = await readRows(path.join(codexHome, 'state_5.sqlite'), `
      SELECT r.path, p.metadata FROM projects p JOIN project_roots r ON p.id = r.project_id
      WHERE r.position = 0 AND p.metadata LIKE '%codex.chatGptBacking%'
    `);
    const folders = new Map();
    for (const root of roots) {
      try {
        const pairing = JSON.parse(root.metadata)['codex.chatGptBacking'];
        const backing = typeof pairing === 'string' ? JSON.parse(pairing) : pairing;
        if (!backing?.accountId || !backing.userId || !backing.projectId || !path.isAbsolute(root.path)) continue;
        folders.set(`chatgpt:${backing.accountId}:${backing.userId}/${backing.projectId}`, root.path);
      } catch { /* Ignore incomplete project pairings. */ }
    }
    if (!folders.size) return [];
    const rows = await readRows(path.join(codexHome, 'sqlite', 'codex.db'), `
      SELECT host_id, project_id, thread_id, display_title, source_created_at, source_updated_at
      FROM local_thread_catalog WHERE source_kind = 'chatgpt' AND project_id IS NOT NULL AND missing_candidate = 0
    `);
    const sessions = [];
    for (const row of rows) {
      const cwd = folders.get(`${row.host_id}/${row.project_id}`);
      if (!cwd || !conversationId.test(row.thread_id)) continue;
      const created = new Date(row.source_created_at * 1000);
      const updated = new Date(row.source_updated_at * 1000);
      if (!Number.isFinite(created.getTime()) || !Number.isFinite(updated.getTime())) continue;
      sessions.push({
        providerId: 'codex',
        source: 'chatgpt',
        sessionId: `chatgpt:${row.thread_id}`,
        filePath: '',
        cwd,
        title: (typeof row.display_title === 'string' && row.display_title.trim()) || 'ChatGPT conversation',
        createdAt: created.toISOString(),
        updatedAt: updated.toISOString(),
      });
    }
    return sessions;
  } catch {
    // Desktop and these optional SQLite schemas are absent on CLI-only installs.
    return [];
  }
};

// Serialized into a dedicated Chrome tab. Read only the selected conversation's
// rendered prompts and final replies, never drafts, tool traces or sidebar text.
function renderedChatGptTurns(id) {
  if (location.origin !== 'https://chatgpt.com' || !location.pathname.endsWith('/c/' + id)) return null;
  const root = document.querySelector('[data-chatgpt-conversation-selection-target="' + id + '"]');
  if (!root) return null;
  const turns = [...root.querySelectorAll('[data-virtualized-turn]')];
  if (!turns.length) return null;
  const messages = [];
  for (const turn of turns) {
    if (!turn.querySelector('[data-talvt-turn-state="complete"]')) return null;
    const prompt = turn.querySelector('[data-accepted-prompt-id] [data-user-message-bubble]')?.innerText.trim();
    const reply = turn.querySelector('[data-final-response] [data-response-body]')?.innerText.trim();
    if (!prompt || !reply) return null;
    messages.push(prompt, reply);
  }
  return messages;
}

export const readChatGptSession = async (codexHome, sessionId, bridge) => {
  const session = (await listChatGptSessions(codexHome)).find((item) => item.sessionId === sessionId);
  if (!session || !(await fs.stat(session.cwd).catch(() => null))?.isDirectory()) {
    throw new Error('This ChatGPT project is no longer available. Refresh conversations and try again.');
  }
  if (!bridge?.isConnected()) {
    throw new Error('Connect the Durango Chrome Extension in Settings → Computer Use → Browser use.');
  }
  const id = sessionId.slice('chatgpt:'.length);
  const caller = { threadId: 'chatgpt-import-' + randomUUID(), accessMode: 'workspace-write' };
  const { tab, ok } = await bridge.openTabForAgent(caller, {
    url: 'https://chatgpt.com/c/' + id,
    timeoutMs: 15000,
  });
  try {
    if (ok === false) throw new Error('Could not open this chat in Chrome. Check your connection and try again.');
    const expression = `(${renderedChatGptTurns.toString()})(${JSON.stringify(id)})`;
    const deadline = Date.now() + 15000;
    do {
      const { result } = await bridge.runOnTab(
        tab,
        caller,
        () => tab.cdp.send('Runtime.evaluate', { expression, returnByValue: true, timeout: 2000 }, 3000),
        { mutating: true }
      );
      const texts = result?.value;
      if (Array.isArray(texts) && texts.length && texts.length % 2 === 0 &&
          texts.every((text) => typeof text === 'string' && text.trim())) {
        return {
          ...session,
          model: null,
          messages: texts.map((content, index) => ({
            id: randomUUID(),
            role: index % 2 ? 'agent' : 'user',
            content,
            ts: index === 0 ? session.createdAt : session.updatedAt,
          })),
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 500));
    } while (Date.now() < deadline);
    throw new Error('Could not read the full conversation. Check that Chrome is signed in to the same ChatGPT account and all replies have finished.');
  } finally {
    if (tab.controller === 'agent') await bridge.closeTab(tab).catch(() => {});
  }
};
