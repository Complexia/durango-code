import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { resolveAttachmentMimeType } from './acp-prompt-blocks.js';
import {
  DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES,
  ImageValidationError,
  assertValidImageBuffer,
  formatImageValidationFailure,
  readBoundedFile,
} from './image-validation.js';
import { answeredQuestionFields } from './question-format.js';
import { emitAgentEvent } from './events.js';
import { snapShotOutlinePromptText } from './snapshot-format.js';
import { approvalView } from './approval-explainer.js';

export const CLAUDE_IMAGE_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
]);

// Preserve the original files for Read/crop tools while also delivering vision
// inputs on the user turn, as Claude Code does for pasted images and PDFs.
export const claudeUserContent = async (text, attachments = [], options = {}) => {
  const validatedImages = options?.validatedImages instanceof Map ? options.validatedImages : null;
  const content = [{ type: 'text', text }];
  const seen = new Set();
  for (const attachment of Array.isArray(attachments) ? attachments : []) {
    const file = attachment?.path;
    if (typeof file !== 'string' || !path.isAbsolute(file) || seen.has(file)) continue;
    // A SnapShot's accessibility outline goes inline as framed, untrusted
    // text; the path in the prompt still points at the full file.
    if (attachment?.snapshot?.kind === 'accessibility') {
      seen.add(file);
      const outline = await fs.readFile(file, 'utf8').catch(() => null);
      if (outline !== null) content.push({ type: 'text', text: snapShotOutlinePromptText(attachment, outline) });
      continue;
    }
    const mime = resolveAttachmentMimeType(attachment, file);
    const isImage = CLAUDE_IMAGE_MIME_TYPES.has(mime);
    if (!isImage && mime !== 'application/pdf') continue;
    seen.add(file);
    if (isImage) {
      const cached = validatedImages?.get(path.resolve(file));
      if (
        cached &&
        Buffer.isBuffer(cached.buffer) &&
        CLAUDE_IMAGE_MIME_TYPES.has(cached.mimeType) &&
        cached.buffer.length <= DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES
      ) {
        content.push({
          type: 'image',
          source: { type: 'base64', media_type: cached.mimeType, data: cached.buffer.toString('base64') },
        });
        continue;
      }
      const fileName = attachment?.name || path.basename(file);
      const read = await readBoundedFile(file, DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES);
      if (!read.ok) {
        if (read.reason === 'exceeds_max_bytes') {
          const message = formatImageValidationFailure(fileName, 'too_large', {
            declaredMimeType: mime,
            maxBytes: DEFAULT_PREFLIGHT_MAX_IMAGE_BYTES,
          });
          throw new ImageValidationError(message, {
            code: 'too_large',
            fileName: path.basename(fileName),
            declaredMimeType: mime,
            reason: 'exceeds_max_bytes',
          });
        }
        // Do not silently lose an attachment when a file disappeared after upload,
        // and never expose the full local filesystem path in the error message.
        const message = formatImageValidationFailure(fileName, 'unreadable', {
          declaredMimeType: mime,
        });
        throw new ImageValidationError(message, {
          code: 'unreadable',
          fileName: path.basename(fileName),
          declaredMimeType: mime,
          reason: read.reason || 'unreadable',
        });
      }
      const validated = await assertValidImageBuffer(read.buffer, {
        fileName,
        filePath: file,
        mimeType: mime,
        allowedMimeTypes: CLAUDE_IMAGE_MIME_TYPES,
      });
      content.push({
        type: 'image',
        source: { type: 'base64', media_type: validated.mimeType, data: read.buffer.toString('base64') },
      });
      continue;
    }
    // Do not silently lose a PDF attachment when a file disappeared after upload.
    const raw = await fs.readFile(file);
    content.push({
      type: 'document',
      source: { type: 'base64', media_type: mime, data: raw.toString('base64') },
    });
  }
  return content;
};

export const claudeNoticeActivity = (message) => {
  const titles = {
    model_refusal_fallback: 'Claude changed models', model_refusal_no_fallback: 'Claude could not continue',
    informational: 'Claude notice', notification: 'Claude notice', permission_denied: 'Permission denied',
    api_retry: 'Claude is retrying',
  };
  if (message?.type === 'system' && titles[message.subtype]) {
    const detail = message.content || message.text || message.message ||
      (message.subtype === 'api_retry' ? `Attempt ${message.attempt} of ${message.max_retries}; retrying in ${Math.ceil(message.retry_delay_ms / 1000)} seconds.` : '');
    return { key: message.uuid || message.key, type: 'tool', title: titles[message.subtype], detail, status: 'done' };
  }
  if (message?.type === 'rate_limit_event' && message.rate_limit_info?.status !== 'allowed') {
    const info = message.rate_limit_info;
    if (!info) return null;
    return {
      key: message.uuid, type: 'tool', title: info.status === 'rejected' ? 'Claude usage limit reached' : 'Claude usage limit approaching',
      detail: [info.rateLimitType, info.resetsAt ? `Resets ${new Date(info.resetsAt * 1000).toLocaleString()}` : '', info.overageDisabledReason].filter(Boolean).join(' · '), status: 'done',
    };
  }
  return null;
};

// Requests belong to a live session and exact run. They survive renderer
// navigation, but Stop, interruption, and session replacement cancel them.
export const createClaudeInputRequests = (session) => {
  const pending = new Map();
  const notify = (runId, event = { type: 'user-input' }) => {
    try {
      emitAgentEvent(session.sender, { runId, threadId: session.threadId, ...event });
    } catch {
      // A closing window must not break SDK settlement. A reopened renderer
      // fetches pending requests from the live session again.
    }
  };
  const request = (questions, signal, resolveAnswer, cancelled, extra = {}, { agentId } = {}) => {
    const runId = session.activeTurns[0]?.runId ?? session.backgroundRunId;
    if (!runId || session.disposed || session.ended || signal?.aborted) return Promise.resolve(cancelled);
    // Opened while a steer waits: the steer is the reply, at once (the model
    // would otherwise sit on this card and never read it).
    if (!agentId) {
      const steerReply = session.takeSteerReply?.();
      if (steerReply) return Promise.resolve({ ...cancelled, message: steerReply });
    }
    const requestId = crypto.randomUUID();
    return new Promise((resolve) => {
      const settle = (value) => {
        if (!pending.delete(requestId)) return;
        signal?.removeEventListener('abort', abort);
        resolve(value);
        notify(runId);
      };
      // `reason` (a steer) replaces the denial's message: the model reads it
      // as the tool's result. Called bare as the signal's abort listener.
      const abort = (reason) =>
        settle(typeof reason === 'string' && reason ? { ...cancelled, message: reason } : cancelled);
      pending.set(requestId, {
        view: { providerId: 'claude', runId, requestId, threadId: session.threadId, questions, ...extra },
        mainLoop: !agentId,
        answer: (answers) => settle(resolveAnswer(answers, runId, requestId)), abort,
      });
      signal?.addEventListener('abort', abort, { once: true });
      notify(runId);
    });
  };
  return {
    list: () => [...pending.values()].map(({ view }) => view),
    dismiss(runId, requestId) {
      const entry = pending.get(requestId);
      if (!entry || entry.view.runId !== runId || entry.view.approval || session.disposed || session.ended) return false;
      entry.abort();
      return true;
    },
    answer(runId, requestId, answers) {
      const entry = pending.get(requestId);
      if (!entry || entry.view.runId !== runId || session.disposed || session.ended) return false;
      for (const question of entry.view.questions) {
        const values = answers?.[question.id];
        if (!Array.isArray(values) || !values.length || values.some((value) => typeof value !== 'string' || !value.trim())) return false;
        if (!question.multiSelect && values.length !== 1) return false;
        if (question.allowCustom === false && values.some((value) => !question.options.some((option) => option.label === value))) return false;
      }
      entry.answer(answers);
      return true;
    },
    cancelAll() { for (const entry of [...pending.values()]) entry.abort(); },
    /**
     * A steer while the main loop waits on a question or approval: decline
     * it with `message` (the user's new instruction) so the model reads it
     * now instead of after an answer that will never come. Subagents' cards
     * stay. True when the main loop got the message.
     */
    declineMainLoop(message) {
      const entries = [...pending.values()].filter((entry) => entry.mainLoop);
      for (const entry of entries) entry.abort(message);
      return entries.length > 0;
    },
    canUseTool(toolName, input, options = {}) {
      const cancelled = { behavior: 'deny', message: 'The user input request was cancelled.' };
      if (toolName === 'AskUserQuestion') {
        if (!Array.isArray(input.questions) || !input.questions.length || input.questions.some((q) => typeof q.question !== 'string' || !q.question)) return Promise.resolve(cancelled);
        const questions = input.questions.map((q, index) => ({
          id: String(index), header: q.header || 'Question', question: q.question,
          multiSelect: q.multiSelect === true,
          options: Array.isArray(q.options) ? q.options : [],
        }));
        return request(questions, options.signal, (answers, runId, requestId) => {
          // Reuse the SDK tool key so the result updates the same card.
          notify(runId, {
            type: 'activity',
            activity: {
              key: options.toolUseID || `question:${requestId}`,
              type: 'tool', toolName, title: 'Question', status: 'done',
              ...answeredQuestionFields(questions, answers),
            },
          });
          return {
            behavior: 'allow', updatedInput: { ...input, answers: Object.fromEntries(
              questions.map((q) => [q.question, answers[q.id].join(', ')])
            ) },
          };
        }, cancelled, {}, { agentId: options.agentID });
      }
      // This callback is reached only after Claude Code's permission policy.
      // An unanswered approval must never become an implicit allow.
      return request([{
        id: 'permission', header: options.displayName || toolName,
        question: options.title || `Allow Claude to use ${toolName}?`, allowCustom: false,
        options: [{ label: 'Allow once', description: 'Approve this tool call only.' }, { label: 'Deny', description: 'Do not run this tool call.' }],
      }], options.signal, (answers) => answers.permission[0] === 'Allow once'
        ? { behavior: 'allow', updatedInput: input }
        : { behavior: 'deny', message: 'The user denied this tool call.' }, cancelled,
      {
        // `approval` drives the approval card; `detail` stays for controllers
        // (remote machines, older builds) that only know the generic card.
        approval: approvalView(toolName, input, options),
        detail: [options.description, options.decisionReason, JSON.stringify(input, null, 2)].filter(Boolean).join('\n\n'),
      }, { agentId: options.agentID });
    },
  };
};
