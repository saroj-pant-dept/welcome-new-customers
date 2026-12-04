import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createHandler as createNotify } from '../../commerce-extensibility-1/actions/notify-new-customer/index.js';
import { createHandler as createHistory } from '../../commerce-backend-ui-2/actions/delivery-history/index.js';
import { createHistoryStore } from '../history.js';
import { fakeCollection } from './fake-collection.js';

// State vs Database Storage consistency: the app keeps one source of truth.
// The idempotency claim and the Admin history are the same Database Storage
// document, so there is no State copy that could drift from it.

const SALT = 'test-salt-0123456789abcdef';
const silent = { error() {}, info() {} };
const event = { CUSTOMER_KEY_SALT: SALT, data: { value: { id: '58', email: 'new@example.com', created_at: '2026-11-30 22:00:00', updated_at: '2026-11-30 22:00:00' } } };
const adminRequest = { customerId: '58', CUSTOMER_KEY_SALT: SALT, COMMERCE_BASE_URL: 'https://commerce.example/t', __ow_headers: { authorization: 'Bearer admin' } };

function sharedStore() {
  const collection = fakeCollection();
  return { collection, openStore: async () => ({ store: createHistoryStore(collection), close: async () => {} }) };
}

function sourceFiles(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (['node_modules', '.generated', 'dist', '__tests__'].includes(name)) return [];
    return statSync(path).isDirectory() ? sourceFiles(path) : /\.(js|ts|tsx)$/.test(name) ? [path] : [];
  });
}

test('no action keeps a second copy in State: Database Storage is the only store', () => {
  const root = new URL('../../', import.meta.url).pathname;
  const offenders = sourceFiles(root).filter((file) => /aio-lib-state|lib-state['"]/.test(readFileSync(file, 'utf8')));
  assert.deepEqual(offenders, []);
});

test('what the event action records is exactly what the Admin view reads back', async () => {
  const { collection, openStore } = sharedStore();
  let sends = 0;
  let fail = true;
  const notify = createNotify({
    initializeConfig: async () => {},
    getBaseUrl: async () => 'https://merchant.example/capture',
    notify: async () => { sends++; if (fail) throw Object.assign(new Error('HTTP error'), { status: 503 }); return 'cap-58'; },
    openStore,
    logger: silent,
  });
  const history = createHistory({ openStore, checkAccess: async () => 'allowed', logger: silent });

  assert.equal((await notify(event)).statusCode, 502);
  let view = (await history(adminRequest)).body.attempts;
  assert.deepEqual(view.map((a) => [a.status, a.error_category, a.tries]), [['failed', 'upstream_5xx', 1]]);

  // I/O Events redelivers: same attempt document is retried, not duplicated.
  fail = false;
  assert.deepEqual((await notify(event)).body, { capture_id: 'cap-58' });
  assert.deepEqual((await notify(event)).body, { duplicate: true, capture_id: 'cap-58' });
  view = (await history(adminRequest)).body.attempts;
  assert.equal(collection.docs.size, 1);
  assert.equal(view.length, 1);
  assert.deepEqual([view[0].status, view[0].capture_id, view[0].tries], ['delivered', 'cap-58', 2]);
  assert.equal(view[0].ref, [...collection.docs.keys()][0].slice(0, 12));
  assert.equal(sends, 2);
});
