import { createHmac } from 'node:crypto';

// Welcome-delivery history in App Builder Database Storage.
//
// Data boundary: documents hold only a deterministic attempt ID, a one-way
// customer key, status, the external capture ID, timestamps and a bounded
// error category. Never the email, name, raw event or upstream response.

export const COLLECTION = 'welcome-delivery-history';
// Must match runtimeManifest.database.region in ext.config.yaml.
export const DB_REGION = 'amer';

export const STATUS = Object.freeze({ RECEIVED: 'received', DELIVERED: 'delivered', FAILED: 'failed' });
// A 'received' attempt older than this is treated as abandoned (the action
// died mid-send) and may be retried. Younger ones are assumed in flight.
export const IN_FLIGHT_MS = 5 * 60 * 1000;
export const MAX_PAGE_SIZE = 50;
export const DEFAULT_PAGE_SIZE = 20;

const CUSTOMER_ID = /^[1-9][0-9]{0,11}$/;

export class HistoryUnavailableError extends Error {
  /** @param {unknown} cause */
  constructor(cause) {
    super('Delivery history unavailable', { cause });
    this.name = 'HistoryUnavailableError';
  }
}

/** @param {unknown} value @returns {value is string | number} */
export function isValidCustomerId(value) {
  return (typeof value === 'string' || typeof value === 'number') && CUSTOMER_ID.test(String(value));
}

/** @param {unknown} salt @returns {string} */
function requireSalt(salt) {
  if (typeof salt !== 'string' || salt.length < 16) throw new Error('CUSTOMER_KEY_SALT is missing or too short');
  return salt;
}

// One-way customer key: HMAC-SHA256 so the raw Commerce ID cannot be
// recovered or brute-forced without the salt.
/** @param {unknown} salt @param {unknown} customerId */
export function customerKey(salt, customerId) {
  if (!isValidCustomerId(customerId)) throw new TypeError('invalid customer id');
  return createHmac('sha256', requireSalt(salt)).update(`customer:${customerId}`).digest('hex');
}

// Idempotency key for "welcome this customer once": the customer and its
// creation time. A redelivered event and a second save in the same second
// both resolve to the same attempt.
/** @param {unknown} salt @param {unknown} customerId @param {unknown} createdAt */
export function attemptId(salt, customerId, createdAt) {
  if (!isValidCustomerId(customerId) || typeof createdAt !== 'string' || !createdAt) throw new TypeError('invalid attempt key');
  return createHmac('sha256', requireSalt(salt)).update(`welcome:v1:${customerId}:${createdAt}`).digest('hex');
}

// Bounded error categories. Never store a raw message or response body.
/** @param {any} error @returns {string} */
export function errorCategory(error) {
  if (error?.name === 'ConfigError') return 'config';
  const status = error?.cause?.status ?? error?.status;
  const name = error?.cause?.name ?? error?.name;
  if (name === 'TimeoutError' || error?.cause?.code === 'ETIMEDOUT') return 'upstream_timeout';
  if (typeof status === 'number' && status >= 500) return 'upstream_5xx';
  if (typeof status === 'number' && status >= 400) return 'upstream_rejected';
  if (error?.operation === 'validate_capture' || error?.operation === 'parse_capture') return 'upstream_invalid_response';
  if (name === 'ConfigError') return 'config';
  return 'unknown';
}

/** @param {any} error */
function isDuplicateKey(error) {
  const text = `${error?.message ?? ''} ${error?.cause?.message ?? ''}`;
  return /E11000|duplicate key/i.test(text) || error?.code === 11000 || error?.cause?.code === 11000;
}

/** @param {any} collection */
export async function ensureIndexes(collection) {
  await collection.createIndex({ attempt_id: 1 }, { unique: true, name: 'attempt_id_unique' });
  await collection.createIndex({ customer_key: 1, event_time: -1 }, { name: 'customer_key_event_time' });
}

// All database access goes through here. Filters are built only from
// validated scalars computed in this module; no caller-supplied filter object
// ever reaches the client.
/**
 * @param {any} collection
 * @param {{ now?: () => Date }} [options]
 */
export function createHistoryStore(collection, { now = () => new Date() } = {}) {
  /** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
  async function guard(fn) {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof HistoryUnavailableError) throw error;
      throw new HistoryUnavailableError(error);
    }
  }

  return {
    // Returns { claimed: true } when this invocation owns the attempt, or
    // { claimed: false, existing } when another invocation already recorded it.
    /** @param {{ attempt_id: string, customer_key: string, event_time: string }} ids @returns {Promise<{ claimed: boolean, retry?: boolean, existing?: any }>} */
    async claim({ attempt_id, customer_key, event_time }) {
      return guard(async () => {
        const at = now();
        const doc = { _id: attempt_id, attempt_id, customer_key, status: STATUS.RECEIVED, event_time, received_at: at, tries: 1 };
        try {
          await collection.insertOne(doc);
          return { claimed: true };
        } catch (error) {
          if (!isDuplicateKey(error)) throw error;
        }
        const existing = await collection.findOne({ attempt_id: String(attempt_id) });
        if (!existing) throw new Error('duplicate attempt not found');
        const retryable = existing.status === STATUS.FAILED
          || (existing.status === STATUS.RECEIVED && at.getTime() - new Date(existing.received_at).getTime() > IN_FLIGHT_MS);
        if (!retryable) return { claimed: false, existing };
        // Take over the attempt only if nobody else changed it meanwhile.
        const result = await collection.updateOne(
          { attempt_id: String(attempt_id), status: existing.status, tries: existing.tries },
          { $set: { status: STATUS.RECEIVED, received_at: at }, $inc: { tries: 1 }, $unset: { error_category: '' } },
        );
        const matched = result?.matchedCount ?? result?.modifiedCount ?? 0;
        return matched > 0 ? { claimed: true, retry: true } : { claimed: false, existing };
      });
    },

    /** @param {string} attempt_id @param {string | number} capture_id */
    async markDelivered(attempt_id, capture_id) {
      return guard(() => collection.updateOne(
        { attempt_id: String(attempt_id) },
        { $set: { status: STATUS.DELIVERED, capture_id: String(capture_id), completed_at: now() } },
      ));
    },

    /** @param {string} attempt_id @param {string} category */
    async markFailed(attempt_id, category) {
      return guard(() => collection.updateOne(
        { attempt_id: String(attempt_id) },
        { $set: { status: STATUS.FAILED, error_category: String(category), completed_at: now() } },
      ));
    },

    // Newest first. `before` is an exclusive event_time cursor for paging.
    /** @param {string} customer_key @param {{ limit?: number, before?: string }} [options] @returns {Promise<any[]>} */
    async listByCustomerKey(customer_key, { limit = DEFAULT_PAGE_SIZE, before } = {}) {
      return guard(async () => {
        /** @type {Record<string, unknown>} */
        const filter = { customer_key: String(customer_key) };
        if (before) filter.event_time = { $lt: before };
        return collection.find(filter, {
          projection: { _id: 0, attempt_id: 1, status: 1, capture_id: 1, event_time: 1, completed_at: 1, error_category: 1, tries: 1 },
        }).sort({ event_time: -1 }).limit(limit).toArray();
      });
    },
  };
}

// Opens the workspace database with the action's IMS credentials
// (requires include-ims-credentials: true on the action).
/** @param {Record<string, unknown>} params */
export async function openHistory(params) {
  /** @type {any} */
  let client;
  try {
    const { Core } = await import('@adobe/aio-sdk');
    const libDb = (await import('@adobe/aio-lib-db')).default;
    const token = await Core.AuthClient.generateAccessToken(params);
    const db = await libDb.init({ token: token.access_token, region: DB_REGION });
    client = await db.connect();
    return { store: createHistoryStore(client.collection(COLLECTION)), close: () => client.close() };
  } catch (error) {
    if (client) await client.close().catch(() => {});
    throw new HistoryUnavailableError(error);
  }
}
