import { codexLimitText } from './codex-progress.js';

// Keep the IPC endpoint narrow. The renderer supplies a command and its
// argument, never arbitrary RPC methods, permission overrides or file paths.
export async function codexThreadOperation(request, { action, sessionId: threadId, processId, query }) {
  const call = async (method, params) => {
    const response = await request(method, params);
    if (response.error) throw new Error(response.error.message || 'Codex could not complete that command.');
    return response.result;
  };
  const show = text => ({ ok: true, text });
  switch (action) {
    case 'search': {
      if (typeof query !== 'string' || !query.trim()) return { ok: false, error: 'Enter a search term.' };
      const page = await call('thread/search', { currentAccountOnly: true, searchTerm: query.trim(), limit: 25 });
      return show(page.data.map(({ thread, snippet }) =>
        [thread.name || thread.preview?.slice(0, 100) || 'Conversation', thread.id, snippet?.slice(0, 400)]
          .filter(Boolean).join('\n')).join('\n\n') || 'No matching Codex conversations.');
    }
    case 'voice': {
      // Catalog discovery works offline. It tells us which protocol versions
      // the CLI knows, not whether this account can start a voice session.
      const { voices } = await call('thread/realtime/listVoices', {});
      const names = [...new Set([voices?.v1, voices?.v2, voices?.v3]
        .flatMap(version => Array.isArray(version) ? version : [])
        .filter(name => typeof name === 'string' && /^[a-z-]{1,32}$/i.test(name)))];
      return names.length ? show(names.join(', ')) : { ok: false, error: 'This Codex CLI reported no realtime voices.' };
    }
    case 'limits': {
      const result = await call('account/rateLimits/read', {});
      return show(codexLimitText(result.rateLimitsByLimitId?.codex ?? result.rateLimits) || 'No rate limits available.');
    }
    case 'terminals': {
      const result = await call('thread/backgroundTerminals/list', { threadId, limit: 100 });
      const rows = result.data.map(t => [t.processId + ' · ' + t.command.slice(0, 400), t.cwd,
        t.cpuPercent != null ? t.cpuPercent + '% CPU' : null].filter(Boolean).join('\n'));
      if (result.nextCursor) rows.push('Showing the first 100 background terminals.');
      return show(rows.join('\n\n') || 'No background terminals in this Codex thread.');
    }
    case 'terminate': {
      if (typeof processId !== 'string' || !processId.trim()) return { ok: false, error: 'Specify a terminal ID.' };
      const result = await call('thread/backgroundTerminals/terminate', { threadId, processId });
      return show(result.terminated ? 'Terminal stopped.' : 'That terminal is no longer running.');
    }
    case 'clean':
      await call('thread/backgroundTerminals/clean', { threadId });
      return show('Stopped background terminals for this Codex thread.');
    case 'memories': {
      const result = await call('thread/memory/read', { threadId });
      return show(result.summary || 'This thread has no available memory summary.');
    }
    case 'enableMemory':
    case 'disableMemory': {
      const mode = action === 'enableMemory' ? 'enabled' : 'disabled';
      await call('thread/memoryMode/set', { threadId, mode });
      return show('Memory ' + mode + ' for this Codex thread.');
    }
    default:
      return { ok: false, error: 'Unsupported Codex command.' };
  }
}
