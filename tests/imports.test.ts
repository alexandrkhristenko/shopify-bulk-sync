import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { PrismaClient } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import type { SnapshotVariant } from "../app/core/compare";
import { toJsonl } from "../app/core/jsonl";
import { ActiveImportError, Imports } from "../app/imports/imports";
import type { ShopifyApi, UploadTarget } from "../app/shopify/api.server";
import { StartError } from "../app/shopify/bulk";
import { read, variant } from "./helpers";

const SHOP = "test.myshopify.com";
const LOCATION = { id: "gid://shopify/Location/1", name: "Warehouse" };
const FILE = "sku,price,quantity\nA,12,7\nB,10,5\nX,1,1\nC,abc,1\n";

const folder = mkdtempSync(join(tmpdir(), "bulk-sync-"));
const db = new PrismaClient({ datasourceUrl: `file:${join(folder, "test.sqlite")}` });

/** Answers like Shopify, and remembers what it was asked to do. */
class FakeShopify implements ShopifyApi {
  status = "RUNNING";
  url: string | null = "https://example.com/snapshot";
  variants: SnapshotVariant[] = [variant("A"), variant("B")];
  started = 0;
  cancelled: string[] = [];
  downloads = 0;
  objectCount = "2";
  startError?: unknown;
  downloadError?: Error;
  /** Contents of the uploaded files, by the kind of the mutation. */
  sent: { prices: string[]; stock: string[] } = { prices: [], stock: [] };
  startErrors: { message: string; code: string }[] = [];
  results: Record<string, object[]> = {};
  private uploaded = "";

  async graphql<T>(query: string, variables: Record<string, unknown> = {}): Promise<T> {
    const answer = () => {
      if (query.includes("bulkOperationRunQuery")) {
        if (this.startError) throw this.startError;
        this.started += 1;
        return { bulkOperationRunQuery: { bulkOperation: { id: `op-${this.started}` }, userErrors: [] } };
      }
      if (query.includes("stagedUploadsCreate")) {
        const target = { url: "https://storage", parameters: [{ name: "key", value: "path" }] };
        return { stagedUploadsCreate: { stagedTargets: [target], userErrors: [] } };
      }
      if (query.includes("bulkOperationRunMutation")) {
        if (this.startError) throw this.startError;
        if (this.startErrors.length) {
          return { bulkOperationRunMutation: { bulkOperation: null, userErrors: this.startErrors } };
        }
        const kind = String(variables.mutation).includes("UpdatePrices") ? "prices" : "stock";
        this.sent[kind].push(this.uploaded);
        return { bulkOperationRunMutation: { bulkOperation: { id: kind }, userErrors: [] } };
      }
      if (query.includes("bulkOperationCancel")) {
        this.cancelled.push(variables.id as string);
        return { bulkOperationCancel: { userErrors: [] } };
      }
      return { bulkOperation: { id: variables.id, status: this.status, errorCode: null, objectCount: this.objectCount, url: this.url && String(variables.id), partialDataUrl: null } };
    };
    return answer() as T;
  }

  async upload(_target: UploadTarget, content: string) {
    this.uploaded = content;
  }

  async download(url: string) {
    this.downloads += 1;
    if (this.downloadError) throw this.downloadError;
    return Readable.from([toJsonl(this.results[url] ?? this.variants)]);
  }
}

let shopify: FakeShopify;
let imports: Imports;
const create = async (text = FILE) => imports.create(SHOP, "prices.csv", LOCATION, await read(text));
const get = (id: string) => db.import.findUniqueOrThrow({ where: { id } });

beforeAll(async () => {
  for (const name of readdirSync("prisma/migrations").sort()) {
    if (name.endsWith(".toml")) continue;
    const sql = readFileSync(join("prisma/migrations", name, "migration.sql"), "utf8");
    for (const statement of sql.split(";").filter((part) => part.trim())) {
      await db.$executeRawUnsafe(statement);
    }
  }
});

beforeEach(async () => {
  await db.import.deleteMany();
  shopify = new FakeShopify();
  imports = new Imports(db, async () => shopify);
});

afterAll(async () => {
  await db.$disconnect();
  rmSync(folder, { recursive: true });
});

describe("from upload to preview", () => {
  test("reads the store and shows what will change", async () => {
    const id = await create();
    await imports.advance(id);
    await imports.advance(id);
    expect(await get(id)).toMatchObject({ status: "READING", snapshotId: "op-1" });

    shopify.status = "COMPLETED";
    await imports.advanceOperation(SHOP, "op-1");
    expect((await get(id)).status).toBe("PREVIEW");
    expect(await imports.summary(id)).toEqual({ total: 4, prices: 1, stock: 1, same: 1, problems: 2, bigPriceChanges: 0, pricesFailed: 0, stockFailed: 0 });

    const rows = await db.importRow.findMany({ where: { importId: id }, orderBy: { line: "asc" } });
    expect(rows.map((row) => row.result)).toEqual(["CHANGE", "SAME", "PROBLEM", "PROBLEM"]);
    expect(JSON.parse(rows[0].quantityChange!)).toEqual({ from: 5, to: 7 });
    expect(rows[3].problem).toBe('"abc" is not a valid price');
  });

  test("a repeated webhook changes nothing", async () => {
    const id = await create();
    await imports.advance(id);
    shopify.status = "COMPLETED";
    await Promise.all([imports.advanceOperation(SHOP, "op-1"), imports.advanceOperation(SHOP, "op-1")]);
    await imports.advanceOperation(SHOP, "op-1");
    expect(shopify.downloads).toBe(1);
    expect(await imports.summary(id)).toMatchObject({ total: 4 });
  });

  test("goes on after a restart and after a lost connection", async () => {
    const id = await create();
    await imports.advance(id);
    shopify.status = "COMPLETED";
    shopify.downloadError = new Error("connection lost");
    await expect(imports.advance(id)).rejects.toThrow("connection lost");
    expect((await get(id)).status).toBe("READING");

    shopify.downloadError = undefined;
    await new Imports(db, async () => shopify).advance(id);
    expect((await get(id)).status).toBe("PREVIEW");
    expect(shopify.started).toBe(1);
  });

  test("a webhook of another shop or operation is ignored", async () => {
    const id = await create();
    await imports.advance(id);
    shopify.status = "COMPLETED";
    await imports.advanceOperation("other.myshopify.com", "op-1");
    await imports.advanceOperation(SHOP, "op-9");
    expect((await get(id)).status).toBe("READING");
  });

  test("a store without products gives only problems", async () => {
    const id = await create();
    await imports.advance(id);
    Object.assign(shopify, { status: "COMPLETED", url: null });
    await imports.advance(id);
    expect(await imports.summary(id)).toMatchObject({ prices: 0, stock: 0, problems: 4 });
  });
});

describe("failures", () => {
  test("a failed operation ends the import and allows a new one", async () => {
    const id = await create();
    await imports.advance(id);
    shopify.status = "FAILED";
    await imports.advance(id);
    expect(await get(id)).toMatchObject({ status: "FAILED", error: expect.stringContaining("FAILED") });
    await expect(create()).resolves.toBeTruthy();
  });

  test("explains that bulk queries are not enabled", async () => {
    shopify.startError = Object.assign(new Error("denied"), {
      body: { errors: { graphQLErrors: [{ extensions: { code: "ACCESS_DENIED" } }] } },
    });
    const id = await create();
    await imports.advance(id);
    expect((await get(id)).error).toContain('click "Enable bulk queries"');
  });
});

describe("applying the changes", () => {
  const WRITE_FILE = "sku,price,quantity\nA,12,7\nB,11,5\nX,1,1\n";
  const priceResult = (userErrors: object[] = []) => ({
    __lineNumber: 0,
    data: { productVariantsBulkUpdate: { userErrors } },
  });
  const stockResult = (userErrors: object[] = []) => ({
    __lineNumber: 0,
    data: { inventorySetQuantities: { userErrors } },
  });
  const preview = async (text = WRITE_FILE) => {
    const id = await create(text);
    await imports.advance(id);
    shopify.status = "COMPLETED";
    await imports.advance(id);
    shopify.status = "RUNNING";
    return id;
  };
  const row = (id: string, line: number) =>
    db.importRow.findUniqueOrThrow({ where: { importId_line: { importId: id, line } } });

  test("writes nothing before the merchant confirms", async () => {
    const id = await preview();
    await imports.advance(id);
    await imports.apply("other.myshopify.com", id);
    await imports.advance(id);
    expect(shopify.sent).toEqual({ prices: [], stock: [] });
  });

  test("sends only the changes and reports each part", async () => {
    const id = await preview();
    await imports.apply(SHOP, id);
    await imports.advance(id);
    await imports.advance(id);
    expect(shopify.sent.prices).toHaveLength(1);
    expect(JSON.parse(shopify.sent.prices[0]).variants).toEqual([
      { id: "gid://shopify/ProductVariant/A", price: "12" },
      { id: "gid://shopify/ProductVariant/B", price: "11" },
    ]);
    expect(JSON.parse(shopify.sent.stock[0]).input.quantities).toMatchObject([
      { quantity: 7, changeFromQuantity: 5 },
    ]);

    shopify.status = "COMPLETED";
    shopify.results = {
      prices: [priceResult([{ field: ["variants", "1", "price"], message: "Too high" }])],
      stock: [stockResult([{ message: "stale", code: "CHANGE_FROM_QUANTITY_STALE" }])],
    };
    await Promise.all([imports.advanceOperation(SHOP, "prices"), imports.advanceOperation(SHOP, "stock")]);
    expect(await get(id)).toMatchObject({ status: "DONE", activeShop: null });
    expect(await imports.summary(id)).toMatchObject({ prices: 2, pricesFailed: 1, stock: 1, stockFailed: 1, problems: 3 });
    expect((await row(id, 3)).priceError).toBe("Too high");
    expect(await row(id, 2)).toMatchObject({ priceError: null, stockError: expect.stringContaining("not overwritten") });
  });

  test("a repeated request after a crash has the same idempotency keys", async () => {
    const id = await preview();
    await imports.apply(SHOP, id);
    await imports.advance(id);
    // The server stopped after Shopify accepted the operations, before it stored their ids.
    await db.import.update({ where: { id }, data: { pricesId: null, stockId: null } });
    await new Imports(db, async () => shopify).advance(id);
    expect(shopify.sent.stock).toHaveLength(2);
    expect(shopify.sent.stock[1]).toBe(shopify.sent.stock[0]);
  });

  test("a second click does not send the changes again", async () => {
    const id = await preview();
    await imports.apply(SHOP, id);
    await imports.advance(id);
    await imports.apply(SHOP, id);
    await imports.discard(SHOP, id);
    await imports.advance(id);
    expect((await get(id)).status).toBe("APPLYING");
    expect(shopify.sent.stock).toHaveLength(1);
  });

  test("one part can finish without the other", async () => {
    const id = await preview("sku,price\nA,12\n");
    await imports.apply(SHOP, id);
    await imports.advance(id);
    expect(shopify.sent.stock).toEqual([]);
    expect(await get(id)).toMatchObject({ status: "APPLYING", stockDone: true });
    shopify.status = "COMPLETED";
    shopify.results = { prices: [priceResult()] };
    await imports.advance(id);
    expect(await get(id)).toMatchObject({ status: "DONE" });
    expect(await imports.summary(id)).toMatchObject({ prices: 1, problems: 0 });
  });

  test("a failed operation without results never counts as updated", async () => {
    const id = await preview();
    await imports.apply(SHOP, id);
    await imports.advance(id);
    Object.assign(shopify, { status: "FAILED", url: null });
    await imports.advance(id);
    expect((await get(id)).status).toBe("DONE");
    expect(await imports.summary(id)).toMatchObject({ pricesFailed: 2, stockFailed: 1 });
  });

  test("returns to the preview when bulk mutations are not enabled", async () => {
    const id = await preview();
    shopify.startError = Object.assign(new Error("denied"), {
      body: { errors: { graphQLErrors: [{ extensions: { code: "ACCESS_DENIED" } }] } },
    });
    await imports.apply(SHOP, id);
    await imports.advance(id);
    expect(await get(id)).toMatchObject({
      status: "PREVIEW",
      error: expect.stringContaining('click "Enable bulk mutations"'),
    });

    shopify.startError = undefined;
    await imports.apply(SHOP, id);
    await imports.advance(id);
    expect(await get(id)).toMatchObject({ status: "APPLYING", error: null, pricesId: "prices" });
  });

  test("waits when Shopify is busy, and reports a request that it refuses", async () => {
    const id = await preview();
    await imports.apply(SHOP, id);
    shopify.startErrors = [{ message: "Limit", code: "LIMIT_REACHED" }];
    await expect(imports.advance(id)).rejects.toThrow("Limit");
    expect((await get(id)).status).toBe("APPLYING");

    shopify.startErrors = [{ message: "Bad file", code: "INVALID_STAGED_UPLOAD_FILE" }];
    await imports.advance(id);
    expect((await get(id)).status).toBe("DONE");
    expect((await row(id, 2)).priceError).toBe("Bad file");
  });
});

describe("stopping", () => {
  const stockResult = (line: number) => ({
    __lineNumber: line,
    data: { inventorySetQuantities: { userErrors: [] } },
  });
  const applying = async () => {
    const id = await create("sku,quantity\nA,7\nB,8\n");
    await imports.advance(id);
    shopify.status = "COMPLETED";
    await imports.advance(id);
    shopify.status = "RUNNING";
    await imports.apply(SHOP, id);
    return id;
  };

  test("cancels the operation and finds in the store which changes were made", async () => {
    const id = await applying();
    await imports.advance(id);
    await imports.stop("other.myshopify.com", id);
    expect((await get(id)).status).toBe("APPLYING");
    await imports.stop(SHOP, id);
    await imports.advance(id);
    expect(shopify.cancelled).toEqual(["stock"]);

    shopify.status = "CANCELING";
    await imports.advance(id);
    expect(shopify.cancelled).toHaveLength(1);

    // Shopify gives no file for a cancelled operation.
    Object.assign(shopify, { status: "CANCELED", url: null });
    await imports.advanceOperation(SHOP, "stock");
    expect(await get(id)).toMatchObject({ status: "STOPPING", checkId: "op-2" });
    await expect(create()).rejects.toBeInstanceOf(ActiveImportError);

    Object.assign(shopify, { status: "COMPLETED", url: "yes" });
    shopify.variants = [variant("A", { available: 7 }), variant("B")];
    await imports.advanceOperation(SHOP, "op-2");
    expect(await get(id)).toMatchObject({ status: "STOPPED", activeShop: null });
    const rows = await db.importRow.findMany({ where: { importId: id }, orderBy: { line: "asc" } });
    expect(rows.map((row) => row.stockError)).toEqual([null, expect.stringContaining("stopped")]);
  });

  test("sends nothing when it was stopped before the start", async () => {
    const id = await applying();
    await imports.stop(SHOP, id);
    await imports.advance(id);
    shopify.status = "COMPLETED";
    await imports.advance(id);
    expect(shopify.sent.stock).toEqual([]);
    expect((await get(id)).status).toBe("STOPPED");
    expect(await imports.summary(id)).toMatchObject({ stock: 2, stockFailed: 2 });
  });

  test("keeps the changes unconfirmed when the store cannot be read again", async () => {
    const id = await applying();
    await imports.stop(SHOP, id);
    await imports.advance(id);
    Object.assign(shopify, { status: "FAILED", url: null });
    await imports.advance(id);
    expect((await get(id)).status).toBe("STOPPED");
    expect(await imports.summary(id)).toMatchObject({ stockFailed: 2 });
  });

  test("ends when Shopify refuses to read the store again", async () => {
    const id = await applying();
    await imports.stop(SHOP, id);
    shopify.startError = new StartError("refused");
    await imports.advance(id);
    expect(await get(id)).toMatchObject({ status: "STOPPED", activeShop: null });
  });

  test("is done when Shopify finished before the stop", async () => {
    const id = await applying();
    await imports.advance(id);
    await imports.stop(SHOP, id);
    shopify.status = "COMPLETED";
    shopify.results = { stock: [stockResult(0), stockResult(1)] };
    await imports.advance(id);
    expect(await get(id)).toMatchObject({ status: "DONE", activeShop: null });
  });
});

describe("going on without a page or a webhook", () => {
  test("resumes from the upload to the preview, then waits for the merchant", async () => {
    const id = await create();
    await imports.resume();
    shopify.objectCount = "150";
    await new Imports(db, async () => shopify).resume();
    expect(await get(id)).toMatchObject({ status: "READING", snapshotCount: 150 });
    shopify.status = "COMPLETED";
    await imports.resume();
    await imports.resume();
    expect((await get(id)).status).toBe("PREVIEW");
    expect(shopify.sent).toEqual({ prices: [], stock: [] });
  });

  test("keeps the progress of both parts", async () => {
    const id = await create("sku,price,quantity\nA,12,7\nB,11,8\n");
    await imports.resume();
    shopify.status = "COMPLETED";
    await imports.resume();
    shopify.status = "RUNNING";
    await imports.apply(SHOP, id);
    await imports.resume();
    shopify.objectCount = "1";
    await imports.resume();
    expect(await get(id)).toMatchObject({ pricesCount: 1, pricesTotal: 1, stockCount: 1, stockTotal: 2 });
  });

  test("an import that fails does not hold up the import of another shop", async () => {
    const broken = await create();
    const other = await imports.create("other.myshopify.com", "prices.csv", LOCATION, await read(FILE));
    const some = new Imports(db, async (shop) => {
      if (shop === SHOP) throw new Error("no session");
      return shopify;
    });
    await expect(some.resume()).rejects.toThrow("1 imports could not continue");
    expect((await get(broken)).snapshotId).toBeNull();
    expect((await get(other)).snapshotId).toBe("op-1");
  });
});

describe("one import at a time", () => {
  test("refuses the second of two uploads at the same moment", async () => {
    const results = await Promise.allSettled([create(), create()]);
    expect(results.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
    const refused = results.find((result) => result.status === "rejected") as PromiseRejectedResult;
    expect(refused.reason).toBeInstanceOf(ActiveImportError);
    expect(await db.import.count()).toBe(1);
  });

  test("discarding stops the query and allows a new import", async () => {
    const id = await create();
    await imports.advance(id);
    await imports.discard("other.myshopify.com", id);
    expect((await get(id)).status).toBe("READING");

    await imports.discard(SHOP, id);
    expect(shopify.cancelled).toEqual(["op-1"]);
    shopify.status = "COMPLETED";
    await imports.advance(id);
    expect((await get(id)).status).toBe("CANCELLED");
    await expect(create()).resolves.toBeTruthy();
  });
});
