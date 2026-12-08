import { defineConfig } from '@adobe/aio-commerce-lib-app/config';

export default defineConfig({
  metadata: {
    id: 'proj-f1b222e0-b309-4497-a92b-ed19b9968703',
    displayName: 'proj-f1b222e0-b309-4497-a92b-ed19b9968703',
    description: 'Commerce App Builder application',
    version: '1.2.0',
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
        // entity_id as well as id: customers created in Admin arrive without `id`.
        fields: [{ name: 'id' }, { name: 'entity_id' }, { name: 'email' }, { name: 'created_at' }, { name: 'updated_at' }],
        runtimeActions: ['customer-welcome/notify-new-customer'],
      }],
    }],
  },
  installation: {
    customInstallationSteps: [{
      script: './scripts/setup-delivery-history.js',
      name: 'Set up welcome-delivery-history collection',
      description: 'Creates the welcome-delivery-history collection with a unique index on attempt_id and a customer_key + event_time index.',
    }],
  },
  adminUi: {
    customer: {
      massActions: [{
        id: 'welcome-delivery-history',
        label: 'View welcome delivery history',
        description: 'Read-only welcome notification attempts for one customer.',
        type: 'view',
        path: '#/welcome-delivery-history',
        selectionLimit: 1,
        aclProtected: true,
      }],
    },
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
