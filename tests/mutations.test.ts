import { describe, expect, test } from "vitest";
import { compare } from "../app/core/compare";
import { priceLines, stockLines } from "../app/core/mutations";
import { each, read, variant } from "./helpers";

describe("lines of the bulk mutations", () => {
  test("groups prices by product and leaves out what does not change", async () => {
    const rows = await compare(
      await read("sku,price,compare_at_price\nA,1,\nB,2,\nC,,none\nD,10,\nX,1,\n"),
      each([
        variant("A"),
        variant("B", { product: "2" }),
        variant("C", { compareAtPrice: "20.00" }),
        variant("D"),
      ]),
    );
    expect(priceLines(rows)).toEqual([
      {
        rows: [2, 4],
        variables: {
          productId: "gid://shopify/Product/1",
          variants: [
            { id: "gid://shopify/ProductVariant/A", price: "1" },
            { id: "gid://shopify/ProductVariant/C", compareAtPrice: null },
          ],
        },
      },
      {
        rows: [3],
        variables: {
          productId: "gid://shopify/Product/2",
          variants: [{ id: "gid://shopify/ProductVariant/B", price: "2" }],
        },
      },
    ]);
  });

  test("splits a product with more than 250 variants", async () => {
    const skus = Array.from({ length: 251 }, (_, i) => `S${i}`);
    const rows = await compare(
      await read(`sku,price\n${skus.map((sku) => `${sku},1\n`).join("")}`),
      each(skus.map((sku) => variant(sku))),
    );
    expect(priceLines(rows).map((line) => line.variables.variants.length)).toEqual([250, 1]);
  });

  test("sends the expected stock and a separate key for each variant", async () => {
    const rows = await compare(
      await read("sku,quantity\nA,7\nB,5\nC,0\n"),
      each([variant("A"), variant("B"), variant("C")]),
    );
    const lines = stockLines(
      rows.map((row) => ({ ...row, stockKey: `key-${row.sku}` })),
      { importId: "42", locationId: "gid://shopify/Location/1" },
    );
    expect(lines.map((line) => line.rows)).toEqual([[2], [4]]);
    expect(lines.map((line) => line.variables.idempotencyKey)).toEqual(["key-A", "key-C"]);
    expect(lines[0].variables.input).toMatchObject({
      referenceDocumentUri: "gid://bulk-sync/Import/42",
      quantities: [
        {
          inventoryItemId: "gid://shopify/InventoryItem/A",
          locationId: "gid://shopify/Location/1",
          quantity: 7,
          changeFromQuantity: 5,
        },
      ],
    });
  });
});
