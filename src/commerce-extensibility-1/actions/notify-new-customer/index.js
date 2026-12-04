import { initialize } from '@adobe/aio-commerce-lib-config';
import schema from '../../../commerce-configuration-1/.generated/configuration-schema.json' with { type: 'json' };
import { classifyCustomer } from './filter.js';
import { resolveBaseUrl, sendWelcome } from './aisense-client.js';
import { attemptId, customerKey, errorCategory, openHistory, STATUS } from '../../../shared/history.js';

// Commerce sends created_at as UTC "YYYY-MM-DD HH:MM:SS". Stored as ISO-8601 so
// event_time sorts and pages correctly as a string.
export function toEventTime(createdAt) {
  const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(createdAt) ? `${createdAt.replace(' ', 'T')}Z` : createdAt;
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

export function createHandler({
  initializeConfig = initialize,
  getBaseUrl = resolveBaseUrl,
  notify = sendWelcome,
  openStore = openHistory,
  logger = console,
} = {}) {
  return async function main(params) {
    const customer = classifyCustomer(params);
    if (customer.kind !== 'new') return { statusCode: 200, body: { skipped: true, reason: customer.kind === 'update' ? 'customer_updated' : 'invalid_event' } };

    let ids;
    try {
      ids = {
        attempt_id: attemptId(params.CUSTOMER_KEY_SALT, customer.customerId, customer.created_at),
        customer_key: customerKey(params.CUSTOMER_KEY_SALT, customer.customerId),
        event_time: toEventTime(customer.created_at),
      };
      if (!ids.event_time) throw new TypeError('invalid created_at');
    } catch (error) {
      // Missing salt or unusable ids: fail before sending anything.
      logger.error({ operation: 'notify_new_customer', errorType: error?.name || 'Error', category: 'config' });
      return { statusCode: 500, body: { error: 'history_key_unavailable' } };
    }
    // Logs carry the attempt reference only, never the email or raw customer ID.
    const ref = ids.attempt_id.slice(0, 12);

    let history;
    try {
      history = await openStore(params);
      const claim = await history.store.claim(ids);
      if (!claim.claimed) {
        await history.close().catch(() => {});
        const { existing } = claim;
        if (existing.status === STATUS.DELIVERED) {
          return { statusCode: 200, body: { duplicate: true, capture_id: existing.capture_id } };
        }
        return { statusCode: 200, body: { skipped: true, reason: 'in_progress' } };
      }
    } catch (error) {
      // No record means no send: I/O Events redelivers once storage is back.
      logger.error({ operation: 'claim_attempt', ref, errorType: error?.name || 'Error' });
      if (history) await history.close().catch(() => {});
      return { statusCode: 503, body: { error: 'history_unavailable' } };
    }

    try {
      let baseUrl;
      try {
        await initializeConfig({ schema });
        baseUrl = await getBaseUrl();
      } catch (error) {
        // Configuration unreadable: nothing is sent, and the attempt is recorded as a config failure.
        throw Object.assign(new Error('Configuration unavailable', { cause: error }), { name: 'ConfigError' });
      }
      const capture_id = await notify({ email: customer.email, created_at: customer.created_at, ref, baseUrl, logger });
      await history.store.markDelivered(ids.attempt_id, capture_id).catch((error) => {
        // Sent but not recorded: keep the 200 so I/O Events does not resend.
        logger.error({ operation: 'mark_delivered', ref, errorType: error?.name || 'Error' });
      });
      logger.info?.({ operation: 'notify_new_customer', ref, status: STATUS.DELIVERED, capture_id });
      return { statusCode: 200, body: { capture_id } };
    } catch (error) {
      const category = errorCategory(error);
      await history.store.markFailed(ids.attempt_id, category).catch(() => {});
      logger.error({ operation: 'notify_new_customer', ref, category, errorType: error?.name || 'Error' });
      return { statusCode: 502, body: { error: 'welcome_notification_failed' } };
    } finally {
      await history.close().catch(() => {});
    }
  };
}

export const main = createHandler();
