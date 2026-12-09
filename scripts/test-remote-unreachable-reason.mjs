import assert from 'node:assert/strict';
import {
  describeRelayHostUnavailable,
  formatAgo,
  sanitizeRelayHostStatus,
} from '../src/main/remote/unreachable-reason.js';

const now = Date.parse('2026-12-09T09:00:00Z');
const ago = (ms) => new Date(now - ms).toISOString();

assert.equal(formatAgo(ago(10_000), now), 'just now');
assert.equal(formatAgo(ago(5 * 60_000), now), '5 min ago');
assert.equal(formatAgo(ago(3 * 3_600_000), now), '3 h ago');
assert.equal(formatAgo(ago(86_400_000), now), '1 day ago');
assert.equal(formatAgo(ago(3 * 86_400_000), now), '3 days ago');
assert.equal(formatAgo('nope', now), null);

assert.equal(sanitizeRelayHostStatus(null), null);
assert.deepEqual(sanitizeRelayHostStatus({ online: 'yes', lastSeenAt: 'bad', signedOutAt: ago(0) }), {
  online: false,
  lastSeenAt: null,
  signedOutAt: ago(0),
});

// Signed out: the real reason, and what to do about it.
const signedOut = describeRelayHostUnavailable('omarchy', { online: false, lastSeenAt: ago(0), signedOutAt: ago(9 * 3_600_000) }, now);
assert.equal(signedOut.reason, 'signed_out');
assert.match(signedOut.message, /^omarchy is signed out of Durango Code \(its sign-in ran out 9 h ago\)\. Sign in to Durango Code on omarchy/);

// Plain offline: when it was last seen.
const offline = describeRelayHostUnavailable('omarchy', { online: false, lastSeenAt: ago(2 * 3_600_000), signedOutAt: null }, now);
assert.equal(offline.reason, 'offline');
assert.match(offline.message, /^omarchy isn't connected to Durango \(last seen 2 h ago\)\./);

// Online or unknown: nothing to explain.
assert.equal(describeRelayHostUnavailable('omarchy', { online: true, lastSeenAt: null, signedOutAt: ago(0) }, now), null);
assert.equal(describeRelayHostUnavailable('omarchy', null, now), null);

console.log('remote unreachable reason tests passed');
