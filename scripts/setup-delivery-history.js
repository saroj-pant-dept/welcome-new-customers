import { defineCustomInstallationStep } from '@adobe/aio-commerce-lib-app/management';
import { getImsAuthProvider, resolveImsAuthParams } from '@adobe/aio-commerce-lib-auth';
import { init as initDb } from '@adobe/aio-lib-db';
import { COLLECTION, DB_REGION, ensureIndexes } from '../src/shared/history.js';

// Creates the delivery-history collection and its indexes. Safe to re-run:
// createIndex with the same spec is a no-op. Credentials come from
// context.params (the generated installation action's IMS inputs), not config.
export default defineCustomInstallationStep({
  install: async (config, context) => {
    let client;
    try {
      const auth = getImsAuthProvider(resolveImsAuthParams(context.params));
      const db = await initDb({ token: await auth.getAccessToken(), region: DB_REGION });
      client = await db.connect();
      await ensureIndexes(client.collection(COLLECTION));
      context.logger.info(`Indexes ready on ${COLLECTION}`);
      return { status: 'success' };
    } finally {
      if (client) await client.close();
    }
  },
});
