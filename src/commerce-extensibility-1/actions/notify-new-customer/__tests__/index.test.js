import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler, toEventTime } from '../index.js';
import { createHistoryStore } from '../../../../shared/history.js';
import { fakeCollection } from '../../../../shared/__tests__/fake-collection.js';

const SALT = 'test-salt-0123456789abcdef';
const EMAIL = 'new@example.com';
const event = (updated_at = '2026-11-30 22:00:00') => ({ CUSTOMER_KEY_SALT: SALT, data: { value: { id: '123', email: EMAIL, created_at: '2026-11-30 22:00:00', updated_at } } });

function recorder() {
  const lines = [];
  return { lines, logger: { error: (l) => lines.push(l), info: (l) => lines.push(l) } };
}
function storeWith(collection = fakeCollection()) {
  return { collection, openStore: async () => ({ store: createHistoryStore(collection), close: async () => {} }) };
}

test('new customer is sent once and recorded as delivered', async () => {
  const { collection, openStore } = storeWith();
  let sends = 0;
  const main = createHandler({ initializeConfig: async ({ schema }) => assert.equal(schema[0].name, 'aisense_webhook_capture_base_url'), getBaseUrl: async () => 'https://merchant.example/capture', notify: async (args) => { sends += 1; assert.equal(args.email, EMAIL); return 'capture-42'; }, openStore, logger: recorder().logger });
  assert.deepEqual(await main(event()), { statusCode: 200, body: { capture_id: 'capture-42' } });
  const [doc] = collection.docs.values();
  assert.equal(doc.status, 'delivered');
  assert.equal(doc.capture_id, 'capture-42');
  assert.equal(doc.event_time, '2026-11-30T22:00:00.000Z');
  assert.equal(sends, 1);
});

test('duplicate delivery of the same event does not send again', async () => {
  const { openStore } = storeWith();
  let sends = 0;
  const main = createHandler({ initializeConfig: async () => {}, getBaseUrl: async () => 'https://x.example/c', notify: async () => { sends += 1; return 'cap-1'; }, openStore, logger: recorder().logger });
  await main(event());
  assert.deepEqual(await main(event()), { statusCode: 200, body: { duplicate: true, capture_id: 'cap-1' } });
  assert.equal(sends, 1);
});

test('updates and invalid payloads skip without storage or notification', async () => {
  const main = createHandler({ initializeConfig: async () => { throw new Error('should not run'); }, openStore: async () => { throw new Error('should not open'); }, logger: recorder().logger });
  assert.deepEqual(await main(event('2026-11-30 22:00:01')), { statusCode: 200, body: { skipped: true, reason: 'customer_updated' } });
  assert.deepEqual(await main({ data: {} }), { statusCode: 200, body: { skipped: true, reason: 'invalid_event' } });
});

test('missing salt fails closed before any send', async () => {
  const main = createHandler({ notify: async () => { throw new Error('should not send'); }, openStore: async () => { throw new Error('should not open'); }, logger: recorder().logger });
  const { CUSTOMER_KEY_SALT, ...noSalt } = event();
  assert.deepEqual(await main(noSalt), { statusCode: 500, body: { error: 'history_key_unavailable' } });
});

test('storage unavailable means no send and an explicit 503', async () => {
  const main = createHandler({ notify: async () => { throw new Error('should not send'); }, openStore: async () => { throw new Error('db down'); }, logger: recorder().logger });
  assert.deepEqual(await main(event()), { statusCode: 503, body: { error: 'history_unavailable' } });
});

test('upstream failure is recorded with a bounded category and retried on redelivery', async () => {
  const { collection, openStore } = storeWith();
  let fail = true;
  const main = createHandler({ initializeConfig: async () => {}, getBaseUrl: async () => 'https://x.example/c', notify: async () => { if (fail) throw Object.assign(new Error('raw body'), { cause: { status: 503 } }); return 'cap-2'; }, openStore, logger: recorder().logger });
  assert.deepEqual(await main(event()), { statusCode: 502, body: { error: 'welcome_notification_failed' } });
  let [doc] = collection.docs.values();
  assert.equal(doc.status, 'failed');
  assert.equal(doc.error_category, 'upstream_5xx');
  fail = false;
  assert.deepEqual(await main(event()), { statusCode: 200, body: { capture_id: 'cap-2' } });
  [doc] = collection.docs.values();
  assert.equal(doc.status, 'delivered');
  assert.equal(doc.tries, 2);
});

test('logs and stored documents never contain the email or raw customer id', async () => {
  const { collection, openStore } = storeWith();
  const { lines, logger } = recorder();
  const ok = createHandler({ initializeConfig: async () => {}, getBaseUrl: async () => 'https://x.example/c', notify: async () => 'cap-3', openStore, logger });
  await ok(event());
  const failing = createHandler({ initializeConfig: async () => {}, getBaseUrl: async () => 'https://x.example/c', notify: async () => { throw new Error(`upstream echoed ${EMAIL}`); }, openStore: storeWith().openStore, logger });
  await failing(event());
  const text = JSON.stringify({ lines, docs: [...collection.docs.values()] });
  assert.ok(!text.includes(EMAIL), 'email leaked');
  assert.ok(!/"(customerId|id)":"?123"?/.test(text), 'raw customer id leaked');
});

test('event time is normalised to ISO-8601 UTC', () => {
  assert.equal(toEventTime('2026-11-30 23:22:16'), '2026-11-30T23:22:16.000Z');
  assert.equal(toEventTime('not a date'), null);
});

test('unreadable webhook configuration sends nothing and is recorded as a config failure', async () => {
  const { collection, openStore } = storeWith();
  let sends = 0;
  const main = createHandler({ initializeConfig: async () => { throw new Error('config service down'); }, notify: async () => { sends++; return 'x'; }, openStore, logger: recorder().logger });
  assert.deepEqual(await main(event()), { statusCode: 502, body: { error: 'welcome_notification_failed' } });
  const [doc] = collection.docs.values();
  assert.equal(doc.status, 'failed');
  assert.equal(doc.error_category, 'config');
  assert.equal(sends, 0);
});

test('Admin-created customer with only entity_id is sent once with a deterministic attempt', async () => {
  const { collection, openStore } = storeWith();
  let sends = 0;
  const main = createHandler({ initializeConfig: async () => {}, getBaseUrl: async () => 'https://x.example/c', notify: async () => { sends++; return 'cap-86'; }, openStore, logger: recorder().logger });
  const adminEvent = { CUSTOMER_KEY_SALT: SALT, data: { value: { entity_id: '86', email: EMAIL, created_at: '2026-12-08 00:24:33', updated_at: '2026-12-08 00:24:33' } } };
  assert.deepEqual(await main(adminEvent), { statusCode: 200, body: { capture_id: 'cap-86' } });
  assert.deepEqual(await main(adminEvent), { statusCode: 200, body: { duplicate: true, capture_id: 'cap-86' } });
  assert.equal(sends, 1);
  assert.equal(collection.docs.size, 1);
});

test('an event with neither id nor entity_id still fails closed without sending', async () => {
  let sends = 0;
  const main = createHandler({ initializeConfig: async () => {}, notify: async () => { sends++; return 'x'; }, openStore: async () => { throw new Error('should not open'); }, logger: recorder().logger });
  const res = await main({ CUSTOMER_KEY_SALT: SALT, data: { value: { email: EMAIL, created_at: '2026-12-08 00:24:33', updated_at: '2026-12-08 00:24:33' } } });
  assert.equal(res.statusCode, 500);
  assert.equal(sends, 0);
});
