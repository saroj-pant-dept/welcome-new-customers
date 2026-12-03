import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attemptId, createHistoryStore, customerKey, ensureIndexes, errorCategory, HistoryUnavailableError, IN_FLIGHT_MS, STATUS } from '../history.js';
import { fakeCollection } from './fake-collection.js';

const SALT = 'test-salt-0123456789abcdef';

test('attempt id is deterministic per customer and creation time', () => {
  assert.equal(attemptId(SALT, '58', '2026-11-30 23:22:16'), attemptId(SALT, 58, '2026-11-30 23:22:16'));
  assert.notEqual(attemptId(SALT, '58', '2026-11-30 23:22:16'), attemptId(SALT, '59', '2026-11-30 23:22:16'));
  assert.notEqual(attemptId(SALT, '58', '2026-11-30 23:22:16'), attemptId('other-salt-0123456789', '58', '2026-11-30 23:22:16'));
});

test('customer key is one-way and does not contain the id', () => {
  const key = customerKey(SALT, '58');
  assert.match(key, /^[0-9a-f]{64}$/);
  assert.ok(!key.includes('58'.repeat(2)));
  assert.equal(key, customerKey(SALT, 58));
});

test('keys refuse a missing or short salt and invalid ids', () => {
  assert.throws(() => customerKey(undefined, '58'), /CUSTOMER_KEY_SALT/);
  assert.throws(() => customerKey('short', '58'), /CUSTOMER_KEY_SALT/);
  for (const bad of ['', '0', '-1', '1e3', 'abc', '58; drop', { $ne: null }, null]) {
    assert.throws(() => customerKey(SALT, bad), TypeError);
  }
});

test('index setup creates a unique attempt index and a customer/time index', async () => {
  const c = fakeCollection();
  await ensureIndexes(c);
  assert.deepEqual(c.calls, [
    ['createIndex', { attempt_id: 1 }, { unique: true, name: 'attempt_id_unique' }],
    ['createIndex', { customer_key: 1, event_time: -1 }, { name: 'customer_key_event_time' }],
  ]);
});

const ids = { attempt_id: 'a'.repeat(64), customer_key: 'k'.repeat(64), event_time: '2026-11-30T23:22:16.000Z' };

test('first claim wins, duplicate claim returns the existing attempt', async () => {
  const store = createHistoryStore(fakeCollection());
  assert.deepEqual(await store.claim(ids), { claimed: true });
  await store.markDelivered(ids.attempt_id, 'cap-1');
  const second = await store.claim(ids);
  assert.equal(second.claimed, false);
  assert.equal(second.existing.status, STATUS.DELIVERED);
  assert.equal(second.existing.capture_id, 'cap-1');
});

test('an in-flight attempt is not taken over; a stale or failed one is', async () => {
  let clock = new Date('2026-12-03T00:00:00Z');
  const c = fakeCollection();
  const store = createHistoryStore(c, { now: () => clock });
  await store.claim(ids);
  assert.equal((await store.claim(ids)).claimed, false);
  clock = new Date(clock.getTime() + IN_FLIGHT_MS + 1);
  assert.deepEqual(await store.claim(ids), { claimed: true, retry: true });
  await store.markFailed(ids.attempt_id, 'upstream_timeout');
  assert.deepEqual(await store.claim(ids), { claimed: true, retry: true });
  const doc = c.docs.get(ids.attempt_id);
  assert.equal(doc.tries, 3);
  assert.equal(doc.error_category, undefined);
});

test('stored documents hold only the allowed fields', async () => {
  const c = fakeCollection();
  const store = createHistoryStore(c);
  await store.claim(ids);
  await store.markDelivered(ids.attempt_id, 'cap-9');
  const keys = Object.keys(c.docs.get(ids.attempt_id)).sort();
  assert.deepEqual(keys, ['_id', 'attempt_id', 'capture_id', 'completed_at', 'customer_key', 'event_time', 'received_at', 'status', 'tries']);
});

test('history is listed newest first with a page limit', async () => {
  const c = fakeCollection();
  const store = createHistoryStore(c);
  for (const t of ['2026-11-01T00:00:00.000Z', '2026-11-03T00:00:00.000Z', '2026-11-02T00:00:00.000Z']) {
    await store.claim({ ...ids, attempt_id: t, event_time: t });
  }
  const rows = await store.listByCustomerKey(ids.customer_key, { limit: 2 });
  assert.deepEqual(rows.map((r) => r.event_time), ['2026-11-03T00:00:00.000Z', '2026-11-02T00:00:00.000Z']);
  const older = await store.listByCustomerKey(ids.customer_key, { limit: 2, before: '2026-11-02T00:00:00.000Z' });
  assert.deepEqual(older.map((r) => r.event_time), ['2026-11-01T00:00:00.000Z']);
  assert.deepEqual(c.calls.filter(([op]) => op === 'find').map(([, f]) => f), [
    { customer_key: ids.customer_key },
    { customer_key: ids.customer_key, event_time: { $lt: '2026-11-02T00:00:00.000Z' } },
  ]);
});

test('database failures surface as HistoryUnavailableError, never as empty results', async () => {
  const boom = Object.assign(new Error('connection reset'), { name: 'DbError' });
  const store = createHistoryStore(fakeCollection({ failWith: { find: boom, insertOne: boom } }));
  await assert.rejects(store.listByCustomerKey(ids.customer_key), HistoryUnavailableError);
  await assert.rejects(store.claim(ids), HistoryUnavailableError);
});

test('error categories are bounded', () => {
  assert.equal(errorCategory({ cause: { name: 'TimeoutError' } }), 'upstream_timeout');
  assert.equal(errorCategory({ cause: { status: 503 } }), 'upstream_5xx');
  assert.equal(errorCategory({ cause: { status: 400 } }), 'upstream_rejected');
  assert.equal(errorCategory({ operation: 'validate_capture' }), 'upstream_invalid_response');
  assert.equal(errorCategory(new Error('raw upstream body with secrets')), 'unknown');
});
