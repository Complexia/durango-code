// Opt-in compatibility check against an installed CLI. Only the Responses
// endpoint is simulated. No account, project files or user config are loaded.
import { app } from 'electron';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { createCodexAppServerDriver } from '../src/main/codex-driver.js';

const check = async () => {
  const cwd = await mkdtemp(join(tmpdir(), 'durango-codex-'));
  const cli = process.env.CODEX_TEST_CLI || 'codex';
  const firstResponse = Promise.withResolvers();
  let serial = 0;
  const requests = [];
  const server = createServer((request, response) => {
    const body = [];
    request.on('data', chunk => body.push(chunk));
    request.on('end', () => requests.push(Buffer.concat(body).toString()));
    const id = ++serial;
    const finish = () => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (type, data) => response.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n');
      send('response.created', { response: { id: 'resp_' + id } });
      send('response.output_item.done', { item: {
        type: 'message', role: 'assistant', id: 'msg_' + id, content: [{ type: 'output_text', text: 'Local reply' }],
      } });
      send('response.completed', { response: { id: 'resp_' + id, status: 'completed' } });
      response.end();
    };
    if (id === 1) firstResponse.resolve(finish);
    else finish();
  });
  try {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = 'http://127.0.0.1:' + server.address().port + '/v1';
    const run = async (input, resumeSessionId, dropAcknowledgement = false) => {
      const child = spawn(cli, ['app-server', '--stdio', '-c', 'model_provider="offline"', '-c',
        'model_providers.offline={name="offline",base_url="' + url + '",wire_api="responses",request_max_retries=0,stream_max_retries=0}'],
      { cwd, env: { HOME: cwd, CODEX_HOME: cwd, PATH: process.env.PATH, TMPDIR: cwd }, stdio: ['pipe', 'pipe', 'ignore'] });
      let session, checkpoint, text = '', timer;
      const result = Promise.withResolvers();
      child.on('error', result.reject);
      child.on('exit', () => result.reject(new Error('Codex exited before completing the turn')));
      let replayBlocked = false;
      const driver = createCodexAppServerDriver({
        ...(dropAcknowledgement ? { requestTimeoutMs: 3000 } : {}),
        child, cwd, resumeSessionId, accessMode: 'read-only',
        model: { id: 'codex:gpt-5.4', slug: 'gpt-5.4' },
        input: { threadId: 'test', prompt: 'Synthetic prompt', providerOptions: { browserUseMode: 'disabled' }, ...input },
        callbacks: {
          onText: value => { text += value; }, onFatal: error => {
            if (dropAcknowledgement && /received your message and completed the turn/.test(error)) result.resolve();
            else result.reject(new Error(error));
          },
          onActionAccepted: () => { replayBlocked = true; },
          onSessionId: id => { session = id; }, onCheckpoint: point => { checkpoint = point; },
          onActivity() {}, onGoal() {}, onStats() {}, onReasoning() {}, onRunEnd: result.resolve,
        },
      });
      const lines = createInterface({ input: child.stdout });
      lines.on('line', line => {
        const packet = JSON.parse(line);
        // Suppress both the start reply and the turn stream. Leave history
        // RPC responses intact so the driver can reconcile the committed ID.
        if (dropAcknowledgement && replayBlocked && (packet.method || packet.result?.turn)) return;
        driver.handleMessage(packet);
      });
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Codex offline check timed out')), 15000);
      });
      try {
        await Promise.race([timeout, result.promise, driver.start()]);
        if (input.codexPlan) {
          assert.equal(await driver.steer('Additional direction', [], { clientUserMessageId: 'second' }), true);
          // The first response is held until the real app-server accepts steering.
          const finish = await Promise.race([timeout, result.promise, firstResponse.promise]);
          assert.ok(finish, 'Expected a local request');
          finish();
        }
        await Promise.race([timeout, result.promise]);
        if (dropAcknowledgement) {
          assert.ok(replayBlocked);
          assert.equal(text, '');
        } else assert.match(text, /Local reply/);
        return { session, checkpoint };
      } finally {
        clearTimeout(timer);
        lines.close();
        if (child.pid && child.exitCode == null && child.signalCode == null) {
          const closed = once(child, 'close');
          child.kill();
          await closed;
        }
      }
    };
    const base = await run({ codexPlan: true, clientUserMessageId: 'first' });
    assert.equal(base.checkpoint.sessionId, base.session);
    const resumed = await run({}, base.session);
    assert.equal(resumed.session, base.session);
    const branch = await run({ forkSession: true, codexLastTurnId: base.checkpoint.turnId }, base.session);
    assert.ok(branch.session && branch.session !== base.session);
    const aside = await run({ aside: true }, base.session);
    assert.ok(aside.session && aside.session !== base.session);
    const reply = await run({ aside: true }, aside.session);
    assert.ok(reply.session && reply.session !== aside.session && reply.session !== base.session);
    assert.equal((await run({}, base.session)).session, base.session);
    const before = serial;
    const implementation = await run({
      codexApprovedPlan: '# Implement survey-fixture-123', prompt: 'Implement the plan.', codexPlan: false,
    });
    assert.ok(implementation.session && implementation.session !== base.session);
    assert.equal(serial, before + 1);
    assert.match(requests.at(-1), /survey-fixture-123/);
    assert.doesNotMatch(requests.at(-1), /Additional direction|Synthetic prompt/);
    await run({ clientUserMessageId: 'lost-ack' }, implementation.session, true);
    assert.equal(serial, before + 2, 'Lost acknowledgement must not cause a second model request');
    console.log('Offline Codex driver passed: plan, steering, resume, pinned fork, aside replies, clean plan handoff and delivery reconciliation.');
  } finally {
    server.close();
    server.closeAllConnections();
    await rm(cwd, { recursive: true, force: true });
  }
};
check().then(() => app.exit(0), error => { console.error(error); app.exit(1); });
