import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler, parseRequest } from '../index.js';
import { createHistoryStore, customerKey } from '../../../../shared/history.js';
import { fakeCollection } from '../../../../shared/__tests__/fake-collection.js';

const SALT = 'test-salt-0123456789abcdef';
const silent = { error() {} };

function seeded(rows) {
  const c = fakeCollection();
  for (const r of rows) c.docs.set(r.attempt_id, r);
  return { collection: c, openStore: async () => ({ store: createHistoryStore(c), close: async () => {} }) };
}

test('rejects anything but a scalar customer id and bounded paging', () => {
  for (const customerId of [undefined, '', '0', 'abc', '1 OR 1=1', { $gt: '' }, ['58']]) {
    assert.equal(parseRequest({ customerId }).error.statusCode, 400);
  }
  assert.equal(parseRequest({ customerId: '58', limit: '0' }).error.body.reason, 'limit');
  assert.equal(parseRequest({ customerId: '58', limit: '51' }).error.body.reason, 'limit');
  assert.equal(parseRequest({ customerId: '58', before: { $ne: null } }).error.body.reason, 'before');
  assert.deepEqual(parseRequest({ customerId: '58', limit: '5' }), { customerId: '58', limit: 5, before: undefined });
});

test('derives the lookup key server-side and returns newest first', async () => {
  const key = customerKey(SALT, '58');
  const { openStore, collection } = seeded([
    { attempt_id: 'a1'.padEnd(64, '0'), customer_key: key, status: 'failed', event_time: '2026-11-01T00:00:00.000Z', error_category: 'upstream_timeout', tries: 2 },
    { attempt_id: 'a2'.padEnd(64, '0'), customer_key: key, status: 'delivered', capture_id: 'cap-2', event_time: '2026-11-02T00:00:00.000Z', completed_at: new Date('2026-11-02T00:00:05Z'), tries: 1 },
    { attempt_id: 'a3'.padEnd(64, '0'), customer_key: customerKey(SALT, '59'), status: 'delivered', event_time: '2026-11-03T00:00:00.000Z' },
  ]);
  const main = createHandler({ openStore, logger: silent });
  const res = await main({ customerId: '58', CUSTOMER_KEY_SALT: SALT });
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.body.attempts.map((a) => a.status), ['delivered', 'failed']);
  assert.equal(res.body.attempts[0].capture_id, 'cap-2');
  assert.equal(res.body.next_before, null);
  assert.deepEqual(collection.calls.find(([op]) => op === 'find')[1], { customer_key: key });
  assert.ok(!JSON.stringify(res.body).includes(key), 'customer key is not exposed');
});

test('pages with next_before when more rows exist', async () => {
  const key = customerKey(SALT, '58');
  const rows = [1, 2, 3].map((d) => ({ attempt_id: `x${d}`.padEnd(64, '0'), customer_key: key, status: 'delivered', event_time: `2026-11-0${d}T00:00:00.000Z` }));
  const main = createHandler({ openStore: seeded(rows).openStore, logger: silent });
  const res = await main({ customerId: '58', limit: '2', CUSTOMER_KEY_SALT: SALT });
  assert.equal(res.body.attempts.length, 2);
  assert.equal(res.body.next_before, '2026-11-02T00:00:00.000Z');
});

test('no history is an empty 200, distinct from an error', async () => {
  const main = createHandler({ openStore: seeded([]).openStore, logger: silent });
  assert.deepEqual(await main({ customerId: '58', CUSTOMER_KEY_SALT: SALT }), { statusCode: 200, body: { attempts: [], next_before: null } });
});

test('a database failure is an explicit 503, not an empty list', async () => {
  const failing = createHandler({ openStore: async () => { throw new Error('db down'); }, logger: silent });
  assert.deepEqual(await failing({ customerId: '58', CUSTOMER_KEY_SALT: SALT }), { statusCode: 503, body: { error: 'history_unavailable' } });
  const c = fakeCollection({ failWith: { find: new Error('read failed') } });
  const readFail = createHandler({ openStore: async () => ({ store: createHistoryStore(c), close: async () => {} }), logger: silent });
  assert.equal((await readFail({ customerId: '58', CUSTOMER_KEY_SALT: SALT })).statusCode, 503);
});

test('missing salt fails closed', async () => {
  const main = createHandler({ openStore: async () => { throw new Error('should not open'); }, logger: silent });
  assert.equal((await main({ customerId: '58' })).statusCode, 500);
});
