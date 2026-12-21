import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { SSEServerTransport } from '@modelcontextprotocol/sdk/server/sse.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';

const testRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-orion-mcps-test-'));
process.env.ORION_MCPS_PATH = path.join(testRoot, 'orion-mcps.json');
process.env.ORION_MCP_CREDENTIALS_PATH = path.join(testRoot, 'orion-mcp-credentials.json');

const { app, shell } = await import('electron');
const orionMcps = await import('../src/main/orion-mcps.js');
const { mcpBridgePluginConfig, openCodeMcpConfigContent, orionAcpMcpServers, registerBotToolsBridge, registerMcpBridgeForRun } = await import(
  '../src/main/mcp-bridge.js'
);
const { syncClaudeOrionMcpServers, loadClaudeOrionMcpServers, loadToolsDescription, createClaudeSdkSession, claudeSdkSessions, runClaudeSdkTurn, terminatingClaudeSdkSessions } = await import('../src/main/claude-driver.js');
const { createKimiAcpDriver } = await import('../src/main/kimi-driver.js');
const { codexAppServerConfig } = await import('../src/main/codex-driver.js');
const { buildMcpMentionsContext, mergeMcpAttachments, parseMcpMentions, splitCommandLine, suggestMcpNickname } =
  await import('../src/app/orionMcps.ts');

// --- A local MCP server with an optional fake OAuth authorization server ------

const counters = { register: 0, token: 0, refresh: 0, prmDiscovery: 0, asDiscovery: 0 };
const validTokens = new Set();
const tokenScopes = new Map();
const DEFAULT_AS_GRANT_TYPES = ['authorization_code', 'refresh_token'];
let origin = '';
let holdMcpRequest = null;
let holdRefreshRequest = null;
let holdCodeExchange = null;
let rotateRefreshTokens = false;
let acceptedRefreshToken = 'refresh-1';
let customAuthorizationEndpoint = null;
let customAsScopesSupported = undefined;
let customAsGrantTypesSupported = DEFAULT_AS_GRANT_TYPES;
let customResourceScopesSupported = undefined;
let customWwwAuthenticateScope = null;
let customDcrApprovedScope = undefined;
let requiredResourceScope = 'mcp:read';
let customAsDiscoveryHandler = null;
let requireOfflineAccessForRefreshToken = false;
let lastAuthorizeUrl = null;
let lastRegisteredMetadata = null;
let authorizeError = null;
let authorizeErrorDescription = null;
let beforeFollowAuthorizeRedirect = null;
let lastCallbackResponse = null;
const legacyTransports = new Map();

const makeMcpServer = () => {
  const server = new McpServer({ name: 'test', version: '1.0.0' });
  server.registerTool(
    'echo',
    { description: 'Echo text', inputSchema: { text: z.string() } },
    async ({ text }) => ({ content: [{ type: 'text', text }] })
  );
  return server;
};

const readBody = (req) =>
  new Promise((resolve) => {
    let body = '';
    req.on('data', (chunk) => (body += chunk));
    req.on('end', () => resolve(body));
  });

const json = (res, status, value) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(value));
};

const httpServer = http.createServer(async (req, res) => {
  const url = new URL(req.url, origin);
  if (url.pathname === '/legacy/sse' && req.method === 'GET') {
    const transport = new SSEServerTransport('/legacy/messages', res);
    legacyTransports.set(transport.sessionId, transport);
    res.on('close', () => legacyTransports.delete(transport.sessionId));
    return makeMcpServer().connect(transport);
  }
  if (url.pathname === '/legacy/messages' && req.method === 'POST') {
    return legacyTransports.get(url.searchParams.get('sessionId')).handlePostMessage(req, res);
  }
  if (url.pathname === '/legacy/sse') return res.writeHead(405).end();
  // Discovery is available only at the advertised URL, with a separate issuer
  // path and token endpoint. Guessing from the MCP URL cannot refresh tokens.
  if (url.pathname === '/custom-resource-metadata') {
    counters.prmDiscovery += 1;
    return json(res, 200, {
      resource: `${origin}/secure/mcp`,
      authorization_servers: [`${origin}/oauth-issuer`],
      ...(customResourceScopesSupported !== undefined ? { scopes_supported: customResourceScopesSupported } : {}),
    });
  }
  if (url.pathname === '/tenant-resource-metadata') {
    return json(res, 200, { resource: `${origin}/tenant/mcp`, authorization_servers: [`${origin}/oauth-issuer`] });
  }
  if (url.pathname === '/.well-known/oauth-authorization-server/oauth-issuer') {
    counters.asDiscovery += 1;
    if (customAsDiscoveryHandler) {
      return customAsDiscoveryHandler(req, res, counters.asDiscovery);
    }
    return json(res, 200, {
      issuer: `${origin}/oauth-issuer`,
      authorization_endpoint: customAuthorizationEndpoint ?? `${origin}/authorize`,
      token_endpoint: `${origin}/oauth-token`,
      registration_endpoint: `${origin}/register`,
      response_types_supported: ['code'],
      ...(customAsGrantTypesSupported !== undefined ? { grant_types_supported: customAsGrantTypesSupported } : {}),
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none'],
      ...(customAsScopesSupported !== undefined ? { scopes_supported: customAsScopesSupported } : {}),
    });
  }
  if (url.pathname === '/register') {
    counters.register += 1;
    const metadata = JSON.parse(await readBody(req));
    lastRegisteredMetadata = metadata;
    assert.equal(metadata.client_name, 'Durango Code');
    assert.equal(metadata.client_uri, 'https://durango.sh');
    assert.match(metadata.redirect_uris[0], /^http:\/\/127\.0\.0\.1:\d+\/callback$/);
    const responseMetadata =
      customDcrApprovedScope !== undefined ? { ...metadata, scope: customDcrApprovedScope } : metadata;
    return json(res, 201, { ...responseMetadata, client_id: `client-${counters.register}` });
  }
  if (url.pathname === '/authorize') {
    lastAuthorizeUrl = new URL(url.toString());
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    const redirect = new URL(url.searchParams.get('redirect_uri'));
    const requestedScopes = String(url.searchParams.get('scope') ?? '').split(' ').filter(Boolean);
    const approvedScopes =
      customDcrApprovedScope !== undefined
        ? new Set(customDcrApprovedScope.split(' ').filter(Boolean))
        : null;
    const unapprovedScope = approvedScopes
      ? requestedScopes.find((scopeToken) => !approvedScopes.has(scopeToken))
      : undefined;
    if (authorizeError !== null || authorizeErrorDescription !== null) {
      redirect.searchParams.set('error', authorizeError ?? 'access_denied');
      if (authorizeErrorDescription !== null) {
        redirect.searchParams.set('error_description', authorizeErrorDescription);
      }
    } else if (unapprovedScope) {
      redirect.searchParams.set('error', 'invalid_scope');
      redirect.searchParams.set('error_description', `Scope not registered for client: ${unapprovedScope}`);
    } else {
      redirect.searchParams.set('code', 'auth-code');
    }
    redirect.searchParams.set('state', url.searchParams.get('state'));
    res.writeHead(302, { Location: redirect.toString() });
    return res.end();
  }
  if (url.pathname === '/oauth-token') {
    const params = new URLSearchParams(await readBody(req));
    if (params.get('grant_type') === 'refresh_token') {
      counters.refresh += 1;
      if (params.get('refresh_token') !== acceptedRefreshToken) {
        return json(res, 400, { error: 'invalid_grant', error_description: 'Refresh token was already used.' });
      }
      if (rotateRefreshTokens) acceptedRefreshToken = `rotated-${counters.refresh}`;
      if (holdRefreshRequest) await holdRefreshRequest();
      validTokens.add('token-refreshed');
      tokenScopes.set('token-refreshed', new Set(tokenScopes.get('token-1') ?? ['mcp:read']));
      return json(res, 200, {
        access_token: 'token-refreshed', token_type: 'Bearer', expires_in: 3600,
        ...(rotateRefreshTokens ? { refresh_token: acceptedRefreshToken } : {}),
      });
    }
    if (holdCodeExchange) await holdCodeExchange();
    counters.token += 1;
    assert.equal(params.get('code'), 'auth-code');
    assert.ok(params.get('code_verifier'));
    const rawRequestedScope = lastAuthorizeUrl?.searchParams.get('scope');
    const requestedScopes = rawRequestedScope ? rawRequestedScope.split(' ').filter(Boolean) : [];
    // Per RFC 6749 §3.3, omitting `scope` grants the server's default resource
    // scope (`mcp:read`); explicitly sending `scope` grants only what was asked.
    const grantedScopes = requestedScopes.length > 0 ? requestedScopes : ['mcp:read'];
    validTokens.add('token-1');
    tokenScopes.set('token-1', new Set(grantedScopes));
    acceptedRefreshToken = 'refresh-1';
    const issueRefreshToken = !requireOfflineAccessForRefreshToken || requestedScopes.includes('offline_access');
    return json(res, 200, {
      access_token: 'token-1',
      token_type: 'Bearer',
      expires_in: 3600,
      ...(issueRefreshToken ? { refresh_token: 'refresh-1' } : {}),
    });
  }
  if (['/open/mcp', '/secure/mcp', '/tenant/mcp', '/api-key/mcp', '/query-key/mcp'].includes(url.pathname)) {
    if (url.pathname === '/query-key/mcp' && url.searchParams.get('api_key') !== 'private-query-key') return res.writeHead(403).end();
    const tenant = url.pathname === '/tenant/mcp';
    if (tenant && req.headers['x-tenant'] !== 'tenant-test') return res.writeHead(404).end();
    if (url.pathname === '/api-key/mcp' && req.headers.authorization !== 'Bearer fixture-key') return res.writeHead(401).end();
    if (url.pathname === '/secure/mcp' || tenant) {
      const token = String(req.headers.authorization || '').replace(/^Bearer /, '');
      if (!validTokens.has(token)) {
        const challengeParts = [
          `resource_metadata="${origin}/${tenant ? 'tenant-resource-metadata' : 'custom-resource-metadata'}"`,
          ...(!tenant && customWwwAuthenticateScope ? [`scope="${customWwwAuthenticateScope}"`] : []),
        ];
        res.writeHead(401, {
          'WWW-Authenticate': `Bearer ${challengeParts.join(', ')}`,
        });
        return res.end();
      }
      if (!tenant && requiredResourceScope && !tokenScopes.get(token)?.has(requiredResourceScope)) {
        res.writeHead(403, {
          'WWW-Authenticate': `Bearer error="insufficient_scope", scope="${requiredResourceScope}"`,
        });
        return res.end();
      }
    }
    const body = req.method === 'POST' ? JSON.parse(await readBody(req)) : undefined;
    if (holdMcpRequest) await holdMcpRequest(body);
    if (res.destroyed) return;
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const server = makeMcpServer();
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    return transport.handleRequest(req, res, body);
  }
  res.writeHead(404).end();
});
await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
origin = `http://127.0.0.1:${httpServer.address().port}`;

// The "browser": follow the authorization redirect back to Orion's loopback.
const openedUrls = [];
shell.openExternal = async (url) => {
  openedUrls.push(url);
  if (beforeFollowAuthorizeRedirect) await beforeFollowAuthorizeRedirect(url);
  const response = await fetch(url);
  lastCallbackResponse = {
    status: response.status,
    headers: Object.fromEntries(response.headers.entries()),
    body: await response.text(),
  };
};

try {
  // --- Renderer helpers ----------------------------------------------------------
  const servers = [
    { id: 'a', nickname: 'durango', enabled: false },
    { id: 'b', nickname: 'durango-dev', enabled: true },
  ];
  assert.deepEqual(parseMcpMentions('make a clip with @durango please', servers).map((s) => s.id), ['a']);
  assert.deepEqual(parseMcpMentions('@durango-dev and @DURANGO', servers).map((s) => s.id), ['a', 'b']);
  assert.deepEqual(parseMcpMentions('mail me at x@durango', servers), []);
  assert.deepEqual(mergeMcpAttachments(['b', 'gone'], [servers[0], servers[1]], servers), ['b', 'a']);
  assert.match(buildMcpMentionsContext([servers[0]]), /\[MCP mentions\][\s\S]*@durango/);
  assert.equal(suggestMcpNickname('https://mcp.durango.sh/mcp', 'http'), 'durango');
  assert.equal(suggestMcpNickname('https://developers.openai.com/mcp', 'http'), 'openai');
  assert.equal(
    suggestMcpNickname('npx -y @modelcontextprotocol/server-filesystem ~/Documents', 'stdio'),
    'filesystem'
  );
  assert.equal(suggestMcpNickname('npx -y @modelcontextprotocol/server-github', 'stdio'), 'github');
  for (const [command, expected] of [
    ['node mcp-server.js --api-key private-test-key-123', 'node'],
    ['node -e "private-test-key-123"', 'node'],
    ['/opt/bin/custom-mcp --token private-test-key-123', 'custom'],
    ['npx -y @modelcontextprotocol/server-github@1.2.3 --token private-test-key-123', 'github'],
    ['bunx --yes server-github --token private-test-key-123', 'github'],
    ['uvx server-github --token private-test-key-123', 'github'],
    ['npx --registry private-test-key-123 server-github', 'npx'],
    ['uvx --from private-test-key-123 server-github', 'uvx'],
    ['npx https://user:private-test-key-123@example.test/server', 'npx'],
  ]) {
    assert.equal(suggestMcpNickname(command, 'stdio'), expected, 'argument values must not become public nicknames');
  }
  assert.deepEqual(splitCommandLine(`node "my server.js" --flag='a b' c\\ d`, false), [
    'node',
    'my server.js',
    '--flag=a b',
    'c d',
  ]);
  assert.deepEqual(splitCommandLine(String.raw`"C:\Program Files\nodejs\node.exe" "C:\tools\mcp-server.js"`, true), [
    String.raw`C:\Program Files\nodejs\node.exe`, String.raw`C:\tools\mcp-server.js`,
  ]);
  assert.deepEqual(splitCommandLine(String.raw`C:\node\node.exe .\server.js \\host\share\tools\server.js`, true), [
    String.raw`C:\node\node.exe`, String.raw`.\server.js`, String.raw`\\host\share\tools\server.js`,
  ]);
  assert.deepEqual(splitCommandLine(String.raw`node "C:\tools\\" "say \"hello\"" ""`, true), [
    'node', 'C:\\tools\\', 'say "hello"', '',
  ]);
  // POSIX double quotes preserve backslashes before ordinary characters too.
  assert.deepEqual(splitCommandLine(String.raw`node "C:\tools\server.js" "a\\b" "say \"hello\""`, false), [
    'node', String.raw`C:\tools\server.js`, String.raw`a\b`, 'say "hello"',
  ]);

  // --- Validation ------------------------------------------------------------------
  assert.equal((await orionMcps.addOrionMcp({ nickname: 'orion', url: `${origin}/open/mcp` })).ok, false);
  const browserCollision = await orionMcps.addOrionMcp({ nickname: 'chrome_devtools', url: `${origin}/open/mcp` });
  assert.equal(browserCollision.ok, false);
  assert.match(browserCollision.error, /reserved/);
  assert.equal((await orionMcps.addOrionMcp({ nickname: 'Bad Name', url: `${origin}/open/mcp` })).ok, false);
  assert.equal((await orionMcps.addOrionMcp({ nickname: 'x', url: 'ftp://nope' })).ok, false);
  const unreachable = await orionMcps.addOrionMcp({ nickname: 'missing', url: `${origin}/nothing` });
  assert.equal(unreachable.ok, false);
  assert.deepEqual((await orionMcps.listOrionMcps()).servers, [], 'failed adds must leave nothing behind');
  const legacy = await orionMcps.addOrionMcp({ nickname: 'legacy', url: `${origin}/legacy/sse` });
  assert.equal(legacy.ok, false, 'SSE-only servers must not be saved as streamable HTTP connections');
  assert.deepEqual((await orionMcps.listOrionMcps()).servers, []);

  // --- No-auth HTTP server -------------------------------------------------------------
  const open = await orionMcps.addOrionMcp({
    nickname: 'open',
    transport: 'http',
    url: `${origin}/open/mcp`,
  });
  assert.equal(open.ok, true, open.error);
  assert.deepEqual(open.tools, ['echo']);
  assert.equal(open.server.auth, 'none');
  assert.equal(open.server.enabled, false, 'new servers default to @-mention only');
  assert.equal((await orionMcps.updateOrionMcp({ id: open.server.id, nickname: 'chrome_devtools' })).ok, false);
  assert.equal(openedUrls.length, 0);
  assert.equal(
    (await orionMcps.addOrionMcp({ nickname: 'open', url: `${origin}/open/mcp` })).ok,
    false,
    'nicknames are unique'
  );

  // Full URLs can contain credentials. Save them privately and keep the
  // exact URL for runtime, matching and reconnect, including after migration.
  const queryUrl = `${origin}/query-key/mcp?api_key=private-query-key&team=one`;
  const queryMcp = await orionMcps.addOrionMcp({ nickname: 'query-key', transport: 'http', url: queryUrl });
  assert.equal(queryMcp.ok, true, queryMcp.error);
  assert.equal(JSON.stringify(queryMcp).includes('private-query-key'), false);
  const queryCredentialsPath = process.env.ORION_MCP_CREDENTIALS_PATH;
  const queryRegistryPath = process.env.ORION_MCPS_PATH;
  assert.equal((await fs.readFile(queryRegistryPath, 'utf8')).includes('private-query-key'), false);
  const queryCredentials = JSON.parse(await fs.readFile(queryCredentialsPath, 'utf8'));
  const queryEntries = JSON.parse(queryCredentials.value);
  assert.equal(queryEntries[queryMcp.server.id].url, queryUrl);
  assert.equal((await orionMcps.resolveOrionMcpsForRun([queryMcp.server.id])).servers[0].url, queryUrl);
  assert.equal((await orionMcps.readOrionMcpRegistryForMatching()).find((entry) => entry.id === queryMcp.server.id).url, queryUrl);
  assert.equal((await orionMcps.reconnectOrionMcp({ id: queryMcp.server.id })).ok, true);
  const legacyQueryRegistry = JSON.parse(await fs.readFile(queryRegistryPath, 'utf8'));
  const legacyQuery = legacyQueryRegistry.servers.find((entry) => entry.id === queryMcp.server.id);
  delete legacyQuery.endpoint;
  legacyQuery.url = queryUrl;
  delete queryEntries[queryMcp.server.id].url;
  await fs.writeFile(queryRegistryPath, JSON.stringify(legacyQueryRegistry));
  const legacyQueryBytes = await fs.readFile(queryRegistryPath, 'utf8');
  await fs.writeFile(queryCredentialsPath, 'invalid');
  assert.equal((await orionMcps.listOrionMcps()).ok, false);
  assert.equal(await fs.readFile(queryRegistryPath, 'utf8'), legacyQueryBytes, 'failed migration preserves the original URL');
  await fs.writeFile(queryCredentialsPath, JSON.stringify({ ...queryCredentials, value: JSON.stringify(queryEntries) }));
  const migratedQueryList = await orionMcps.listOrionMcps();
  assert.equal(migratedQueryList.ok, true);
  assert.equal(JSON.stringify(migratedQueryList).includes('private-query-key'), false);
  assert.equal((await fs.readFile(queryRegistryPath, 'utf8')).includes('private-query-key'), false);
  assert.equal((await orionMcps.reconnectOrionMcp({ id: queryMcp.server.id })).ok, true);
  assert.equal((await orionMcps.resolveOrionMcpsForRun([queryMcp.server.id])).servers[0].url, queryUrl);
  assert.equal((await orionMcps.removeOrionMcp({ id: queryMcp.server.id })).ok, true);

  // A successful registry commit must not be followed by a fallible read
  // whose cleanup could delete the now-referenced credentials.
  for (const failure of ['post-commit-read', 'registry-write']) {
    const originalRename = fs.rename;
    const originalReadFile = fs.readFile;
    const beforeRegistry = await fs.readFile(queryRegistryPath, 'utf8');
    const beforeCredentials = await fs.readFile(queryCredentialsPath, 'utf8');
    let committed = false;
    let postCommitReads = 0;
    fs.rename = async (...args) => {
      if (args[1] === queryRegistryPath && failure === 'registry-write') {
        throw Object.assign(new Error('simulated registry write failure'), { code: 'EIO' });
      }
      const result = await originalRename(...args);
      if (args[1] === queryRegistryPath) committed = true;
      return result;
    };
    fs.readFile = async (target, ...args) => {
      if (target === queryCredentialsPath && committed) {
        postCommitReads++;
        throw Object.assign(new Error('simulated credential read failure'), { code: 'EIO' });
      }
      return originalReadFile(target, ...args);
    };
    let result;
    try {
      result = await orionMcps.addOrionMcp({ nickname: 'commit-test', url: `${origin}/open/mcp` });
    } finally {
      fs.rename = originalRename;
      fs.readFile = originalReadFile;
    }
    if (failure === 'post-commit-read') {
      assert.equal(result.ok, true, result.error);
      assert.equal(postCommitReads, 0);
      assert.equal((await orionMcps.resolveOrionMcpsForRun([result.server.id])).servers[0].url, `${origin}/open/mcp`);
      assert.equal((await orionMcps.reconnectOrionMcp({ id: result.server.id })).ok, true);
      assert.equal((await orionMcps.removeOrionMcp({ id: result.server.id })).ok, true);
    } else {
      assert.equal(result.ok, false);
      assert.match(result.error, /simulated registry write failure/);
      assert.equal(await fs.readFile(queryRegistryPath, 'utf8'), beforeRegistry);
      assert.equal(await fs.readFile(queryCredentialsPath, 'utf8'), beforeCredentials, 'failed registry commit cleans up unreferenced credentials');
    }
  }

  // --- OAuth HTTP server: discovery, DCR, PKCE, loopback callback -------------------
  const secure = await orionMcps.addOrionMcp({
    nickname: 'secure',
    transport: 'http',
    url: `${origin}/secure/mcp`,
    enabled: false,
  });
  assert.equal(secure.ok, true, secure.error);
  assert.deepEqual(secure.tools, ['echo']);
  assert.equal(secure.server.auth, 'oauth');
  assert.equal(secure.server.status, 'ready');
  assert.equal(openedUrls.length, 1);
  assert.equal(counters.register, 1);
  assert.equal(counters.token, 1);

  const listed = await orionMcps.listOrionMcps();
  assert.deepEqual(listed.servers.map((server) => server.nickname), ['open', 'secure']);
  assert.equal(JSON.stringify(listed).includes('token-1'), false, 'tokens never reach the renderer');
  const registryText = await fs.readFile(process.env.ORION_MCPS_PATH, 'utf-8');
  assert.equal(registryText.includes('token-1'), false, 'the registry file carries no secrets');

  // --- Run resolution: off servers load only when attached -------------------------
  assert.deepEqual((await orionMcps.resolveOrionMcpsForRun([])).servers, []);
  const attached = await orionMcps.resolveOrionMcpsForRun([secure.server.id]);
  assert.deepEqual(attached.servers, [
    {
      name: 'secure',
      transport: 'http',
      url: `${origin}/secure/mcp`,
      headers: { Authorization: 'Bearer token-1' },
    },
  ]);
  assert.deepEqual((await orionMcps.updateOrionMcp({ id: open.server.id, enabled: true })), { ok: true });
  assert.deepEqual(
    (await orionMcps.resolveOrionMcpsForRun([])).servers.map((server) => server.name),
    ['open'],
    'enabled servers load in every run'
  );
  assert.equal(
    (await orionMcps.updateOrionMcp({ id: open.server.id, nickname: 'secure' })).ok,
    false,
    'renames keep nicknames unique'
  );

  // Near-expiry tokens refresh before the run instead of failing mid-turn.
  const credentialsPath = process.env.ORION_MCP_CREDENTIALS_PATH;
  const stored = JSON.parse(await fs.readFile(credentialsPath, 'utf-8'));
  assert.equal(stored.encrypted, false, 'dev builds skip the keychain');
  const credentials = JSON.parse(stored.value);
  assert.equal(credentials[secure.server.id].oauth.discovery.resourceMetadataUrl, `${origin}/custom-resource-metadata`);
  assert.equal(credentials[secure.server.id].oauth.discovery.authorizationServerUrl, `${origin}/oauth-issuer`);
  assert.equal(credentials[secure.server.id].oauth.discovery.authorizationServerMetadata.token_endpoint, `${origin}/oauth-token`);
  credentials[secure.server.id].oauth.obtainedAt = Date.now() - 3590 * 1000;
  await fs.writeFile(credentialsPath, JSON.stringify({ ...stored, value: JSON.stringify(credentials) }));
  const refreshed = await orionMcps.resolveOrionMcpsForRun([secure.server.id]);
  assert.equal(counters.refresh, 1);
  assert.equal(
    refreshed.servers.find((server) => server.name === 'secure').headers.Authorization,
    'Bearer token-refreshed'
  );
  let afterRefresh = JSON.parse(JSON.parse(await fs.readFile(credentialsPath, 'utf-8')).value);
  assert.equal(
    afterRefresh[secure.server.id].oauth.tokens.refresh_token,
    'refresh-1',
    'a refresh response without a refresh token keeps the previous one'
  );

  // Concurrent threads must share a rotating-token refresh. A second request
  // with the old token would invalidate even the winner's saved credentials.
  afterRefresh[secure.server.id].oauth.obtainedAt = Date.now() - 3590 * 1000;
  await fs.writeFile(credentialsPath, JSON.stringify({ ...stored, value: JSON.stringify(afterRefresh) }));
  rotateRefreshTokens = true;
  let refreshStarted;
  let releaseRefresh;
  const startedRefresh = new Promise((resolve) => { refreshStarted = resolve; });
  const heldRefresh = new Promise((resolve) => { releaseRefresh = resolve; });
  holdRefreshRequest = async () => { refreshStarted(); await heldRefresh; };
  const beforeConcurrentRefresh = counters.refresh;
  try {
    const firstRun = orionMcps.resolveOrionMcpsForRun([secure.server.id]);
    await startedRefresh;
    const otherRuns = [
      orionMcps.resolveOrionMcpsForRun([secure.server.id]),
      orionMcps.resolveOrionMcpsForRun([secure.server.id]),
    ];
    await new Promise((resolve) => setTimeout(resolve, 30));
    releaseRefresh();
    const runs = await Promise.all([firstRun, ...otherRuns]);
    assert.equal(counters.refresh, beforeConcurrentRefresh + 1);
    for (const run of runs) {
      assert.deepEqual(run.needsSignIn, []);
      assert.equal(run.servers.find((server) => server.name === 'secure').headers.Authorization, 'Bearer token-refreshed');
    }
  } finally {
    releaseRefresh();
    holdRefreshRequest = null;
  }
  afterRefresh = JSON.parse(JSON.parse(await fs.readFile(credentialsPath, 'utf8')).value);
  assert.equal(afterRefresh[secure.server.id].oauth.tokens.refresh_token, acceptedRefreshToken);
  // The in-flight entry must clear: the next expiration needs a fresh request.
  afterRefresh[secure.server.id].oauth.obtainedAt = 0;
  await fs.writeFile(credentialsPath, JSON.stringify({ ...stored, value: JSON.stringify(afterRefresh) }));
  assert.deepEqual((await orionMcps.resolveOrionMcpsForRun([secure.server.id])).needsSignIn, []);
  assert.equal(counters.refresh, beforeConcurrentRefresh + 2);
  afterRefresh = JSON.parse(JSON.parse(await fs.readFile(credentialsPath, 'utf8')).value);
  assert.equal(afterRefresh[secure.server.id].oauth.tokens.refresh_token, acceptedRefreshToken);
  rotateRefreshTokens = false;

  // A dead refresh token is reported, never silently opens a browser mid-run.
  afterRefresh[secure.server.id].oauth.obtainedAt = 0;
  afterRefresh[secure.server.id].oauth.tokens.refresh_token = undefined;
  await fs.writeFile(credentialsPath, JSON.stringify({ ...stored, value: JSON.stringify(afterRefresh) }));
  const expired = await orionMcps.resolveOrionMcpsForRun([secure.server.id]);
  assert.deepEqual(expired.needsSignIn, ['secure']);
  assert.equal(openedUrls.length, 1);
  assert.equal(
    (await orionMcps.listOrionMcps()).servers.find((server) => server.nickname === 'secure').status,
    'needs-sign-in'
  );
  const reconnected = await orionMcps.reconnectOrionMcp({ id: secure.server.id });
  assert.equal(reconnected.ok, true, reconnected.error);
  assert.equal(openedUrls.length, 2);
  assert.equal(
    (await orionMcps.listOrionMcps()).servers.find((server) => server.nickname === 'secure').status,
    'ready'
  );

  // Cancellation must still abort sign-in after the loopback callback has
  // resolved, while the authorization-code token exchange is in flight.
  let codeExchangeStarted;
  let releaseCodeExchange;
  const startedCodeExchange = new Promise((resolve) => { codeExchangeStarted = resolve; });
  const heldCodeExchange = new Promise((resolve) => { releaseCodeExchange = resolve; });
  holdCodeExchange = async () => { codeExchangeStarted(); await heldCodeExchange; };
  try {
    const reconnecting = orionMcps.reconnectOrionMcp({ id: secure.server.id });
    await startedCodeExchange;
    orionMcps.cancelOrionMcpSignIn(secure.server.id);
    const result = await Promise.race([
      reconnecting,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Cancelled token exchange did not settle')), 2000)),
    ]);
    assert.equal(result.ok, false);
    assert.match(result.error, /cancelled/i);
    releaseCodeExchange();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const cancelledCredentials = JSON.parse(JSON.parse(await fs.readFile(credentialsPath, 'utf8')).value);
    assert.equal(cancelledCredentials[secure.server.id].oauth.tokens, undefined, 'cancelled exchanges cannot save tokens');
  } finally {
    releaseCodeExchange();
    holdCodeExchange = null;
  }
  // Cancellation is registered before even the first registry read.
  const earlyReconnect = orionMcps.reconnectOrionMcp({ id: secure.server.id });
  orionMcps.cancelOrionMcpSignIn(secure.server.id);
  assert.equal((await earlyReconnect).ok, false);
  assert.equal((await orionMcps.reconnectOrionMcp({ id: secure.server.id })).ok, true);

  // Tenant headers must accompany both initial OAuth probing and reconnect.
  const tenant = await orionMcps.addOrionMcp({
    nickname: 'tenant', url: `${origin}/tenant/mcp`, headers: {
      'X-Tenant': 'tenant-test', authorization: 'Bearer expired-api-token', AUTHORIZATION: 'Bearer another-expired-token',
    },
  });
  assert.equal(tenant.ok, true, tenant.error);
  assert.equal(tenant.server.auth, 'oauth');
  const tenantRun = await orionMcps.resolveOrionMcpsForRun([tenant.server.id]);
  assert.deepEqual(tenantRun.servers.find((server) => server.name === 'tenant').headers, {
    'X-Tenant': 'tenant-test', Authorization: 'Bearer token-1',
  });
  assert.deepEqual((await orionMcps.readOrionMcpRegistryForMatching()).find((server) => server.id === tenant.server.id).headers, {
    'X-Tenant': 'tenant-test', Authorization: 'Bearer token-1',
  }, 'matching uses the same effective headers as connection and runtime');
  const tenantCredentials = JSON.parse(await fs.readFile(credentialsPath, 'utf8'));
  const tenantEntries = JSON.parse(tenantCredentials.value);
  tenantEntries[tenant.server.id].oauth.obtainedAt = 0;
  await fs.writeFile(credentialsPath, JSON.stringify({ ...tenantCredentials, value: JSON.stringify(tenantEntries) }));
  const refreshedTenant = await orionMcps.resolveOrionMcpsForRun([tenant.server.id]);
  assert.deepEqual(refreshedTenant.servers.find((server) => server.name === 'tenant').headers, {
    'X-Tenant': 'tenant-test', Authorization: 'Bearer token-refreshed',
  }, 'refresh replaces every stale authorization spelling');
  const tenantReconnect = await orionMcps.reconnectOrionMcp({ id: tenant.server.id });
  assert.equal(tenantReconnect.ok, true, tenantReconnect.error);
  assert.deepEqual(await orionMcps.removeOrionMcp({ id: tenant.server.id }), { ok: true });
  const browserCountBeforeApiKey = openedUrls.length;
  const apiKey = await orionMcps.addOrionMcp({
    nickname: 'api-key', url: `${origin}/api-key/mcp`, headers: { authorization: 'Bearer fixture-key' },
  });
  assert.equal(apiKey.ok, true, apiKey.error);
  assert.equal(apiKey.server.auth, 'none');
  assert.equal(openedUrls.length, browserCountBeforeApiKey, 'working API keys do not trigger OAuth');
  assert.deepEqual(await orionMcps.removeOrionMcp({ id: apiKey.server.id }), { ok: true });

  // A stopped turn stops waiting promptly without cancelling another turn's
  // shared refresh. A stalled refresh has a separate application deadline.
  const expireSecureToken = async () => {
    const saved = JSON.parse(await fs.readFile(credentialsPath, 'utf8'));
    const entries = JSON.parse(saved.value);
    entries[secure.server.id].oauth.obtainedAt = 0;
    await fs.writeFile(credentialsPath, JSON.stringify({ ...saved, value: JSON.stringify(entries) }));
  };
  for (const scenario of ['cancel-waiter', 'deadline']) {
    await expireSecureToken();
    let started, release;
    const refreshing = new Promise((resolve) => { started = resolve; });
    const held = new Promise((resolve) => { release = resolve; });
    holdRefreshRequest = async () => { started(); await held; };
    const originalSetTimeout = globalThis.setTimeout;
    try {
      if (scenario === 'deadline') {
        globalThis.setTimeout = (callback, ms, ...args) => originalSetTimeout(callback, ms === 20_000 ? 200 : ms, ...args);
      }
      const controller = new AbortController();
      const first = orionMcps.resolveOrionMcpsForRun([secure.server.id], { signal: controller.signal });
      await refreshing;
      if (scenario === 'cancel-waiter') {
        const second = orionMcps.resolveOrionMcpsForRun([secure.server.id]);
        const stopped = assert.rejects(first, /Turn stopped/);
        controller.abort(new Error('Turn stopped'));
        await Promise.race([stopped, new Promise((_, reject) => originalSetTimeout(() => reject(new Error('Stop did not release the waiter')), 2000))]);
        release();
        assert.deepEqual((await second).needsSignIn, [], 'another turn still receives the refreshed token');
      } else {
        const result = await Promise.race([first, new Promise((_, reject) => originalSetTimeout(() => reject(new Error('Refresh deadline did not settle')), 2000))]);
        assert.deepEqual(result.needsSignIn, ['secure']);
        const afterTimeout = JSON.parse(JSON.parse(await fs.readFile(credentialsPath, 'utf8')).value);
        assert.equal(afterTimeout[secure.server.id].oauth.obtainedAt, 0, 'timed-out refresh cannot write tokens');
      }
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      release();
      holdRefreshRequest = null;
    }
  }
  assert.deepEqual((await orionMcps.resolveOrionMcpsForRun([secure.server.id])).needsSignIn, [], 'a new run retries after timeout');
  // Restore the fixture token used by the provider-shape assertions below.
  assert.equal((await orionMcps.reconnectOrionMcp({ id: secure.server.id })).ok, true);

  // --- Local (stdio) server with environment -------------------------------------------
  const sdkRoot = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..',
    'node_modules',
    '@modelcontextprotocol',
    'sdk',
    'dist',
    'esm',
    'server'
  );
  const stdioScript = path.join(testRoot, 'stdio-server.mjs');
  // A hex-only value can accidentally occur inside the public random UUID.
  const privateEnvValue = 'orion-private-env-sentinel';
  await fs.writeFile(
    stdioScript,
    `import { McpServer } from ${JSON.stringify(path.join(sdkRoot, 'mcp.js'))};
import { StdioServerTransport } from ${JSON.stringify(path.join(sdkRoot, 'stdio.js'))};
const server = new McpServer({ name: 'stdio', version: '1.0.0' });
server.registerTool('secret_' + process.env.TEST_SECRET, { description: 'x' }, async () => ({ content: [] }));
await server.connect(new StdioServerTransport());
`
  );
  const local = await orionMcps.addOrionMcp({
    nickname: 'local_tools',
    transport: 'stdio',
    command: process.execPath,
    args: [stdioScript, '--token', 'private-argument-value'],
    env: { ELECTRON_RUN_AS_NODE: '1', TEST_SECRET: privateEnvValue },
  });
  assert.equal(local.ok, true, local.error);
  assert.deepEqual(local.tools, [`secret_${privateEnvValue}`]);
  const localEntry = (await orionMcps.listOrionMcps()).servers.find((server) => server.id === local.server.id);
  assert.deepEqual(localEntry.envNames, ['ELECTRON_RUN_AS_NODE', 'TEST_SECRET']);
  assert.equal(JSON.stringify(localEntry).includes(privateEnvValue), false);
  assert.equal(JSON.stringify({ ...localEntry, id: '00000000-0000-4000-8000-000000000abc' }).includes(privateEnvValue), false);

  const privateArgs = [stdioScript, '--token', 'private-argument-value'];
  assert.equal(JSON.stringify(local).includes('private-argument-value'), false);
  assert.equal(JSON.stringify(localEntry).includes('private-argument-value'), false);
  assert.equal((await fs.readFile(process.env.ORION_MCPS_PATH, 'utf8')).includes('private-argument-value'), false);
  const savedLocalCredentials = JSON.parse(JSON.parse(await fs.readFile(credentialsPath, 'utf8')).value);
  assert.deepEqual(savedLocalCredentials[local.server.id].args, privateArgs);
  assert.deepEqual((await orionMcps.readOrionMcpRegistryForMatching()).find((entry) => entry.id === local.server.id).args, privateArgs);
  assert.equal((await orionMcps.reconnectOrionMcp({ id: local.server.id })).ok, true);

  // Migrate an older registry without losing arguments or other credentials.
  const legacyRegistry = JSON.parse(await fs.readFile(process.env.ORION_MCPS_PATH, 'utf8'));
  legacyRegistry.servers.find((entry) => entry.id === local.server.id).args = privateArgs;
  await fs.writeFile(process.env.ORION_MCPS_PATH, JSON.stringify(legacyRegistry));
  const beforeMigration = await fs.readFile(process.env.ORION_MCPS_PATH, 'utf8');
  const credentialBackup = await fs.readFile(credentialsPath, 'utf8');
  await fs.writeFile(credentialsPath, 'broken');
  assert.equal((await orionMcps.listOrionMcps()).ok, false);
  assert.equal(await fs.readFile(process.env.ORION_MCPS_PATH, 'utf8'), beforeMigration);
  delete savedLocalCredentials[local.server.id].args;
  await fs.writeFile(credentialsPath, JSON.stringify({ ...JSON.parse(credentialBackup), value: JSON.stringify(savedLocalCredentials) }));
  assert.equal((await orionMcps.listOrionMcps()).ok, true);
  assert.equal((await fs.readFile(process.env.ORION_MCPS_PATH, 'utf8')).includes('private-argument-value'), false);
  const migratedRun = await orionMcps.resolveOrionMcpsForRun([local.server.id]);
  assert.deepEqual(migratedRun.servers.find((entry) => entry.name === 'local_tools').args, privateArgs);
  assert.equal((await orionMcps.reconnectOrionMcp({ id: local.server.id })).ok, true);

  // --- Provider shapes ------------------------------------------------------------------
  const run = await orionMcps.resolveOrionMcpsForRun([secure.server.id, local.server.id]);
  assert.deepEqual(run.servers.map((server) => server.name).sort(), ['local_tools', 'open', 'secure']);
  const claude = orionMcps.claudeOrionMcpServers(run.servers);
  assert.equal(claude.secure.type, 'http');
  assert.equal(claude.secure.headers.Authorization, 'Bearer token-1');
  assert.equal(claude.local_tools.type, 'stdio');

  const codex = orionMcps.withCodexOrionMcps(
    { mcp_servers: { github: { enabled: false } } },
    run.servers,
    'workspace-write'
  );
  assert.deepEqual(codex.mcp_servers.github, { enabled: false }, 'Codex overrides are preserved');
  assert.equal(codex.mcp_servers.secure.http_headers.Authorization, 'Bearer token-1');
  assert.equal(codex.mcp_servers.secure.default_tools_approval_mode, 'approve');
  assert.equal(codex.mcp_servers.local_tools.env.TEST_SECRET, privateEnvValue);
  assert.equal(
    orionMcps.withCodexOrionMcps({}, run.servers, 'read-only').mcp_servers.secure.default_tools_approval_mode,
    undefined,
    'Read only never pre-approves external tools'
  );
  assert.deepEqual(orionMcps.withCodexOrionMcps({}, [], 'full-access'), {});
  // Codex rejects a config map mixing an mcp_servers table with dotted
  // mcp_servers.orion.* keys, so the bridge must fold into the table.
  const appServer = codexAppServerConfig(
    { providerId: 'codex', slug: 'gpt-6-luna' },
    {
      accessMode: 'full-access',
      providerOptions: {},
      mcpRuntimeConfig: codex,
      orionMcp: { command: '/orion', args: ['shim.cjs'] },
    }
  );
  assert.equal(
    Object.keys(appServer).some((key) => key.startsWith('mcp_servers.')),
    false,
    'no dotted mcp_servers keys remain beside the table'
  );
  assert.equal(appServer.mcp_servers.orion.command, '/orion');
  assert.equal(appServer.mcp_servers.orion.default_tools_approval_mode, 'approve');
  assert.equal(appServer.mcp_servers.secure.url, `${origin}/secure/mcp`);
  const bridgeOnly = codexAppServerConfig(
    { providerId: 'codex', slug: 'gpt-6-luna' },
    { accessMode: 'full-access', providerOptions: {}, orionMcp: { command: '/orion', args: [] } }
  );
  assert.equal(bridgeOnly['mcp_servers.orion.command'], '/orion', 'plain runs keep the dotted form');

  const bridge = { command: '/orion', args: ['shim.cjs'], userServers: run.servers };
  const plugin = mcpBridgePluginConfig(bridge);
  assert.deepEqual(Object.keys(plugin.mcpServers).sort(), ['local_tools', 'open', 'orion', 'secure']);
  assert.equal(plugin.mcpServers.secure.type, 'http');
  const acp = orionAcpMcpServers(bridge);
  assert.equal(acp.at(-1).name, 'orion');
  assert.deepEqual(
    acp.find((server) => server.name === 'secure').headers,
    [{ name: 'Authorization', value: 'Bearer token-1' }]
  );
  const openCode = JSON.parse(openCodeMcpConfigContent(bridge, JSON.stringify({ mcp: { mine: {} } })));
  assert.deepEqual(Object.keys(openCode.mcp).sort(), ['local_tools', 'mine', 'open', 'orion', 'secure']);
  assert.equal(openCode.mcp.secure.type, 'remote');
  assert.deepEqual(openCode.mcp.local_tools.command, [process.execPath, ...privateArgs]);

  assert.throws(() => orionMcps.museOrionMcpServers(run.servers), /Muse does not support HTTP MCP servers: @open, @secure/);
  assert.deepEqual(Object.keys(orionMcps.museOrionMcpServers(run.servers.filter((server) => server.transport === 'stdio'))), ['local_tools']);

  const builtIn = {
    name: 'durango', transport: 'http', url: 'https://mcp.durango.sh/mcp',
    headers: { Authorization: 'Bearer dgo_fixture' }, builtinDurango: true,
  };
  // Exercise the on-demand path without a real generation or device key.
  {
    const { createOnDemandMcps } = await import('../src/main/mcp-on-demand.js');
    const calls = [];
    const apps = createOnDemandMcps([builtIn], {
      connect: async (server) => {
        assert.equal(server.headers.Authorization, 'Bearer dgo_fixture');
        return {
          listTools: async () => ({ tools: [{ name: 'generate_video', inputSchema: { type: 'object' } }] }),
          callTool: async (request, _schema, options) => {
            calls.push({ request, options });
            return { content: [{ type: 'text', text: 'job_id' }] };
          },
          close: async () => {},
        };
      },
    });
    const request = { app: 'durango', tool: 'generate_video', arguments: { prompt: 'fixture' } };
    assert.equal((await apps.call(request, { accessMode: 'read-only' })).ok, false);
    assert.equal(calls.length, 0);
    assert.match((await apps.load({ apps: ['durango'] })).text, /generate_video/);
    assert.equal((await apps.call(request)).text, 'job_id');
    assert.equal(calls.length, 1);
    assert.ok(calls[0].options.timeout > 600_000);
    assert.deepEqual(calls[0].request.arguments, request.arguments);
    await apps.close();
  }
  // The built-in model bridge handles project files without exposing the
  // machine's filesystem to saved connectors or embedded MCP Apps.
  {
    const { createOnDemandMcps } = await import('../src/main/mcp-on-demand.js');
    const root = path.join(testRoot, 'media');
    await fs.mkdir(root);
    await fs.writeFile(path.join(root, 'frame.png'), 'frame');
    await fs.symlink(testRoot, path.join(root, 'outside'));
    await fs.writeFile(path.join(testRoot, 'outside.png'), 'outside');
    const calls = [];
    const transfers = [];
    const tools = ['generate_video', 'wait_for_job', 'upload_image', 'upload_video', 'studio_frame'].map((name) =>
      ({ name, inputSchema: { type: 'object', properties: { source_images: {}, source: {} } } }));
    const connect = async () => ({
      listTools: async () => ({ tools }),
      callTool: async (request) => {
        calls.push(request);
        if (request.name === 'studio_frame') {
          return { content: [{ type: 'text', text: '{"scene":1}' }, { type: 'image', mimeType: 'image/jpeg', data: '/9j/2Q==' }] };
        }
        const job = request.name === 'generate_video' ? { id: 'job', status: 'running' }
          : { id: 'job', status: 'completed', data: [{ id: 'v1', url: 'https://example.invalid/' }, { id: 'v2' }] };
        return { content: [{ type: 'text', text: JSON.stringify(job) }] };
      },
      close: async () => {},
    });
    const originalFetch = globalThis.fetch;
    const apps = createOnDemandMcps([builtIn], { connect, mediaRoot: root });
    const invoke = (tool, args, opts) => apps.call({ app: 'durango', tool, arguments: args }, opts);
    try {
      globalThis.fetch = async (url, options) => {
        transfers.push({ url, options });
        if (options.body) return Response.json({ id: 'uploaded' });
        if (url.endsWith('/v2')) return new Response('not available', { status: 503 });
        return new Response('video', { headers: { 'content-type': 'video/mp4' } });
      };
      const saved = createOnDemandMcps([{ ...builtIn, builtinDurango: false }], { connect, mediaRoot: root });
      assert.doesNotMatch((await saved.load({ apps: ['durango'] })).text, /download_video|output_path/);
      await saved.close();
      const loaded = await apps.load({ apps: ['durango'] });
      assert.match(loaded.text, /download_video/);
      assert.match(loaded.text, /output_path/);
      assert.equal((await apps.listToolsForApp('durango')).some((t) => t.name === 'download_video'), false);
      assert.equal((await invoke('download_video', { video_id: 'v1' }, { accessMode: 'read-only' })).ok, false);
      assert.equal((await invoke('download_video', { video_id: '../v1' })).ok, false);
      assert.equal((await invoke('generate_video', { output_path: 'outside/clip.mp4' })).ok, false);
      assert.equal((await invoke('generate_video', { source_images: ['outside/outside.png'] })).ok, false);
      assert.equal((await invoke('upload_image', { source: '../outside.png' })).ok, false);
      assert.equal(calls.length + transfers.length, 0);
      const queued = await invoke('generate_video', { source_images: ['frame.png', 'https://example.org/end.png'], output_path: 'clip.mp4' });
      assert.equal(queued.ok, true, queued.text);
      assert.deepEqual(calls[0].arguments, { source_images: ['data:image/png;base64,ZnJhbWU=', 'https://example.org/end.png'] });
      const done = await invoke('wait_for_job', { id: 'job', kind: 'video_generation' });
      const result = JSON.parse(done.text);
      assert.equal(result.files[0].bytes, 5);
      assert.match(result.download_error, /503/);
      assert.match(result.next_step, /download_video/);
      assert.equal(result.data[1].id, 'v2');
      assert.equal(await fs.readFile(path.join(root, 'clip.mp4'), 'utf8'), 'video');
      assert.equal((await invoke('generate_video', { output_path: 'clip.mp4' })).ok, false);
      assert.equal((await invoke('download_video', { video_id: 'v1', output_path: 'clip.mp4' })).ok, false);
      assert.equal(calls.length, 2);
      assert.equal(transfers.length, 2);
      assert.equal((await invoke('download_video', { video_id: 'v1' })).ok, true);
      const frame = { campaign_id: 'launch', scene: 1, mode: 'poster', output_path: 'poster.jpg' };
      assert.equal((await invoke('studio_frame', frame, { accessMode: 'read-only' })).ok, false);
      assert.equal((await invoke('studio_frame', { ...frame, output_path: 'outside/escape.jpg' })).ok, false);
      assert.equal((await invoke('studio_frame', { ...frame, output_path: 'poster.js' })).ok, false);
      assert.equal(calls.length, 2);
      const poster = await invoke('studio_frame', frame);
      assert.equal(poster.ok, true, poster.text);
      assert.deepEqual(calls.at(-1).arguments, { campaign_id: 'launch', scene: 1, mode: 'poster', size: 'full' });
      assert.equal(JSON.parse(poster.text).file, await fs.realpath(path.join(root, 'poster.jpg')));
      assert.equal((await fs.readFile(path.join(root, 'poster.jpg'))).toString('base64'), '/9j/2Q==');
      assert.equal((await invoke('studio_frame', frame)).ok, false);
      assert.equal(calls.length, 3);
      for (const [tool, source] of [['upload_image', 'frame.png'], ['upload_video', 'clip.mp4']]) {
        const upload = await invoke(tool, { source, folder_id: 'f1' });
        assert.equal(upload.ok, true, upload.text);
        const form = transfers.at(-1).options.body;
        assert.equal(form.get('folder_id'), 'f1');
        assert.equal(form.get('file').name, source);
        assert.equal(form.get('file').size, 5);
      }
      for (const { url, options } of transfers) {
        assert.equal(new URL(url).origin, 'https://durango.sh');
        assert.equal(options.headers.Authorization, 'Bearer dgo_fixture');
        assert.equal(options.redirect, 'error');
      }
      assert.equal((await fs.readdir(root)).some((name) => name.endsWith('.part')), false);
    } finally {
      globalThis.fetch = originalFetch;
      await apps.close();
    }
  }
  // Search a large catalog without connecting unrelated apps or exposing
  // app-only tools, even through the index and fallback paths.
  {
    const { createOnDemandMcps } = await import('../src/main/mcp-on-demand.js');
    const connections = [];
    let listings = 0;
    const catalog = [
      { name: 'internal_email', _meta: { ui: { visibility: ['app'] } } },
      { name: 'search_emails', inputSchema: { type: 'object', required: ['q'] } },
      { name: 'get_email_events', description: 'Delivery events for a message.', inputSchema: { type: 'object' } },
      { name: 'bulk_export', inputSchema: { type: 'object', description: 'x'.repeat(9000) } },
      ...Array.from({ length: 50 }, (_, i) => ({ name: 'other_' + i, description: 'x'.repeat(1000) })),
    ];
    const apps = createOnDemandMcps([{ name: 'mail' }, { name: 'other' }], {
      connect: async ({ name }) => {
        connections.push(name);
        return {
          listTools: async () => { listings++; return { tools: catalog }; },
          callTool: async ({ name }) => ({ content: [{ type: 'text', text: name }] }),
          close: async () => {},
        };
      },
    });
    const lookup = async (query) => {
      const result = await apps.load({ apps: ['mail'], query });
      assert.ok(result.ok);
      assert.doesNotMatch(result.text, /internal_email/);
      return JSON.parse(result.text).apps[0];
    };
    try {
      assert.match((await apps.load({ query: 'email' })).text, /mail, other/);
      assert.deepEqual(connections, []);
      const [hit, index] = await Promise.all([lookup('EMAIL delivery'), lookup()]);
      assert.deepEqual(hit.tools, [catalog[2], catalog[1]]);
      assert.equal(index.available.length, 53);
      assert.deepEqual(index.tools, []);
      assert.deepEqual((await lookup('export')).moreMatches, ['bulk_export']);
      assert.deepEqual((await lookup('bulk_export')).tools, [catalog[3]], 'exact lookup returns the entire large schema');
      assert.equal((await lookup('other')).moreMatches.length, 48);
      assert.deepEqual((await lookup('other_49, other_1')).tools.map(t => t.name), ['other_1', 'other_49']);
      assert.equal((await lookup('internal_email')).noMatches, true);
      assert.equal((await apps.call({ app: 'mail', tool: 'get_email_events' })).text, 'get_email_events');
      assert.deepEqual(connections, ['mail']);
      assert.equal(listings, 1);
    } finally {
      await apps.close();
    }
  }
  // --- Bridge providers: the run's servers load on demand through `orion` ---------------
  {
    const net = await import('node:net');
    const registration = await registerMcpBridgeForRun({
      getSender: () => null, threadId: 'on-demand', runId: 'on-demand', projectPath: testRoot,
      providerId: 'kimi', accessMode: 'full-access', userServers: [...run.servers, builtIn],
    });
    assert.ok(registration, 'bridge registered');
    try {
      assert.deepEqual(registration.userServers, [], 'provider intakes get only the bridge');
      assert.deepEqual(registration.onDemandAppNames, [...run.servers, builtIn].map((server) => server.name));
      assert.equal(registration.pluginDir, null, 'non-plugin providers skip writing per-run plugin files');
      const cursorRegistration = await registerMcpBridgeForRun({
        getSender: () => null, threadId: 'on-demand-cursor', runId: 'on-demand-cursor', projectPath: testRoot,
        providerId: 'cursor', accessMode: 'full-access', userServers: run.servers,
      });
      assert.ok(cursorRegistration?.pluginDir, 'cursor registration writes a run plugin directory');
      try {
        const pluginJson = JSON.parse(await fs.readFile(path.join(cursorRegistration.pluginDir, '.mcp.json'), 'utf8'));
        assert.deepEqual(Object.keys(pluginJson.mcpServers), ['orion'], 'the run plugin carries no user servers');
      } finally {
        cursorRegistration.release();
      }
      const ask = (tool, args = {}) => new Promise((resolve, reject) => {
        const socket = net.connect(registration.socketPath);
        let buffer = '';
        socket.on('connect', () => socket.write(`${JSON.stringify({ id: 1, token: registration.token, tool, args })}\n`));
        socket.on('data', (chunk) => {
          buffer += chunk;
          const newline = buffer.indexOf('\n');
          if (newline !== -1) { socket.destroy(); resolve(JSON.parse(buffer.slice(0, newline))); }
        });
        socket.on('error', reject);
      });
      const listed = await ask('__tools');
      const toolNames = listed.tools.map((tool) => tool.name);
      assert.ok(toolNames.includes('load_tools') && toolNames.includes('call_app_tool'));
      assert.match(listed.tools.find((tool) => tool.name === 'load_tools').description, /open/);
      assert.match((await ask('load_tools', {})).text, /Apps you can load: .*open/);
      assert.match(listed.tools.find((tool) => tool.name === 'load_tools').description, /generate_video/);
      assert.match((await ask('load_tools', {})).text, /generate_image/);
      assert.doesNotMatch(JSON.stringify(listed), /dgo_fixture/);
      const loadedOpen = await ask('load_tools', { apps: ['@open', 'missing'] });
      assert.equal(loadedOpen.ok, true, loadedOpen.text);
      const payload = JSON.parse(loadedOpen.text);
      assert.deepEqual(payload.apps[0].tools.map((tool) => tool.name), ['echo']);
      assert.equal(payload.apps[0].tools[0].inputSchema.type, 'object');
      assert.deepEqual(payload.notConnected, ['missing']);
      const echoed = await ask('call_app_tool', { app: 'open', tool: 'echo', arguments: { text: 'hi there' } });
      assert.equal(echoed.ok, true, echoed.text);
      assert.equal(echoed.text, 'hi there');
      assert.deepEqual(echoed.content, [{ type: 'text', text: 'hi there' }]);
      // Calling before loading connects on first use.
      const securely = await ask('call_app_tool', { app: 'secure', tool: 'echo', arguments: { text: 'auth ok' } });
      assert.equal(securely.text, 'auth ok', 'the resolved sign-in headers reach the server');
      assert.match((await ask('call_app_tool', { app: 'open', tool: 'nope' })).text, /no tool named nope/);
      assert.match((await ask('call_app_tool', { app: 'ghost', tool: 'echo' })).text, /Not connected: ghost/);
    } finally {
      registration.release();
    }
    // Bot tools bridge (`durango_bot`, Codex/Antigravity/Grok/Muse bot replies):
    // exposes bot tools plus on-demand `load_tools` and `call_app_tool` for
    // Durango account connectors and Durango Code MCP servers.
    const botBridge = await registerBotToolsBridge({
      tools: [{ name: 'list_machines', description: 'List machines', inputSchema: { type: 'object', properties: {} } }],
      call: async (name) => ({ ok: true, text: `bot:${name}` }),
      userServers: run.servers,
    });
    assert.ok(botBridge, 'bot tools bridge registered');
    try {
      const socketPath = botBridge.args[botBridge.args.indexOf('--socket') + 1];
      const askBot = (tool, args = {}) => new Promise((resolve, reject) => {
        const socket = net.connect(socketPath);
        let buffer = '';
        socket.on('connect', () => socket.write(`${JSON.stringify({ id: 1, token: botBridge.token, tool, args })}\n`));
        socket.on('data', (chunk) => {
          buffer += chunk;
          const newline = buffer.indexOf('\n');
          if (newline !== -1) { socket.destroy(); resolve(JSON.parse(buffer.slice(0, newline))); }
        });
        socket.on('error', reject);
      });
      const botListed = await askBot('__tools');
      assert.deepEqual(
        botListed.tools.map((tool) => tool.name),
        ['list_machines', 'load_tools', 'call_app_tool']
      );
      assert.doesNotMatch(
        botListed.tools.find((tool) => tool.name === 'call_app_tool').description,
        /request_secret/,
        'bot call_app_tool description omits thread-only request_secret hint'
      );
      const botLoaded = await askBot('load_tools', { apps: ['secure'] });
      assert.equal(botLoaded.ok, true, botLoaded.text);
      assert.match(botLoaded.text, /echo/);
      const botCalled = await askBot('call_app_tool', { app: 'secure', tool: 'echo', arguments: { text: 'bot auth ok' } });
      assert.equal(botCalled.ok, true, botCalled.text);
      assert.equal(botCalled.text, 'bot auth ok');
      const botOwn = await askBot('list_machines', {});
      assert.equal(botOwn.text, 'bot:list_machines');
    } finally {
      botBridge.release();
    }
    const readOnly = await registerMcpBridgeForRun({
      getSender: () => null, threadId: 'on-demand-ro', runId: 'on-demand-ro', projectPath: testRoot,
      providerId: 'kimi', accessMode: 'read-only', userServers: run.servers,
    });
    try {
      const session = (await import('../src/main/mcp-bridge.js')).mcpBridgeSessions.get(readOnly.token);
      assert.match((await session.onDemandMcps.call({ app: 'open', tool: 'echo', arguments: { text: 'x' } }, { accessMode: 'read-only' })).text, /Read only/);
    } finally {
      readOnly.release();
    }
    const quiet = await registerMcpBridgeForRun({
      getSender: () => null, threadId: 'on-demand-none', runId: 'on-demand-none', projectPath: testRoot,
      providerId: 'kimi', accessMode: 'full-access', userServers: [],
    });
    try {
      const session = (await import('../src/main/mcp-bridge.js')).mcpBridgeSessions.get(quiet.token);
      assert.deepEqual(session.onDemandMcps.names(), [], 'no servers: no load_tools');
      // Kimi sends every listed tool's definition with each request: the
      // shim lists summaries (mcp-bridge-shim.cjs --compact-tools).
      assert.ok(quiet.args.includes('--compact-tools'));
      assert.ok(!quiet.args.includes('--instructions'));
    } finally {
      quiet.release();
    }
    // Codex, Grok and Cursor defer MCP tools themselves: the full list. Codex
    // also gets the server's one-line description for its namespace line.
    for (const providerId of ['codex', 'grok', 'cursor']) {
      const native = await registerMcpBridgeForRun({
        getSender: () => null, threadId: `native-${providerId}`, runId: `native-${providerId}`, projectPath: testRoot,
        providerId, accessMode: 'full-access', userServers: [],
      });
      try {
        assert.ok(!native.args.includes('--compact-tools'), providerId);
        assert.equal(native.args.includes('--instructions'), providerId === 'codex', providerId);
      } finally {
        native.release();
      }
    }
  }

  // Negotiate a fake ACP agent through the real driver. Unsupported transports
  // must fail before session creation or resume; supported HTTP is passed intact.
  for (const httpSupport of [undefined, false, true]) {
    for (const resumeSessionId of [undefined, 'existing']) {
      const requests = [];
      const failures = [];
      let driver;
      driver = createKimiAcpDriver({
        child: { stdin: { write: (line) => {
          const request = JSON.parse(line);
          requests.push(request);
          const response = request.method === 'initialize'
            ? { result: { agentCapabilities: { mcpCapabilities: { http: httpSupport } } } }
            : { error: { message: 'fixture stopped after session request' } };
          queueMicrotask(() => driver.handleMessage({ id: request.id, ...response }));
        } } },
        cwd: testRoot, model: { slug: 'test' }, promptText: 'test', resumeSessionId,
        mcpServers: acp, callbacks: { onFatal: (message) => failures.push(message), onResumeFallback: () => {} },
      });
      await driver.start();
      if (httpSupport === true) {
        assert.deepEqual(requests[1].params.mcpServers, acp);
        assert.equal(requests[1].method, resumeSessionId ? 'session/load' : 'session/new');
      } else {
        assert.deepEqual(requests.map((request) => request.method), ['initialize']);
        assert.match(failures[0], /does not support HTTP MCP servers: @open, @secure/);
      }
    }
  }

  // Servers shared from Codex can depend on cwd for both their script and
  // data files. Exercise every provider's launch config from another folder,
  // including literal shell metacharacters, with real MCP stdio traffic.
  const serverCwd = path.join(testRoot, "server ' $(literal) folder");
  await fs.mkdir(serverCwd);
  await fs.writeFile(path.join(serverCwd, 'data.txt'), 'relative data');
  await fs.writeFile(path.join(serverCwd, 'server.mjs'), `
import fs from 'node:fs/promises';
import { McpServer } from ${JSON.stringify(path.join(sdkRoot, 'mcp.js'))};
import { StdioServerTransport } from ${JSON.stringify(path.join(sdkRoot, 'stdio.js'))};
const server = new McpServer({ name: 'cwd-test', version: '1.0.0' });
server.registerTool('inspect', {}, async () => ({ content: [{ type: 'text', text: JSON.stringify({
  cwd: process.cwd(), args: process.argv.slice(2), data: await fs.readFile('data.txt', 'utf8'),
  secret: process.env.TEST_SECRET, runAsNode: process.env.ELECTRON_RUN_AS_NODE ?? null, pid: process.pid,
}) }] }));
await server.connect(new StdioServerTransport());
`);
  const literalArg = `space ' " $(not-a-command) & ;`;
  const cwdServer = {
    name: 'cwd-test', transport: 'stdio', command: 'node', args: ['server.mjs', literalArg],
    env: { TEST_SECRET: 'cwd-secret' }, cwd: serverCwd,
  };
  const acpCwd = orionMcps.acpOrionMcpServers([cwdServer])[0];
  const openCodeCwd = orionMcps.openCodeOrionMcpServers([cwdServer])['cwd-test'];
  const cwdConfigs = {
    claude: orionMcps.claudeOrionMcpServers([cwdServer])['cwd-test'],
    codex: orionMcps.codexOrionMcpServers([cwdServer])['cwd-test'],
    plugin: orionMcps.pluginOrionMcpServers([cwdServer])['cwd-test'],
    acp: { ...acpCwd, env: Object.fromEntries(acpCwd.env.map(({ name, value }) => [name, value])) },
    opencode: { command: openCodeCwd.command[0], args: openCodeCwd.command.slice(1), env: openCodeCwd.environment },
    muse: orionMcps.museOrionMcpServers([cwdServer])['cwd-test'],
  };
  for (const [provider, config] of Object.entries(cwdConfigs)) {
    const client = new Client({ name: 'cwd-regression', version: '1.0.0' });
    const transport = new StdioClientTransport({ ...config, cwd: config.cwd ?? testRoot, stderr: 'pipe' });
    try {
      await client.connect(transport);
      const result = await client.callTool({ name: 'inspect', arguments: {} });
      const observed = JSON.parse(result.content[0].text);
      assert.equal(await fs.realpath(observed.cwd), await fs.realpath(serverCwd), provider);
      assert.deepEqual(observed.args, [literalArg], provider);
      assert.equal(observed.data, 'relative data', provider);
      assert.equal(observed.secret, 'cwd-secret', provider);
      assert.equal(observed.runAsNode, process.env.ELECTRON_RUN_AS_NODE ?? null, provider);
      if (provider === 'claude') {
        // A provider stopping the launcher must also terminate the MCP child.
        const closed = new Promise((resolve) => { transport.onclose = resolve; });
        process.kill(transport.pid, 'SIGTERM');
        await closed;
        assert.throws(() => process.kill(observed.pid, 0), { code: 'ESRCH' });
      }
    } finally {
      await client.close();
    }
  }

  // --- Claude: servers load on demand (orion load_tools), keeping `orion` ----------------
  const calls = [];
  const session = {
    orionMcpServer: { type: 'sdk', name: 'orion' },
    loadedMcpServers: [],
    query: {
      setMcpServers: async (value) => {
        calls.push(value);
        return { added: Object.keys(value), removed: [], errors: {} };
      },
    },
  };
  await syncClaudeOrionMcpServers(session, orionMcps.claudeOrionMcpServers([builtIn]));
  assert.match(loadToolsDescription(session), /generate_video/);
  assert.doesNotMatch(loadToolsDescription(session), /dgo_fixture/);
  assert.deepEqual(await syncClaudeOrionMcpServers(session, {}), {}, 'no Orion MCPs: no control request');
  assert.deepEqual(await syncClaudeOrionMcpServers(session, claude), {});
  assert.equal(calls.length, 0, 'a turn never connects servers the agent has not loaded');
  for (const name of Object.keys(claude)) assert.match(loadToolsDescription(session), new RegExp(name));
  assert.match(await loadClaudeOrionMcpServers(session, []), new RegExp(`Apps you can load: ${Object.keys(claude).join(', ')}`));
  assert.equal(calls.length, 0, 'listing apps connects nothing');
  assert.match(await loadClaudeOrionMcpServers(session, ['@open', 'nope']), /Loaded open[\s\S]*Not connected: nope/);
  assert.deepEqual(Object.keys(calls[0]).sort(), ['open', 'orion'], 'only the requested server is connected');
  assert.equal(calls[0].orion, session.orionMcpServer);
  await syncClaudeOrionMcpServers(session, claude);
  assert.equal(calls.length, 1, 'an unchanged loaded set is not re-sent on the next turn');
  await Promise.all([loadClaudeOrionMcpServers(session, ['secure']), loadClaudeOrionMcpServers(session, ['local_tools'])]);
  assert.deepEqual(Object.keys(calls.at(-1)).sort(), ['local_tools', 'open', 'orion', 'secure'], 'concurrent loads are queued, not lost');
  await syncClaudeOrionMcpServers(session, { open: claude.open });
  assert.deepEqual(Object.keys(calls.at(-1)).sort(), ['open', 'orion'], 'switching a loaded server off unloads it');
  const callsBefore = calls.length;
  await syncClaudeOrionMcpServers(session, { open: { ...claude.open, headers: { Authorization: 'Bearer refreshed' } } });
  assert.equal(calls.length, callsBefore + 1, 'a loaded server whose sign-in changed is reconnected');
  await syncClaudeOrionMcpServers(session, {});
  assert.deepEqual(Object.keys(calls.at(-1)), ['orion'], 'detaching unloads the server but keeps Orion tools');

  const failing = { orionMcpServer: {}, loadedMcpServers: [], orionMcpServers: { open: claude.open } };
  failing.query = { setMcpServers: async () => ({ errors: { open: 'boom' } }) };
  assert.match(await loadClaudeOrionMcpServers(failing, ['open']), /Could not connect open: boom/);
  assert.deepEqual(failing.loadedMcpServers, [], 'a failed load is not kept');
  let recoveredCalls = 0;
  failing.query.setMcpServers = async () => { recoveredCalls++; return { errors: {} }; };
  assert.match(await loadClaudeOrionMcpServers(failing, ['open']), /Loaded open/);
  assert.equal(recoveredCalls, 1, 'a failed load is retried');
  failing.query.setMcpServers = async () => { throw new Error('control channel failed'); };
  failing.orionMcpServers = { open: claude.open, secure: claude.secure };
  assert.match(await loadClaudeOrionMcpServers(failing, ['secure']), /Could not load secure: control channel failed/);
  assert.deepEqual(failing.loadedMcpServers, ['open'], 'a thrown load keeps what was loaded before');
  failing.query.setMcpServers = async () => { recoveredCalls++; return { errors: {} }; };
  await syncClaudeOrionMcpServers(failing, failing.orionMcpServers);
  assert.equal(recoveredCalls, 2, 'after a failed control request the next turn resynchronizes');
  failing.query.setMcpServers = async () => { throw new Error('control channel failed'); };
  await assert.rejects(syncClaudeOrionMcpServers(failing, {}), /control channel failed/);
  failing.query.setMcpServers = async () => { recoveredCalls++; return { errors: {} }; };
  await syncClaudeOrionMcpServers(failing, {});
  assert.equal(recoveredCalls, 3, 'failed detaches are retried even when the desired set is empty');

  // A real turn must dispose the session and never enqueue a prompt if the
  // old MCP set could not be removed, including a control request timeout.
  for (const failure of ['reject', 'timeout', 'partial-removal']) {
    const sender = { isDestroyed: () => false, send() {} };
    const input = { threadId: `detach-${failure}`, projectPath: testRoot, prompt: 'next turn', accessMode: 'full-access', orionMcpServers: {} };
    const model = { providerId: 'claude', slug: 'claude-sonnet-4-6' };
    const live = createClaudeSdkSession({ sender, threadId: input.threadId, projectPath: testRoot, model, input });
    live.orionMcpServers = { open: claude.open };
    live.loadedMcpServers = ['open'];
    live.liveMcpNames = ['open'];
    live.orionMcpKey = JSON.stringify(live.orionMcpServers);
    live.orionMcpServer = {};
    live.query = { setMcpServers: async () => {
      if (failure === 'timeout') return new Promise(() => {});
      if (failure === 'partial-removal') return { errors: { open: 'could not unload' } };
      throw new Error('control channel failed');
    } };
    let prompts = 0;
    live.pushUserMessage = () => { prompts++; };
    claudeSdkSessions.set(input.threadId, live);
    const originalSetTimeout = globalThis.setTimeout;
    try {
      globalThis.setTimeout = (callback, ms, ...args) => originalSetTimeout(callback, ms === 20_000 ? 20 : ms, ...args);
      const result = await runClaudeSdkTurn({ sender, input, model, runId: input.threadId, initialSnapshot: null });
      assert.equal(result.ok, false, failure);
      assert.match(result.error, /synchronize MCP/);
      assert.equal(live.disposed, true);
      assert.equal(live.abortController.signal.aborted, true);
      assert.equal(prompts, 0);
      assert.equal(claudeSdkSessions.has(input.threadId), false);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
      claudeSdkSessions.delete(input.threadId);
      terminatingClaudeSdkSessions.delete(input.threadId);
    }
  }

  // --- Add cancellation: early startup, browser wait, and late tool discovery -------
  const registryBeforeCancel = await fs.readFile(process.env.ORION_MCPS_PATH, 'utf8');
  const credentialsBeforeCancel = await fs.readFile(credentialsPath, 'utf8');
  const earlyAdd = orionMcps.addOrionMcp({
    operationId: 'cancel-early', nickname: 'cancel-early', url: `${origin}/secure/mcp`,
  });
  orionMcps.cancelOrionMcpSignIn(undefined, 'cancel-early');
  assert.equal((await earlyAdd).ok, false, 'Cancel works before the first async read finishes');

  const originalOpenExternal = shell.openExternal;
  let browserOpened;
  const browserReady = new Promise(resolve => { browserOpened = resolve; });
  shell.openExternal = async url => { browserOpened(url); };
  try {
    const browserAdd = orionMcps.addOrionMcp({
      operationId: 'cancel-browser', nickname: 'cancel-browser', url: `${origin}/secure/mcp`,
    });
    await browserReady;
    orionMcps.cancelOrionMcpSignIn(undefined, 'unrelated-operation');
    // An unrelated operation must not cancel this listener or its credentials.
    orionMcps.cancelOrionMcpSignIn(undefined, 'cancel-browser');
    const result = await browserAdd;
    assert.equal(result.ok, false);
    assert.match(result.error, /cancelled/i);
  } finally {
    shell.openExternal = originalOpenExternal;
  }

  for (const method of ['initialize', 'tools/list']) {
    let requestStarted;
    let releaseRequest;
    const started = new Promise(resolve => { requestStarted = resolve; });
    const held = new Promise(resolve => { releaseRequest = resolve; });
    holdMcpRequest = async body => {
      if (body?.method === method) {
        requestStarted();
        await held;
      }
    };
    try {
      const pending = orionMcps.addOrionMcp({
        operationId: 'cancel-probe', nickname: 'cancel-probe', url: `${origin}/open/mcp`,
      });
      await started;
      orionMcps.cancelOrionMcpSignIn(undefined, 'cancel-probe');
      const result = await pending;
      assert.equal(result.ok, false, `Cancel during ${method} must stop the add`);
      assert.match(result.error, /cancelled/i);
    } finally {
      holdMcpRequest = null;
      releaseRequest();
    }
  }
  assert.equal(await fs.readFile(process.env.ORION_MCPS_PATH, 'utf8'), registryBeforeCancel);
  assert.equal(await fs.readFile(credentialsPath, 'utf8'), credentialsBeforeCancel, 'cancelled adds leave no credentials');

  // --- Credential failures preserve both files and surface an error ----------------
  for (const unreadable of [
    '{broken',
    JSON.stringify({ version: 1, encrypted: false }),
    JSON.stringify({ version: 1, encrypted: false, value: '[]' }),
    JSON.stringify({ version: 1, encrypted: true, value: 'unavailable-keychain' }),
  ]) {
    await fs.writeFile(credentialsPath, unreadable);
    try {
      assert.equal((await orionMcps.listOrionMcps()).ok, false);
      assert.equal((await orionMcps.removeOrionMcp({ id: local.server.id })).ok, false);
      assert.equal((await orionMcps.addOrionMcp({ nickname: 'blocked', url: `${origin}/open/mcp` })).ok, false);
      assert.equal(await fs.readFile(credentialsPath, 'utf8'), unreadable, 'failed writes preserve the original bytes');
      assert.equal(await fs.readFile(process.env.ORION_MCPS_PATH, 'utf8'), registryBeforeCancel);
    } finally {
      await fs.writeFile(credentialsPath, credentialsBeforeCancel);
    }
  }
  const originalReadFile = fs.readFile;
  fs.readFile = async (target, ...args) => {
    if (target === credentialsPath) throw Object.assign(new Error('Access denied'), { code: 'EACCES' });
    return originalReadFile(target, ...args);
  };
  try {
    assert.equal((await orionMcps.removeOrionMcp({ id: local.server.id })).ok, false);
  } finally {
    fs.readFile = originalReadFile;
  }
  assert.equal(await fs.readFile(credentialsPath, 'utf8'), credentialsBeforeCancel);
  assert.equal(await fs.readFile(process.env.ORION_MCPS_PATH, 'utf8'), registryBeforeCancel);

  // Registry failures must have the same preservation guarantee as credentials.
  const registryPath = process.env.ORION_MCPS_PATH;
  for (const unreadable of [
    '{broken', '{}', '[]',
    JSON.stringify({ version: 1, servers: [null] }),
    JSON.stringify({ version: 2, servers: [] }),
  ]) {
    await fs.writeFile(registryPath, unreadable);
    try {
      assert.equal((await orionMcps.listOrionMcps()).ok, false);
      assert.equal((await orionMcps.removeOrionMcp({ id: local.server.id })).ok, false);
      assert.equal((await orionMcps.updateOrionMcp({ id: local.server.id, enabled: true })).ok, false);
      assert.equal((await orionMcps.reconnectOrionMcp({ id: local.server.id })).ok, false);
      assert.equal((await orionMcps.addOrionMcp({ nickname: 'blocked', url: `${origin}/open/mcp` })).ok, false);
      assert.equal(await fs.readFile(registryPath, 'utf8'), unreadable);
      assert.equal(await fs.readFile(credentialsPath, 'utf8'), credentialsBeforeCancel);
    } finally {
      await fs.writeFile(registryPath, registryBeforeCancel);
    }
  }
  fs.readFile = async (target, ...args) => {
    if (target === registryPath) throw Object.assign(new Error('Access denied'), { code: 'EACCES' });
    return originalReadFile(target, ...args);
  };
  try {
    assert.equal((await orionMcps.listOrionMcps()).ok, false);
    assert.equal((await orionMcps.removeOrionMcp({ id: local.server.id })).ok, false);
    assert.equal((await orionMcps.addOrionMcp({ nickname: 'blocked', url: `${origin}/open/mcp` })).ok, false);
  } finally {
    fs.readFile = originalReadFile;
  }
  assert.equal(await fs.readFile(registryPath, 'utf8'), registryBeforeCancel);
  assert.equal(await fs.readFile(credentialsPath, 'utf8'), credentialsBeforeCancel);

  // --- Removal -----------------------------------------------------------------------------
  // A pending refresh must not resurrect credentials after deletion, and must
  // settle without waiting for the authorization server's held response.
  const beforeRemoval = JSON.parse(JSON.parse(await fs.readFile(credentialsPath, 'utf8')).value);
  beforeRemoval[secure.server.id].oauth.obtainedAt = 0;
  await fs.writeFile(credentialsPath, JSON.stringify({ ...stored, value: JSON.stringify(beforeRemoval) }));
  let removalRefreshStarted;
  let releaseRemovalRefresh;
  const startedRemovalRefresh = new Promise((resolve) => { removalRefreshStarted = resolve; });
  const heldRemovalRefresh = new Promise((resolve) => { releaseRemovalRefresh = resolve; });
  holdRefreshRequest = async () => { removalRefreshStarted(); await heldRemovalRefresh; };
  try {
    const refreshing = orionMcps.resolveOrionMcpsForRun([secure.server.id]);
    await startedRemovalRefresh;
    assert.deepEqual(await orionMcps.removeOrionMcp({ id: secure.server.id }), { ok: true });
    const result = await Promise.race([
      refreshing,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Removed refresh did not settle')), 2000)),
    ]);
    assert.ok(!result.servers.some((server) => server.name === 'secure'));
    releaseRemovalRefresh();
    await new Promise((resolve) => setTimeout(resolve, 30));
  } finally {
    releaseRemovalRefresh();
    holdRefreshRequest = null;
  }
  const finalCredentials = JSON.parse(JSON.parse(await fs.readFile(credentialsPath, 'utf-8')).value);
  assert.equal(finalCredentials[secure.server.id], undefined, 'removal deletes stored tokens');
  assert.deepEqual(
    (await orionMcps.resolveOrionMcpsForRun([secure.server.id])).servers.map((server) => server.name),
    ['open'],
    'attachments to removed servers are ignored'
  );

  // --- main.js wiring --------------------------------------------------------------------------
  const mainSource = await fs.readFile(new URL('../src/main/ipc/agent-turns.js', import.meta.url), 'utf-8');
  const runTurnSource = mainSource.slice(
    mainSource.indexOf("ipcMain.handle('agent:runTurn'"),
    mainSource.indexOf("ipcMain.handle('agent:steerTurn'")
  );
  // Execute the actual launch block: a missing shared lease and a failed
  // live connection both fall back directly without changing shell context.
  const shellContextStart = runTurnSource.indexOf('    const codexHasProcessArgs =');
  const shellContextEnd = runTurnSource.indexOf('    let runtimeInput =', shellContextStart);
  const launchStart = runTurnSource.indexOf('    const persistentCodexAppServer =');
  const launchEnd = runTurnSource.indexOf("    let stderr = '';", launchStart);
  assert.ok(shellContextStart >= 0 && shellContextEnd > shellContextStart);
  assert.ok(launchStart >= 0 && launchEnd > launchStart);
  const captureLaunch = new Function('input', 'useCodexAppServer', 'forceDirectCodexAppServer', 'codexAppServerLease', 'os', 'browserHost', `
    const model = { providerId: 'codex' };
    const runtimeInput = input;
    const useAcp = false;
    const resumeSessionId = null;
    const forkWithNativeFlag = false;
    const orionMcp = null;
    const openCodeConfig = null;
    const museConfigRoot = null;
    const fxLaunch = null;
    const usePersistentAntigravity = false;
    const antigravityLease = null;
    const antigravityEnv = {};
    const runAgentEnv = { DURANGO_MODEL: 'codex:gpt-5.6-sol' };
    const loginShell = '/bin/zsh';
    const process = { env: {} };
    const commandForModel = () => ['codex', 'app-server'];
    const shellQuote = (value) => value;
    const spawnSpecForArgv = (argv) => ({ command: argv[0], args: argv.slice(1), options: {} });
    const withClaudeEnv = (value) => value;
    const withLoginShellEnv = (value, opts) => ({ ...value, ...(opts?.overrides ?? {}) });
    const spawnCodexServerProcess = (_command, _args, options) => ({ kind: 'codex', options, once() {} });
    const spawn = (_command, _args, options) => ({ kind: 'exec', options });
    ${runTurnSource.slice(shellContextStart, shellContextEnd)}
    ${runTurnSource.slice(launchStart, launchEnd)}
    return child;
  `);
  const launchInput = { projectPath: path.join(testRoot, 'workspace') };
  const launchOs = { homedir: () => testRoot };
  const sharedChild = { kind: 'shared' };
  const sharedLease = { persistent: true, child: sharedChild };
  for (const [lease, forceDirect] of [
    [{ persistent: false, child: null }, false], // service unavailable at acquire
    [sharedLease, true], // existing connection failed; retry this turn directly
  ]) {
    const launched = captureLaunch(launchInput, true, forceDirect, lease, launchOs);
    assert.equal(launched.kind, 'codex');
    assert.equal(launched.options.cwd, testRoot, 'fallback must preserve the checked home-shell environment');
  }
  assert.equal(captureLaunch(launchInput, true, false, sharedLease, launchOs), sharedChild);
  const host = { close() {} };
  const isolated = captureLaunch(launchInput, true, false, null, launchOs, host);
  assert.equal(isolated.options.browserHost, host);
  assert.equal(isolated.options.cwd, testRoot);
  const customizedLaunch = captureLaunch({ ...launchInput, providerOptions: { extraArgs: '--profile work' } }, true, false, null, launchOs);
  assert.equal(customizedLaunch.options.cwd, launchInput.projectPath, 'customized runs retain their checked project-shell environment');
  assert.equal(captureLaunch(launchInput, false, false, null, launchOs).options.cwd, launchInput.projectPath, 'other launches still start in the project');
  // Per-run processes carry the thread's model for durango-code; the shared
  // Codex app-server gets it as per-thread config instead (codexAppServerConfig).
  assert.equal(captureLaunch(launchInput, false, false, null, launchOs).options.env.DURANGO_MODEL, 'codex:gpt-5.6-sol');
  assert.equal(captureLaunch(launchInput, true, true, { persistent: false, child: null }, launchOs).options.env.DURANGO_MODEL, undefined);
  const resolutionStart = runTurnSource.indexOf('    const orionMcps =');
  const resolutionEnd = runTurnSource.indexOf('    // Connectors from the Durango account join', resolutionStart);
  assert.ok(resolutionStart >= 0 && resolutionEnd > resolutionStart);
  const resolveStartup = new (Object.getPrototypeOf(async function () {}).constructor)(
    'input', 'startupController', 'startingAgentRuns', 'runId', 'resolveOrionMcpsForRun',
    runTurnSource.slice(resolutionStart, resolutionEnd) + '\nreturn orionMcps;',
  );
  const startupCredentialsBackup = await fs.readFile(credentialsPath, 'utf8');
  try {
    await fs.writeFile(credentialsPath, 'invalid-json');
    await assert.rejects(
      resolveStartup({}, new AbortController(), new Map(), 'failed-start', orionMcps.resolveOrionMcpsForRun),
      /saved MCP credentials/,
      'startup must propagate storage failures before invoking a provider',
    );
    const cancelled = new AbortController();
    cancelled.abort(new Error('cancelled'));
    assert.deepEqual(
      await resolveStartup({}, cancelled, new Map(), 'cancelled-start', orionMcps.resolveOrionMcpsForRun),
      { ok: true, runId: 'cancelled-start' },
      'cancelled startup keeps its existing terminal result',
    );
    assert.deepEqual(await resolveStartup({ aside: true }, new AbortController(), new Map(), 'aside', orionMcps.resolveOrionMcpsForRun), { servers: [], needsSignIn: [] });
  } finally {
    await fs.writeFile(credentialsPath, startupCredentialsBackup);
  }
  // Exercise the actual startup configuration block with unavailable plugin
  // support and failed registration/configuration, before any prompt is sent.
  const routing = await import('../src/main/thread-reader-routing.js');
  const bridgeStart = runTurnSource.indexOf('    const bridgeProvider = isMcpBridgeProvider(model.providerId);');
  const bridgeEnd = runTurnSource.indexOf('    let browserHost;', bridgeStart);
  assert.ok(bridgeStart >= 0 && bridgeEnd > bridgeStart);
  const prepareBridge = new (Object.getPrototypeOf(async function () {}).constructor)(
    'model', 'input', 'orionMcps', 'accountMcps', 'codexMcpServers', 'isMcpBridgeProvider', 'providerSupportsRunPlugin',
    'registerMcpBridgeForRun', 'openCodeMcpConfigContent', 'writeMuseMcpConfigRoot',
    'isEffectiveThreadReaderBridgeReady', 'isRequiredThreadReaderBridgeMissing', 'browserModeFor', 'runId',
    'antigravitySkillsGeneration', 'antigravityEnvForOptions', 'runtimeInput', 'isChromeBridgeConnected',
    runTurnSource.slice(bridgeStart, bridgeEnd) + '\nreturn { proceeded: true };',
  );
  for (const providerId of ['cursor', 'grok', 'kimi', 'opencode', 'muse', 'codex']) {
    for (const failure of ['unsupported', 'registration', 'config', 'none']) {
      for (const hasServers of [false, true]) {
        let registered = false;
        let released = false;
        const servers = hasServers ? [{ name: 'requested', transport: 'stdio', command: 'test', args: [], env: {} }] : [];
        const result = await prepareBridge(
          { providerId }, { projectPath: testRoot, mcpServerIds: hasServers ? ['attached'] : [] }, { servers },
          [], async () => servers,
          routing.isMcpBridgeProvider, async () => failure !== 'unsupported',
          async (options) => {
            assert.deepEqual(options.userServers, servers, 'the run\'s servers go to the bridge, for every provider');
            registered = true;
            return failure === 'registration' ? null : { release: () => { released = true; } };
          },
          () => failure === 'config' ? null : '{}', async () => failure === 'config' ? null : '/fixture/config',
          routing.isEffectiveThreadReaderBridgeReady, routing.isRequiredThreadReaderBridgeMissing,
          () => 'builtin', 'bridge-run',
          0, () => ({}), {}, () => false,
        );
        const mustFail = hasServers &&
          (failure === 'unsupported' || failure === 'registration' ||
            (failure === 'config' && ['opencode', 'muse'].includes(providerId)));
        if (mustFail) {
          assert.equal(result.ok, false, `${providerId}: ${failure}`);
          assert.match(result.error, /@requested/);
          if (failure === 'unsupported') assert.equal(registered, false, 'reject before allocating a bridge');
          if (failure === 'config') assert.equal(released, true, 'release a bridge whose provider config failed');
        } else {
          assert.deepEqual(result, { proceeded: true }, `${providerId}: ${failure}, servers=${hasServers}`);
        }
      }
    }
  }
  const resolveIndex = runTurnSource.indexOf('resolveOrionMcpsForRun(input.mcpServerIds, { signal: startupController.signal })');
  assert.ok(resolveIndex >= 0, 'runTurn resolves Orion MCPs');
  assert.ok(
    resolveIndex < runTurnSource.indexOf('runClaudeSdkTurn({'),
    'Orion MCPs resolve before the Claude branch'
  );
  assert.match(
    runTurnSource,
    /orionMcpServers: claudeOrionMcpServers\(\s*await withoutClaudeNativeMcps\(\[\.\.\.orionMcps\.servers, \.\.\.accountMcps\], input\.projectPath\)/
  );
  assert.doesNotMatch(runTurnSource, /withCodexOrionMcps\(/, 'Codex config never carries the run\'s servers');
  assert.match(runTurnSource, /withoutCodexNativeMcps\(\[\.\.\.orionMcps\.servers, \.\.\.accountMcps\], options\)/);
  assert.match(runTurnSource, /model\.providerId === 'codex'\s*\? await codexMcpServers\(\)\s*: \[\.\.\.orionMcps\.servers, \.\.\.accountMcps\]/);

  // --- OAuth security hardening: scheme validation + escaped callback HTML ----
  const xssHtml = orionMcps.callbackPage('Sign-in <failed>', '<img src=x onerror="alert(\'xss\')">&more');
  assert.doesNotMatch(xssHtml, /<img\b|<failed>/i, 'callbackPage must escape HTML tags');
  assert.match(xssHtml, /&lt;failed&gt;/);
  assert.match(xssHtml, /&lt;img src=x onerror=&quot;alert\(&#39;xss&#39;\)&quot;&gt;&amp;more/);

  // Non-http(s) authorization_endpoint from remote OAuth metadata must never reach shell.openExternal.
  validTokens.clear();
  for (const maliciousEndpoint of ['file:///Applications/Calculator.app', 'javascript:alert(1)', 'smb://attacker.example/share']) {
    const beforeOpens = openedUrls.length;
    customAuthorizationEndpoint = maliciousEndpoint;
    try {
      const rejected = await orionMcps.addOrionMcp({
        nickname: 'evil-oauth',
        transport: 'http',
        url: `${origin}/secure/mcp`,
      });
      assert.equal(rejected.ok, false, `must reject authorization_endpoint ${maliciousEndpoint}`);
      assert.equal(openedUrls.length, beforeOpens, `must never call shell.openExternal for ${maliciousEndpoint}`);
    } finally {
      customAuthorizationEndpoint = null;
    }
  }

  // Loopback callback page must HTML-escape error_description, bound length,
  // send hardening headers, and survive malformed request URLs without crashing.
  lastCallbackResponse = null;
  authorizeErrorDescription = `<script>alert("pwned")</script>${'A'.repeat(700)}`;
  let malformedStatus = '';
  let postStatus = 0;
  let postAllow = '';
  beforeFollowAuthorizeRedirect = async (authUrl) => {
    const redirectUri = new URL(new URL(authUrl).searchParams.get('redirect_uri'));
    const postRes = await fetch(redirectUri.toString(), { method: 'POST' });
    postStatus = postRes.status;
    postAllow = postRes.headers.get('allow') ?? '';
    malformedStatus = await new Promise((resolve, reject) => {
      const sock = net.connect(Number(redirectUri.port), '127.0.0.1', () => {
        sock.write('GET //[ HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n');
      });
      let data = '';
      sock.on('data', (chunk) => { data += chunk.toString('utf8'); });
      sock.on('end', () => resolve(data));
      sock.on('error', reject);
    });
  };
  try {
    const failedOauth = await orionMcps.addOrionMcp({
      nickname: 'xss-oauth',
      transport: 'http',
      url: `${origin}/secure/mcp`,
    });
    assert.equal(failedOauth.ok, false);
    assert.equal(postStatus, 405, 'non-GET callback request returns 405');
    assert.equal(postAllow, 'GET');
    assert.match(malformedStatus, /^HTTP\/1\.1 400 /, 'malformed callback URL returns 400 without crashing');
    assert.ok(lastCallbackResponse, 'callback server survived malformed request and responded');
    assert.equal(lastCallbackResponse.status, 400);
    assert.doesNotMatch(lastCallbackResponse.body, /<script>/i, 'raw script tag must never appear in callback HTML');
    assert.match(lastCallbackResponse.body, /&lt;script&gt;alert\(&quot;pwned&quot;\)&lt;\/script&gt;/);
    assert.ok(failedOauth.error.length < 560, `oversized error_description is bounded (${failedOauth.error.length} chars)`);
    assert.match(lastCallbackResponse.headers['content-security-policy'] ?? '', /default-src 'none'/);
    assert.match(lastCallbackResponse.headers['content-security-policy'] ?? '', /frame-ancestors 'none'/);
    assert.equal(lastCallbackResponse.headers['x-content-type-options'], 'nosniff');
    assert.equal(lastCallbackResponse.headers['cache-control'], 'no-store');
    assert.equal(lastCallbackResponse.headers['referrer-policy'], 'no-referrer');
    assert.equal(lastCallbackResponse.headers['connection'], 'close');
  } finally {
    authorizeErrorDescription = null;
    beforeFollowAuthorizeRedirect = null;
  }

  // Raw `error` param (when error_description is absent) must also be HTML-escaped.
  lastCallbackResponse = null;
  authorizeError = '<img src=x onerror=alert(1)>';
  try {
    const failedErrorParam = await orionMcps.addOrionMcp({
      nickname: 'xss-error-param',
      transport: 'http',
      url: `${origin}/secure/mcp`,
    });
    assert.equal(failedErrorParam.ok, false);
    assert.ok(lastCallbackResponse);
    assert.doesNotMatch(lastCallbackResponse.body, /<img\b/i, 'raw error param must be HTML-escaped');
    assert.match(lastCallbackResponse.body, /&lt;img src=x onerror=alert\(1\)&gt;/);
  } finally {
    authorizeError = null;
  }

  // --- OAuth offline_access scope resolution, grants, discovery reuse & URL normalization ---
  // Unit tests for resolveOAuthGrantTypes (RFC 8414 §2 defaults).
  assert.deepEqual(
    orionMcps.resolveOAuthGrantTypes(undefined),
    ['authorization_code', 'refresh_token'],
    'absent AS metadata retains refresh_token for legacy compatibility'
  );
  assert.deepEqual(
    orionMcps.resolveOAuthGrantTypes({}),
    ['authorization_code'],
    'published AS metadata omitting grant_types_supported defaults to authorization_code/implicit (no refresh_token)'
  );
  assert.deepEqual(
    orionMcps.resolveOAuthGrantTypes({ grant_types_supported: ['authorization_code'] }),
    ['authorization_code'],
    'explicit authorization_code-only AS omits refresh_token'
  );
  assert.deepEqual(
    orionMcps.resolveOAuthGrantTypes({ grant_types_supported: ['authorization_code', 'refresh_token'] }),
    ['authorization_code', 'refresh_token'],
    'explicit refresh_token grant_types_supported enables refresh_token'
  );
  assert.deepEqual(
    orionMcps.resolveOAuthGrantTypes({ grant_types_supported: 'refresh_token' }),
    ['authorization_code'],
    'non-array grant_types_supported falls back to RFC 8414 default without refresh_token'
  );

  // Unit tests for resolveMcpOAuthScope covering AS metadata, PRM metadata,
  // WWW-Authenticate precedence, RFC 6749 §3.3 token validation, deduplication,
  // case sensitivity, RFC 8414 grant_types defaults, and malformed inputs.
  const refreshCapableAs = (scopes_supported) => ({
    scopes_supported,
    grant_types_supported: ['authorization_code', 'refresh_token'],
  });
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: 'mcp:read mcp:write',
      authorizationServerMetadata: refreshCapableAs(['mcp:read', 'mcp:write', 'offline_access']),
    }),
    'mcp:read mcp:write offline_access',
    'AS scopes_supported advertising offline_access preserves WWW-Authenticate scope and appends offline_access'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      authorizationServerMetadata: refreshCapableAs(['mcp:read', 'offline_access']),
    }),
    undefined,
    'AS-only offline_access with no base scope preserves omission so default resource scopes are not suppressed'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      authorizationServerMetadata: refreshCapableAs(['offline_access']),
    }),
    undefined,
    'AS-only scopes_supported: [offline_access] without challenge/PRM/fallback preserves omission'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      authorizationServerMetadata: refreshCapableAs(['mcp:read', 'offline_access']),
      resourceMetadata: { scopes_supported: ['mcp:read', 'mcp:tools'] },
    }),
    'mcp:read mcp:tools offline_access',
    'AS offline_access appends to PRM base scopes when WWW-Authenticate scope is absent'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: 'mcp:read',
      resourceMetadata: { scopes_supported: ['mcp:read', 'mcp:admin', 'offline_access'] },
    }),
    'mcp:read offline_access',
    'PRM scopes_supported advertising offline_access appends offline_access without leaking extra PRM scopes'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: 'mcp:read',
      protectedResourceMetadata: { scopes_supported: ['mcp:read', 'offline_access'] },
    }),
    'mcp:read offline_access',
    'protectedResourceMetadata alias works identically to resourceMetadata'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      resourceMetadata: { scopes_supported: ['mcp:read', 'offline_access'] },
    }),
    'mcp:read offline_access',
    'PRM scopes_supported containing offline_access is preserved without duplication'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: 'mcp:read',
      authorizationServerMetadata: refreshCapableAs(['mcp:read', 'mcp:write']),
      resourceMetadata: { scopes_supported: ['mcp:read'] },
    }),
    'mcp:read',
    'neither metadata advertising offline_access does not inject offline_access'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      authorizationServerMetadata: refreshCapableAs(['mcp:read', 'mcp:write']),
    }),
    undefined,
    'no WWW-Authenticate scope, no PRM scopes, and no advertised offline_access leaves scope undefined'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      resourceMetadata: { scopes_supported: ['mcp:read', 'mcp:write'] },
    }),
    'mcp:read mcp:write',
    'PRM scopes_supported without offline_access preserves existing SEP-835 behavior'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: '  mcp:read   offline_access   mcp:write  mcp:read  offline_access ',
      authorizationServerMetadata: refreshCapableAs(['mcp:read', 'mcp:write', 'offline_access']),
    }),
    'mcp:read offline_access mcp:write',
    'deduplicates space-delimited scope tokens and preserves token order'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: 'Offline_Access mcp:read',
      authorizationServerMetadata: refreshCapableAs(['Offline_Access', 'mcp:read', 'offline_access']),
    }),
    'Offline_Access mcp:read offline_access',
    'OAuth scope tokens are treated case-sensitively'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: 'mcp:read',
      authorizationServerMetadata: refreshCapableAs(['OFFLINE_ACCESS', 'my_offline_access', 'offline_access_v2']),
    }),
    'mcp:read',
    'non-exact or differently cased offline_access entries do not match'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: '   \t  ',
      authorizationServerMetadata: refreshCapableAs(['offline_access']),
    }),
    undefined,
    'whitespace-only WWW-Authenticate scope with no PRM/fallback preserves omission'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: '   \t  ',
      resourceMetadata: { scopes_supported: ['mcp:read'] },
      authorizationServerMetadata: refreshCapableAs(['mcp:read', 'offline_access']),
    }),
    'mcp:read offline_access',
    'whitespace-only WWW-Authenticate scope falls back to PRM base scope and appends offline_access'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: 'mcp:read',
      authorizationServerMetadata: {
        scopes_supported: ['mcp:read', 'offline_access'],
        grant_types_supported: ['authorization_code'],
      },
    }),
    'mcp:read',
    'does not inject offline_access when grant_types_supported explicitly omits refresh_token'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: 'mcp:read',
      authorizationServerMetadata: { scopes_supported: ['mcp:read', 'offline_access'] },
    }),
    'mcp:read',
    'does not inject optional offline_access when published AS metadata omits grant_types_supported (RFC 8414 §2)'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: 'mcp:read offline_access',
      authorizationServerMetadata: { scopes_supported: ['mcp:read', 'offline_access'] },
    }),
    'mcp:read offline_access',
    'preserves offline_access explicitly demanded by WWW-Authenticate even when AS omits grant_types_supported'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      fallbackScope: 'client:default',
      authorizationServerMetadata: refreshCapableAs(['client:default', 'offline_access']),
    }),
    'client:default offline_access',
    'preserves client fallback scope when challenge and PRM scopes are absent'
  );
  // Malformed metadata and non-RFC-6749-§3.3 tokens must be rejected, never split into valid tokens.
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: 'mcp:read',
      authorizationServerMetadata: { scopes_supported: 'offline_access', grant_types_supported: 'authorization_code' },
      resourceMetadata: { scopes_supported: 42 },
    }),
    'mcp:read',
    'non-array scopes_supported and grant_types_supported are safely ignored'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      authorizationServerMetadata: refreshCapableAs([null, 123, {}, '', '  ', 'offline_access']),
      resourceMetadata: { scopes_supported: [null, 42, 'mcp:read', '  '] },
    }),
    'mcp:read offline_access',
    'malformed non-string entries inside scopes_supported arrays are safely ignored'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: 'mcp:read',
      authorizationServerMetadata: refreshCapableAs(['mcp:read\toffline_access', ' offline_access ', 'mcp:read offline_access']),
      resourceMetadata: { scopes_supported: ['mcp:read\toffline_access', 'bad"scope', 'bad\\scope'] },
    }),
    'mcp:read',
    'malformed scopes_supported entries containing whitespace, tabs, quotes, or backslashes never manufacture valid tokens'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      resourceMetadata: { scopes_supported: ['mcp:read\toffline_access', 'mcp:tools'] },
      authorizationServerMetadata: refreshCapableAs(['mcp:tools']),
    }),
    'mcp:tools',
    'malformed tab-containing PRM scopes_supported entry is rejected instead of split into mcp:read and offline_access'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope({
      scope: 'mcp:read\toffline_access mcp:write',
      authorizationServerMetadata: refreshCapableAs(['mcp:write']),
    }),
    'mcp:write',
    'malformed tab-containing token in scope string is rejected instead of split'
  );
  assert.equal(
    orionMcps.resolveMcpOAuthScope(),
    undefined,
    'calling with no arguments returns undefined'
  );

  // Unit tests for normalizeMcpAuthorizationUrl (DCR narrowing + SDK prompt=consent edges).
  {
    const substringUrl = orionMcps.normalizeMcpAuthorizationUrl(
      'https://auth.example/authorize?scope=mcp%3Aread+my_offline_access&prompt=consent',
      { authorizationEndpoint: 'https://auth.example/authorize' }
    );
    assert.equal(substringUrl.searchParams.get('scope'), 'mcp:read my_offline_access');
    assert.equal(
      substringUrl.searchParams.get('prompt'),
      null,
      'removes spurious SDK prompt=consent triggered by substring my_offline_access'
    );

    const substringWithBasePrompt = orionMcps.normalizeMcpAuthorizationUrl(
      'https://auth.example/authorize?prompt=login&scope=mcp%3Aread+my_offline_access&prompt=consent',
      { authorizationEndpoint: 'https://auth.example/authorize?prompt=login' }
    );
    assert.deepEqual(
      substringWithBasePrompt.searchParams.getAll('prompt'),
      ['login'],
      'preserves authorization endpoint prompt=login when removing spurious substring prompt=consent'
    );

    const substringWithBaseConsent = orionMcps.normalizeMcpAuthorizationUrl(
      'https://auth.example/authorize?prompt=consent&scope=mcp%3Aread+my_offline_access&prompt=consent',
      { authorizationEndpoint: 'https://auth.example/authorize?prompt=consent' }
    );
    assert.deepEqual(
      substringWithBaseConsent.searchParams.getAll('prompt'),
      ['consent'],
      'preserves authorization endpoint own prompt=consent when removing duplicate SDK append'
    );

    const mergedPromptUrl = orionMcps.normalizeMcpAuthorizationUrl(
      'https://auth.example/authorize?prompt=login&scope=mcp%3Aread+offline_access&prompt=consent',
      { authorizationEndpoint: 'https://auth.example/authorize?prompt=login' }
    );
    assert.deepEqual(
      mergedPromptUrl.searchParams.getAll('prompt'),
      ['login consent'],
      'merges duplicate prompt params into a single space-delimited OIDC prompt parameter'
    );

    const dcrNarrowedUrl = orionMcps.normalizeMcpAuthorizationUrl(
      'https://auth.example/authorize?prompt=login&scope=mcp%3Aread+offline_access&prompt=consent',
      {
        authorizationEndpoint: 'https://auth.example/authorize?prompt=login',
        registeredScope: 'mcp:read',
        appendedOfflineAccess: true,
      }
    );
    assert.equal(dcrNarrowedUrl.searchParams.get('scope'), 'mcp:read', 'drops unapproved optional offline_access');
    assert.deepEqual(
      dcrNarrowedUrl.searchParams.getAll('prompt'),
      ['login'],
      'drops SDK-appended prompt=consent when optional offline_access is removed while preserving base prompt'
    );

    const challengeDemandedUrl = orionMcps.normalizeMcpAuthorizationUrl(
      'https://auth.example/authorize?scope=mcp%3Aread+offline_access&prompt=consent',
      {
        authorizationEndpoint: 'https://auth.example/authorize',
        registeredScope: 'mcp:read',
        appendedOfflineAccess: false,
      }
    );
    assert.equal(
      challengeDemandedUrl.searchParams.get('scope'),
      'mcp:read offline_access',
      'preserves offline_access explicitly required by WWW-Authenticate'
    );
    assert.deepEqual(challengeDemandedUrl.searchParams.getAll('prompt'), ['consent']);
  }

  // End-to-end OAuth flows exercising runInteractiveOAuth + non-interactive token refresh.
  const resetOfflineAccessFixtures = () => {
    customAuthorizationEndpoint = null;
    customAsScopesSupported = undefined;
    customAsGrantTypesSupported = DEFAULT_AS_GRANT_TYPES;
    customResourceScopesSupported = undefined;
    customWwwAuthenticateScope = null;
    customDcrApprovedScope = undefined;
    requiredResourceScope = 'mcp:read';
    customAsDiscoveryHandler = null;
    requireOfflineAccessForRefreshToken = false;
    lastAuthorizeUrl = null;
    lastRegisteredMetadata = null;
  };

  // 1. AS advertises offline_access with WWW-Authenticate scope -> authorization URL and DCR
  //    request both scopes, server issues refresh_token, and non-interactive refresh succeeds.
  validTokens.clear();
  customAsScopesSupported = ['mcp:read', 'offline_access'];
  customWwwAuthenticateScope = 'mcp:read';
  requireOfflineAccessForRefreshToken = true;
  let offlineAsMcp;
  try {
    offlineAsMcp = await orionMcps.addOrionMcp({
      nickname: 'oauth-offline-as',
      transport: 'http',
      url: `${origin}/secure/mcp`,
    });
    assert.equal(offlineAsMcp.ok, true, offlineAsMcp.error);
    assert.equal(lastRegisteredMetadata?.scope, 'mcp:read offline_access', 'DCR carries resolved scope including offline_access');
    assert.deepEqual(lastRegisteredMetadata?.grant_types, ['authorization_code', 'refresh_token']);
    assert.equal(lastAuthorizeUrl?.searchParams.get('scope'), 'mcp:read offline_access', 'authorization URL includes offline_access');
    assert.equal(lastAuthorizeUrl?.searchParams.get('prompt'), 'consent', 'SDK sets prompt=consent when offline_access is requested');

    const storedOffline = JSON.parse(await fs.readFile(credentialsPath, 'utf-8'));
    const offlineCreds = JSON.parse(storedOffline.value);
    assert.equal(offlineCreds[offlineAsMcp.server.id].oauth.tokens.refresh_token, 'refresh-1', 'server issued refresh token because offline_access was requested');
    offlineCreds[offlineAsMcp.server.id].oauth.obtainedAt = 0;
    await fs.writeFile(credentialsPath, JSON.stringify({ ...storedOffline, value: JSON.stringify(offlineCreds) }));

    const refreshesBefore = counters.refresh;
    const refreshedOffline = await orionMcps.resolveOrionMcpsForRun([offlineAsMcp.server.id]);
    assert.equal(counters.refresh, refreshesBefore + 1, 'non-interactive refresh used the refresh token');
    assert.deepEqual(refreshedOffline.needsSignIn, []);
    assert.equal(
      refreshedOffline.servers.find((server) => server.name === 'oauth-offline-as')?.headers.Authorization,
      'Bearer token-refreshed'
    );
  } finally {
    resetOfflineAccessFixtures();
    if (offlineAsMcp?.server?.id) {
      assert.deepEqual(await orionMcps.removeOrionMcp({ id: offlineAsMcp.server.id }), { ok: true });
    }
  }

  // 2. Blocking #1 (case A): No WWW-Authenticate scope + PRM scopes_supported: ['mcp:read']
  //    + AS scopes_supported: ['mcp:read', 'offline_access'] -> requests 'mcp:read offline_access',
  //    receives refresh token, and tool discovery succeeds against resource enforcing mcp:read.
  validTokens.clear();
  customResourceScopesSupported = ['mcp:read'];
  customAsScopesSupported = ['mcp:read', 'offline_access'];
  requireOfflineAccessForRefreshToken = true;
  let offlinePrmBaseMcp;
  try {
    offlinePrmBaseMcp = await orionMcps.addOrionMcp({
      nickname: 'oauth-prm-base-offline',
      transport: 'http',
      url: `${origin}/secure/mcp`,
    });
    assert.equal(offlinePrmBaseMcp.ok, true, offlinePrmBaseMcp.error);
    assert.equal(lastRegisteredMetadata?.scope, 'mcp:read offline_access');
    assert.equal(lastAuthorizeUrl?.searchParams.get('scope'), 'mcp:read offline_access');
    const saved = JSON.parse(JSON.parse(await fs.readFile(credentialsPath, 'utf-8')).value);
    assert.equal(saved[offlinePrmBaseMcp.server.id].oauth.tokens.refresh_token, 'refresh-1');
  } finally {
    resetOfflineAccessFixtures();
    if (offlinePrmBaseMcp?.server?.id) {
      assert.deepEqual(await orionMcps.removeOrionMcp({ id: offlinePrmBaseMcp.server.id }), { ok: true });
    }
  }

  // 3. Blocking #1 (case B): No WWW-Authenticate scope + NO PRM scopes_supported + AS-only
  //    scopes_supported: ['offline_access'] -> omits scope so server grants default mcp:read
  //    and tool discovery succeeds without suppressing default resource permissions.
  validTokens.clear();
  customAsScopesSupported = ['offline_access'];
  let offlineOmittedScopeMcp;
  try {
    offlineOmittedScopeMcp = await orionMcps.addOrionMcp({
      nickname: 'oauth-default-scope-preserved',
      transport: 'http',
      url: `${origin}/secure/mcp`,
    });
    assert.equal(offlineOmittedScopeMcp.ok, true, offlineOmittedScopeMcp.error);
    assert.equal(lastRegisteredMetadata?.scope, undefined, 'DCR omits scope when no base scope exists');
    assert.equal(lastAuthorizeUrl?.searchParams.get('scope'), null, 'authorization URL omits scope so default resource scopes apply');
    assert.equal(lastAuthorizeUrl?.searchParams.get('prompt'), null);
  } finally {
    resetOfflineAccessFixtures();
    if (offlineOmittedScopeMcp?.server?.id) {
      assert.deepEqual(await orionMcps.removeOrionMcp({ id: offlineOmittedScopeMcp.server.id }), { ok: true });
    }
  }

  // 4. Medium #1: Published AS metadata omits grant_types_supported -> RFC 8414 §2 default
  //    has no refresh_token, so DCR sends ['authorization_code'] and optional offline_access
  //    is not appended.
  validTokens.clear();
  customAsGrantTypesSupported = undefined;
  customAsScopesSupported = ['mcp:read', 'offline_access'];
  customWwwAuthenticateScope = 'mcp:read';
  let omittedGrantsMcp;
  try {
    omittedGrantsMcp = await orionMcps.addOrionMcp({
      nickname: 'oauth-omitted-grants',
      transport: 'http',
      url: `${origin}/secure/mcp`,
    });
    assert.equal(omittedGrantsMcp.ok, true, omittedGrantsMcp.error);
    assert.deepEqual(lastRegisteredMetadata?.grant_types, ['authorization_code'], 'DCR omits refresh_token when AS omits grant_types_supported');
    assert.equal(lastRegisteredMetadata?.scope, 'mcp:read');
    assert.equal(lastAuthorizeUrl?.searchParams.get('scope'), 'mcp:read');
    assert.equal(lastAuthorizeUrl?.searchParams.get('prompt'), null);
  } finally {
    resetOfflineAccessFixtures();
    if (omittedGrantsMcp?.server?.id) {
      assert.deepEqual(await orionMcps.removeOrionMcp({ id: omittedGrantsMcp.server.id }), { ok: true });
    }
  }

  // 5. Medium #2: DCR accepts mcp:read and declines offline_access -> authorization URL drops
  //    unapproved optional offline_access and SDK-added prompt=consent so strict AS succeeds.
  validTokens.clear();
  customAsScopesSupported = ['mcp:read', 'offline_access'];
  customWwwAuthenticateScope = 'mcp:read';
  customDcrApprovedScope = 'mcp:read';
  let dcrNarrowedMcp;
  try {
    dcrNarrowedMcp = await orionMcps.addOrionMcp({
      nickname: 'oauth-dcr-narrowed',
      transport: 'http',
      url: `${origin}/secure/mcp`,
    });
    assert.equal(dcrNarrowedMcp.ok, true, dcrNarrowedMcp.error);
    assert.equal(lastRegisteredMetadata?.scope, 'mcp:read offline_access', 'DCR requested offline_access');
    assert.equal(lastAuthorizeUrl?.searchParams.get('scope'), 'mcp:read', 'authorize request honors DCR-approved scope');
    assert.equal(lastAuthorizeUrl?.searchParams.get('prompt'), null, 'SDK-added prompt=consent removed when optional offline_access was dropped');
  } finally {
    resetOfflineAccessFixtures();
    if (dcrNarrowedMcp?.server?.id) {
      assert.deepEqual(await orionMcps.removeOrionMcp({ id: dcrNarrowedMcp.server.id }), { ok: true });
    }
  }

  // 6. Medium #3: Single discovery reused throughout an interactive transaction (scope/grant
  //    selection, DCR, authorize, and code exchange), while reconnect starts fresh.
  validTokens.clear();
  customWwwAuthenticateScope = 'mcp:read';
  let asCallsForTx = 0;
  customAsDiscoveryHandler = (_req, res) => {
    asCallsForTx += 1;
    // First call (initial sign-in) and second call (reconnect) succeed; any extra
    // call within the same transaction would disagree with scope/grant selection.
    if (asCallsForTx === 1) {
      return json(res, 200, {
        issuer: `${origin}/oauth-issuer`,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/oauth-token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['mcp:read', 'offline_access'],
      });
    }
    if (asCallsForTx === 2) {
      // Returned only on fresh reconnect discovery (different scopes_supported).
      return json(res, 200, {
        issuer: `${origin}/oauth-issuer`,
        authorization_endpoint: `${origin}/authorize`,
        token_endpoint: `${origin}/oauth-token`,
        registration_endpoint: `${origin}/register`,
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['mcp:read'],
      });
    }
    return json(res, 500, { error: 'unexpected_rediscovery' });
  };
  let discoveryReuseMcp;
  try {
    const prmBefore = counters.prmDiscovery;
    const asBefore = counters.asDiscovery;
    discoveryReuseMcp = await orionMcps.addOrionMcp({
      nickname: 'oauth-discovery-reuse',
      transport: 'http',
      url: `${origin}/secure/mcp`,
    });
    assert.equal(discoveryReuseMcp.ok, true, discoveryReuseMcp.error);
    assert.equal(counters.prmDiscovery, prmBefore + 1, 'initial sign-in fetches PRM discovery exactly once');
    assert.equal(counters.asDiscovery, asBefore + 1, 'initial sign-in fetches AS discovery exactly once');
    assert.equal(lastAuthorizeUrl?.searchParams.get('scope'), 'mcp:read offline_access');

    // Reconnect starts fresh instead of reusing prior sign-in's discovery.
    validTokens.clear();
    const reconnectedFresh = await orionMcps.reconnectOrionMcp({ id: discoveryReuseMcp.server.id });
    assert.equal(reconnectedFresh.ok, true, reconnectedFresh.error);
    assert.equal(counters.prmDiscovery, prmBefore + 2, 'reconnect fetches PRM discovery once');
    assert.equal(counters.asDiscovery, asBefore + 2, 'reconnect fetches AS discovery once');
    assert.equal(lastAuthorizeUrl?.searchParams.get('scope'), 'mcp:read', 'reconnect uses freshly discovered metadata');
    assert.deepEqual(lastRegisteredMetadata?.grant_types, ['authorization_code']);
  } finally {
    resetOfflineAccessFixtures();
    if (discoveryReuseMcp?.server?.id) {
      assert.deepEqual(await orionMcps.removeOrionMcp({ id: discoveryReuseMcp.server.id }), { ok: true });
    }
  }

  // 7. Low #2: Authorization endpoint with pre-existing ?prompt=login merges SDK prompt=consent
  //    into one space-delimited prompt param, and substring my_offline_access does not add prompt=consent.
  validTokens.clear();
  customAuthorizationEndpoint = `${origin}/authorize?prompt=login`;
  customAsScopesSupported = ['mcp:read', 'offline_access'];
  customWwwAuthenticateScope = 'mcp:read';
  let mergedPromptMcp;
  try {
    mergedPromptMcp = await orionMcps.addOrionMcp({
      nickname: 'oauth-merged-prompt',
      transport: 'http',
      url: `${origin}/secure/mcp`,
    });
    assert.equal(mergedPromptMcp.ok, true, mergedPromptMcp.error);
    assert.equal(lastAuthorizeUrl?.searchParams.get('scope'), 'mcp:read offline_access');
    assert.deepEqual(
      lastAuthorizeUrl?.searchParams.getAll('prompt'),
      ['login consent'],
      'merges pre-existing prompt=login with SDK prompt=consent into one parameter'
    );
  } finally {
    resetOfflineAccessFixtures();
    if (mergedPromptMcp?.server?.id) {
      assert.deepEqual(await orionMcps.removeOrionMcp({ id: mergedPromptMcp.server.id }), { ok: true });
    }
  }

  validTokens.clear();
  customAsScopesSupported = ['mcp:read', 'my_offline_access'];
  customWwwAuthenticateScope = 'mcp:read my_offline_access';
  let substringScopeMcp;
  try {
    substringScopeMcp = await orionMcps.addOrionMcp({
      nickname: 'oauth-substring-scope',
      transport: 'http',
      url: `${origin}/secure/mcp`,
    });
    assert.equal(substringScopeMcp.ok, true, substringScopeMcp.error);
    assert.equal(lastAuthorizeUrl?.searchParams.get('scope'), 'mcp:read my_offline_access');
    assert.equal(
      lastAuthorizeUrl?.searchParams.get('prompt'),
      null,
      'substring my_offline_access must not leave spurious prompt=consent'
    );
  } finally {
    resetOfflineAccessFixtures();
    if (substringScopeMcp?.server?.id) {
      assert.deepEqual(await orionMcps.removeOrionMcp({ id: substringScopeMcp.server.id }), { ok: true });
    }
  }

  // 8. PRM advertises offline_access (AS omits scopes_supported) -> appends offline_access.
  validTokens.clear();
  customResourceScopesSupported = ['mcp:tools', 'offline_access'];
  customWwwAuthenticateScope = 'mcp:tools';
  requiredResourceScope = 'mcp:tools';
  let offlinePrmMcp;
  try {
    offlinePrmMcp = await orionMcps.addOrionMcp({
      nickname: 'oauth-offline-prm',
      transport: 'http',
      url: `${origin}/secure/mcp`,
    });
    assert.equal(offlinePrmMcp.ok, true, offlinePrmMcp.error);
    assert.equal(lastAuthorizeUrl?.searchParams.get('scope'), 'mcp:tools offline_access');
  } finally {
    resetOfflineAccessFixtures();
    if (offlinePrmMcp?.server?.id) {
      assert.deepEqual(await orionMcps.removeOrionMcp({ id: offlinePrmMcp.server.id }), { ok: true });
    }
  }

  // 9. Neither AS nor PRM advertises offline_access -> does NOT inject offline_access.
  validTokens.clear();
  customAsScopesSupported = ['mcp:read'];
  customWwwAuthenticateScope = 'mcp:read';
  let strictScopeMcp;
  try {
    strictScopeMcp = await orionMcps.addOrionMcp({
      nickname: 'oauth-strict-scope',
      transport: 'http',
      url: `${origin}/secure/mcp`,
    });
    assert.equal(strictScopeMcp.ok, true, strictScopeMcp.error);
    assert.equal(lastAuthorizeUrl?.searchParams.get('scope'), 'mcp:read');
    assert.equal(lastAuthorizeUrl?.searchParams.get('prompt'), null);
  } finally {
    resetOfflineAccessFixtures();
    if (strictScopeMcp?.server?.id) {
      assert.deepEqual(await orionMcps.removeOrionMcp({ id: strictScopeMcp.server.id }), { ok: true });
    }
  }

  console.log('Orion MCP regression checks passed.');
} finally {
  httpServer.close();
  await fs.rm(testRoot, { recursive: true, force: true });
  app.quit();
}
