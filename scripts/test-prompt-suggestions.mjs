import assert from 'node:assert/strict';
import { createPromptSuggestionStream, promptSuggestionMode } from '../src/main/prompt-suggestions.js';

const turn = { humanOrigin: true, prompt: 'Add a filter' };
for (const provider of ['fx', 'antigravity', 'kimi', 'grok', 'cursor', 'muse', 'opencode', 'codex']) {
  const mode = (patch = {}, shared = false) => promptSuggestionMode(provider, { ...turn, ...patch }, shared);
  assert.equal(mode(), 'inline', provider);
  assert.equal(mode({}, true), provider === 'codex' ? 'sample' : 'inline');
  const key = provider === 'codex' ? 'codexPromptSuggestions' : 'promptSuggestions';
  for (const shared of [false, true]) {
    assert.equal(mode({ providerOptions: { [key]: false } }, shared), null);
    assert.equal(mode({ suppressPromptSuggestions: true, providerOptions: { [key]: true } }, shared), null);
    assert.equal(mode({ suppressPromptSuggestions: false, providerOptions: { [key]: false } }, shared), null);
    assert.equal(mode({ humanOrigin: false }, shared), null);
    for (const flag of ['aside', 'spawnedSubagent', 'codexPlan', 'codexGoal', 'codexReview', 'codexCompact']) {
      assert.equal(mode({ [flag]: true }, shared), null);
    }
    assert.equal(mode({ prompt: '/compact' }, shared), null);
    assert.equal(mode({ prompt: '/goal fix it' }, shared), null);
  }
}
assert.equal(promptSuggestionMode('claude', turn), null, 'Claude uses its own SDK suggestion');

const check = (input, expected = input, suggestion = '') => {
  const run = (chunks) => {
    let reply = '';
    const stream = createPromptSuggestionStream((text) => { reply += text; });
    for (const chunk of chunks) {
      stream.push(chunk);
      assert.ok(expected.startsWith(reply), 'no transient metadata in streamed text: ' + JSON.stringify(reply));
    }
    assert.equal(stream.finish(), suggestion);
    assert.equal(reply, expected);
  };
  run([...input]);
  for (let i = 0; i <= input.length; i++) run([input.slice(0, i), input.slice(i)]);
};
const answer = 'Added the filter.';
const tag = '<!--durango-next: Add a test for empty results-->';
check(answer + '\n' + tag, answer, 'Add a test for empty results');
check(answer + '\r\n  <!-- durango-next: Pruébalo ahora -->\r\n', answer, 'Pruébalo ahora');
check(answer + '\n<!--durango-next: 试一下 -->', answer, '试一下');
check(tag, '', '');
for (const invalid of ['NONE', '/goal ship', '', 'TEXT', 'x'.repeat(241), 'a\tb']) {
  check(answer + '\n<!--durango-next: ' + invalid + '-->', answer);
}
check(answer + '\n<!--durango-next: incomplete', answer);
check(answer + '\n<!--durango-next: ' + 'x'.repeat(900) + '-->', answer);
check(answer + '\n' + tag + '\n\nMore.', answer + '\n\nMore.');
check(answer + '\n' + tag + '\n\nMore.\n<!--durango-next: Continue-->', answer + '\n\nMore.', 'Continue');
check(answer + '\n' + tag + '\n\n', answer, 'Add a test for empty results');
check(answer + '\n<!--durango-next: ' + 'x'.repeat(900) + '-->\nMore.', answer + '\nMore.');
check('Example:\n~~~html\n' + tag + '\n~~~\n' + tag, 'Example:\n~~~html\n' + tag + '\n~~~', 'Add a test for empty results');
check('Example:\n```html\n' + tag + '\n```');
check('Keep ' + tag + ' inline');
check('hello\n<!-- normal -->\n\n');
check('a\nb\n  \n\n');
check('x'.repeat(700) + '\n<' + 'div>');
check('x'.repeat(700) + '\n' + tag, 'x'.repeat(700), 'Add a test for empty results');
const output = [];
const stream = createPromptSuggestionStream((text) => output.push(text));
stream.push(answer);
assert.deepEqual(output, [answer], 'normal tokens stream immediately');
console.log('Prompt suggestion mode and streaming checks passed.');
