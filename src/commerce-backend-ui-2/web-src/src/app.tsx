import { createExtensionApp } from "@adobe/aio-commerce-lib-admin-ui/web";
import "@react-spectrum/s2/page.css";

import config from "#app.commerce.config";
import { DeliveryHistoryPage } from "#web/pages/delivery-history.tsx";
import { MainPage } from "#web/pages/main-page.tsx";

createExtensionApp({
  menu: <MainPage />,
  metadata: {
    extensionId: config.metadata.id,
  },
  routes: [
    // Path must match adminUi.customer.massActions[0].path in app.commerce.config.ts.
    { element: <DeliveryHistoryPage />, path: "#/welcome-delivery-history" },
  ],
});
