import { test } from 'node:test';
import assert from 'node:assert/strict';
import { classifyCustomer } from '../filter.js';

const event = (changes) => ({ data: { value: { id: '123', email: 'new@example.com', created_at: '2026-11-30 22:00:00', updated_at: '2026-11-30 22:00:00', ...changes } } });
test('only equal event timestamps indicate creation; retains original timestamp', () => {
  assert.deepEqual(classifyCustomer(event()), { kind: 'new', email: 'new@example.com', created_at: '2026-11-30 22:00:00', customerId: '123' });
  assert.deepEqual(classifyCustomer(event({ updated_at: '2026-11-30 22:00:01' })), { kind: 'update' });
});
test('invalid and missing event fields are skipped', () => {
  assert.deepEqual(classifyCustomer({}), { kind: 'invalid' });
  assert.deepEqual(classifyCustomer(event({ email: 'not-an-email' })), { kind: 'invalid' });
  assert.deepEqual(classifyCustomer(event({ created_at: null })), { kind: 'invalid' });
});
