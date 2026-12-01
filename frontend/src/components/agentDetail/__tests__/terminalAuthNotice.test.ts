import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  initialTerminalAuthNotice,
  terminalAuthNoticeReducer as reduce,
} from '../terminalAuthNotice.ts';

const failure = { type: 'auth_error', message: 'Failed to authenticate: access denied' };

test('login error survives terminal reset, exit and reconnect snapshot', () => {
  const notice = reduce(initialTerminalAuthNotice, failure);
  assert.equal(notice.message, failure.message);
  assert.equal(notice.dismissed, false);
  assert.equal(reduce(notice, { type: 'reset' }), notice);
  assert.equal(reduce(notice, { type: 'exit' }), notice);
  assert.equal(reduce(notice, failure), notice);
});

test('dismissal is local and survives reconnect; a new failure becomes visible', () => {
  const notice = reduce(initialTerminalAuthNotice, failure);
  const dismissed = reduce(notice, { type: 'dismiss_auth_error' });
  assert.equal(dismissed.dismissed, true);
  assert.equal(reduce(dismissed, failure), dismissed);
  assert.deepEqual(
    reduce(dismissed, { ...failure, message: 'Failed to sign in. Message: expired' }),
    {
      message: 'Failed to sign in. Message: expired',
      dismissed: false,
    }
  );
});

test('an authoritative clear resets the notice; malformed messages cannot hide it', () => {
  const notice = reduce(initialTerminalAuthNotice, failure);
  for (const message of [undefined, '', 199, {}, '  ']) {
    assert.equal(reduce(notice, { type: 'auth_error', message }), notice);
  }
  assert.deepEqual(
    reduce(notice, { type: 'auth_error', message: null }),
    initialTerminalAuthNotice
  );
});
