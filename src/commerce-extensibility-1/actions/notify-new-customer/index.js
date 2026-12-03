import { initialize } from '@adobe/aio-commerce-lib-config';
import schema from '../../../commerce-configuration-1/.generated/configuration-schema.json' with { type: 'json' };
import { classifyCustomer } from './filter.js';
import { resolveBaseUrl, sendWelcome } from './aisense-client.js';

export function createHandler({ initializeConfig = initialize, getBaseUrl = resolveBaseUrl, notify = sendWelcome, logger = console } = {}) {
  return async function main(params) {
    const customer = classifyCustomer(params);
    if (customer.kind !== 'new') return { statusCode: 200, body: { skipped: true, reason: customer.kind === 'update' ? 'customer_updated' : 'invalid_event' } };
    try {
      await initializeConfig({ schema });
      const baseUrl = await getBaseUrl();
      const capture_id = await notify({ email: customer.email, created_at: customer.created_at, customerId: customer.customerId, baseUrl, logger });
      return { statusCode: 200, body: { capture_id } };
    } catch (error) {
      logger.error({ operation: 'notify_new_customer', customerId: customer.customerId, errorType: error?.name || 'Error' });
      return { statusCode: 502, body: { error: 'welcome_notification_failed' } };
    }
  };
}

export const main = createHandler();
