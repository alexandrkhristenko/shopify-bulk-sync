import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { PrismaClient } from "@prisma/client";
import type { SnapshotVariant } from "../app/core/compare";
import { toJsonl } from "../app/core/jsonl";
import type { ShopifyApi, UploadTarget } from "../app/shopify/api.server";
import { variant } from "./helpers";

/** A new database with the real migrations. */
export async function testDatabase() {
  const folder = mkdtempSync(join(tmpdir(), "bulk-sync-"));
  const url = `file:${join(folder, "test.sqlite")}`;
  // One connection only: another one can remember a table that a migration has just replaced.
  const migrations = new PrismaClient({ datasourceUrl: `${url}?connection_limit=1` });
  for (const name of readdirSync("prisma/migrations").sort()) {
    if (name.endsWith(".toml")) continue;
    const sql = readFileSync(join("prisma/migrations", name, "migration.sql"), "utf8");
    for (const statement of sql.split(";").filter((part) => part.trim())) {
      await migrations.$executeRawUnsafe(statement);
    }
  }
  await migrations.$disconnect();
  const db = new PrismaClient({ datasourceUrl: url });
  const remove = async () => {
    await db.$disconnect();
    rmSync(folder, { recursive: true });
  };
  return { db, remove };
}

/** Answers like Shopify, and remembers what it was asked to do. */
export class FakeShopify implements ShopifyApi {
  location = { id: "gid://shopify/Location/1", name: "Warehouse" };
  status = "RUNNING";
  url: string | null = "https://example.com/snapshot";
  variants: SnapshotVariant[] = [variant("A"), variant("B")];
  started = 0;
  cancelled: string[] = [];
  errorCode: string | null = null;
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
      if (query.includes("locations(")) {
        return { shop: { currencyCode: "PLN" }, locations: { nodes: [this.location] } };
      }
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
      return {
        bulkOperation: {
          id: variables.id,
          status: this.status,
          errorCode: this.errorCode,
          objectCount: this.objectCount,
          url: this.url && String(variables.id),
          partialDataUrl: null,
        },
      };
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
