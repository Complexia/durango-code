// Run after upgrading Codex. Generate from the same executable used by the
// desktop. Deliberately separate from unit tests: contributors may not use
// Codex, and older versions remain supported via feature fallbacks.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = process.argv[2] || 'codex';
const root = fileURLToPath(new URL('../src/main/', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'codex-bindings-'));
try {
  execFileSync(cli, ['app-server', 'generate-ts', '--experimental', '--out', temp], { timeout: 30000 });
  const read = file => readFileSync(join(temp, file + '.ts'), 'utf8');
  const methods = new Set(['ClientRequest', 'ServerRequest', 'ServerNotification']
    .flatMap(file => [...read(file).matchAll(/"method":\s*"([^"]+)"/g)].map(match => match[1])));
  const failures = [];
  const used = new Set();
  for (const file of readdirSync(root).filter(file => /^codex-.*\.js$/.test(file))) {
    const source = readFileSync(join(root, file), 'utf8');
    for (const [, method] of source.matchAll(/['"]((?:thread|turn|item|hook|model|account|review|app|plugin|skills|mcpServer|serverRequest|command|process|rawResponse|rawResponseItem)\/[a-zA-Z][\w/]+)['"]/g)) {
      used.add(method);
      if (!methods.has(method)) failures.push(file + ' · unknown RPC ' + method);
    }
  }
  const fields = {
    ThreadPrepareApprovedPlanParams: ['threadId', 'markdown'],
    ThreadPrepareApprovedPlanResponse: ['prompt'],
    ThreadTurnsListParams: ['threadId', 'itemsView', 'limit', 'sortDirection', 'deferImages'],
    ThreadListTurn: ['id', 'status', 'items'],
    ThreadListItem: ['clientId'],
    TurnSettingsUpdateResponse: ['status'],
    ThreadResumeParams: ['threadId', 'excludeTurns'],
    ThreadRevertParams: ['threadId', 'beforeTurnId'],
    ThreadForkParams: ['threadId', 'ephemeral', 'lastTurnId', 'excludeTurns'],
    TurnSteerParams: ['expectedTurnId', 'clientUserMessageId', 'input'],
    TurnStartParams: ['clientUserMessageId', 'collaborationMode', 'additionalContext', 'serviceTier', 'effort'],
    ThreadQueueAddParams: ['input', 'clientUserMessageId'],
    ThreadSampleParams: ['threadId', 'expectedTurnId', 'prompt'],
    ThreadItem: ['clientId', 'content'],
    Model: ['serviceTiers', 'supportedReasoningEfforts', 'inputModalities'],
  };
  for (const [type, keys] of Object.entries(fields)) {
    const code = read('v2/' + type);
    for (const field of keys) {
      if (!new RegExp('\\b' + field + '\\??:').test(code)) failures.push(type + ' · missing ' + field);
    }
  }
  if (failures.length) throw new Error(failures.join('\n'));
  console.log('Codex bindings checked against', execFileSync(cli, ['--version'], { encoding: 'utf8' }).trim(),
    '·', used.size, 'referenced RPCs ·', Object.keys(fields).length, 'payloads');
} finally {
  rmSync(temp, { recursive: true, force: true });
}
