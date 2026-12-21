// Lazy loaders for heavy main-process third-party dependencies that are not
// needed during Electron boot (MCP SDK + ajv/zod, undici). Splitting them via
// dynamic import() keeps ~1.2 MB+ out of the boot-critical main bundle and
// avoids evaluating them unless an MCP server, remote relay, or Codex
// app-server is actually used.

let mcpClientSdkPromise = null;
let mcpAuthSdkPromise = null;
let undiciPromise = null;
let loadedUndici = null;

export const loadMcpClientSdk = () => {
  mcpClientSdkPromise ??= Promise.all([
    import('@modelcontextprotocol/sdk/client/index.js'),
    import('@modelcontextprotocol/sdk/client/stdio.js'),
    import('@modelcontextprotocol/sdk/client/streamableHttp.js'),
  ])
    .then(([indexMod, stdioMod, httpMod]) => ({
      Client: indexMod.Client,
      StdioClientTransport: stdioMod.StdioClientTransport,
      StreamableHTTPClientTransport: httpMod.StreamableHTTPClientTransport,
    }))
    .catch((error) => {
      mcpClientSdkPromise = null;
      throw error;
    });
  return mcpClientSdkPromise;
};

export const loadMcpAuthSdk = () => {
  mcpAuthSdkPromise ??= import('@modelcontextprotocol/sdk/client/auth.js')
    .then((authMod) => ({
      auth: authMod.auth,
      discoverOAuthServerInfo: authMod.discoverOAuthServerInfo,
      extractWWWAuthenticateParams: authMod.extractWWWAuthenticateParams,
    }))
    .catch((error) => {
      mcpAuthSdkPromise = null;
      throw error;
    });
  return mcpAuthSdkPromise;
};

export const loadUndici = () => {
  if (loadedUndici) return Promise.resolve(loadedUndici);
  undiciPromise ??= import('undici')
    .then((mod) => {
      loadedUndici = mod;
      return mod;
    })
    .catch((error) => {
      undiciPromise = null;
      throw error;
    });
  return undiciPromise;
};

export const getLoadedUndici = () => loadedUndici;
