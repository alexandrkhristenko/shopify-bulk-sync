import { describe, expect, test } from "vitest";
import { compare, type SnapshotVariant } from "../app/core/compare";
import { each, read, variant } from "./helpers";

const run = async (text: string, snapshot: SnapshotVariant[]) => compare(await read(text), each(snapshot));

describe("comparing the file with the store", () => {
  test("finds only the values that differ", async () => {
    const [row] = await run("sku,price,compare_at_price,quantity\nA,12.5,15,5\n", [variant("A")]);
    expect(row).toMatchObject({
      priceChange: { from: "10.00", to: "12.5" },
      compareAtPriceChange: { from: null, to: "15" },
    });
    expect(row.quantityChange).toBeUndefined();
  });

  test("the same file again changes nothing", async () => {
    const [row] = await run("sku,price,compare_at_price,quantity\nA,10,none,5\n", [variant("A")]);
    expect(row).not.toHaveProperty("priceChange");
    expect(row).not.toHaveProperty("compareAtPriceChange");
    expect(row).not.toHaveProperty("quantityChange");
  });

  test.each([
    ["10", "20", false],
    ["10", "20.01", true],
    ["10", "5", false],
    ["10", "4.99", true],
    ["10", "0", true],
    ["0.00", "50", false],
  ])("warns about a big price change: %s to %s", async (price, to, expected) => {
    const [row] = await run(`sku,price\nA,${to}\n`, [variant("A", { price })]);
    expect(row.bigPriceChange).toBe(expected);
  });

  test("removes a compare-at price", async () => {
    const [row] = await run("sku,compare_at_price\nA,none\n", [variant("A", { compareAtPrice: "20.00" })]);
    expect(row.compareAtPriceChange).toEqual({ from: "20.00", to: null });
  });

  test("reports an unknown SKU and a SKU of several variants", async () => {
    const rows = await run("sku,price\nX,1\nA,1\na,1\n", [variant("A"), variant("A"), variant("a")]);
    expect(rows.map((row) => row.problem)).toEqual([
      "The store has no variant with this SKU",
      "The store has 2 variants with this SKU",
      undefined,
    ]);
  });

  test("variants without a SKU never match", async () => {
    const [row] = await run("sku,price\nA,1\n", [
      { ...variant("A"), sku: null },
      { ...variant("A"), sku: "" },
    ]);
    expect(row.problem).toBe("The store has no variant with this SKU");
  });

  test.each([
    [{ tracked: false }, "The store does not track the stock of this variant"],
    [{ available: null }, "The variant is not stocked at this location"],
  ])("updates the price when the stock cannot be updated: %j", async (options, problem) => {
    const [row] = await run("sku,price,quantity\nA,12,7\n", [variant("A", options)]);
    expect(row).toMatchObject({ stockProblem: problem, priceChange: { to: "12" } });
    expect(row.quantityChange).toBeUndefined();
  });

  test("keeps a negative stock as the expected quantity", async () => {
    const [row] = await run("sku,quantity\nA,0\n", [variant("A", { available: -2 })]);
    expect(row.quantityChange).toEqual({ from: -2, to: 0 });
  });
});
