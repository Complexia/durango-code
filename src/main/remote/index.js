// Remote control engine: lets a signed-in Orion instance be driven by other
// paired instances on the same account (host side), and drive them (controller
// side). Protocol and threat model documented in remote-crypto.js. Everything
// here is inert until the renderer pushes enabled settings AND an account
// session exists — signing out tears the server and every connection down
// immediately.

import { remoteState, getRemoteControlState } from './state.js';
import { bindFleet } from '../fleet/runtime.js';
import {
  cancelPendingRendererCommands,
  handleInboundConnection,
  startServer,
  stopServer,
} from './host-server.js';
import {
  discardResumableUploads,
  removeUnusedUploadFilesSync,
} from './host-uploads.js';
import {
  clientRequest,
  fetchRemoteModels,
  checkoutRemoteSource,
  closeClientSession,
  ensureClientSession,
  probeClientSessionsOnResume,
} from './controller-client.js';
import {
  bindControllerUploadTransport,
  cancelHostUploadTransfers,
} from './controller-uploads.js';

export { wakeRelayMachines } from './controller-client.js';

// Wire cross-module lifecycle hooks once at module initialization.
remoteState.hooks.startServer = startServer;
remoteState.hooks.stopServer = stopServer;
remoteState.hooks.handleInboundConnection = handleInboundConnection;
remoteState.hooks.cancelPendingRendererCommands = cancelPendingRendererCommands;
remoteState.hooks.discardResumableUploads = discardResumableUploads;
remoteState.hooks.removeUnusedUploadFilesSync = removeUnusedUploadFilesSync;
remoteState.hooks.closeClientSession = closeClientSession;
remoteState.hooks.cancelHostUploadTransfers = cancelHostUploadTransfers;
remoteState.hooks.probeClientSessionsOnResume = probeClientSessionsOnResume;

bindControllerUploadTransport({ ensureClientSession, clientRequest });

export const fleet = bindFleet(remoteState, {
  getState: getRemoteControlState, clientRequest, fetchModels: fetchRemoteModels, checkoutRemoteSource,
});
remoteState.hooks.fleet = fleet;

export {
  DEFAULT_REMOTE_PORT,
  MAX_REMOTE_ATTACHMENT_BYTES,
  PAIR_BY_CODE_MIN_VERSION,
  THREAD_SIDEBAR_STATE_KEYS,
  canControlRemoteMachines,
  configureRemoteControl,
  deregisterRelayMachine,
  getRemoteControlState,
  handleRemoteControlSystemResume,
  handleRemoteControlSystemSuspend,
  initRemoteControl,
  migrateRemoteControlUserId,
  notifyRemoteControlAccountChanged,
  sanitizeThreadSidebarState,
  shutdownRemoteControl,
  ufwBlocksPort,
  waitForRemoteControlPersistence,
} from './state.js';

export {
  cancelRemotePairing,
  claimRemoteCommand,
  fitSnapshot,
  forgetAgentRunOutputMessage,
  forwardAgentEventToRemote,
  noteAgentRunOutputMessage,
  notifyRemoteAntigravityHealthChanged,
  notifyRemoteCommandRendererLost,
  notifyRemoteWorkspaceChanged,
  resolveRemoteCommand,
  revokeRemoteDevice,
  startRemotePairing,
  threadResponseFitsFrame,
} from './host-server.js';

export {
  handleAttachmentUpload,
} from './host-uploads.js';

export {
  cancelRemoteAttachmentUpload,
  fetchRemoteAttachment,
  fetchRemoteLinkedFile,
  fetchRemoteLinkedMedia,
  listRemoteAttachmentUploads,
  prepareRemoteAttachmentUpload,
} from './controller-uploads.js';

export {
  addRemoteEventListener,
  answerRemoteQuestion,
  canOfferCodeTo,
  checkoutRemoteSource,
  connectRemoteMachine,
  disconnectRemoteMachine,
  execOnRemoteMachine,
  fetchRemoteModels,
  fetchRemoteSnapshot,
  fetchRemoteThread,
  fetchRemoteThreadGit,
  fetchRemoteTurnDiff,
  followRemoteThreads,
  handoverExportFromRemote,
  handoverFinalizeRemote,
  handoverImportToRemote,
  handoverPreflightRemote,
  listRemoteQuestions,
  listRemoteSkills,
  pairWithRemoteHost,
  pushSkillToRemote,
  remoteBtw,
  remoteUserAction,
  removeRemoteMachine,
  retryRemoteTurn,
  runRemoteTurn,
  setRemoteSkillEnabled,
  setRemoteThreadState,
  steerRemoteTurn,
  stopRemoteTurn,
} from './controller-client.js';
