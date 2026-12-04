import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveBaseUrl, sendWelcome, DEFAULT_BASE_URL, CaptureError } from '../aisense-client.js';
import { errorCategory } from '../../../../shared/history.js';

const silent = { error() {} };
test('resolves configured URL or defaults for absent and malformed values', async () => {
  assert.equal(await resolveBaseUrl(async (key, scope) => {
    assert.equal(key, 'aisense_webhook_capture_base_url');
    assert.ok(scope);
    return { config: { value: 'https://merchant.example/capture' } };
  }), 'https://merchant.example/capture');
  for (const value of [undefined, 'bad', 'http://insecure.example/capture', 'https://user:pass@host.example/']) {
    assert.equal(await resolveBaseUrl(async () => ({ config: { value } })), DEFAULT_BASE_URL);
  }
  await assert.rejects(resolveBaseUrl(async () => { throw new Error('config down'); }), /config down/);
});
test('creates session with empty body and posts payload to returned update URL', async () => {
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    return requests.length === 1 ? new Response(JSON.stringify({ capture_id: 'cap-1', update_url: 'https://merchant.example/update/cap-1' })) : new Response('{}');
  };
  assert.equal(await sendWelcome({ baseUrl: 'https://merchant.example/capture', email: 'new@example.com', created_at: '2026-11-30 22:00:00', ref: 'ref-123', fetchImpl, logger: silent }), 'cap-1');
  assert.equal(requests[0].url, 'https://merchant.example/capture');
  assert.equal(requests[0].options.method, 'POST');
  assert.equal(requests[0].options.body, '');
  assert.equal(requests[1].url, 'https://merchant.example/update/cap-1');
  assert.deepEqual(JSON.parse(requests[1].options.body), { email: 'new@example.com', created_at: '2026-11-30 22:00:00' });
});
test('retries transient failure twice for each operation, then succeeds', async () => {
  let calls = 0;
  const delays = [];
  const fetchImpl = async () => {
    calls++;
    if (calls === 1 || calls === 2 || calls === 4 || calls === 5) return new Response('', { status: 503 });
    return calls === 3 ? new Response(JSON.stringify({ capture_id: 'c', update_url: 'https://merchant.example/update' })) : new Response('{}');
  };
  assert.equal(await sendWelcome({ baseUrl: DEFAULT_BASE_URL, email: 'a@b.co', created_at: '2026-11-30 22:00:00', fetchImpl, sleep: async ms => delays.push(ms), logger: silent }), 'c');
  assert.equal(calls, 6);
  assert.deepEqual(delays, [100, 200, 100, 200]);
});
test('does not retry permanent errors, and caps transient failures', async () => {
  let calls = 0;
  const args = { baseUrl: DEFAULT_BASE_URL, email: 'a@b.co', created_at: '2026-11-30 22:00:00', sleep: async () => {}, logger: silent };
  await assert.rejects(sendWelcome({ ...args, fetchImpl: async () => { calls++; return new Response('', { status: 400 }); } }), error => error instanceof CaptureError && error.operation === 'create_capture');
  assert.equal(calls, 1);
  await assert.rejects(sendWelcome({ ...args, fetchImpl: async () => { calls++; const error = new Error('timeout'); error.code = 'ETIMEDOUT'; throw error; } }), CaptureError);
  assert.equal(calls, 4);
});
test('invalid capture response and failed update are reported', async () => {
  const args = { baseUrl: DEFAULT_BASE_URL, email: 'a@b.co', created_at: '2026-11-30 22:00:00', logger: silent };
  await assert.rejects(sendWelcome({ ...args, fetchImpl: async () => new Response('{}') }), error => error.operation === 'validate_capture');
  let calls = 0;
  await assert.rejects(sendWelcome({ ...args, fetchImpl: async () => ++calls === 1 ? new Response(JSON.stringify({ capture_id: 'c', update_url: 'https://merchant.example/update' })) : new Response('', { status: 400 }) }), error => error.operation === 'send_welcome');
});

test('missing webhook configuration falls back to the default endpoint', async () => {
  for (const result of [null, undefined, {}, { config: null }, { config: {} }, { config: { value: '' } }]) {
    assert.equal(await resolveBaseUrl(async () => result), DEFAULT_BASE_URL);
  }
});
test('every request is time-boxed; a timeout is retried, then categorised as upstream_timeout', async () => {
  let calls = 0;
  const fetchImpl = async (url, options) => {
    calls++;
    assert.ok(options.signal instanceof AbortSignal, 'request carries a timeout signal');
    throw new DOMException('The operation timed out.', 'TimeoutError');
  };
  const error = await sendWelcome({ baseUrl: DEFAULT_BASE_URL, email: 'a@b.co', created_at: '2026-11-30 22:00:00', fetchImpl, sleep: async () => {}, logger: silent }).catch((e) => e);
  assert.ok(error instanceof CaptureError);
  assert.equal(calls, 3);
  assert.equal(errorCategory(error), 'upstream_timeout');
});
test('an upstream rejection is not retried and is categorised as upstream_rejected', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return new Response('', { status: 422 }); };
  const error = await sendWelcome({ baseUrl: DEFAULT_BASE_URL, email: 'a@b.co', created_at: '2026-11-30 22:00:00', fetchImpl, sleep: async () => {}, logger: silent }).catch((e) => e);
  assert.equal(calls, 1);
  assert.equal(errorCategory(error), 'upstream_rejected');
});
