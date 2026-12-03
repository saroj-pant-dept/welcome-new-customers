import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHandler } from '../index.js';

const event = (updated_at = '2026-11-30 22:00:00') => ({ data: { value: { id: '123', email: 'new@example.com', created_at: '2026-11-30 22:00:00', updated_at } } });
const silent = { error() {} };
test('new customer returns capture id after loading configured endpoint', async () => {
  let initialized = false;
  const main = createHandler({ initializeConfig: async ({ schema }) => { assert.equal(schema[0].name, 'aisense_webhook_capture_base_url'); initialized = true; }, getBaseUrl: async () => 'https://merchant.example/capture', notify: async args => { assert.ok(initialized); assert.equal(args.baseUrl, 'https://merchant.example/capture'); assert.equal(args.created_at, '2026-11-30 22:00:00'); return 'capture-42'; }, logger: silent });
  assert.deepEqual(await main(event()), { statusCode: 200, body: { capture_id: 'capture-42' } });
});
test('updates and invalid payloads skip without config access or notification', async () => {
  const main = createHandler({ initializeConfig: async () => { throw new Error('should not run'); }, logger: silent });
  assert.deepEqual(await main(event('2026-11-30 22:00:01')), { statusCode: 200, body: { skipped: true, reason: 'customer_updated' } });
  assert.deepEqual(await main({ data: {} }), { statusCode: 200, body: { skipped: true, reason: 'invalid_event' } });
});
test('downstream and configuration failures return structured error, not customer PII', async () => {
  const main = createHandler({ initializeConfig: async () => {}, getBaseUrl: async () => 'https://merchant.example/capture', notify: async () => { throw new Error('secret response'); }, logger: silent });
  assert.deepEqual(await main(event()), { statusCode: 502, body: { error: 'welcome_notification_failed' } });
  const badConfig = createHandler({ initializeConfig: async () => { throw new Error('config error'); }, logger: silent });
  assert.equal((await badConfig(event())).statusCode, 502);
});
