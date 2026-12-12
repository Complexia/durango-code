import React from 'react';
import { LogIn, RefreshCw } from 'lucide-react';
import type { CodexMcpRuntimeAction, CodexMcpRuntimeServer } from '../types';

const statusLabels = {
  notStarted: 'Not started',
  starting: 'Starting',
  connected: 'Connected',
  authenticationRequired: 'Sign-in required',
  failed: 'Connection failed',
  cancelled: 'Cancelled',
  disabled: 'Disabled',
};

const statusFor = (server: CodexMcpRuntimeServer) => {
  if (server.status === 'disabled') return 'Disabled';
  if (server.auth === 'notLoggedIn' || server.status === 'authenticationRequired') return 'Sign-in required';
  if (server.toolCount === null) return 'Tool discovery failed';
  if (server.status) return statusLabels[server.status];
  // The global catalog may be cached. It is not proof of a live thread connection.
  return server.toolCount > 0 ? 'Tools listed' : 'Status unavailable';
};

export function CodexMcpSettings() {
  const [servers, setServers] = React.useState<CodexMcpRuntimeServer[] | null>(null);
  const [busy, setBusy] = React.useState<CodexMcpRuntimeAction | null>(null);
  const [error, setError] = React.useState('');
  const [notice, setNotice] = React.useState('');

  const run = async (input: CodexMcpRuntimeAction) => {
    if (busy || !window.orion?.codexMcpRuntime) return;
    setBusy(input);
    setError('');
    setNotice('');
    try {
      const result = await window.orion.codexMcpRuntime(input);
      if (!result.ok) {
        setError(result.error);
        return;
      }
      setServers(result.servers);
      if (input.action === 'login') setNotice(`Signed in to ${input.name}. Codex reloaded its MCP configuration.`);
      if (input.action === 'reload') setNotice('Codex reloaded its MCP configuration.');
    } catch {
      setError('Could not reach Codex. Try checking connections again.');
    } finally {
      setBusy(null);
    }
  };

  if (!window.orion?.codexMcpRuntime) return null;
  return (
    <>
      <div className="settings-group-label">Codex MCP connections</div>
      <div className="settings-group">
        <div className="skills-toolbar">
          <div className="skills-toolbar-main">
            <div className="skills-toolbar-total">
              {servers ? `${servers.length} shared Codex server${servers.length === 1 ? '' : 's'}` : 'Check available tools and sign-ins'}
            </div>
            <div className="skills-toolbar-caption">
              Checks the shared Codex app server. Individual threads and custom launches can use different tools.
            </div>
          </div>
          <div className="skills-toolbar-actions">
            <button type="button" className="btn secondary small" disabled={!!busy} onClick={() => void run({ action: 'list' })}>
              <RefreshCw size={13} className={busy?.action === 'list' ? 'spinning' : ''} />
              {servers ? 'Refresh' : 'Check connections'}
            </button>
            {servers && (
              <button
                type="button"
                className="btn secondary small"
                title="Reload MCP configuration for all shared Codex sessions"
                disabled={!!busy}
                onClick={() => void run({ action: 'reload' })}
              >
                {busy?.action === 'reload' ? 'Reloading…' : 'Reconnect all'}
              </button>
            )}
          </div>
        </div>
        {error && <div role="alert" className="skills-message error">{error}</div>}
        {notice && <div role="status" className="skills-message">{notice}</div>}
        {busy?.action === 'login' && (
          <div className="skills-message" role="status">Finish signing in to {busy.name} in your browser.</div>
        )}
        {servers && servers.length > 0 && (
          <div className="skills-list">
            {servers.map((server) => {
              const status = statusFor(server);
              const warning = server.auth === 'notLoggedIn' || server.status === 'authenticationRequired' ||
                server.status === 'failed' || server.toolCount === null;
              const detail = [
                server.origin,
                server.environmentId,
                server.auth === 'oAuth' ? 'OAuth' : server.auth === 'bearerToken' ? 'Bearer token' : null,
                server.toolCount === null ? null : `${server.toolCount} tool${server.toolCount === 1 ? '' : 's'}`,
              ].filter(Boolean).join(' · ');
              return (
                <div className="skills-row" key={JSON.stringify([server.name, server.environmentId])}>
                  <div className="skills-row-main">
                    <div className="skills-row-head">
                      <div className="mcp-row-name truncate" title={server.name}>{server.name}</div>
                      <span className={`provider-status-chip ${warning ? 'unauthenticated' : status === 'Connected' ? 'authenticated' : ''}`}>{status}</span>
                    </div>
                    {detail && <div className="skills-row-meta truncate" title={detail}>{detail}</div>}
                  </div>
                  {server.canSignIn && (
                    <button
                      type="button"
                      className="btn secondary small"
                      disabled={!!busy}
                      onClick={() => void run({ action: 'login', name: server.name, origin: server.origin, environmentId: server.environmentId })}
                    >
                      <LogIn size={13} />
                      {server.auth === 'oAuth' ? 'Sign in again' : 'Sign in'}
                    </button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </>
  );
}
