import { Readable } from "node:stream";
import type { SnapshotVariant } from "../app/core/compare";
import { readFile } from "../app/core/file";

export const read = (text: string, decimals?: number) =>
  readFile(Readable.from([Buffer.from(text)]), decimals);

export async function* each<T>(values: T[]): AsyncGenerator<T> {
  yield* values;
}

export function variant(
  sku: string,
  {
    price = "10.00",
    compareAtPrice = null as string | null,
    available = 5 as number | null,
    tracked = true,
    product = "1",
  } = {},
): SnapshotVariant {
  return {
    id: `gid://shopify/ProductVariant/${sku}`,
    sku,
    price,
    compareAtPrice,
    product: { id: `gid://shopify/Product/${product}` },
    inventoryItem: {
      id: `gid://shopify/InventoryItem/${sku}`,
      tracked,
      inventoryLevel:
        available === null ? null : { quantities: [{ name: "available", quantity: available }] },
    },
  };
}
