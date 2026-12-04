import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler as createRawHandler, parseRequest } from '../index.js';
import { checkCustomerAccess, commerceBaseUrl, bearerFrom, AuthorizationUnavailableError } from '../authorize.js';
import { createHistoryStore, customerKey } from '../../../../shared/history.js';
import { fakeCollection } from '../../../../shared/__tests__/fake-collection.js';

const SALT = 'test-salt-0123456789abcdef';
const silent = { error() {} };
const AUTH = { COMMERCE_BASE_URL: 'https://commerce.example/tenant', __ow_headers: { authorization: 'Bearer admin-token' } };
// Existing behaviour tests run as an admin Commerce has allowed.
const createHandler = (opts) => createRawHandler({ checkAccess: async () => 'allowed', ...opts });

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
  const res = await main({ customerId: '58', ...AUTH, CUSTOMER_KEY_SALT: SALT });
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
  const res = await main({ customerId: '58', limit: '2', ...AUTH, CUSTOMER_KEY_SALT: SALT });
  assert.equal(res.body.attempts.length, 2);
  assert.equal(res.body.next_before, '2026-11-02T00:00:00.000Z');
});

test('no history is an empty 200, distinct from an error', async () => {
  const main = createHandler({ openStore: seeded([]).openStore, logger: silent });
  assert.deepEqual(await main({ customerId: '58', ...AUTH, CUSTOMER_KEY_SALT: SALT }), { statusCode: 200, body: { attempts: [], next_before: null } });
});

test('a database failure is an explicit 503, not an empty list', async () => {
  const failing = createHandler({ openStore: async () => { throw new Error('db down'); }, logger: silent });
  assert.deepEqual(await failing({ customerId: '58', ...AUTH, CUSTOMER_KEY_SALT: SALT }), { statusCode: 503, body: { error: 'history_unavailable' } });
  const c = fakeCollection({ failWith: { find: new Error('read failed') } });
  const readFail = createHandler({ openStore: async () => ({ store: createHistoryStore(c), close: async () => {} }), logger: silent });
  assert.equal((await readFail({ customerId: '58', ...AUTH, CUSTOMER_KEY_SALT: SALT })).statusCode, 503);
});

test('missing salt fails closed', async () => {
  const main = createHandler({ openStore: async () => { throw new Error('should not open'); }, logger: silent });
  assert.equal((await main({ customerId: '58', ...AUTH })).statusCode, 500);
});

test('history is returned only after Commerce confirms the admin can see the customer', async () => {
  const seen = [];
  const outcomes = { allowed: 200, forbidden: 403, not_found: 404 };
  for (const [outcome, status] of Object.entries(outcomes)) {
    let opened = false;
    const main = createRawHandler({
      openStore: async () => { opened = true; return seeded([]).openStore(); },
      checkAccess: async (args) => { seen.push(args); return outcome; },
      logger: silent,
    });
    const res = await main({ customerId: '58', ...AUTH, CUSTOMER_KEY_SALT: SALT });
    assert.equal(res.statusCode, status, outcome);
    assert.equal(opened, outcome === 'allowed', `history store opened only when allowed (${outcome})`);
  }
  assert.equal(seen[0].authorization, 'Bearer admin-token', 'uses the caller token, not the workspace credentials');
  assert.equal(seen[0].customerId, '58');
});

test('missing token, missing Commerce URL or an unavailable check all fail closed', async () => {
  let opened = false;
  const openStore = async () => { opened = true; return seeded([]).openStore(); };
  const allow = async () => 'allowed';
  const main = createRawHandler({ openStore, checkAccess: allow, logger: silent });
  assert.equal((await main({ customerId: '58', CUSTOMER_KEY_SALT: SALT, COMMERCE_BASE_URL: AUTH.COMMERCE_BASE_URL })).statusCode, 401);
  assert.equal((await main({ customerId: '58', CUSTOMER_KEY_SALT: SALT, __ow_headers: AUTH.__ow_headers })).statusCode, 500);
  assert.equal((await main({ customerId: '58', CUSTOMER_KEY_SALT: SALT, ...AUTH, COMMERCE_BASE_URL: 'http://insecure.example' })).statusCode, 500);
  const down = createRawHandler({ openStore, checkAccess: async () => { throw new AuthorizationUnavailableError('timeout'); }, logger: silent });
  assert.deepEqual(await down({ customerId: '58', ...AUTH, CUSTOMER_KEY_SALT: SALT }), { statusCode: 503, body: { error: 'authorization_unavailable' } });
  assert.equal(opened, false);
});

test('access check asks Commerce for the customer with the caller token and discards the body', async () => {
  const requests = [];
  let bodyRead = false;
  const respond = (status) => async (url, options) => {
    requests.push({ url: String(url), options });
    const read = async () => { bodyRead = true; return {}; };
    return { status, json: read, text: read, body: { cancel: async () => {} } };
  };
  const baseUrl = commerceBaseUrl('https://na1-sandbox.api.commerce.adobe.com/tenant123');
  const args = { baseUrl, authorization: 'Bearer admin-token', customerId: '58' };
  assert.equal(await checkCustomerAccess({ ...args, fetchImpl: respond(200) }), 'allowed');
  assert.equal(requests[0].url, 'https://na1-sandbox.api.commerce.adobe.com/tenant123/V1/customers/58');
  assert.equal(requests[0].options.headers.authorization, 'Bearer admin-token');
  assert.equal(bodyRead, false, 'customer record is never read');
  assert.equal(await checkCustomerAccess({ ...args, fetchImpl: respond(401) }), 'forbidden');
  assert.equal(await checkCustomerAccess({ ...args, fetchImpl: respond(403) }), 'forbidden');
  assert.equal(await checkCustomerAccess({ ...args, fetchImpl: respond(404) }), 'not_found');
  await assert.rejects(checkCustomerAccess({ ...args, fetchImpl: respond(500) }), AuthorizationUnavailableError);
  const timeout = async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); };
  await assert.rejects(checkCustomerAccess({ ...args, fetchImpl: timeout }), (error) => error.reason === 'timeout');
});

test('only a well-formed bearer header and an https base URL are accepted', () => {
  assert.equal(bearerFrom({ authorization: 'Bearer abc' }), 'Bearer abc');
  for (const authorization of [undefined, '', 'abc', 'Basic abc', 'Bearer ', ['Bearer abc']]) {
    assert.equal(bearerFrom({ authorization }), null);
  }
  assert.equal(bearerFrom(undefined), null);
  for (const value of [undefined, '', 'not a url', 'http://x.example', 'https://u:p@x.example', 'https://x.example/?q=1']) {
    assert.equal(commerceBaseUrl(value), null, String(value));
  }
  assert.equal(String(commerceBaseUrl('https://x.example/t1')), 'https://x.example/t1/');
});
