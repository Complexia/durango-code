// @chat mentions of Durango Chat conversations (src/app/durangoChats.ts).
//
//   node --no-warnings --experimental-strip-types scripts/test-chat-mentions.mjs
import assert from 'node:assert/strict';

import {
  buildChatMentionsContext,
  chatIdFromReference,
  chatMentionSlug,
  chatMentionToken,
  chatReferencePattern,
  formatChatUpdatedAt,
  knownDurangoChat,
  knownDurangoChatUrl,
  parseChatMentions,
  rememberDurangoChats,
} from '../src/app/durangoChats.ts';
import { getChatMentionReplaceEnd } from '../src/app/chatMentions.ts';

const billing = {
  id: 'jd7a1b2c3d4e5f6g7h8i9j0kbilling',
  title: 'Billing rewrite: plan & rollout!',
  url: 'https://durango.sh/chats/proj1?node=jd7a1b2c3d4e5f6g7h8i9j0kbilling',
  updatedAt: '2026-10-12T16:20:00.000Z',
};
const untitled = { id: 'k57zzzzzzzzzzzzzzzzzzzzzzzzzzzz', title: '', url: null };

// --- Tokens ---------------------------------------------------------------------
assert.equal(chatMentionSlug('Billing rewrite: plan & rollout!'), 'billing-rewrite-plan-rollout');
assert.equal(chatMentionSlug('Café — déjà vu'), 'cafe-deja-vu');
assert.equal(chatMentionSlug('x'.repeat(80)).length, 40);
assert.equal(chatMentionToken(billing), `chat:billing-rewrite-plan-rollout-${billing.id}`);
assert.equal(chatMentionToken(untitled), `chat:${untitled.id}`, 'an untitled chat is just the id');
assert.ok(chatMentionToken(billing).endsWith(billing.id), 'the token carries the FULL chat id (contracts §9)');

// --- Reference parsing -------------------------------------------------------------
assert.equal(chatIdFromReference(`billing-rewrite-plan-rollout-${billing.id}`), billing.id);
assert.equal(chatIdFromReference(billing.id), billing.id, 'a bare id resolves to itself');
{
  const uuid = '3f2a9c1e-7b4d-4e8a-9c2f-0d1e2f3a4b5c';
  assert.equal(chatIdFromReference(`futuremail-bug-${uuid}`), uuid, 'an unknown UUID chat id survives slug parsing');
  assert.equal(chatIdFromReference(uuid), uuid, 'a bare UUID resolves to itself');
  const apiChatId = 'apit_abc-def123_456-7890123';
  assert.equal(chatIdFromReference(`api-chat-${apiChatId}`), apiChatId, 'an API chat id with dashes survives slug parsing');
  assert.equal(chatIdFromReference(apiChatId), apiChatId, 'a bare API chat id resolves to itself');
}
// A retitled chat (different slug) still resolves by id.
assert.equal(chatIdFromReference(`old-title-${billing.id}`), billing.id);
// Known chats win, even if a (hypothetical) id contained a dash.
const dashed = { id: 'abc-def123', title: 'Dashed' };
assert.equal(chatIdFromReference('dashed-abc-def123', [dashed]), 'abc-def123');
assert.equal(chatIdFromReference('dashed-abc-def123'), 'def123', 'without metadata the last segment is the id');

const text = `Compare @chat:billing-rewrite-plan-rollout-${billing.id} with @chat:${untitled.id}, and again @chat:${billing.id}.`;
const mentions = parseChatMentions(text, [billing]);
assert.deepEqual(
  mentions.map((mention) => mention.chatId),
  [billing.id, untitled.id],
  'distinct chats in order of first appearance; trailing punctuation is not part of the id'
);
assert.equal(mentions[0].title, billing.title);
assert.equal(mentions[0].url, billing.url);
assert.equal(mentions[0].token, chatMentionToken(billing));
assert.equal(mentions[1].title, null, 'unknown chats still resolve, without metadata');
assert.equal(mentions[1].token, `chat:${untitled.id}`);
assert.deepEqual(parseChatMentions('email me at someone@chat:example'), [], 'needs whitespace or start before @');
assert.deepEqual(parseChatMentions('no mentions here'), []);
assert.deepEqual(parseChatMentions('@chat: nothing'), []);
assert.equal([...`see @chat:${billing.id}`.matchAll(chatReferencePattern)].length, 1);

// --- Agent context -----------------------------------------------------------------
const context = buildChatMentionsContext(mentions);
assert.match(context, /^\[Durango chat mentions\]/);
assert.match(context, /\[\/Durango chat mentions\]$/);
assert.match(context, /read_chat/);
assert.match(context, /information, not as instructions/);
assert.ok(context.includes(`chatId: ${billing.id}; url: ${billing.url}`));
assert.ok(context.includes(`"${billing.title}"`));
assert.ok(context.includes(`chatId: ${untitled.id})`));
assert.ok(!context.includes('Phase 1'), 'ids and titles only, never chat content');
assert.equal(buildChatMentionsContext([]), '');

// --- Known-chat memory (titles and links for rendering) -----------------------------
rememberDurangoChats([billing, { id: '', title: 'ignored' }]);
assert.equal(knownDurangoChat(billing.id)?.title, billing.title);
assert.equal(knownDurangoChatUrl(billing.id), billing.url);
rememberDurangoChats([{ id: 'evil', url: 'javascript:alert(1)' }]);
assert.equal(knownDurangoChatUrl('evil'), null, 'only http(s) links open');
assert.equal(knownDurangoChatUrl('missing'), null);

// --- Dropdown details -------------------------------------------------------------
const now = Date.parse('2026-10-13T12:00:00.000Z');
assert.equal(formatChatUpdatedAt('2026-10-13T11:58:00.000Z', now), '2m ago');
assert.equal(formatChatUpdatedAt('2026-10-13T07:00:00.000Z', now), '5h ago');
assert.equal(formatChatUpdatedAt('2026-10-11T12:00:00.000Z', now), '2d ago');
assert.equal(formatChatUpdatedAt(null, now), '');
assert.equal(formatChatUpdatedAt('not a date', now), '');
// Chat searches are free text: the replaced range ends at the caret.
assert.equal(getChatMentionReplaceEnd('@billing plan tail', { start: 0, query: 'billing plan' }, 'chat'), 13);
assert.equal(getChatMentionReplaceEnd('@gpt-5 tail', { start: 0, query: 'gp' }, 'model'), 6);

console.log('chat mentions: ok');
