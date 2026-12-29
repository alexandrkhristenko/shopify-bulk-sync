import type { ActionFunctionArgs } from "react-router";
import { authenticate } from "../shopify.server";
import db from "../db.server";

/**
 * The privacy webhooks that Shopify requires from public apps. The app stores no
 * data about customers, so only the request to delete a shop has work to do.
 */
export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic } = await authenticate.webhook(request);
  console.log(`Received ${topic} webhook for ${shop}`);
  if (topic === "SHOP_REDACT") {
    await db.import.deleteMany({ where: { shop } });
    await db.session.deleteMany({ where: { shop } });
  }
  return new Response();
};
