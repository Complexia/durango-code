import assert from 'node:assert/strict';
import { selectedEngine, insertTranscript, formatTerms } from '../src/app/dictationAudio';
import { captureArguments } from '../src/main/companion/capture.js';
import { createDurangoClient } from '../src/main/durango-client.js';

const mac = { apple: true, nano: true, downloaded: false };
assert.equal(selectedEngine(null, mac), 'apple');
assert.equal(selectedEngine('off', mac), 'off');
assert.equal(selectedEngine('nano', mac), 'nano');
assert.equal(selectedEngine('apple', { ...mac, apple: false }), null);
assert.equal(selectedEngine(null, { ...mac, apple: false }), null);
assert.equal(selectedEngine('cloud', mac), 'cloud');
assert.deepEqual(captureArguments({ settings: { dictation: true, mic: true } }), ['companion', '--mic', '--dictation']);
assert.deepEqual(insertTranscript('Run this now', 4, 8, 'tests'), { text: 'Run tests now', caret: 9 });
assert.equal(insertTranscript('abc!', 3, 3, 'again').text, 'abc again!');
assert.equal(formatTerms('check type script in the blue bird repo', 'blue-bird'), 'check TypeScript in the blue-bird repo');
assert.equal(formatTerms('githubish and pnpm-lock'), 'githubish and pnpm-lock');

let user = 'one';
let posts = 0;
const client = createDurangoClient({
  credentials: { get: async () => ({ key: 'test', baseUrl: 'https://example.test' }) },
  readSession: async () => ({ user: { id: user }, token: 'test' }),
  fetchImpl: async (url: URL, init: RequestInit) => {
    assert.equal(url.pathname, '/api/v1/audio/transcriptions');
    assert.equal(init.redirect, 'error');
    if (url.searchParams.get('dictation') === 'check') {
      assert.equal(init.body, undefined);
      return Response.json({ ok: true, account: 'workspace' });
    }
    posts++;
    assert.equal(new Headers(init.headers).get('x-durango-account'), 'workspace');
    assert.equal((init.body as Uint8Array).byteLength, 32000);
    return Response.json({ ok: true, text: 'hello' });
  },
});
const session = await client.prepareDictation();
assert.equal(await client.transcribeDictation(session, new ArrayBuffer(32000)), 'hello');
user = 'two';
await assert.rejects(client.transcribeDictation(session, new ArrayBuffer(32000)), /account changed/);
assert.equal(posts, 1);
console.log('Dictation defaults, draft insertion, capture isolation and paid account binding passed');
