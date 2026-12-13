// The hosted Durango MCP accepts the same device API key as /api/v1.
// Never derive its destination from a saved MCP, a connector or a development
// web origin. This entry only lives in the thread's on-demand server map.
import { DEFAULT_PACKAGED_WEB_URL, isSameWebOrigin } from './web-origin.js';

const DURANGO_MCP_URL = 'https://mcp.durango.sh/mcp';

const isDurangoMcp = (server) =>
  server?.url === DURANGO_MCP_URL || server?.url === DURANGO_MCP_URL + '/';

export const isBuiltinDurango = (server) =>
  server?.builtinDurango === true && server.name === 'durango' && server.transport === 'http' &&
  server.url === DURANGO_MCP_URL && /^Bearer dgo_\S+$/.test(server.headers?.Authorization);

export const durangoMcpHint = (server) => isDurangoMcp(server)
  ? ' Load durango for list_models, generate_video, generate_image, generate_speech, edit_video and other Durango tools. Generation uses account credits. Check estimate_video before generating. For video jobs use wait=false, then wait_for_job with the returned id.'
  : '';

// The hosted server waits up to 120s by default (600s on request) before
// returning a resumable job. The SDK's 60s default can lose that first id.
const mediaTools = new Set(['generate_video', 'edit_video', 'wait_for_job', 'generate_image', 'generate_speech']);
export const durangoCallOptions = (server, tool) =>
  isDurangoMcp(server) && mediaTools.has(tool) ? { timeout: 660_000 } : undefined;

export const threadDurangoMcp = async (credentials, { servers, needsSignIn }) => {
  // An explicit connection may belong to a different account. Never change
  // its credentials, including when it needs a new sign-in.
  if (servers.some((server) => server.name === 'durango' || isDurangoMcp(server)) ||
      needsSignIn.includes('durango')) return null;
  // Startup and the connector listing already obtain the key. Peek after the
  // listing (which may rotate it on 401), without another mint or network wait.
  const credential = await credentials.peek();
  if (credential?.baseUrl !== DEFAULT_PACKAGED_WEB_URL ||
      !isSameWebOrigin(credential.origin, DEFAULT_PACKAGED_WEB_URL) ||
      !/^dgo_\S+$/.test(credential.key)) return null;
  return {
    name: 'durango',
    transport: 'http',
    url: DURANGO_MCP_URL,
    headers: { Authorization: `Bearer ${credential.key}` },
    builtinDurango: true,
  };
};
