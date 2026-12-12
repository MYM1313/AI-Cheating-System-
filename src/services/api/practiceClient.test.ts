import test from 'node:test';
import assert from 'node:assert/strict';
import { parseRetryAfterMs } from './practiceClient';

test('parseRetryAfterMs parses numeric seconds and future HTTP dates safely', () => {
  assert.equal(parseRetryAfterMs('5'), 5000);
  assert.equal(parseRetryAfterMs('300'), 120000);
  assert.equal(parseRetryAfterMs('invalid'), undefined);

  const now = Date.UTC(2026, 0, 1, 0, 0, 0);
  const futureDate = new Date(now + 12_000).toUTCString();
  assert.equal(parseRetryAfterMs(futureDate, now), 12000);

  const pastDate = new Date(now - 5_000).toUTCString();
  assert.equal(parseRetryAfterMs(pastDate, now), undefined);
});
