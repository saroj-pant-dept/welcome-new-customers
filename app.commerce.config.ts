import { defineConfig } from '@adobe/aio-commerce-lib-app/config';

export default defineConfig({
  metadata: {
    id: 'proj-f1b222e0-b309-4497-a92b-ed19b9968703',
    displayName: 'proj-f1b222e0-b309-4497-a92b-ed19b9968703',
    description: 'Commerce App Builder application',
    version: '1.0.0',
  },
  eventing: {
    commerce: [{
      provider: {
        label: 'Customer Welcome Events',
        description: 'Detect newly created Commerce customers.',
      },
      events: [{
        name: 'observer.customer_save_commit_after',
        label: 'Customer Saved',
        description: 'Customer entity saved after its transaction commits.',
        fields: [{ name: 'id' }, { name: 'email' }, { name: 'created_at' }, { name: 'updated_at' }],
        runtimeActions: ['customer-welcome/notify-new-customer'],
      }],
    }],
  },
  businessConfig: {
    schema: [{
      name: 'aisense_webhook_capture_base_url',
      type: 'url',
      label: 'AISense Webhook Capture Base URL',
      default: 'https://aisenseapi.com/services/v1/webhook_capture',
    }],
  },
});
