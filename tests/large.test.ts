import { Readable } from "node:stream";
import { afterAll, expect, test } from "vitest";
import { MAX_ROWS, readFile } from "../app/core/file";
import { Imports } from "../app/imports/imports";
import { FakeShopify, testDatabase } from "./fakes";
import { variant } from "./helpers";

const SHOP = "test.myshopify.com";
const STORE_VARIANTS = 500_000;
const VARIANTS_PER_PRODUCT = 5;

const { db, remove } = await testDatabase();
afterAll(remove);

function* csv() {
  yield "sku,price,quantity\n";
  for (let n = 0; n < MAX_ROWS; n += 1) yield `SKU-${n},12.50,${n % 100}\n`;
}

/** Counts the characters, to know that the files are larger than the memory limit. */
let downloaded = 0;
function* jsonl(count: number, line: (n: number) => object) {
  for (let n = 0; n < count; n += 1) {
    const text = `${JSON.stringify(line(n))}\n`;
    downloaded += text.length;
    yield text;
  }
}

class LargeStore extends FakeShopify {
  async download(url: string) {
    if (url === "prices") {
      return Readable.from(
        jsonl(MAX_ROWS / VARIANTS_PER_PRODUCT, (n) => ({
          data: { productVariantsBulkUpdate: { userErrors: [] } },
          __lineNumber: n,
        })),
      );
    }
    if (url === "stock") {
      return Readable.from(
        jsonl(MAX_ROWS, (n) => ({
          data: { inventorySetQuantities: { userErrors: n ? [] : [{ message: "Refused" }] } },
          __lineNumber: n,
        })),
      );
    }
    return Readable.from(
      jsonl(STORE_VARIANTS, (n) =>
        variant(`SKU-${n}`, { available: 100, product: String(Math.floor(n / VARIANTS_PER_PRODUCT)) }),
      ),
    );
  }
}

// The memory limit of the test process is in vitest.config.ts.
test("the largest file and a store with 500,000 variants fit in the memory limit", async () => {
  const shopify = new LargeStore();
  const imports = new Imports(db, async () => shopify);
  const rows = await readFile(Readable.from(csv()));
  const id = await imports.create(
    SHOP,
    "large.csv",
    { id: "gid://shopify/Location/1", name: "Warehouse" },
    rows,
  );
  await imports.advance(id);
  shopify.status = "COMPLETED";
  await imports.advance(id);
  expect(await imports.summary(id)).toMatchObject({ prices: MAX_ROWS, stock: MAX_ROWS, problems: 0 });
  expect(downloaded).toBeGreaterThan(100_000_000);

  await imports.apply(SHOP, id);
  await imports.advance(id);
  // Shopify accepts files up to 100 MB.
  for (const [file] of [shopify.sent.prices, shopify.sent.stock]) {
    expect(Buffer.byteLength(file)).toBeLessThan(100_000_000);
  }
  await imports.advance(id);
  expect(await db.import.findUnique({ where: { id } })).toMatchObject({ status: "PARTIAL" });
  expect(await imports.summary(id)).toMatchObject({ pricesFailed: 0, stockFailed: 1 });
}, 60_000);

test("a file that repeats one SKU is read quickly", async () => {
  const start = performance.now();
  const rows = await readFile(Readable.from(["sku,price\n", "A,1\n".repeat(MAX_ROWS)]));
  expect(rows[0].problem).toBe("The SKU is also on line 3, 4, 5 and more");
  expect(rows[9].problem).toBe("The SKU is also on line 2, 3, 4 and more");
  expect(performance.now() - start).toBeLessThan(5_000);
});
