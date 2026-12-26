import type { ActionFunctionArgs } from "react-router";
import { imports, inBackground } from "../imports/index.server";
import { authenticate } from "../shopify.server";

export const action = async ({ request }: ActionFunctionArgs) => {
  const { shop, topic, payload } = await authenticate.webhook(request);
  console.log(`Received ${topic} webhook for ${shop}`);
  // Shopify waits five seconds for an answer, and a large import takes longer.
  inBackground(imports.advanceOperation(shop, payload.admin_graphql_api_id));
  return new Response();
};
