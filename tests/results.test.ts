import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { readJsonl, toJsonl } from "../app/core/jsonl";
import { failedRowsCsv } from "../app/core/report";
import { NOT_PROCESSED, readResults, type ResultLine } from "../app/core/results";
import { each, read } from "./helpers";

const prices = (line: number, userErrors: object[] = []) =>
  ({ data: { productVariantsBulkUpdate: { userErrors } }, __lineNumber: line }) as ResultLine;

const run = async (lines: number[][], results: ResultLine[]) =>
  Object.fromEntries(await readResults(lines, each(results)));

describe("results of a bulk mutation", () => {
  test("matches results that arrive in another order", async () => {
    expect(await run([[2], [3]], [prices(1, [{ message: "No" }]), prices(0)])).toEqual({ 3: "No" });
  });

  test("one bad variant fails alone", async () => {
    const error = { field: ["variants", "1", "price"], message: "Price is too high" };
    expect(await run([[2, 5, 9]], [prices(0, [error])])).toEqual({ 5: "Price is too high" });
  });

  test("an error of the product fails all its variants", async () => {
    const error = { field: ["productId"], message: "Product does not exist." };
    expect(await run([[2, 5]], [prices(0, [error])])).toEqual({
      2: "Product does not exist",
      5: "Product does not exist",
    });
  });

  test("explains a refused stock change", async () => {
    const result = {
      __lineNumber: 0,
      data: {
        inventorySetQuantities: {
          userErrors: [
            { field: ["input", "quantities", "0"], message: "x", code: "CHANGE_FROM_QUANTITY_STALE" },
          ],
        },
      },
    };
    expect(await run([[4]], [result])).toEqual({
      4: "The stock has changed since the preview, so it was not overwritten",
    });
  });

  test("reports errors of the request itself", async () => {
    expect(await run([[2]], [{ __lineNumber: 0, errors: [{ message: "Access denied" }] }])).toEqual({
      2: "Access denied",
    });
  });

  test("never counts a row without a result as updated", async () => {
    expect(await run([[2], [3], [4]], [prices(0), { __lineNumber: 1, data: null }])).toEqual({
      3: NOT_PROCESSED,
      4: NOT_PROCESSED,
    });
  });
});

describe("JSONL", () => {
  test("reads back what was written", async () => {
    const values = [{ a: "line\nbreak" }, { a: "Ż" }];
    const result = [];
    for await (const value of readJsonl(Readable.from([toJsonl(values)]))) result.push(value);
    expect(result).toEqual(values);
  });

  test("does not take an interrupted download for a complete file", async () => {
    const download = Readable.from(
      (async function* () {
        yield '{"a":1}\n';
        throw new Error("connection lost");
      })(),
    );
    await expect(async () => {
      for await (const value of readJsonl(download)) expect(value).toEqual({ a: 1 });
    }).rejects.toThrow("connection lost");
  });
});

describe("file with failed rows", () => {
  test("keeps only what was not applied and can be uploaded again", async () => {
    const cells = { sku: 'A,"1"', price: "5", compare_at_price: "none", quantity: "7" };
    const csv = failedRowsCsv([
      { cells },
      { cells, stockError: "Changed, sorry" },
      { cells: { ...cells, sku: "B" }, priceError: "Too high" },
      { cells: { ...cells, sku: "C", price: "abc" }, problem: "Not a price" },
    ]);
    const rows = await read(csv);
    expect(rows.map((row) => row.cells)).toEqual([
      { sku: 'A,"1"', price: "", compare_at_price: "", quantity: "7" },
      { sku: "B", price: "5", compare_at_price: "none", quantity: "" },
      { sku: "C", price: "abc", compare_at_price: "none", quantity: "7" },
    ]);
    expect(csv.split("\r\n")[1]).toContain('"Changed, sorry"');
  });

  test.each(["A,1,50,,10", "A,1", 'A,"1,50",,10', "A,1.555,,10", "A,,,", ",1,,10", "A,1,,10\nA,2,,10"])(
    "the refused row %j stays refused when the report is uploaded unchanged",
    async (line) => {
      const refused = await read(`sku,price,compare_at_price,quantity\n${line}\n`);
      const again = await read(failedRowsCsv(refused));
      expect(again).toHaveLength(refused.length);
      for (const row of [...refused, ...again]) expect(row.problem).toBeTruthy();
    },
  );

  test("a spreadsheet does not run a cell as a formula, and the upload reads the same cell", async () => {
    const skus = ['=HYPERLINK("http://example.com","x")', "@SUM(1)", "+1", "-A", "'quoted"];
    const cells = { price: "5", compare_at_price: "", quantity: "" };
    const csv = failedRowsCsv(skus.map((sku) => ({ cells: { ...cells, sku }, problem: "Unknown" })));
    expect(csv).not.toMatch(/(^|,)"?[=+@-]/m);
    expect((await read(csv)).map((row) => row.sku)).toEqual(skus);
  });
});
