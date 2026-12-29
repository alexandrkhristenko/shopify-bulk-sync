import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { FileError, MAX_ROWS, readFile } from "../app/core/file";
import { read } from "./helpers";

describe("reading a file", () => {
  test("reads all columns in any order and ignores unknown ones", async () => {
    const [row] = await read("Quantity,name,SKU,compare_at_price,price\n120,Wax,A-1,29.95,24.95\n");
    expect(row).toMatchObject({
      line: 2,
      sku: "A-1",
      price: "24.95",
      compareAtPrice: "29.95",
      quantity: 120,
    });
    expect(row.problem).toBeUndefined();
  });

  test("an empty cell changes nothing, and none removes the compare-at price", async () => {
    const rows = await read("sku,price,compare_at_price,quantity\nA,,,\nB,,none,0\n");
    expect(rows[0]).not.toHaveProperty("price");
    expect(rows[0]).not.toHaveProperty("compareAtPrice");
    expect(rows[0]).not.toHaveProperty("quantity");
    expect(rows[1]).toMatchObject({ compareAtPrice: null, quantity: 0 });
  });

  test("accepts a byte order mark, Windows line ends, quotes and spaces", async () => {
    const rows = await read('\uFEFFsku,price\r\n"A,""1""", 5.5 \r\n\r\nB,6\r\n');
    expect(rows.map(({ sku, price, line }) => [sku, price, line])).toEqual([
      ['A,"1"', "5.5", 2],
      ["B", "6", 4],
    ]);
  });

  test("reads a character that is split between two chunks", async () => {
    const bytes = Buffer.from("sku,price\nŻ-1,5\n");
    const [row] = await readFile(Readable.from([bytes.subarray(0, 11), bytes.subarray(11)]));
    expect(row.sku).toBe("Ż-1");
  });

  test.each([
    ["A,1,2", "The row has 3 cells, but the header has 4"],
    [",1,,2", "The SKU is missing"],
    ["A,-1,,2", '"-1" is not a valid price'],
    ['A,"1,50",,2', '"1,50" is not a valid price'],
    ["A,1,free,2", '"free" is not a valid compare-at price'],
    ["A,1,,2.5", '"2.5" is not a valid quantity'],
    ["A,1,,-2", '"-2" is not a valid quantity'],
  ])("reports the row %s and keeps the next one", async (line, problem) => {
    const rows = await read(`sku,price,compare_at_price,quantity\n${line}\nB,1,,2\n`);
    expect(rows[0].problem).toBe(problem);
    expect(rows[1].problem).toBeUndefined();
  });

  test("refuses every row of a repeated SKU", async () => {
    const rows = await read("sku,price\nA,1\nB,2\nA,3\n");
    expect(rows.map((row) => row.problem)).toEqual([
      "The SKU is also on line 4",
      undefined,
      "The SKU is also on line 2",
    ]);
  });

  test.each([
    ["", "The file is empty."],
    ["sku,price\n", "The file has a header but no rows."],
    ["sku;price\nA;1\n", 'a column named "sku"'],
    ["sku,name\nA,Wax\n", "Add at least one of the columns"],
    ["sku,price,price\nA,1,2\n", "the same column twice"],
    ['sku,price\n"A,1\n', "not a valid CSV file"],
  ])("refuses the file %j", async (text, message) => {
    const error = await read(text).catch((e) => e);
    expect(error).toBeInstanceOf(FileError);
    expect(error.message).toContain(message);
  });

  test("accepts the largest file and refuses one more row", async () => {
    const rows = Array.from({ length: MAX_ROWS }, (_, i) => `S${i},1\n`).join("");
    expect(await read(`sku,price\n${rows}`)).toHaveLength(MAX_ROWS);
    await expect(read(`sku,price\n${rows}X,1\n`)).rejects.toThrow("more than 50,000 rows");
  });

  test("passes on an interrupted upload", async () => {
    const upload = Readable.from(
      (async function* () {
        yield "sku,price\nA,1\n";
        throw new Error("connection lost");
      })(),
    );
    await expect(readFile(upload)).rejects.toThrow("connection lost");
  });
});
