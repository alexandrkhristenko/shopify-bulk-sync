import type { ShopifyApi, UploadTarget } from "./api.server";

/** The merchant can correct this, so the message is shown as it is. */
export class SetupError extends Error {}

/** Shopify refused to start the operation, and the same request would be refused again. */
export class StartError extends Error {}

/** Shopify keeps a result file for seven days. */
export class ExpiredError extends Error {
  constructor() {
    super("Shopify no longer has the results");
  }
}

export interface BulkOperation {
  id: string;
  status: "CREATED" | "RUNNING" | "COMPLETED" | "FAILED" | "CANCELING" | "CANCELED" | "EXPIRED";
  errorCode: string | null;
  objectCount: string;
  url: string | null;
  /** Results of a failed operation, up to the failure. */
  partialDataUrl: string | null;
}

export const isRunning = (operation: BulkOperation | null) =>
  operation !== null && ["CREATED", "RUNNING", "CANCELING"].includes(operation.status);

interface Started {
  bulkOperation: { id: string } | null;
  userErrors: { message: string; code?: string | null }[];
}

/**
 * One connection without nesting, so each variant is one line of the result. A bulk query takes no
 * variables, so the location is put in the place of LOCATION_ID.
 */
const SNAPSHOT = `#graphql
  query Snapshot {
    productVariants {
      edges {
        node {
          id
          sku
          price
          compareAtPrice
          product { id }
          inventoryItem {
            id
            tracked
            inventoryLevel(locationId: "LOCATION_ID") {
              quantities(names: ["available"]) { name quantity }
            }
          }
        }
      }
    }
  }`;

export async function startSnapshot(api: ShopifyApi, locationId: string): Promise<string> {
  const data = await allowed(
    "queries",
    api.graphql<{ bulkOperationRunQuery: Started }>(
      `#graphql
      mutation StartSnapshot($query: String!) {
        bulkOperationRunQuery(query: $query) {
          bulkOperation { id }
          userErrors { message code }
        }
      }`,
      { query: SNAPSHOT.replace("#graphql", "").replace("LOCATION_ID", locationId) },
    ),
  );
  return started(data.bulkOperationRunQuery);
}

const PRICES = `#graphql
  mutation UpdatePrices($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
    productVariantsBulkUpdate(productId: $productId, variants: $variants, allowPartialUpdates: true) {
      userErrors { field message code }
    }
  }`;

const STOCK = `#graphql
  mutation UpdateStock($input: InventorySetQuantitiesInput!, $idempotencyKey: String!) {
    inventorySetQuantities(input: $input) @idempotent(key: $idempotencyKey) {
      userErrors { field message code }
    }
  }`;

export const startPrices = (api: ShopifyApi, jsonl: string) => startMutation(api, PRICES, jsonl);
export const startStock = (api: ShopifyApi, jsonl: string) => startMutation(api, STOCK, jsonl);

async function startMutation(api: ShopifyApi, mutation: string, jsonl: string): Promise<string> {
  const { stagedUploadsCreate } = await api.graphql<{
    stagedUploadsCreate: { stagedTargets: UploadTarget[] | null; userErrors: { message: string }[] };
  }>(
    `#graphql
    mutation PrepareUpload($input: [StagedUploadInput!]!) {
      stagedUploadsCreate(input: $input) {
        stagedTargets { url parameters { name value } }
        userErrors { message }
      }
    }`,
    {
      input: [
        {
          resource: "BULK_MUTATION_VARIABLES",
          filename: "changes.jsonl",
          mimeType: "text/jsonl",
          httpMethod: "POST",
        },
      ],
    },
  );
  const target = stagedUploadsCreate.stagedTargets?.[0];
  const path = target?.parameters.find(({ name }) => name === "key")?.value;
  if (!target || !path) {
    throw new Error(stagedUploadsCreate.userErrors.map((error) => error.message).join(". "));
  }
  await api.upload(target, jsonl);

  const data = await allowed(
    "mutations",
    api.graphql<{ bulkOperationRunMutation: Started }>(
      `#graphql
      mutation StartMutation($mutation: String!, $path: String!) {
        bulkOperationRunMutation(mutation: $mutation, stagedUploadPath: $path) {
          bulkOperation { id }
          userErrors { message code }
        }
      }`,
      { mutation: mutation.replace("#graphql", ""), path },
    ),
  );
  return started(data.bulkOperationRunMutation);
}

export async function getOperation(api: ShopifyApi, id: string): Promise<BulkOperation | null> {
  const data = await api.graphql<{ bulkOperation: BulkOperation | null }>(
    `#graphql
    query BulkOperationStatus($id: ID!) {
      bulkOperation(id: $id) { id status errorCode objectCount url partialDataUrl }
    }`,
    { id },
  );
  return data.bulkOperation;
}

export async function cancelOperation(api: ShopifyApi, id: string): Promise<void> {
  await api.graphql(
    `#graphql
    mutation CancelBulkOperation($id: ID!) {
      bulkOperationCancel(id: $id) { userErrors { message } }
    }`,
    { id },
  );
}

const TEMPORARY = ["OPERATION_IN_PROGRESS", "LIMIT_REACHED", "INTERNAL_FILE_SERVER_ERROR"];

function started({ bulkOperation, userErrors }: Started): string {
  if (!bulkOperation) {
    const message = userErrors.map((error) => error.message).join(". ") || "The operation did not start";
    throw userErrors.some(({ code }) => code && TEMPORARY.includes(code))
      ? new Error(message)
      : new StartError(message);
  }
  return bulkOperation.id;
}

/** Explains the switch in the Dev Dashboard, which Shopify reports as "access denied". */
async function allowed<T>(kind: "queries" | "mutations", request: Promise<T>): Promise<T> {
  try {
    return await request;
  } catch (error) {
    if (isAccessDenied(error)) {
      throw new SetupError(
        `Bulk ${kind} are not enabled for this app. Open the app in the Dev Dashboard, go to Settings, Access requests, and click "Enable bulk ${kind}". Then try again.`,
      );
    }
    throw error;
  }
}

function isAccessDenied(error: unknown) {
  const errors = (error as { body?: { errors?: { graphQLErrors?: unknown } } })?.body?.errors?.graphQLErrors;
  return Array.isArray(errors) && errors.some((each) => each?.extensions?.code === "ACCESS_DENIED");
}
