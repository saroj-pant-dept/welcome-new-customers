import { customerKey, DEFAULT_PAGE_SIZE, isValidCustomerId, MAX_PAGE_SIZE, openHistory } from '../../../shared/history.js';
import { bearerFrom, checkCustomerAccess, commerceBaseUrl } from './authorize.js';

// Read-only delivery history for one customer, for the Admin UI view.
// require-adobe-auth proves a valid IMS token for the org; checkCustomerAccess
// then asks Commerce, with the caller's own token, whether this admin may see
// the customer. Accepts only scalar inputs; the one-way key is derived here.

const ISO_CURSOR = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{3})?Z$/;

function bad(reason) {
  return { statusCode: 400, body: { error: 'invalid_request', reason } };
}

export function parseRequest(params) {
  const { customerId, limit, before } = params ?? {};
  if (!isValidCustomerId(customerId)) return { error: bad('customerId') };
  let pageSize = DEFAULT_PAGE_SIZE;
  if (limit !== undefined) {
    pageSize = Number(limit);
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) return { error: bad('limit') };
  }
  if (before !== undefined && (typeof before !== 'string' || !ISO_CURSOR.test(before))) return { error: bad('before') };
  return { customerId: String(customerId), limit: pageSize, before };
}

export function createHandler({ openStore = openHistory, checkAccess = checkCustomerAccess, logger = console } = {}) {
  return async function main(params) {
    const request = parseRequest(params);
    if (request.error) return request.error;

    const authorization = bearerFrom(params.__ow_headers);
    if (!authorization) return { statusCode: 401, body: { error: 'unauthorized' } };
    const baseUrl = commerceBaseUrl(params.COMMERCE_BASE_URL);
    if (!baseUrl) {
      logger.error({ operation: 'delivery_history', category: 'config', errorType: 'MissingCommerceBaseUrl' });
      return { statusCode: 500, body: { error: 'authorization_unavailable' } };
    }

    // Fail closed: no history unless Commerce confirms this admin can see the customer.
    let access;
    try {
      access = await checkAccess({ baseUrl, authorization, customerId: request.customerId });
    } catch (error) {
      logger.error({ operation: 'customer_access_check', errorType: error?.name || 'Error', reason: error?.reason });
      return { statusCode: 503, body: { error: 'authorization_unavailable' } };
    }
    if (access === 'forbidden') return { statusCode: 403, body: { error: 'forbidden' } };
    if (access === 'not_found') return { statusCode: 404, body: { error: 'customer_not_found' } };

    let key;
    try {
      key = customerKey(params.CUSTOMER_KEY_SALT, request.customerId);
    } catch (error) {
      logger.error({ operation: 'delivery_history', errorType: error?.name || 'Error', category: 'config' });
      return { statusCode: 500, body: { error: 'history_key_unavailable' } };
    }

    let history;
    try {
      history = await openStore(params);
      // Fetch one extra row to know whether another page exists.
      const rows = await history.store.listByCustomerKey(key, { limit: request.limit + 1, before: request.before });
      const attempts = rows.slice(0, request.limit).map((row) => ({
        ref: String(row.attempt_id).slice(0, 12),
        status: row.status,
        capture_id: row.capture_id ?? null,
        event_time: row.event_time,
        completed_at: row.completed_at ? new Date(row.completed_at).toISOString() : null,
        error_category: row.error_category ?? null,
        tries: row.tries ?? 1,
      }));
      const next_before = rows.length > request.limit ? attempts[attempts.length - 1].event_time : null;
      // An empty list is a real answer ("no attempts yet"), distinct from an error.
      return { statusCode: 200, body: { attempts, next_before } };
    } catch (error) {
      // Never return an empty result for a failed read.
      logger.error({ operation: 'delivery_history', errorType: error?.name || 'Error' });
      return { statusCode: 503, body: { error: 'history_unavailable' } };
    } finally {
      if (history) await history.close().catch(() => {});
    }
  };
}

export const main = createHandler();
