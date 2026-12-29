import { afterAll, beforeEach, describe, expect, test, vi } from "vitest";
import { FakeShopify, testDatabase } from "./fakes";
import { read } from "./helpers";

// The routes run with the real database code. Only the sign-in and the API of Shopify are replaced.
const shopify = vi.hoisted(() => ({ shop: "", topic: "", payload: {} as object, api: null as unknown }));
const { db, remove } = await testDatabase();

vi.mock("../app/db.server", () => ({ default: db }));
vi.mock("../app/shopify/api.server", () => ({ connect: async () => shopify.api }));
vi.mock("../app/shopify.server", () => ({
  authenticate: {
    admin: async () => ({ session: { shop: shopify.shop } }),
    webhook: async () => ({ ...shopify, session: { id: `offline_${shopify.shop}` } }),
  },
}));

const { imports } = await import("../app/imports/index.server");
const index = await import("../app/routes/app._index");
const page = await import("../app/routes/app.imports.$id");
const report = await import("../app/routes/app.imports.$id_.problems[.]csv");
const uninstalled = await import("../app/routes/webhooks.app.uninstalled");
const compliance = await import("../app/routes/webhooks.compliance");

const OWN = "own.myshopify.com";
const OTHER = "other.myshopify.com";
const LOCATION = { id: "gid://shopify/Location/1", name: "Warehouse" };

const args = (request: Request, id = "") => ({ request, params: { id }, context: {} }) as never;
const get = (path: string) => new Request(`https://app.test${path}`);
const post = (body?: BodyInit, headers?: HeadersInit) =>
  new Request("https://app.test/app", { method: "POST", body, headers });
const create = async (shop: string) =>
  imports.create(shop, "prices.csv", LOCATION, await read("sku,price\nA,abc\n"));
const session = (shop: string) =>
  db.session.create({ data: { id: `offline_${shop}`, shop, state: "", accessToken: "secret" } });
const counts = async (shop: string) => [
  await db.import.count({ where: { shop } }),
  await db.session.count({ where: { shop } }),
];

beforeEach(async () => {
  await db.import.deleteMany();
  await db.session.deleteMany();
  Object.assign(shopify, { shop: OWN, topic: "", api: new FakeShopify() });
});

afterAll(remove);

describe("an import of another shop", () => {
  test("cannot be opened", async () => {
    const id = await create(OTHER);
    const error = await page.loader(args(get(`/app/imports/${id}`), id)).catch((e: unknown) => e);
    expect(error).toMatchObject({ status: 404 });
  });

  test("gives an empty report", async () => {
    const id = await create(OTHER);
    await db.importRow.updateMany({ data: { result: "PROBLEM" } });
    const text = async () => (await report.loader(args(get("/"), id))).text();
    expect(await text()).not.toContain("abc");
    shopify.shop = OTHER;
    expect(await text()).toContain("abc");
  });

  test("cannot be discarded", async () => {
    const id = await create(OTHER);
    await page.action(args(post(new URLSearchParams({ intent: "discard" })), id));
    expect(await db.import.findUnique({ where: { id } })).toMatchObject({ status: "READING" });
  });
});

describe("the upload", () => {
  const upload = (text: string, location = LOCATION.id, headers?: HeadersInit) => {
    const form = new FormData();
    form.set("file", new File([text], "prices.csv"));
    form.set("location", location);
    return index.action(args(post(form, headers)));
  };

  test("opens the new import", async () => {
    const response = (await upload("sku,price\nA,12\n")) as Response;
    const { id } = await db.import.findFirstOrThrow({ where: { shop: OWN } });
    expect(response.headers.get("Location")).toBe(`/app/imports/${id}`);
    await vi.waitFor(async () =>
      expect(await db.import.findUnique({ where: { id } })).toMatchObject({ snapshotId: "op-1" }),
    );
  });

  test.each([
    ["an unknown location", "sku,price\nA,1\n", "gid://shopify/Location/9", "Choose a location."],
    ["an empty file", "", undefined, "Choose a CSV file."],
    ["a file without a SKU column", "name\nA\n", undefined, 'a column named "sku"'],
    ["a file that is too large", "x".repeat(10 * 1024 * 1024 + 1), undefined, "larger than 10 MB"],
  ])("refuses %s", async (_name, text, location, message) => {
    expect(await upload(text, location)).toMatchObject({
      init: { status: 422 },
      data: { error: expect.stringContaining(message) },
    });
    expect(await db.import.count()).toBe(0);
  });

  test("refuses a large request before it reads the body", async () => {
    const request = post("not a form", { "Content-Length": String(50 * 1024 * 1024) });
    expect(await index.action(args(request))).toMatchObject({ init: { status: 422 } });
    expect(request.bodyUsed).toBe(false);
  });
});

describe("webhooks", () => {
  beforeEach(async () => {
    for (const shop of [OWN, OTHER]) {
      await create(shop);
      await session(shop);
    }
  });

  test("an uninstall deletes the data of this shop only", async () => {
    await uninstalled.action(args(post()));
    expect(await counts(OWN)).toEqual([0, 0]);
    expect(await counts(OTHER)).toEqual([1, 1]);
  });

  test("a request to delete the shop deletes the data of this shop only", async () => {
    shopify.topic = "SHOP_REDACT";
    await compliance.action(args(post()));
    expect(await counts(OWN)).toEqual([0, 0]);
    expect(await counts(OTHER)).toEqual([1, 1]);
  });

  test.each(["CUSTOMERS_DATA_REQUEST", "CUSTOMERS_REDACT"])("%s changes nothing", async (topic) => {
    shopify.topic = topic;
    expect((await compliance.action(args(post()))).status).toBe(200);
    expect(await counts(OWN)).toEqual([1, 1]);
  });
});
