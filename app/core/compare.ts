import type { FileRow } from "./file";

/** One line of the snapshot: a variant as the store has it now. */
export interface SnapshotVariant {
  id: string;
  sku: string | null;
  price: string;
  compareAtPrice: string | null;
  product: { id: string };
  inventoryItem: {
    id: string;
    tracked: boolean;
    /** null when the item is not stocked at the location of the import. */
    inventoryLevel: { quantities: { name: string; quantity: number }[] } | null;
  };
}

export interface Change<T> {
  from: T;
  to: T;
}

export interface ComparedRow extends FileRow {
  variantId?: string;
  productId?: string;
  inventoryItemId?: string;
  priceChange?: Change<string>;
  /** The price changes so much that it can be a typing error. */
  bigPriceChange?: boolean;
  compareAtPriceChange?: Change<string | null>;
  quantityChange?: Change<number>;
  /** Only the stock of this row cannot be updated. */
  stockProblem?: string;
}

/**
 * Finds what the file changes in the store. The snapshot is read as a stream,
 * because a store can have far more variants than the file has rows.
 */
export async function compare(
  rows: FileRow[],
  snapshot: AsyncIterable<SnapshotVariant>,
): Promise<ComparedRow[]> {
  const wanted = new Map<string, { count: number; variant?: SnapshotVariant }>();
  for (const row of rows) {
    if (!row.problem) wanted.set(row.sku, { count: 0 });
  }
  for await (const variant of snapshot) {
    const match = wanted.get(variant.sku?.trim() ?? "");
    if (!match) continue;
    match.count += 1;
    match.variant = variant;
  }

  return rows.map((row) => {
    if (row.problem) return row;
    const { count, variant } = wanted.get(row.sku)!;
    if (!variant) return { ...row, problem: "The store has no variant with this SKU" };
    if (count > 1) return { ...row, problem: `The store has ${count} variants with this SKU` };
    return compareRow(row, variant);
  });
}

function compareRow(row: FileRow, variant: SnapshotVariant): ComparedRow {
  const result: ComparedRow = {
    ...row,
    variantId: variant.id,
    productId: variant.product.id,
    inventoryItemId: variant.inventoryItem.id,
  };
  const { price, compareAtPrice, quantity } = row;

  if (price !== undefined && !sameMoney(price, variant.price)) {
    result.priceChange = { from: variant.price, to: price };
    result.bigPriceChange = isBigChange(Number(variant.price), Number(price));
  }
  if (compareAtPrice !== undefined && !sameMoney(compareAtPrice, variant.compareAtPrice)) {
    result.compareAtPriceChange = { from: variant.compareAtPrice, to: compareAtPrice };
  }
  if (quantity !== undefined) {
    const { tracked, inventoryLevel } = variant.inventoryItem;
    const available = inventoryLevel?.quantities.find(({ name }) => name === "available");
    if (!tracked) {
      result.stockProblem = "The store does not track the stock of this variant";
    } else if (!available) {
      result.stockProblem = "The variant is not stocked at this location";
    } else if (available.quantity !== quantity) {
      result.quantityChange = { from: available.quantity, to: quantity };
    }
  }
  return result;
}

/** A price that goes up or down by more than this factor gets a warning. */
export const BIG_CHANGE = 2;

/** A sale at half the price is common, so exactly half gives no warning. */
function isBigChange(from: number, to: number) {
  // A price of zero is often a placeholder, so any first price is fine.
  return from > 0 && (to > from * BIG_CHANGE || to * BIG_CHANGE < from);
}

/** "24.9" and "24.90" are the same price. */
function sameMoney(a: string | null, b: string | null) {
  return a === null || b === null ? a === b : Number(a) === Number(b);
}
