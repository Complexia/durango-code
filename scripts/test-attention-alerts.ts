// A thread that starts waiting on the user raises one notification; one that
// was already waiting, or was waiting long before the app opened, raises none.
import assert from 'node:assert/strict';
import { newlyWaitingThreads } from '../src/app/attentionAlerts';

const now = Date.parse('2026-12-23T12:00:00Z');
const minute = 60_000;
const none = new Map<string, number>();
const waiting = new Map([['a', now - 1_000]]);

assert.deepEqual(newlyWaitingThreads(none, waiting, now), ['a']);
assert.deepEqual(newlyWaitingThreads(waiting, waiting, now), []);
// Another thread starts waiting: only that one.
assert.deepEqual(newlyWaitingThreads(waiting, new Map([...waiting, ['b', now]]), now), ['b']);
// Asked again after an answer, or a newer request on top of the first.
assert.deepEqual(newlyWaitingThreads(none, new Map([['a', now]]), now), ['a']);
assert.deepEqual(newlyWaitingThreads(waiting, new Map([['a', now]]), now), ['a']);
// Left over from yesterday when the window opens.
assert.deepEqual(newlyWaitingThreads(none, new Map([['old', now - 30 * minute]]), now), []);

console.log('Attention alert checks passed.');
