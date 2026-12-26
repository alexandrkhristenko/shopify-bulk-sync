import type { ComparedRow } from "./compare";

/** Shopify accepts at most 250 items in one input array. */
const MAX_VARIANTS = 250;

/** One line of a bulk mutation, with the rows of the file that it updates. */
export interface MutationLine<T> {
  variables: T;
  /** Lines of the file, in the order of the input. */
  rows: number[];
}

export interface PriceVariables {
  productId: string;
  variants: { id: string; price?: string; compareAtPrice?: string | null }[];
}

export interface StockVariables {
  idempotencyKey: string;
  input: {
    name: "available";
    reason: "correction";
    referenceDocumentUri: string;
    quantities: [
      { inventoryItemId: string; locationId: string; quantity: number; changeFromQuantity: number },
    ];
  };
}

/** Groups the variants by product, because the mutation updates one product. */
export function priceLines(rows: ComparedRow[]): MutationLine<PriceVariables>[] {
  const lines: MutationLine<PriceVariables>[] = [];
  const open = new Map<string, MutationLine<PriceVariables>>();
  for (const { line, productId, variantId, priceChange, compareAtPriceChange } of rows) {
    if (!productId || !variantId || !(priceChange || compareAtPriceChange)) continue;
    let current = open.get(productId);
    if (!current || current.rows.length === MAX_VARIANTS) {
      current = { variables: { productId, variants: [] }, rows: [] };
      open.set(productId, current);
      lines.push(current);
    }
    current.rows.push(line);
    current.variables.variants.push({
      id: variantId,
      ...(priceChange && { price: priceChange.to }),
      ...(compareAtPriceChange && { compareAtPrice: compareAtPriceChange.to }),
    });
  }
  return lines;
}

/**
 * One line per variant, so a sale of one item does not refuse the others.
 * `changeFromQuantity` lets Shopify refuse the row if the stock has changed
 * since the snapshot.
 */
export function stockLines(
  rows: (ComparedRow & { stockKey?: string })[],
  { importId, locationId }: { importId: string; locationId: string },
): MutationLine<StockVariables>[] {
  return rows.flatMap(({ line, inventoryItemId, quantityChange, stockKey }) =>
    inventoryItemId && quantityChange && stockKey
      ? {
          rows: [line],
          variables: {
            idempotencyKey: stockKey,
            input: {
              name: "available",
              reason: "correction",
              referenceDocumentUri: `gid://bulk-sync/Import/${importId}`,
              quantities: [
                {
                  inventoryItemId,
                  locationId,
                  quantity: quantityChange.to,
                  changeFromQuantity: quantityChange.from,
                },
              ],
            },
          },
        }
      : [],
  );
}
