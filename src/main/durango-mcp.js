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
  ? ' Load durango for list_models, generate_video, generate_image, generate_3d, generate_speech, edit_video and other Durango tools. This device is already signed in to Durango, so never ask the user to sign in on the web. Generation uses account credits. Check estimate_video or estimate_3d before generating and pass max_credits for large runs. Set output_path to save results in the project, or use download_media later. For video and 3D jobs use wait=false, then wait_for_job with the returned id. For Creator Studio ads, effects and product launches use studio_effects, studio_inspect, studio_import, studio_assets, studio_concepts, studio_elements, studio_plan, studio_frame, studio_multiply, studio_campaigns and studio_produce. Save the free plan first, confirm the budget before shots or export and use wait_for_campaign. Inspect frames with studio_frame. Reuse footage with base_campaign_id. For app launches, start from the public product URL and do not publish anything unless requested.'
  : '';

// The hosted server waits up to 120s by default (600s on request) before
// returning a resumable job. The SDK's 60s default can lose that first id.
const mediaTools = new Set(['generate_video', 'edit_video', 'wait_for_job', 'generate_image', 'generate_speech', 'generate_music', 'generate_3d', 'studio_frame', 'studio_produce', 'wait_for_campaign']);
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
