import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { app } from 'electron';
import { DatabaseSync } from 'node:sqlite';
import { runInNewContext } from 'node:vm';
import { promptSuggestionInstruction } from '../src/main/prompt-suggestions.js';
import { readChatGptSession } from '../src/main/chatgpt-session-import.js';
import { importedSessionBinding } from '../src/app/promptContext.tsx';

import {
  listAntigravityAcpSessions,
  parseGrokChatHistoryJsonl,
  parseGrokExportMarkdown,
  parseGrokUpdatesJsonl,
  readImportableSessions,
  scanImportableSessions,
} from '../src/main/session-import.js';
import {
  ANTIGRAVITY_RESUME_PLACEHOLDER_TEXT,
  detectImportedSessionUpdate,
  distinctImportProjects,
  filterImportableSessions,
  findLinkedImportThread,
  importFolderName,
  indexLinkedImportThreads,
  normalizeImportPath,
  providerSessionKey,
  reconcileImportedMessages,
  shouldUpdateImportedTitle,
} from '../src/session-import-helpers.js';

const home = await fs.mkdtemp(path.join(os.tmpdir(), 'orion-session-import-'));
const originalProviderEnv = {
  CODEX_HOME: process.env.CODEX_HOME,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
  ANTIGRAVITY_CLI_HOME: process.env.ANTIGRAVITY_CLI_HOME,
  GROK_HOME: process.env.GROK_HOME,
};
// Keep the default-root fixtures independent of the developer's environment.
delete process.env.CODEX_HOME;
delete process.env.CLAUDE_CONFIG_DIR;
delete process.env.ANTIGRAVITY_CLI_HOME;
delete process.env.GROK_HOME;
try {
  const project = path.join(home, 'work', 'my-app');
  await fs.mkdir(project, { recursive: true });
  const missingProject = path.join(home, 'work', 'deleted-app');

  const jsonl = (values) => `${values.map((value) => JSON.stringify(value)).join('\n')}\n`;
  const writeFile = async (filePath, content) => {
    await fs.mkdir(path.dirname(filePath), { recursive: true });
    await fs.writeFile(filePath, content);
  };

  // --- Claude Code fixtures --------------------------------------------------
  const claudeDir = path.join(home, '.claude', 'projects', '-work-my-app');
  const claudeLine = (uuid, parentUuid, type, content, extra = {}) => ({
    uuid,
    parentUuid,
    type,
    sessionId: extra.sessionId ?? 'claude-cli',
    entrypoint: extra.entrypoint ?? 'cli',
    cwd: extra.cwd ?? project,
    timestamp: extra.timestamp ?? `2026-09-20T10:00:0${uuid.length % 10}.000Z`,
    isSidechain: extra.isSidechain ?? false,
    ...(extra.isMeta ? { isMeta: true } : {}),
    message: type === 'assistant' ? { role: 'assistant', model: 'claude-opus-5-5', content } : { role: 'user', content },
  });

  await writeFile(
    path.join(claudeDir, 'claude-cli.jsonl'),
    jsonl([
      claudeLine('u0', null, 'user', '<command-name>/model</command-name>\n<command-args></command-args>', { timestamp: '2026-09-20T10:00:00.000Z' }),
      claudeLine('u0s', 'u0', 'user', '<local-command-stdout>Set model</local-command-stdout>', { timestamp: '2026-09-20T10:00:00.500Z' }),
      claudeLine('u1', 'u0s', 'user', 'Fix the login bug', { timestamp: '2026-09-20T10:00:01.000Z' }),
      claudeLine('m1', 'u1', 'user', '<system-reminder>injected</system-reminder>', { isMeta: true, timestamp: '2026-09-20T10:00:01.100Z' }),
      claudeLine('a1', 'm1', 'assistant', [{ type: 'text', text: 'Looking at auth.' }], { timestamp: '2026-09-20T10:00:02.000Z' }),
      claudeLine('a2', 'a1', 'assistant', [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { command: 'ls src' } }], { timestamp: '2026-09-20T10:00:03.000Z' }),
      claudeLine('r1', 'a2', 'user', [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'auth.ts\nindex.ts' }], { timestamp: '2026-09-20T10:00:04.000Z' }),
      claudeLine('side', 'r1', 'assistant', [{ type: 'text', text: 'SIDECHAIN TEXT' }], { isSidechain: true, timestamp: '2026-09-20T10:00:04.500Z' }),
      claudeLine('a3', 'r1', 'assistant', [{ type: 'text', text: 'Fixed it.' }], { timestamp: '2026-09-20T10:00:05.000Z' }),
      // Rewound branch: the user edited their follow-up; the abandoned one must not appear.
      claudeLine('u2old', 'a3', 'user', 'ABANDONED FOLLOW-UP', { timestamp: '2026-09-20T10:00:06.000Z' }),
      claudeLine('a4old', 'u2old', 'assistant', [{ type: 'text', text: 'ABANDONED REPLY' }], { timestamp: '2026-09-20T10:00:07.000Z' }),
      claudeLine('u2', 'a3', 'user', [{ type: 'text', text: 'Now add a test' }], { timestamp: '2026-09-20T10:00:08.000Z' }),
      claudeLine('a4', 'u2', 'assistant', [{ type: 'text', text: 'Test added.' }], { timestamp: '2026-09-20T10:00:09.000Z' }),
      { type: 'ai-title', aiTitle: 'Fix login bug', sessionId: 'claude-cli' },
    ])
  );
  // Orion's own Agent SDK run — never importable.
  await writeFile(
    path.join(claudeDir, 'claude-sdk.jsonl'),
    jsonl([
      claudeLine('s1', null, 'user', 'orion run', { sessionId: 'claude-sdk', entrypoint: 'sdk-ts' }),
      claudeLine('s2', 's1', 'assistant', [{ type: 'text', text: 'ok' }], { sessionId: 'claude-sdk', entrypoint: 'sdk-ts' }),
    ])
  );
  // Only a local command, never a model turn.
  await writeFile(
    path.join(claudeDir, 'claude-clear.jsonl'),
    jsonl([claudeLine('c1', null, 'user', '<command-name>/clear</command-name>', { sessionId: 'claude-clear' })])
  );
  // Already linked to an Orion thread.
  await writeFile(
    path.join(claudeDir, 'claude-known.jsonl'),
    jsonl([
      claudeLine('k1', null, 'user', 'hello', { sessionId: 'claude-known' }),
      claudeLine('k2', 'k1', 'assistant', [{ type: 'text', text: 'hi' }], { sessionId: 'claude-known' }),
    ])
  );
  // Working directory no longer exists.
  await writeFile(
    path.join(home, '.claude', 'projects', '-work-deleted-app', 'claude-missing.jsonl'),
    jsonl([
      claudeLine('x1', null, 'user', 'hello', { sessionId: 'claude-missing', cwd: missingProject }),
      claudeLine('x2', 'x1', 'assistant', [{ type: 'text', text: 'hi' }], { sessionId: 'claude-missing', cwd: missingProject }),
    ])
  );

  // --- Codex fixtures ----------------------------------------------------------
  const codexDir = path.join(home, '.codex', 'sessions', '2026', '09', '21');
  const codexId = '019f0000-0000-7000-8000-000000000001';
  const codexMeta = (id, extra = {}) => ({
    timestamp: '2026-09-21T09:00:00.000Z',
    type: 'session_meta',
    payload: { id, cwd: project, originator: 'codex_cli_rs', source: 'cli', timestamp: '2026-09-21T09:00:00.000Z', ...extra },
  });
  const item = (ts, payload) => ({ timestamp: ts, type: 'response_item', payload });
  const event = (ts, payload) => ({ timestamp: ts, type: 'event_msg', payload });

  await writeFile(
    path.join(codexDir, `rollout-2026-09-21T09-00-00-${codexId}.jsonl`),
    jsonl([
      codexMeta(codexId),
      { timestamp: '2026-09-21T09:00:01.000Z', type: 'turn_context', payload: { model: 'gpt-5.5' } },
      item('2026-09-21T09:00:01.000Z', { type: 'message', role: 'user', content: [{ type: 'input_text', text: '<environment_context>cwd</environment_context>' }] }),
      item('2026-09-21T09:00:01.100Z', { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Rename the button' }] }),
      event('2026-09-21T09:00:01.100Z', { type: 'user_message', message: 'Rename the button' }),
      item('2026-09-21T09:00:02.000Z', { type: 'reasoning', summary: [{ type: 'summary_text', text: 'Find the component' }] }),
      item('2026-09-21T09:00:03.000Z', { type: 'function_call', name: 'shell', call_id: 'call_1', arguments: JSON.stringify({ command: ['bash', '-lc', 'rg Button'] }) }),
      item('2026-09-21T09:00:04.000Z', { type: 'function_call_output', call_id: 'call_1', output: JSON.stringify({ output: 'src/Button.tsx', metadata: { exit_code: 0 } }) }),
      item('2026-09-21T09:00:05.000Z', { type: 'custom_tool_call', name: 'apply_patch', call_id: 'call_2', input: '*** Begin Patch\n*** Update File: src/Button.tsx\n@@\n-Old\n+New\n*** End Patch' }),
      item('2026-09-21T09:00:06.000Z', { type: 'custom_tool_call_output', call_id: 'call_2', output: 'Success' }),
      item('2026-09-21T09:00:07.000Z', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Renamed.\n<oai-mem-citation>\n<citation_entries>MEMORY.md:1-2</citation_entries>\n</oai-mem-citation>' }] }),
      event('2026-09-21T09:00:07.000Z', { type: 'agent_message', message: 'Renamed.' }),
    ])
  );
  await writeFile(
    path.join(home, '.codex', 'session_index.jsonl'),
    jsonl([{ id: codexId, thread_name: 'Rename button', updated_at: '2026-09-21T09:00:07Z' }])
  );
  const excludedCodex = [
    ['019f0000-0000-7000-8000-000000000002', { originator: 'orion', source: 'vscode' }],
    ['019f0000-0000-7000-8000-000000000003', { originator: 'codex_exec', source: 'exec' }],
    ['019f0000-0000-7000-8000-000000000004', { originator: 'Codex Desktop', source: { subagent: 'review' }, thread_source: 'subagent' }],
  ];
  for (const [id, extra] of excludedCodex) {
    await writeFile(
      path.join(codexDir, `rollout-2026-09-21T09-00-00-${id}.jsonl`),
      jsonl([
        codexMeta(id, extra),
        event('2026-09-21T09:00:01.000Z', { type: 'user_message', message: 'hi' }),
        item('2026-09-21T09:00:02.000Z', { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'hello' }] }),
      ])
    );
  }

  // --- Scan --------------------------------------------------------------------
  const scan = await scanImportableSessions({ home, excludeSessionIds: ['claude-known'] });
  assert.deepEqual(
    scan.sessions.map((session) => session.sessionId).sort(),
    ['claude-cli', codexId].sort(),
    'only interactive, unlinked sessions with an existing directory are offered'
  );
  assert.equal(scan.missingDirectory, 1);
  const claudeSummary = scan.sessions.find((session) => session.providerId === 'claude');
  assert.equal(claudeSummary.title, 'Fix login bug');
  assert.equal(claudeSummary.cwd, project);
  assert.equal(scan.sessions.find((session) => session.providerId === 'codex').title, 'Rename button');
  assert.equal(scan.sessions[0].providerId, 'codex', 'newest session first');

  // --- Read ----------------------------------------------------------------------
  const [claude, codex, outside] = await readImportableSessions({
    home,
    sessions: [
      claudeSummary,
      scan.sessions.find((session) => session.providerId === 'codex'),
      { providerId: 'claude', filePath: path.join(home, 'elsewhere.jsonl') },
    ],
  });
  assert.equal(outside, null, 'paths outside the provider stores are refused');

  assert.equal(claude.sessionId, 'claude-cli');
  assert.equal(claude.model, 'claude-opus-5-5');
  assert.deepEqual(
    claude.messages.map((message) => [message.role, message.content]),
    [
      ['user', 'Fix the login bug'],
      ['agent', 'Looking at auth.\n\nFixed it.'],
      ['user', 'Now add a test'],
      ['agent', 'Test added.'],
    ],
    'local commands, injected context, sidechains and rewound branches are dropped'
  );
  const bash = claude.messages[1].activities[0];
  assert.equal(bash.type, 'command');
  assert.equal(bash.output, 'auth.ts\nindex.ts');
  assert.equal(bash.status, 'done');
  assert.equal(bash.contentOffset, 'Looking at auth.'.length, 'tool rows interleave at their text offset');
  assert.equal(claude.messages[1].kind, 'agent-run');
  assert.equal(claude.messages[1].modelId, 'claude:claude-opus-5-5');

  assert.equal(codex.sessionId, codexId);
  assert.equal(codex.model, 'gpt-5.5');
  assert.deepEqual(
    codex.messages.map((message) => [message.role, message.content]),
    [
      ['user', 'Rename the button'],
      ['agent', 'Renamed.'],
    ],
    'Codex prompts come from user events, not injected response items'
  );
  const [thought, shell, patch] = codex.messages[1].activities;
  assert.equal(thought.type, 'thought');
  assert.equal(shell.title, 'Command - rg Button');
  assert.equal(shell.output, 'src/Button.tsx');
  assert.equal(shell.exitCode, 0);
  assert.equal(patch.title, 'Edit Button.tsx');
  assert.equal(patch.output, 'Success');

  // A large first prompt must remain discoverable even when a base64 image
  // crosses the scan head budget. Include a preceding metadata record, too.
  const imageSessionPath = path.join(claudeDir, 'claude-image.jsonl');
  await writeFile(imageSessionPath, jsonl([
    { type: 'file-history-snapshot', snapshot: {} },
    claudeLine('image-u', null, 'user', [
      { type: 'text', text: 'Explain this screenshot' },
      { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'A'.repeat(400 * 1024) } },
      { type: 'text', text: 'Keep the explanation brief 🔎' },
    ], { sessionId: 'claude-image' }),
    claudeLine('image-a', 'image-u', 'assistant', [{ type: 'text', text: 'Screenshot explanation.' }], {
      sessionId: 'claude-image',
    }),
  ]));
  const imageScan = await scanImportableSessions({ home, excludeSessionIds: ['claude-known'] });
  const imageSummary = imageScan.sessions.find((session) => session.sessionId === 'claude-image');
  assert.ok(imageSummary, 'a first prompt larger than the scan head is discovered');
  assert.equal(imageSummary.title, 'Explain this screenshot');
  const [imageTranscript] = await readImportableSessions({ home, sessions: [imageSummary] });
  assert.deepEqual(imageTranscript.messages.map((message) => message.content), [
    'Explain this screenshot\n\nKeep the explanation brief 🔎',
    'Screenshot explanation.',
  ]);

  // Both providers must use the configured root for discovery, title lookup,
  // and the reader allowlist. Leave the default stores in place to catch fallback.
  const customClaude = path.join(home, 'custom-claude');
  const customCodex = path.join(home, 'custom-codex');
  await fs.cp(path.join(home, '.claude'), customClaude, { recursive: true });
  await fs.cp(path.join(home, '.codex'), customCodex, { recursive: true });
  await writeFile(path.join(customCodex, 'session_index.jsonl'), jsonl([
    { id: codexId, thread_name: 'Title from custom Codex home' },
  ]));
  process.env.CLAUDE_CONFIG_DIR = `${customClaude}${path.sep}`;
  process.env.CODEX_HOME = `${customCodex}${path.sep}`;
  const customScan = await scanImportableSessions({ home, excludeSessionIds: ['claude-known'] });
  assert.deepEqual(customScan.sessions.map((session) => session.sessionId).sort(),
    ['claude-cli', 'claude-image', codexId].sort());
  assert.equal(customScan.missingDirectory, 1);
  for (const session of customScan.sessions) {
    const root = session.providerId === 'claude' ? customClaude : customCodex;
    assert.ok(session.filePath.startsWith(`${root}${path.sep}`), 'scan uses configured provider roots');
  }
  assert.equal(customScan.sessions.find((session) => session.providerId === 'codex').title,
    'Title from custom Codex home');
  const customTranscripts = await readImportableSessions({ home, sessions: customScan.sessions });
  assert.ok(customTranscripts.every(Boolean), 'reader accepts sessions inside configured roots');
  assert.equal(customTranscripts.find((session) => session.providerId === 'codex').title,
    'Title from custom Codex home');
  assert.deepEqual(await readImportableSessions({ home, sessions: scan.sessions }), [null, null],
    'default-root files are outside the allowlist when custom roots are configured');

  // Replay rewinds in both current event-based rollouts and older rollouts
  // whose user prompts are available only as response items.
  const rewindPath = path.join(customCodex, 'sessions', 'rewind.jsonl');
  const ts = '2026-09-21T10:00:00.000Z';
  const agentReply = (text) => item(ts, {
    type: 'message', role: 'assistant', content: [{ type: 'output_text', text }],
  });
  const context = (model) => ({ type: 'turn_context', timestamp: ts, payload: { model } });
  const rewind = (num_turns) => event(ts, { type: 'thread_rolled_back', num_turns });
  for (const withUserEvents of [true, false]) {
    const prompt = (text) => [
      item(ts, { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }),
      ...(withUserEvents ? [event(ts, { type: 'user_message', message: text })] : []),
    ];
    const kept = [context('gpt-5.5'), ...prompt('Keep question'), agentReply('Keep answer')];
    const discarded = [
      context('gpt-6-astra'), ...prompt('Discard question'),
      item(ts, { type: 'function_call', name: 'shell', call_id: 'removed-call', arguments: '{"command":"pwd"}' }),
      item(ts, { type: 'function_call_output', call_id: 'removed-call', output: 'discarded output' }),
      agentReply('Discard answer'),
    ];
    const replacement = [...prompt('Replacement question'), agentReply('Replacement answer')];
    const readRewind = async (records) => {
      await writeFile(rewindPath, jsonl([codexMeta('rewind-session'), ...records]));
      return (await readImportableSessions({ home, sessions: [{ providerId: 'codex', filePath: rewindPath }] }))[0];
    };
    const withSuggestion = await readRewind([
      ...prompt(promptSuggestionInstruction + '\n\nKeep question'),
      agentReply('Keep answer\n<!--durango-next: Run tests-->'),
    ]);
    assert.deepEqual(withSuggestion.messages.map((message) => message.content), ['Keep question', 'Keep answer']);
    const replaced = await readRewind([...kept, ...discarded, rewind(1), ...replacement]);
    assert.deepEqual(replaced.messages.map((message) => message.content), [
      'Keep question', 'Keep answer', 'Replacement question', 'Replacement answer',
    ], 'rewound exchanges are removed before importing their replacement');
    assert.equal(replaced.model, 'gpt-5.5', 'rewinding restores the surviving model when no new context is recorded');
    assert.equal(replaced.messages.at(-1).modelId, 'codex:gpt-5.5');
    assert.deepEqual(replaced.messages.at(-1).activities, [], 'discarded tools do not leak into the replacement');

    const multi = await readRewind([
      ...kept, ...discarded, ...prompt('Unanswered question'), rewind(2),
    ]);
    assert.deepEqual(multi.messages.map((message) => message.content), ['Keep question', 'Keep answer'],
      'multi-turn rewinds include an unanswered user prompt');
    assert.equal(multi.model, 'gpt-5.5');

    const compacted = await readRewind([
      ...kept, ...discarded,
      { type: 'compacted', timestamp: ts, payload: { message: 'Discarded compact summary', replacement_history: [] } },
      agentReply('Discarded post-compaction answer'), rewind(1),
      context('gpt-6-sol'), ...replacement,
    ]);
    assert.deepEqual(compacted.messages.map((message) => message.content), [
      'Keep question', 'Keep answer', 'Replacement question', 'Replacement answer',
    ], 'rewinds also remove responses after compaction within the discarded turn');
    assert.equal(compacted.model, 'gpt-6-sol', 'an explicit replacement model overrides the restored model');
    assert.equal(compacted.messages.at(-1).modelId, 'codex:gpt-6-sol');

    const repeated = await readRewind([...kept, ...discarded, rewind(1), ...replacement, rewind(1)]);
    assert.deepEqual(repeated.messages.map((message) => message.content), ['Keep question', 'Keep answer'],
      'later rewinds operate on the surviving history');
    assert.equal(await readRewind([...discarded, rewind(1)]), null, 'fully rewound conversations are not imported');
    assert.equal(await readRewind([...discarded, rewind(20)]), null, 'oversized rewind counts drop all available turns');

    const noOp = await readRewind([
      ...kept, rewind(0), rewind(-1), rewind(1.5), rewind('1'), agentReply('Continued answer'),
    ]);
    assert.deepEqual(noOp.messages.map((message) => message.content), ['Keep question', 'Keep answer\n\nContinued answer'],
      'zero or malformed rewind counts do not split or remove the current turn');

    const emptyPromptRewound = await readRewind([...kept, ...prompt(''), agentReply('Empty prompt answer'), rewind(1)]);
    assert.deepEqual(emptyPromptRewound?.messages.map((message) => message.content), ['Keep question', 'Keep answer'],
      'recognized user messages retain their turn boundary independently of display text');

    for (const imageFormat of withUserEvents ? ['user_message', 'item_completed'] : ['legacy']) {
      const imageContent = [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }];
      const imagePrompt = [
        item(ts, { type: 'message', role: 'user', content: imageContent }),
        ...(imageFormat === 'user_message'
          ? [event(ts, { type: 'user_message', message: '  ', images: [], local_images: ['/tmp/screenshot.png'] })]
          : imageFormat === 'item_completed'
            ? [event(ts, { type: 'item_completed', item: {
              type: 'UserMessage', content: [{ type: 'image', image_url: 'data:image/png;base64,AA==' }],
            } })]
            : []),
      ];
      const imageTurn = [context('gpt-6-astra'), ...imagePrompt, agentReply('Image answer')];
      const withImage = await readRewind([...kept, ...imageTurn]);
      assert.deepEqual(withImage.messages.map((message) => message.content), [
        'Keep question', 'Keep answer', 'Attached image', 'Image answer',
      ], `${imageFormat}: image-only prompts separate assistant turns without duplicating response items`);

      const imageRewound = await readRewind([...kept, ...imageTurn, rewind(1)]);
      assert.deepEqual(imageRewound?.messages.map((message) => message.content), ['Keep question', 'Keep answer'],
        `${imageFormat}: rewinding an image-only turn preserves the preceding text exchange`);
      assert.equal(imageRewound.model, 'gpt-5.5');

      const imageUnanswered = await readRewind([...kept, ...imagePrompt, rewind(1), ...replacement]);
      assert.deepEqual(imageUnanswered.messages.map((message) => message.content), [
        'Keep question', 'Keep answer', 'Replacement question', 'Replacement answer',
      ], `${imageFormat}: an unanswered image prompt still consumes one rewind boundary`);

      const imageOnly = await readRewind([...imageTurn]);
      assert.deepEqual(imageOnly.messages.map((message) => message.content), ['Attached image', 'Image answer']);
      assert.ok((await scanImportableSessions({ home })).sessions.some((session) => session.sessionId === 'rewind-session'),
        `${imageFormat}: an image-only conversation is discoverable`);
      assert.equal(await readRewind([...imageTurn, rewind(1)]), null,
        `${imageFormat}: rewinding the sole image turn leaves no importable conversation`);
    }
  }

  // --- Antigravity ACP `session/list` + transcript import (BB5) --------------
  const makeFakeAgySpawn = (handler) => {
    const state = { requests: [], killed: false, argv: null };
    const spawnFn = (_cmd, args) => {
      state.argv = args;
      const child = new EventEmitter();
      // Exercise the virtual-child termination path without a real process.
      child.pid = null;
      child.socket = new EventEmitter();
      child.exitCode = null;
      child.signalCode = null;
      child.stdin = new PassThrough();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.kill = () => {
        state.killed = true;
        child.exitCode = 0;
        child.stdout.end();
        child.emit('exit', 0, null);
        child.emit('close', 0, null);
      };
      let buf = '';
      child.stdin.on('data', (chunk) => {
        buf += String(chunk);
        let nl;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const req = JSON.parse(line);
          state.requests.push(req);
          const reply = handler(req, child);
          if (reply) {
            child.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: req.id, ...reply })}\n`);
          }
        }
      });
      return child;
    };
    return { spawnFn, state };
  };

  const agyProject2 = path.join(home, 'work', 'other-app');
  await fs.mkdir(agyProject2, { recursive: true });
  const agyTempWs = path.join(home, 'work', 'durango-agy-oneshot-abc123');
  await fs.mkdir(agyTempWs, { recursive: true });

  // 1. Multi-page `session/list` with pagination, clientVersion propagation, split UTF-8 chunk, and clean shutdown.
  const pagedAgy = makeFakeAgySpawn((req, child) => {
    if (req.method === 'initialize') {
      return {
        result: {
          agentCapabilities: { sessionCapabilities: { list: {}, resume: {}, load: {} } },
        },
      };
    }
    if (req.method === 'session/list') {
      if (!req.params?.cursor) {
        // Split a multi-byte UTF-8 emoji across two raw Buffer writes to verify stdout UTF-8 decoding.
        const payload = `${JSON.stringify({
          jsonrpc: '2.0',
          id: req.id,
          result: {
            sessions: [
              {
                sessionId: 'agy-sess-1',
                cwd: project,
                title: 'Refactor auth middleware 🔒',
                updatedAt: '2026-11-28T12:00:00Z',
              },
              {
                sessionId: 'agy-sess-temp',
                cwd: agyTempWs,
                title: 'Temporary one-shot',
                updatedAt: '2026-11-28T11:00:00Z',
              },
              {
                sessionId: 'agy-sess-missing',
                cwd: missingProject,
                title: 'Deleted repo session',
                updatedAt: '2026-11-28T10:00:00Z',
              },
            ],
            nextCursor: 'page-2',
          },
        })}\n`;
        const raw = Buffer.from(payload, 'utf8');
        const emojiStart = raw.indexOf(Buffer.from('🔒', 'utf8'));
        child.stdout.write(raw.subarray(0, emojiStart + 2));
        child.stdout.write(raw.subarray(emojiStart + 2));
        return null;
      }
      return {
        result: {
          sessions: [
            {
              sessionId: 'agy-sess-2',
              cwd: agyProject2,
              title: 'Resume-only Antigravity session',
              updatedAt: '2026-11-27T09:00:00Z',
            },
            {
              sessionId: 'agy-untitled-1',
              cwd: project,
              title: '',
              updatedAt: '2026-11-27T08:30:00Z',
            },
            {
              sessionId: 'agy-known',
              cwd: project,
              title: 'Already imported',
              updatedAt: '2026-11-27T08:00:00Z',
            },
          ],
        },
      };
    }
    return { error: { code: -32601, message: 'Method not found' } };
  });

  const agyListed = await listAntigravityAcpSessions({
    spawnFn: pagedAgy.spawnFn,
    command: 'agy',
    clientVersion: '1.0.244',
  });
  assert.equal(agyListed.ok, true);
  assert.equal(agyListed.truncated, false);
  assert.deepEqual(pagedAgy.state.argv, ['acp']);
  assert.equal(pagedAgy.state.requests[0].params.clientInfo.name, 'durango-code', 'uses honest clientInfo');
  assert.equal(pagedAgy.state.requests[0].params.clientInfo.version, '1.0.244', 'propagates app version');
  assert.equal(pagedAgy.state.killed, true, 'terminates agy acp cleanly after listing');
  assert.equal(agyListed.sessions.length, 6, 'collects both pages via nextCursor');
  assert.equal(agyListed.sessions[0].title, 'Refactor auth middleware 🔒', 'decodes split multi-byte UTF-8 chunks cleanly');

  // 1b. Truncation detection when maxPages is reached with nextCursor still present.
  const truncatedAgy = makeFakeAgySpawn((req) =>
    req.method === 'initialize'
      ? { result: { agentCapabilities: { sessionCapabilities: { list: {} } } } }
      : {
          result: {
            sessions: [{ sessionId: `agy-p-${req.params?.cursor ?? '1'}`, cwd: project, title: 'Paged', updatedAt: '2026-11-28T12:00:00Z' }],
            nextCursor: `next-${req.id}`,
          },
        }
  );
  const truncRes = await listAntigravityAcpSessions({ spawnFn: truncatedAgy.spawnFn, command: 'agy', maxPages: 2 });
  assert.equal(truncRes.ok, true);
  assert.equal(truncRes.truncated, true, 'flags truncated pagination when maxPages is exhausted');
  assert.equal(truncRes.sessions.length, 2);

  // 2. Graceful handling & surfaced warnings: auth error, unsupported capability, and missing binary.
  const authFailAgy = makeFakeAgySpawn((req) =>
    req.method === 'initialize'
      ? { result: { agentCapabilities: { sessionCapabilities: { list: {} } } } }
      : { error: { code: -32000, message: 'Unauthenticated: please sign in' } }
  );
  const authRes = await listAntigravityAcpSessions({ spawnFn: authFailAgy.spawnFn, command: 'agy' });
  assert.equal(authRes.ok, false);
  assert.equal(authRes.reason, 'not-signed-in');
  const authScan = await scanImportableSessions({ home, spawnAgy: authFailAgy.spawnFn, agyCommand: 'agy' });
  assert.ok(
    authScan.warnings.some((w) => w.providerId === 'antigravity' && w.code === 'not-signed-in'),
    'surfaces Antigravity sign-in warning instead of silently returning empty'
  );

  const noCapAgy = makeFakeAgySpawn(() => ({ result: { agentCapabilities: {} } }));
  const noCapRes = await listAntigravityAcpSessions({ spawnFn: noCapAgy.spawnFn, command: 'agy' });
  assert.equal(noCapRes.ok, false);
  assert.equal(noCapRes.reason, 'unsupported');

  const enoentRes = await listAntigravityAcpSessions({
    spawnFn: () => {
      const err = new Error('spawn ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
    command: 'agy',
  });
  assert.equal(enoentRes.ok, false);
  assert.equal(enoentRes.reason, 'not-installed');

  // 3. Scan with Antigravity filters excluded IDs, temp cwds, and missing directories; supports cwd matching.
  const agyTranscriptPath = path.join(
    home,
    '.gemini',
    'antigravity-cli',
    'brain',
    'agy-sess-1',
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  await writeFile(
    agyTranscriptPath,
    jsonl([
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-28T11:55:00Z',
        content: '<USER_REQUEST>\nRefactor auth middleware\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-28T11:55:05Z',
        model: 'gemini-4-neon-high',
        thinking: 'Inspect auth files first.',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"ls src/auth"', toolSummary: '"List auth files"' } },
          { name: 'run_command', args: { CommandLine: '"true"', toolSummary: '"Silent check"' } },
        ],
      },
      // Planner response without tool calls must NOT clear pending calls from previous planner step.
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-28T11:55:06Z',
        model: 'gemini-4-neon-high',
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"false"', toolSummary: '"Failing check"' } }],
      },
      {
        step_index: 3,
        type: 'GENERIC',
        created_at: '2026-11-28T11:55:07Z',
        content: 'auth.ts\nmiddleware.ts',
      },
      // Empty GENERIC result must still consume its slot so the next result stays aligned.
      {
        step_index: 4,
        type: 'GENERIC',
        created_at: '2026-11-28T11:55:08Z',
        content: '',
      },
      // Failed GENERIC result marks activity as error with exitCode.
      {
        step_index: 5,
        type: 'GENERIC',
        created_at: '2026-11-28T11:55:09Z',
        status: 'ERROR',
        exit_code: 2,
        content: 'check failed',
      },
      {
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-28T11:55:10Z',
        model: 'gemini-4-neon-high',
        content: 'Refactored the auth middleware cleanly.',
      },
    ])
  );

  // Untitled ACP session with transcript: must derive title & createdAt from transcript, not display defaults.
  const agyUntitledTranscript = path.join(
    home,
    '.gemini',
    'antigravity-cli',
    'brain',
    'agy-untitled-1',
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  await writeFile(
    agyUntitledTranscript,
    jsonl([
      {
        step_index: 0,
        type: 'USER_INPUT',
        created_at: '2026-11-26T06:00:00Z',
        content: '<USER_REQUEST>\nAudit build pipeline\n</USER_REQUEST>',
      },
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-26T06:00:05Z',
        model: 'gemini-3.8-flash-low',
        tool_calls: [
          {
            name: 'call_mcp_tool',
            args: {
              ServerName: '"orion"',
              ToolName: '"read_thread"',
              Arguments: JSON.stringify({ query: 'pipeline audit' }),
            },
          },
          {
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify(`{\n  git status -s\n  echo "${'x'.repeat(2000)}"\n}`),
            },
          },
          {
            name: 'manage_task',
            args: { Action: '"status"', TaskId: '"t-1"' },
          },
        ],
      },
      { step_index: 2, type: 'GENERIC', created_at: '2026-11-26T06:00:06Z', content: 'ok' },
      { step_index: 3, type: 'GENERIC', created_at: '2026-11-26T06:00:07Z', content: 'clean' },
      { step_index: 4, type: 'GENERIC', created_at: '2026-11-26T06:00:08Z', content: 'running' },
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        created_at: '2026-11-26T06:00:10Z',
        model: 'gemini-3.8-flash-low',
        content: 'Build pipeline looks solid.',
      },
    ])
  );

  const agyScan = await scanImportableSessions({
    home,
    excludeSessionIds: ['claude-known', 'agy-known'],
    spawnAgy: pagedAgy.spawnFn,
    agyCommand: 'agy',
    clientVersion: '1.0.244',
  });
  const agySummaries = agyScan.sessions.filter((session) => session.providerId === 'antigravity');
  assert.deepEqual(
    agySummaries.map((session) => session.sessionId),
    ['agy-sess-1', 'agy-sess-2', 'agy-untitled-1'],
    'filters out known sessions, Durango temp probe cwds, and missing directories'
  );
  assert.equal(agySummaries[0].title, 'Refactor auth middleware 🔒');
  assert.equal(agySummaries[0].cwd, project);
  assert.equal(agySummaries[0].filePath, agyTranscriptPath);
  assert.equal(agySummaries[2].title, '', 'preserves missing title until transcript conversion');
  assert.equal(agySummaries[2].createdAt, '', 'preserves missing createdAt until transcript conversion');

  const agyCwdFiltered = await scanImportableSessions({
    home,
    cwd: agyProject2,
    spawnAgy: pagedAgy.spawnFn,
    agyCommand: 'agy',
  });
  assert.deepEqual(
    agyCwdFiltered.sessions.map((session) => session.sessionId),
    ['agy-sess-2'],
    'cwd matching filters Antigravity sessions accurately'
  );

  // 4. Read Antigravity sessions: full transcript.jsonl, untitled prompt/timestamp fallback, resume-only fallback,
  //    path containment, and symlink-safe no-follow rejection!
  const outsideSecret = path.join(home, 'secret-outside.jsonl');
  await writeFile(
    outsideSecret,
    jsonl([
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-11-28T00:00:00Z', content: 'SECRET' },
      { step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-11-28T00:00:01Z', content: 'SECRET REPLY' },
    ])
  );
  const symlinkedLeafPath = path.join(
    home,
    '.gemini',
    'antigravity-cli',
    'brain',
    'agy-symlink-leaf',
    '.system_generated',
    'logs',
    'transcript.jsonl'
  );
  await fs.mkdir(path.dirname(symlinkedLeafPath), { recursive: true });
  await fs.symlink(outsideSecret, symlinkedLeafPath);

  const outsideDir = path.join(home, 'outside-dir');
  await writeFile(path.join(outsideDir, '.system_generated', 'logs', 'transcript.jsonl'), '[]\n');
  const symlinkedSessionDir = path.join(home, '.gemini', 'antigravity-cli', 'brain', 'agy-symlink-dir');
  await fs.symlink(outsideDir, symlinkedSessionDir);

  const [agyFull, agyResumeOnly, agyUntitled, agyTraversal, agySymlinkLeaf, agySymlinkDir, agySymlinkIdOnly] =
    await readImportableSessions({
      home,
      sessions: [
        agySummaries[0],
        agySummaries[1],
        agySummaries[2],
        {
          providerId: 'antigravity',
          sessionId: 'agy-sess-1',
          filePath: path.join(home, 'elsewhere', 'transcript.jsonl'),
          cwd: project,
        },
        {
          providerId: 'antigravity',
          sessionId: 'agy-symlink-leaf',
          filePath: symlinkedLeafPath,
          cwd: project,
        },
        {
          providerId: 'antigravity',
          sessionId: 'agy-symlink-dir',
          filePath: path.join(symlinkedSessionDir, '.system_generated', 'logs', 'transcript.jsonl'),
          cwd: project,
        },
        {
          providerId: 'antigravity',
          sessionId: 'agy-symlink-leaf',
          cwd: project,
        },
      ],
    });
  assert.equal(agyTraversal, null, 'paths outside Antigravity brain store are refused');
  assert.equal(agySymlinkLeaf, null, 'symlinked transcript.jsonl is refused without resume-only fallback');
  assert.equal(agySymlinkDir, null, 'symlinked intermediate directory is refused without resume-only fallback');
  assert.equal(agySymlinkIdOnly, null, 'sessionId-only branch also enforces symlink-safe containment');

  assert.equal(agyFull.providerId, 'antigravity');
  assert.equal(agyFull.sessionId, 'agy-sess-1');
  assert.equal(agyFull.model, 'gemini-4-neon-high');
  assert.deepEqual(
    agyFull.messages.map((message) => [message.role, message.content]),
    [
      ['user', 'Refactor auth middleware'],
      ['agent', 'Refactored the auth middleware cleanly.'],
    ]
  );
  assert.equal(agyFull.messages[1].modelId, 'antigravity:gemini-4-neon-high');
  assert.equal(agyFull.messages[1].activities[0].type, 'thought');
  assert.equal(agyFull.messages[1].activities[1].type, 'command');
  assert.equal(agyFull.messages[1].activities[1].output, 'auth.ts\nmiddleware.ts');
  assert.equal(agyFull.messages[1].activities[2].status, 'done', 'empty GENERIC consumes its slot cleanly');
  assert.equal(agyFull.messages[1].activities[3].output, 'check failed', 'subsequent tool result stays aligned across planner steps');
  assert.equal(agyFull.messages[1].activities[3].status, 'error', 'errored GENERIC marks tool activity as error');
  assert.equal(agyFull.messages[1].activities[3].exitCode, 2);

  assert.equal(agyUntitled.title, 'Audit build pipeline', 'derives title from first user prompt when ACP title is blank');
  assert.equal(agyUntitled.createdAt, '2026-11-26T06:00:00Z', 'derives createdAt from transcript when ACP createdAt is blank');
  const untitledActivities = agyUntitled.messages[1].activities;
  assert.equal(untitledActivities[0].type, 'tool', 'imported call_mcp_tool is not a shell command');
  assert.equal(untitledActivities[0].kind, 'other');
  assert.equal(untitledActivities[0].title, 'Read thread · orion - pipeline audit');
  assert.equal(untitledActivities[0].detail, 'pipeline audit');
  assert.equal(untitledActivities[1].type, 'command');
  assert.equal(untitledActivities[1].title, 'Command - git status -s', 'multiline brace command uses meaningful preview');
  assert.ok(untitledActivities[1].detail.length <= 1600, 'imported run_command detail is length-bounded');
  assert.equal(untitledActivities[2].title, 'Task - status', 'imported meta-tool gets concise summary');
  assert.equal(untitledActivities[2].detail, 'status');

  assert.equal(agyResumeOnly.providerId, 'antigravity');
  assert.equal(agyResumeOnly.sessionId, 'agy-sess-2');
  assert.equal(agyResumeOnly.cwd, agyProject2);
  assert.equal(agyResumeOnly.title, 'Resume-only Antigravity session');
  assert.equal(agyResumeOnly.messages.length, 1, 'genuinely missing transcript.jsonl yields a resume-ready thread');

  // --- Follow-up 4: Searchable/filterable picker & monotonic re-sync ---------
  // Scan populates preview, turnCount, and messageCount from local Antigravity transcript.
  assert.equal(agySummaries[0].messageCount, 2, 'reports exact Antigravity messageCount on scan');
  assert.equal(agySummaries[0].turnCount, 1, 'reports exact Antigravity turnCount on scan');
  assert.equal(agySummaries[2].preview, 'Audit build pipeline', 'surfaces transcript preview even when ACP title is blank');
  assert.ok(agyFull.updatedAt, 'converted transcript carries updatedAt');

  // Search, project folder, date range, and provider filtering.
  const nowMs = Date.parse('2026-11-28T15:00:00Z');
  const filterFixtures = [
    {
      providerId: 'antigravity',
      sessionId: 'agy-1111',
      filePath: '/a',
      cwd: '/work/alpha',
      title: 'Refactor auth middleware',
      preview: 'Add JWT refresh token rotation',
      createdAt: '2026-11-28T10:00:00Z',
      updatedAt: '2026-11-28T14:00:00Z',
    },
    {
      providerId: 'claude',
      sessionId: 'claude-2222',
      filePath: '/b',
      cwd: '/work/beta',
      title: 'Fix sidebar spacing',
      preview: 'Adjust padding in navigation',
      createdAt: '2026-11-24T10:00:00Z',
      updatedAt: '2026-11-24T10:00:00Z',
    },
    {
      providerId: 'codex',
      sessionId: 'codex-3333',
      filePath: '/c',
      cwd: '/work/alpha',
      title: 'Database index migration',
      preview: 'Create partial index on build_queue',
      createdAt: '2026-10-01T10:00:00Z',
      updatedAt: '2026-10-01T10:00:00Z',
    },
  ];

  // Keyword matching across title, preview snippet, session ID, and project folder path.
  assert.deepEqual(
    filterImportableSessions(filterFixtures, { query: 'jwt rotation', nowMs }).map((s) => s.sessionId),
    ['agy-1111']
  );
  assert.deepEqual(
    filterImportableSessions(filterFixtures, { query: 'claude-2222', nowMs }).map((s) => s.sessionId),
    ['claude-2222']
  );
  assert.deepEqual(
    filterImportableSessions(filterFixtures, { query: '/work/beta', nowMs }).map((s) => s.sessionId),
    ['claude-2222']
  );
  assert.deepEqual(
    filterImportableSessions(filterFixtures, { projectCwd: '/work/alpha', nowMs }).map((s) => s.sessionId),
    ['agy-1111', 'codex-3333']
  );
  assert.deepEqual(
    filterImportableSessions(filterFixtures, { dateRange: 'today', nowMs }).map((s) => s.sessionId),
    ['agy-1111']
  );
  assert.deepEqual(
    filterImportableSessions(filterFixtures, { dateRange: '7d', nowMs }).map((s) => s.sessionId),
    ['agy-1111', 'claude-2222']
  );
  assert.deepEqual(
    filterImportableSessions(filterFixtures, { dateRange: 'any', providerId: 'codex', nowMs }).map((s) => s.sessionId),
    ['codex-3333']
  );

  // Distinct projects puts current project first, then orders by count.
  const projectOpts = distinctImportProjects(filterFixtures, '/work/beta');
  assert.deepEqual(
    projectOpts.map((p) => [p.name, p.count, p.isCurrent]),
    [
      ['beta', 1, true],
      ['alpha', 2, false],
    ]
  );

  // Update detection: detects newer turns after external continuation in agy CLI.
  const localThread = {
    createdAt: '2026-11-28T11:55:00Z',
    importedFrom: {
      providerId: 'antigravity',
      sessionId: 'agy-sess-1',
      importedAt: '2026-11-28T11:56:00Z',
      lastSyncedAt: '2026-11-28T12:00:00Z',
      syncedMessageCount: 2,
    },
    summary: {
      messageCount: 2,
      agentRunCount: 1,
      hasUserMessage: true,
      lastMessage: { id: 'm2', role: 'agent', ts: '2026-11-28T11:55:10Z', completedAt: '2026-11-28T11:55:10Z' },
      lastAgentRun: { id: 'm2', ts: '2026-11-28T11:55:10Z', completedAt: '2026-11-28T11:55:10Z' },
    },
  };
  assert.equal(detectImportedSessionUpdate(agySummaries[0], localThread).hasUpdates, false, 'up-to-date session is not flagged');

  // Append a brand-new external turn to agy-sess-1 on disk and re-scan.
  const updatedAgyLines = [
    ...(await fs.readFile(agyTranscriptPath, 'utf8')).trim().split('\n').map((line) => JSON.parse(line)),
    {
      step_index: 7,
      type: 'USER_INPUT',
      created_at: '2026-11-28T12:15:00Z',
      content: `<USER_REQUEST>\nAdd unit tests for token expiry\n\n${promptSuggestionInstruction}\n</USER_REQUEST>`,
    },
    {
      step_index: 8,
      type: 'PLANNER_RESPONSE',
      created_at: '2026-11-28T12:15:12Z',
      model: 'gemini-4-neon-high',
      content: 'Added token expiry unit tests.\n<!--durango-next: Run tests-->',
    },
  ];
  await writeFile(agyTranscriptPath, jsonl(updatedAgyLines));

  const rescanAfterNewTurn = await scanImportableSessions({
    home,
    excludeSessionIds: ['claude-known'],
    spawnAgy: pagedAgy.spawnFn,
    agyCommand: 'agy',
  });
  const updatedSummary = rescanAfterNewTurn.sessions.find((s) => s.sessionId === 'agy-sess-1');
  assert.equal(updatedSummary.messageCount, 4);
  assert.equal(updatedSummary.turnCount, 2);
  const updateCheck = detectImportedSessionUpdate(updatedSummary, localThread);
  assert.equal(updateCheck.hasUpdates, true, 'detects newly added external turns');
  assert.equal(updateCheck.newMessagesEstimate, 2);

  // Re-read transcript and verify monotonic reconciliation preserves IDs and avoids duplicates.
  const [rereadAgy] = await readImportableSessions({ home, sessions: [updatedSummary] });
  assert.equal(rereadAgy.messages.length, 4);

  // A local turn has no native step IDs yet. Its visible prompt and reply
  // must align even though the provider recorded composer metadata.
  const local = [
    ...agyFull.messages,
    { id: 'local-user', role: 'user', content: 'Add unit tests for token expiry' },
    { id: 'local-agent', role: 'agent', status: 'done', content: 'Added token expiry unit tests.' },
  ];
  const synced = reconcileImportedMessages(local, rereadAgy.messages);
  assert.equal(synced.addedCount, 0);
  assert.deepEqual(synced.messages.map(m => m.content), local.map(m => m.content));
  assert.equal(updatedSummary.preview, 'Add unit tests for token expiry');

  const firstSync = reconcileImportedMessages(agyFull.messages, rereadAgy.messages);
  assert.equal(firstSync.changed, true);
  assert.equal(firstSync.addedCount, 2);
  assert.equal(firstSync.messages.length, 4);
  assert.equal(firstSync.messages[0].id, agyFull.messages[0].id, 'preserves existing user message id');
  assert.equal(firstSync.messages[1].id, agyFull.messages[1].id, 'preserves existing agent message id');
  assert.deepEqual(
    firstSync.messages.map((m) => [m.role, m.content]),
    [
      ['user', 'Refactor auth middleware'],
      ['agent', 'Refactored the auth middleware cleanly.'],
      ['user', 'Add unit tests for token expiry'],
      ['agent', 'Added token expiry unit tests.'],
    ]
  );

  // Running reconcile again with fresh UUIDs is strictly idempotent (zero duplicates).
  const secondSync = reconcileImportedMessages(firstSync.messages, rereadAgy.messages);
  assert.equal(secondSync.changed, false);
  assert.equal(secondSync.addedCount, 0);
  assert.equal(secondSync.messages.length, 4);

  // Handles repeated identical short user prompts ("ok") monotonically.
  const repeatedExisting = [
    { id: 'u1', role: 'user', content: 'ok', ts: '2026-11-28T10:00:00Z' },
    { id: 'a1', role: 'agent', content: 'Step 1 done', ts: '2026-11-28T10:00:05Z' },
  ];
  const repeatedIncoming = [
    { id: 'nu1', role: 'user', content: 'ok', ts: '2026-11-28T10:00:00Z' },
    { id: 'na1', role: 'agent', content: 'Step 1 done', ts: '2026-11-28T10:00:05Z' },
    { id: 'nu2', role: 'user', content: 'ok', ts: '2026-11-28T10:01:00Z' },
    { id: 'na2', role: 'agent', content: 'Step 2 done', ts: '2026-11-28T10:01:05Z' },
  ];
  const repeatedMerged = reconcileImportedMessages(repeatedExisting, repeatedIncoming);
  assert.equal(repeatedMerged.addedCount, 2);
  assert.equal(repeatedMerged.messages.length, 4);
  assert.equal(reconcileImportedMessages(repeatedMerged.messages, repeatedIncoming).addedCount, 0);

  // Replaces a resume-only placeholder cleanly once real turns arrive.
  const placeholderThread = [
    {
      id: 'ph-1',
      role: 'agent',
      kind: 'agent-run',
      status: 'done',
      content: ANTIGRAVITY_RESUME_PLACEHOLDER_TEXT,
      activities: [],
      ts: '2026-11-27T09:00:00Z',
    },
  ];
  const replaced = reconcileImportedMessages(placeholderThread, rereadAgy.messages);
  assert.equal(replaced.changed, true);
  assert.equal(replaced.addedCount, 4);
  assert.equal(replaced.messages[0].role, 'user');
  // Never overwrites real messages with a resume-only placeholder.
  const keepReal = reconcileImportedMessages(rereadAgy.messages, placeholderThread);
  assert.equal(keepReal.changed, false);
  assert.equal(keepReal.messages.length, 4);

  // Title update preserves custom user titles and only upgrades generic defaults.
  assert.equal(shouldUpdateImportedTitle('Antigravity conversation', 'Refactor auth'), true);
  assert.equal(shouldUpdateImportedTitle('My custom pinned title', 'Refactor auth'), false);
  assert.equal(shouldUpdateImportedTitle('My custom pinned title', 'Antigravity conversation'), false);

  // --- Blocking #6: Reconciliation regressions (repeated turns, rewritten reply, tool output/error/attachments, whitespace) ---
  // Scenario 1: Repeated short exchanges (`ok / partial` -> `ok / partial completed / ok / partial`) align positionally with ZERO lost turns.
  const repeatedPartialExisting = [
    { id: 'ex-u1', role: 'user', content: 'ok', ts: '2026-11-28T10:00:00Z' },
    { id: 'ex-a1', role: 'agent', content: 'partial', ts: '2026-11-28T10:00:05Z' },
  ];
  const repeatedPartialIncoming = [
    { id: 'in-u1', role: 'user', content: 'ok', ts: '2026-11-28T10:00:00Z' },
    { id: 'in-a1', role: 'agent', content: 'partial completed', ts: '2026-11-28T10:00:05Z' },
    { id: 'in-u2', role: 'user', content: 'ok', ts: '2026-11-28T10:01:00Z' },
    { id: 'in-a2', role: 'agent', content: 'partial', ts: '2026-11-28T10:01:05Z' },
  ];
  const repeatedPartialMerged = reconcileImportedMessages(repeatedPartialExisting, repeatedPartialIncoming);
  assert.equal(repeatedPartialMerged.changed, true);
  assert.equal(repeatedPartialMerged.addedCount, 2, 'appends both new turns without skipping intermediate turns');
  assert.equal(repeatedPartialMerged.updatedCount, 1, 'updates first partial reply in place');
  assert.equal(repeatedPartialMerged.messages[0].id, 'ex-u1');
  assert.equal(repeatedPartialMerged.messages[1].id, 'ex-a1');
  assert.deepEqual(
    repeatedPartialMerged.messages.map((m) => [m.role, m.content]),
    [
      ['user', 'ok'],
      ['agent', 'partial completed'],
      ['user', 'ok'],
      ['agent', 'partial'],
    ]
  );

  // Scenario 2: Rewritten final agent response updates in place (NEVER appends a second consecutive agent bubble).
  const rewrittenExisting = [
    { id: 'rw-u1', role: 'user', content: 'Fix auth bug', ts: '2026-11-28T11:00:00Z' },
    { id: 'rw-a1', role: 'agent', content: 'Draft answer about cookies', ts: '2026-11-28T11:00:10Z' },
  ];
  const rewrittenIncoming = [
    { id: 'rw-in-u1', role: 'user', content: 'Fix auth bug', ts: '2026-11-28T11:00:00Z' },
    { id: 'rw-in-a1', role: 'agent', content: 'Completely rewritten final solution', ts: '2026-11-28T11:00:20Z' },
  ];
  const rewrittenMerged = reconcileImportedMessages(rewrittenExisting, rewrittenIncoming);
  assert.equal(rewrittenMerged.changed, true);
  assert.equal(rewrittenMerged.addedCount, 0);
  assert.equal(rewrittenMerged.updatedCount, 1);
  assert.equal(rewrittenMerged.messages.length, 2, 'never creates duplicate consecutive agent bubbles');
  assert.equal(rewrittenMerged.messages[1].id, 'rw-a1', 'preserves local agent message id');
  assert.equal(rewrittenMerged.messages[1].content, 'Completely rewritten final solution');

  // Scenario 3: Newly available tool outputs, attachments, and error status on an otherwise unchanged reply merge in place.
  const toolExisting = [
    {
      id: 'tl-u1',
      role: 'user',
      content: 'Run unit tests',
      ts: '2026-11-28T12:00:00Z',
      linkedTasks: [{ id: 'task-1', title: 'Test suite', description: '' }],
    },
    {
      id: 'tl-a1',
      role: 'agent',
      kind: 'agent-run',
      status: 'done',
      content: 'Ran test suite.',
      activities: [
        { id: 'act-local-1', type: 'command', kind: 'execute', title: 'Command - bun test', detail: 'bun test', status: 'done' },
      ],
      ts: '2026-11-28T12:00:05Z',
    },
  ];
  const toolIncoming = [
    { id: 'tl-in-u1', role: 'user', content: 'Run unit tests', ts: '2026-11-28T12:00:00Z' },
    {
      id: 'tl-in-a1',
      role: 'agent',
      kind: 'agent-run',
      status: 'error',
      error: 'Test command exited with code 1',
      content: 'Ran test suite.',
      attachments: [{ id: 'att-1', name: 'log.txt', path: '/tmp/log.txt', mimeType: 'text/plain', size: 120 }],
      activities: [
        {
          id: 'act-fresh-1',
          type: 'command',
          kind: 'execute',
          title: 'Command - bun test',
          detail: 'bun test',
          output: '1 failed',
          exitCode: 1,
          status: 'error',
        },
      ],
      ts: '2026-11-28T12:00:05Z',
    },
  ];
  const toolMerged = reconcileImportedMessages(toolExisting, toolIncoming);
  assert.equal(toolMerged.changed, true);
  assert.equal(toolMerged.updatedCount, 1);
  assert.equal(toolMerged.messages[0].linkedTasks[0].id, 'task-1', 'retains local metadata on user message');
  assert.equal(toolMerged.messages[1].id, 'tl-a1', 'retains local agent message id');
  assert.equal(toolMerged.messages[1].activities[0].id, 'act-local-1', 'retains local activity id');
  assert.equal(toolMerged.messages[1].activities[0].output, '1 failed', 'merges newly available tool output');
  assert.equal(toolMerged.messages[1].activities[0].status, 'error');
  assert.equal(toolMerged.messages[1].activities[0].exitCode, 1);
  assert.equal(toolMerged.messages[1].status, 'error', 'merges error status');
  assert.equal(toolMerged.messages[1].error, 'Test command exited with code 1');
  assert.equal(toolMerged.messages[1].attachments?.length, 1, 'merges newly available attachments');

  // Scenario 4: Whitespace inside code blocks is NOT collapsed during comparison.
  const wsExisting = [
    { id: 'ws-u1', role: 'user', content: 'Show indent', ts: '2026-11-28T13:00:00Z' },
    { id: 'ws-a1', role: 'agent', content: '```py\ndef f():\n    return 1\n```', ts: '2026-11-28T13:00:05Z' },
  ];
  const wsIncoming = [
    { id: 'ws-in-u1', role: 'user', content: 'Show indent', ts: '2026-11-28T13:00:00Z' },
    { id: 'ws-in-a1', role: 'agent', content: '```py\ndef f():\n  return 1\n```', ts: '2026-11-28T13:00:05Z' },
  ];
  const wsMerged = reconcileImportedMessages(wsExisting, wsIncoming);
  assert.equal(wsMerged.changed, true, 'detects indentation change inside code block');
  assert.equal(wsMerged.updatedCount, 1);
  assert.equal(wsMerged.messages[1].content, '```py\ndef f():\n  return 1\n```');

  // --- Blocking #7: Provider-keyed thread lookup + import owner priority ------
  const pickerThreads = [
    // Prepended branch copy appears FIRST in array (just like `branchThread` does).
    {
      id: 'branch-copy',
      createdAt: '2026-11-28T14:00:00Z',
      branchedFromThreadId: 'orig-import',
      pendingForkProviders: ['antigravity'],
      agentSessionIds: { antigravity: 'shared-id-1' },
    },
    // Different provider with the exact same bare sessionId string.
    {
      id: 'claude-owner',
      createdAt: '2026-11-28T09:00:00Z',
      agentSessionIds: { claude: 'shared-id-1' },
      importedFrom: { providerId: 'claude', sessionId: 'shared-id-1', importedAt: '2026-11-28T09:00:00Z' },
    },
    // Original imported Antigravity thread appears later in array.
    {
      id: 'orig-import',
      createdAt: '2026-11-28T08:00:00Z',
      agentSessionIds: { antigravity: 'shared-id-1' },
      importedFrom: { providerId: 'antigravity', sessionId: 'shared-id-1', importedAt: '2026-11-28T08:00:00Z' },
    },
    // Second explicit owner (newer import) to verify unambiguous earliest-owner tie-break.
    {
      id: 'dup-import',
      createdAt: '2026-11-28T11:00:00Z',
      agentSessionIds: { antigravity: 'shared-id-1' },
      importedFrom: { providerId: 'antigravity', sessionId: 'shared-id-1', importedAt: '2026-11-28T11:00:00Z' },
    },
  ];
  const indexed = indexLinkedImportThreads(pickerThreads);
  assert.equal(
    findLinkedImportThread(pickerThreads, 'antigravity', 'shared-id-1')?.id,
    'orig-import',
    'prefers original explicit importedFrom owner over prepended branch copy'
  );
  assert.equal(
    findLinkedImportThread(pickerThreads, 'claude', 'shared-id-1')?.id,
    'claude-owner',
    'keys thread lookup by (providerId, sessionId) without cross-provider collision'
  );
  assert.equal(
    indexed.get(providerSessionKey('antigravity', 'shared-id-1'))?.ambiguous,
    true,
    'flags multiple explicit owners cleanly'
  );

  // --- Blocking #8: Symlink-safe verified file handles for Claude & Codex -----
  const activeClaudeDir = path.join(customClaude, 'projects', '-work-my-app');
  const claudeSymlinkLeaf = path.join(activeClaudeDir, 'claude-symlink-leaf.jsonl');
  await fs.symlink(outsideSecret, claudeSymlinkLeaf);
  const claudeSymlinkDir = path.join(customClaude, 'projects', 'symlinked-project');
  await fs.symlink(outsideDir, claudeSymlinkDir);

  const codexRootDir = path.join(customCodex, 'sessions', '2026', '11');
  await fs.mkdir(codexRootDir, { recursive: true });
  const codexSymlinkLeaf = path.join(codexRootDir, 'rollout-2026-11-28-00000000-0000-4000-8000-000000000099.jsonl');
  await fs.symlink(outsideSecret, codexSymlinkLeaf);
  const codexSymlinkDir = path.join(customCodex, 'sessions', 'symlinked-sub');
  await fs.symlink(outsideDir, codexSymlinkDir);

  const [
    claudeValidRes,
    claudeSymLeafRes,
    claudeSymDirRes,
    claudeMismatchIdRes,
    codexSymLeafRes,
    codexSymDirRes,
  ] = await readImportableSessions({
    home,
    sessions: [
      { providerId: 'claude', filePath: path.join(activeClaudeDir, 'claude-cli.jsonl'), sessionId: 'claude-cli' },
      { providerId: 'claude', filePath: claudeSymlinkLeaf },
      { providerId: 'claude', filePath: path.join(claudeSymlinkDir, 'transcript.jsonl') },
      { providerId: 'claude', filePath: path.join(activeClaudeDir, 'claude-cli.jsonl'), sessionId: 'wrong-session-id' },
      { providerId: 'codex', filePath: codexSymlinkLeaf },
      { providerId: 'codex', filePath: path.join(codexSymlinkDir, 'rollout.jsonl') },
    ],
  });
  assert.equal(claudeValidRes?.sessionId, 'claude-cli', 'reads regular Claude transcript under active root');
  assert.equal(claudeSymLeafRes, null, 'refuses symlinked Claude transcript leaf');
  assert.equal(claudeSymDirRes, null, 'refuses symlinked Claude intermediate directory');
  assert.equal(claudeMismatchIdRes, null, 'refuses Claude transcript when sessionId mismatches request');
  assert.equal(codexSymLeafRes, null, 'refuses symlinked Codex transcript leaf');
  assert.equal(codexSymDirRes, null, 'refuses symlinked Codex intermediate directory');

  // --- Medium #3: Like-for-like update detection (no sticky update badge) -----
  const unansweredTrailingSummary = {
    updatedAt: '2026-11-28T15:00:00Z',
    turnCount: 2, // 2 user prompts, 1 agent reply -> Math.max(2, 1) === 2
    messageCount: 3,
  };
  const syncedUnansweredThread = {
    createdAt: '2026-11-28T14:50:00Z',
    importedFrom: {
      providerId: 'antigravity',
      sessionId: 'agy-unanswered',
      importedAt: '2026-11-28T14:55:00Z',
      lastSyncedAt: '2026-11-28T15:00:00Z',
      syncedMessageCount: 3,
      sourceTurnCount: 2,
      sourceMessageCount: 3,
      sourceUpdatedAt: '2026-11-28T15:00:00Z',
    },
    summary: {
      messageCount: 3,
      agentRunCount: 1, // fewer than turnCount (2) because last prompt is unanswered!
      hasUserMessage: true,
    },
  };
  assert.equal(
    detectImportedSessionUpdate(unansweredTrailingSummary, syncedUnansweredThread).hasUpdates,
    false,
    'unanswered trailing user prompt does not leave a sticky Updated badge after syncing'
  );

  // --- Medium #5: Root preservation & platform-aware case sensitivity ---------
  assert.equal(normalizeImportPath('/'), '/');
  assert.equal(normalizeImportPath('///'), '/');
  assert.equal(normalizeImportPath('C:\\'), 'C:/');
  assert.equal(importFolderName('/'), '/');
  const rootAndCaseFixtures = [
    { providerId: 'claude', sessionId: 'r1', filePath: '/a', cwd: '/', title: 'Root', createdAt: '2026-11-28T10:00:00Z', updatedAt: '2026-11-28T10:00:00Z' },
    { providerId: 'claude', sessionId: 'c1', filePath: '/b', cwd: '/work/App', title: 'Upper', createdAt: '2026-11-28T10:00:00Z', updatedAt: '2026-11-28T10:00:00Z' },
    { providerId: 'claude', sessionId: 'c2', filePath: '/c', cwd: '/work/app', title: 'Lower', createdAt: '2026-11-28T10:00:00Z', updatedAt: '2026-11-28T10:00:00Z' },
  ];
  const caseSensitiveProjects = distinctImportProjects(rootAndCaseFixtures, '/', { caseInsensitive: false });
  assert.deepEqual(caseSensitiveProjects[0], { cwd: '/', name: '/', count: 1, isCurrent: true });
  assert.deepEqual(
    caseSensitiveProjects
      .slice(1)
      .map((p) => p.cwd)
      .sort(),
    ['/work/App', '/work/app'],
    'preserves filesystem root / and keeps case-distinct paths separate on case-sensitive platforms'
  );
  assert.deepEqual(
    filterImportableSessions(rootAndCaseFixtures, { projectCwd: '/', caseInsensitive: false }).map((s) => s.sessionId),
    ['r1']
  );
  assert.deepEqual(
    filterImportableSessions(rootAndCaseFixtures, { projectCwd: '/work/App', caseInsensitive: false }).map((s) => s.sessionId),
    ['c1']
  );
  assert.deepEqual(
    filterImportableSessions(rootAndCaseFixtures, { projectCwd: '/work/App', caseInsensitive: true }).map((s) => s.sessionId),
    ['c1', 'c2'],
    'matches case-insensitively when caseInsensitive is true'
  );

  // --- Low #1: Large Codex session picks newest tail prompt over head prompt ---
  const largeCodexId = '00000000-0000-4000-8000-000000000777';
  const largeCodexPath = path.join(customCodex, 'sessions', '2026', '11', `rollout-2026-11-28-${largeCodexId}.jsonl`);
  const filler = 'x'.repeat(16 * 1024);
  const largeCodexLines = [
    {
      timestamp: '2026-11-28T01:00:00.000Z',
      type: 'session_meta',
      payload: { id: largeCodexId, cwd: project, originator: 'codex_cli_rs', timestamp: '2026-11-28T01:00:00.000Z' },
    },
    {
      timestamp: '2026-11-28T01:00:01.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'First head prompt' },
    },
    ...Array.from({ length: 24 }, (_, idx) => ({
      timestamp: `2026-11-28T01:01:${String(idx).padStart(2, '0')}.000Z`,
      type: 'response_item',
      payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: filler }] },
    })),
    {
      timestamp: '2026-11-28T01:10:00.000Z',
      type: 'event_msg',
      payload: { type: 'user_message', message: 'Newest tail prompt wins' },
    },
  ];
  await writeFile(largeCodexPath, jsonl(largeCodexLines));
  const largeCodexScan = await scanImportableSessions({ home, includeAntigravity: false });
  const largeCodexSummary = largeCodexScan.sessions.find((s) => s.sessionId === largeCodexId);
  assert.ok(largeCodexSummary, 'scans large Codex session');
  assert.equal(largeCodexSummary.title, 'First head prompt');
  assert.equal(largeCodexSummary.preview, 'Newest tail prompt wins', 'tail prompt wins over head prompt on large Codex sessions');

  // ChatGPT Desktop can pair a project without writing any local rollout.
  const hostedId = '00000000-0000-4000-8000-000000000123';
  const desktopState = new DatabaseSync(path.join(customCodex, 'state_5.sqlite'));
  desktopState.exec(`
    CREATE TABLE projects (id, metadata);
    CREATE TABLE project_roots (project_id, position, path);
  `);
  desktopState.prepare('INSERT INTO projects VALUES (1, ?)').run(JSON.stringify({
    'codex.chatGptBacking': JSON.stringify({ accountId: 'account', userId: 'user', projectId: 'p1' }),
  }));
  desktopState.prepare('INSERT INTO project_roots VALUES (1, 0, ?)').run(project);
  desktopState.close();
  await fs.mkdir(path.join(customCodex, 'sqlite'));
  const catalog = new DatabaseSync(path.join(customCodex, 'sqlite', 'codex.db'));
  catalog.exec(`CREATE TABLE local_thread_catalog (
    host_id, project_id, thread_id, display_title, source_created_at, source_updated_at, source_kind, missing_candidate
  )`);
  const now = Date.now();
  const addChat = catalog.prepare("INSERT INTO local_thread_catalog VALUES (?, ?, ?, 'Example chat', ?, ?, 'chatgpt', ?)");
  addChat.run('chatgpt:account:user', 'p1', hostedId, now / 1000, now / 1000, 0);
  addChat.run('chatgpt:account:other', 'p1', hostedId.replace('123', '126'), now / 1000, now / 1000, 0);
  addChat.run('chatgpt:account:user', 'p2', hostedId.replace('123', '124'), now / 1000, now / 1000, 0);
  addChat.run('chatgpt:account:user', 'p1', hostedId.replace('123', '125'), now / 1000, now / 1000, 1);
  catalog.close();
  const hostedScan = await scanImportableSessions({ home, includeAntigravity: false });
  const hosted = hostedScan.sessions.filter((summary) => summary.source === 'chatgpt');
  assert.equal(hosted.length, 1);
  assert.equal(hosted[0].sessionId, 'chatgpt:' + hostedId);
  assert.equal(hosted[0].updatedAt, new Date(now).toISOString());
  assert.deepEqual(filterImportableSessions(hosted, {
    query: 'Example chat', dateRange: 'today', projectCwd: project, nowMs: now,
  }), hosted);
  assert.deepEqual(await readImportableSessions({ home, sessions: hosted }), [null], 'bulk reads stay local');
  await assert.rejects(readChatGptSession(customCodex, 'chatgpt:unknown'), /no longer available/);
  await assert.rejects(readChatGptSession(customCodex, hosted[0].sessionId), /Chrome Extension/);

  let closed = false;
  const turn = {
    querySelector: (selector) => ({
      '[data-talvt-turn-state="complete"]': {},
      '[data-accepted-prompt-id] [data-user-message-bubble]': { innerText: 'My question' },
      '[data-final-response] [data-response-body]': { innerText: 'My answer' },
    })[selector],
  };
  const tab = {
    controller: 'agent',
    cdp: { send: async (method, { expression }) => {
      assert.equal(method, 'Runtime.evaluate');
      const render = (turns, origin = 'https://chatgpt.com') => runInNewContext(expression, {
        location: { origin, pathname: '/g/project/c/' + hostedId },
        document: { querySelector: (selector) =>
          selector === '[data-chatgpt-conversation-selection-target="' + hostedId + '"]'
            ? { querySelectorAll: () => turns } : null },
      });
      assert.equal(render([turn], 'https://example.org'), null);
      assert.equal(render([turn, { querySelector: () => null }]), null, 'never import a partial turn');
      return { result: { value: Array.from(render([turn])) } };
    } },
  };
  const bridge = {
    isConnected: () => true,
    openTabForAgent: async (_, { url }) => {
      assert.equal(url, 'https://chatgpt.com/c/' + hostedId);
      return { tab, ok: true };
    },
    runOnTab: (_, __, run) => run(),
    closeTab: async () => { closed = true; },
  };
  const copy = await readChatGptSession(customCodex, hosted[0].sessionId, bridge);
  assert.equal(closed, true);
  assert.deepEqual(copy.messages.map((m) => [m.role, m.content]), [['user', 'My question'], ['agent', 'My answer']]);
  const copiedThread = {
    id: 'copied', importedFrom: { providerId: copy.providerId, sessionId: copy.sessionId },
    ...importedSessionBinding(copy),
  };
  assert.equal(copiedThread.agentSessionIds?.codex, undefined);
  assert.match(copiedThread.pendingResumeContext, /User:\nMy question[\s\S]*Assistant:\nMy answer/);
  assert.equal(findLinkedImportThread([copiedThread], 'codex', hosted[0].sessionId), copiedThread);
  const localBinding = importedSessionBinding(customTranscripts.find((t) => t.providerId === 'codex'));
  assert.equal(localBinding.agentSessionIds.codex, codexId);
  assert.equal(localBinding.pendingResumeContext, undefined);

  // --- Grok session import (Grok 2.0 agent-host + legacy updates.jsonl & chat_history.jsonl) ---
  const grokHome = path.join(home, 'grok-import-home');
  const grokAhId = '22222222-2222-4222-8222-222222222222';
  const grokAhEmptyId = '22222222-2222-4222-8222-222222222223';
  const grokAhArchivedId = '22222222-2222-4222-8222-222222222224';
  const grokLegacyUpdatesId = '33333333-3333-4333-8333-333333333333';
  const grokLegacyHistoryId = '44444444-4444-4444-8444-444444444444';

  const ahDir = path.join(grokHome, 'agent-host', 'sessions', grokAhId);
  await fs.mkdir(ahDir, { recursive: true });
  await fs.writeFile(
    path.join(ahDir, 'meta.json'),
    JSON.stringify({
      schemaVersion: 1,
      sessionId: grokAhId,
      title: 'Fix greeting in app.js',
      createdAtMs: Date.parse('2026-12-23T05:09:00Z'),
      updatedAtMs: Date.parse('2026-12-23T05:10:00Z'),
      isArchived: false,
      workspacePaths: [project],
    })
  );
  await fs.writeFile(
    path.join(ahDir, 'usage.json'),
    JSON.stringify({
      sessionId: grokAhId,
      updatedAt: '2026-12-23T05:10:07Z',
      session: { primaryModelId: 'grok-4.7' },
      turns: [{ turnNumber: 1, endedAt: '2026-12-23T05:10:07Z' }],
    })
  );

  // Empty probe session (no title, no turns) and archived session must be skipped.
  await fs.mkdir(path.join(grokHome, 'agent-host', 'sessions', grokAhEmptyId), { recursive: true });
  await fs.writeFile(
    path.join(grokHome, 'agent-host', 'sessions', grokAhEmptyId, 'meta.json'),
    JSON.stringify({ sessionId: grokAhEmptyId, createdAtMs: Date.parse('2026-12-23T05:11:00Z'), isArchived: false, workspacePaths: [project] })
  );
  await fs.mkdir(path.join(grokHome, 'agent-host', 'sessions', grokAhArchivedId), { recursive: true });
  await fs.writeFile(
    path.join(grokHome, 'agent-host', 'sessions', grokAhArchivedId, 'meta.json'),
    JSON.stringify({ sessionId: grokAhArchivedId, title: 'Archived', createdAtMs: Date.parse('2026-12-23T05:12:00Z'), isArchived: true, workspacePaths: [project] })
  );

  // Legacy updates.jsonl session
  const legacyUpdDir = path.join(grokHome, 'sessions', encodeURIComponent(project), grokLegacyUpdatesId);
  await fs.mkdir(legacyUpdDir, { recursive: true });
  await fs.writeFile(
    path.join(legacyUpdDir, 'summary.json'),
    JSON.stringify({
      info: { id: grokLegacyUpdatesId, cwd: project },
      generated_title: 'Legacy updates session',
      created_at: '2026-11-01T07:00:00Z',
      updated_at: '2026-11-01T07:05:00Z',
      current_model_id: 'grok-4.6',
      num_messages: 2,
    })
  );
  await fs.writeFile(
    path.join(legacyUpdDir, 'updates.jsonl'),
    [
      JSON.stringify({ params: { update: { sessionUpdate: 'user_message_chunk', content: { text: 'Inspect README' } } } }),
      JSON.stringify({ params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc-1', kind: 'read', rawInput: { file_path: 'README.md' }, status: 'completed' } } }),
      JSON.stringify({ params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Checked README.' } } } }),
    ].join('\n') + '\n'
  );

  // Legacy chat_history.jsonl session
  const legacyHistDir = path.join(grokHome, 'sessions', encodeURIComponent(project), grokLegacyHistoryId);
  await fs.mkdir(legacyHistDir, { recursive: true });
  await fs.writeFile(
    path.join(legacyHistDir, 'chat_history.jsonl'),
    [
      JSON.stringify({ type: 'system', content: 'System prompt' }),
      JSON.stringify({ type: 'user', content: [{ type: 'text', text: '<system-reminder>skip</system-reminder>' }, { type: 'text', text: 'Summarize changes' }] }),
      JSON.stringify({ type: 'assistant', content: 'All changes summarized.' }),
    ].join('\n') + '\n'
  );

  const grokScan = await scanImportableSessions({
    home,
    env: { GROK_HOME: grokHome },
    includeAntigravity: false,
    excludeSessionIds: [`grok:${grokLegacyHistoryId}`],
  });
  const scannedGrok = grokScan.sessions.filter((s) => s.providerId === 'grok');
  assert.deepEqual(
    scannedGrok.map((s) => s.sessionId),
    [grokAhId, grokLegacyUpdatesId],
    'Grok scan should list agent-host + legacy sessions, skipping empty, archived, and excluded ids'
  );
  assert.equal(scannedGrok[0].turnCount, 1);

  const grokRead = await readImportableSessions({
    home,
    env: { GROK_HOME: grokHome },
    sessions: scannedGrok,
    exportGrokSession: async (id) => {
      assert.equal(id, grokAhId);
      return [
        '## User',
        '',
        'Change Hello to Welcome in app.js',
        '',
        '## Assistant',
        '',
        'Updating app.js now.',
        '',
        '## Tools',
        '',
        '- Edit: /tmp/app.js',
        '- Execute: git status (Check status)',
        '',
        '## Assistant',
        '',
        'Done!',
      ].join('\n');
    },
  });
  assert.equal(grokRead.length, 2);
  assert.equal(grokRead[0]?.providerId, 'grok');
  assert.equal(grokRead[0]?.model, 'grok-4.7');
  assert.equal(grokRead[0]?.title, 'Fix greeting in app.js');
  assert.equal(grokRead[0]?.messages.length, 2);
  assert.equal(grokRead[0]?.messages[0]?.role, 'user');
  assert.match(grokRead[0]?.messages[1]?.content ?? '', /Updating app\.js now\.\n\nDone!/);
  assert.equal(grokRead[0]?.messages[1]?.activities?.length, 2);
  assert.equal(grokRead[0]?.messages[1]?.activities?.[1]?.type, 'command');
  assert.ok(grokRead[0]?.messages[1]?.activities?.every((a) => typeof a.id === 'string' && a.id.length > 0 && typeof a.contentOffset === 'number'), 'exported activities must carry id and contentOffset');
  assert.equal(grokRead[0]?.sourceTurnCount, scannedGrok[0].turnCount, 'agent-host sourceTurnCount should align with scanned turnCount');

  assert.equal(grokRead[1]?.providerId, 'grok');
  assert.equal(grokRead[1]?.model, 'grok-4.6');
  assert.equal(grokRead[1]?.messages.length, 2);
  assert.equal(grokRead[1]?.messages[1]?.activities?.length, 1);
  assert.equal(grokRead[1]?.sourceMessageCount, scannedGrok[1].messageCount, 'legacy sourceMessageCount should align with scanned messageCount');

  // Direct parser unit assertions (H7: fenced code blocks, thought type, activity ids/offsets, tool clamping)
  const parsedHist = parseGrokChatHistoryJsonl(
    await fs.readFile(path.join(legacyHistDir, 'chat_history.jsonl'), 'utf8')
  );
  assert.deepEqual(
    parsedHist.map((m) => [m.role, m.content]),
    [['user', 'Summarize changes'], ['agent', 'All changes summarized.']]
  );
  assert.equal(parseGrokExportMarkdown('no headings here').length, 0);
  assert.equal(parseGrokUpdatesJsonl('').length, 0);

  const fencedExport = parseGrokExportMarkdown([
    '## User',
    '',
    'Show markdown example:',
    '```markdown',
    '## User',
    'Not a real heading',
    '## Assistant',
    'Still inside code block',
    '```',
    '',
    '## Thinking',
    '',
    'Considering the snippet carefully.',
    '',
    '## Assistant',
    '',
    'Here is your answer.',
  ].join('\n'));
  assert.equal(fencedExport.length, 2, 'headings inside fenced code blocks must not split turns');
  assert.match(fencedExport[0].content, /## User\nNot a real heading/);
  assert.equal(fencedExport[1].activities?.[0]?.type, 'thought', 'thinking blocks must emit type=thought');
  assert.ok(fencedExport[1].activities?.[0]?.id && typeof fencedExport[1].activities?.[0]?.contentOffset === 'number');

  const bigOutput = 'x'.repeat(25_000);
  const parsedUpdates = parseGrokUpdatesJsonl([
    JSON.stringify({ params: { update: { sessionUpdate: 'user_message_chunk', content: { text: 'Run check' } } } }),
    JSON.stringify({ params: { update: { sessionUpdate: 'agent_thought_chunk', content: { text: 'Thinking step' } } } }),
    JSON.stringify({ params: { update: { sessionUpdate: 'tool_call', toolCallId: 'tc-big', kind: 'execute', rawInput: { command: 'echo hi' }, content: [{ type: 'text', text: bigOutput }], status: 'completed' } } }),
    JSON.stringify({ params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'Finished.' } } } }),
  ].join('\n'));
  assert.equal(parsedUpdates.length, 2);
  assert.equal(parsedUpdates[1].activities?.[0]?.type, 'thought', 'legacy agent_thought_chunk must emit type=thought');
  assert.ok(parsedUpdates[1].activities?.every((a) => typeof a.id === 'string' && a.id.length > 0 && typeof a.contentOffset === 'number'));
  assert.ok((parsedUpdates[1].activities?.[1]?.detail?.length ?? 0) <= 13_000, 'legacy tool detail must be clamped to IMPORT_TOOL_TEXT_LIMIT');

  // H3: Leading-hyphen session IDs and symlinked legacy transcripts must be rejected.
  const dashDir = path.join(grokHome, 'agent-host', 'sessions', '--output=pwn');
  await fs.mkdir(dashDir, { recursive: true });
  await fs.writeFile(
    path.join(dashDir, 'meta.json'),
    JSON.stringify({ sessionId: '--output=pwn', title: 'Dash', createdAtMs: Date.now(), workspacePaths: [project] })
  );
  const [dashRead] = await readImportableSessions({
    home,
    env: { GROK_HOME: grokHome },
    sessions: [{ providerId: 'grok', sessionId: '--output=pwn', filePath: path.join(dashDir, 'meta.json') }],
    exportGrokSession: async () => { throw new Error('exportGrokSession must not be called for leading-hyphen IDs'); },
  });
  assert.equal(dashRead, null, 'Grok import must reject leading-hyphen session IDs');

  const outsideTranscript = path.join(home, 'outside-updates.jsonl');
  await fs.writeFile(
    outsideTranscript,
    JSON.stringify({ params: { update: { sessionUpdate: 'user_message_chunk', content: { text: 'Secret' } } } }) + '\n'
  );
  const symlinkLegacyDir = path.join(grokHome, 'sessions', encodeURIComponent(project), 'legacy-symlink-escape');
  await fs.mkdir(symlinkLegacyDir, { recursive: true });
  await fs.symlink(outsideTranscript, path.join(symlinkLegacyDir, 'updates.jsonl'));
  const scanAfterSymlink = await scanImportableSessions({
    home,
    env: { GROK_HOME: grokHome },
    includeAntigravity: false,
  });
  assert.equal(
    scanAfterSymlink.sessions.some((s) => s.sessionId === 'legacy-symlink-escape' || s.sessionId === '--output=pwn'),
    false,
    'Grok scan must skip symlinked legacy transcripts and leading-hyphen session IDs'
  );

  // Symlink escape under Grok root must be rejected.
  const outsideGrok = path.join(home, 'outside-secret.json');
  await fs.writeFile(outsideGrok, JSON.stringify({ sessionId: 'escape', workspacePaths: [project] }));
  const escapeDir = path.join(grokHome, 'agent-host', 'sessions', 'escape');
  await fs.mkdir(escapeDir, { recursive: true });
  await fs.symlink(outsideGrok, path.join(escapeDir, 'meta.json'));
  const [escapeResult] = await readImportableSessions({
    home,
    env: { GROK_HOME: grokHome },
    sessions: [{ providerId: 'grok', sessionId: 'escape', filePath: path.join(escapeDir, 'meta.json') }],
    exportGrokSession: async () => '## User\n\nHi\n\n## Assistant\n\nOk',
  });
  assert.equal(escapeResult, null, 'Grok import must reject symlink escapes outside GROK_HOME');
} finally {
  for (const [key, value] of Object.entries(originalProviderEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  await fs.rm(home, { recursive: true, force: true });
}
console.log('session import tests passed');
app.quit();
