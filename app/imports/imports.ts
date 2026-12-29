import { randomUUID } from "node:crypto";
import { Prisma, type Import, type ImportRow, type PrismaClient } from "@prisma/client";
import { compare, type ComparedRow, type SnapshotVariant } from "../core/compare";
import { cellValues, type FileRow } from "../core/file";
import { readJsonl, toJsonl } from "../core/jsonl";
import { priceLines, stockLines, type MutationLine } from "../core/mutations";
import { NOT_PROCESSED, readResults, STOPPED, type ResultLine } from "../core/results";
import type { Connect, ShopifyApi } from "../shopify/api.server";
import {
  cancelOperation,
  ExpiredError,
  getOperation,
  isRunning,
  SetupError,
  startPrices,
  startSnapshot,
  StartError,
  startStock,
} from "../shopify/bulk";
import type { Location } from "../shopify/locations";

/** Rows that need the merchant's attention, before or after the changes. */
export const PROBLEMS: Prisma.ImportRowWhereInput = {
  OR: [
    { result: "PROBLEM" },
    { stockProblem: { not: null } },
    { priceError: { not: null } },
    { stockError: { not: null } },
  ],
};

/** An import with one of these statuses goes on without the merchant. */
export const WORKING = ["READING", "APPLYING", "STOPPING"];

export type RowResult = "CHANGE" | "SAME" | "PROBLEM";

export class ActiveImportError extends Error {
  constructor() {
    super("Another import is still open. Finish or discard it first.");
  }
}

export interface Summary {
  total: number;
  prices: number;
  stock: number;
  same: number;
  problems: number;
  bigPriceChanges: number;
  pricesFailed: number;
  stockFailed: number;
}

/** Prices and stock are written by two operations that do not wait for each other. */
const WRITES = {
  prices: {
    id: "pricesId",
    done: "pricesDone",
    count: "pricesCount",
    total: "pricesTotal",
    error: "priceError",
    start: startPrices,
    lines: (rows: StoredRow[]): MutationLine<unknown>[] => priceLines(rows),
  },
  stock: {
    id: "stockId",
    done: "stockDone",
    count: "stockCount",
    total: "stockTotal",
    error: "stockError",
    start: startStock,
    lines: (rows: StoredRow[], item: Import): MutationLine<unknown>[] =>
      stockLines(rows, { importId: item.id, locationId: item.locationId }),
  },
} as const;
type Write = (typeof WRITES)[keyof typeof WRITES];

/** A finished import is a report, and nobody needs it after this time. */
const KEEP_DAYS = 90;

/** The app does not know if these changes were made, so it reads the store again. */
const UNCONFIRMED = [NOT_PROCESSED, STOPPED];

/** SQLite limits the number of values in one statement. */
const BATCH = 1000;

/**
 * An import moves through its steps with `advance`. Every step reads its state
 * from the database, so it can be called again at any time: by the webhook, by
 * the open page, by the timer or after a restart.
 */
export class Imports {
  private running = new Map<string, Promise<void>>();

  constructor(
    private db: PrismaClient,
    private connect: Connect,
  ) {}

  async create(shop: string, fileName: string, location: Location, rows: FileRow[]): Promise<string> {
    try {
      return await this.db.$transaction(
        async (tx) => {
          const { id } = await tx.import.create({
            data: {
              shop,
              activeShop: shop,
              status: "READING",
              fileName,
              locationId: location.id,
              locationName: location.name,
            },
          });
          await insertRows(tx, id, rows.map(toRecord));
          return id;
        },
        { timeout: 60_000 },
      );
    } catch (error) {
      if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === "P2002") {
        throw new ActiveImportError();
      }
      throw error;
    }
  }

  /** Does the next step if it is ready. Calls at the same time share one run. */
  advance(id: string): Promise<void> {
    const current = this.running.get(id);
    if (current) return current;
    const run = this.step(id).finally(() => this.running.delete(id));
    this.running.set(id, run);
    return run;
  }

  async advanceOperation(shop: string, operationId: string): Promise<void> {
    const found = await this.db.import.findFirst({
      where: {
        shop,
        OR: [
          { snapshotId: operationId },
          { pricesId: operationId },
          { stockId: operationId },
          { checkId: operationId },
        ],
      },
    });
    if (found) await this.advance(found.id);
  }

  /** Continues every import that does not wait for the merchant. */
  async resume(): Promise<void> {
    const open = await this.db.import.findMany({
      where: { status: { in: WORKING } },
      select: { id: true },
    });
    const results = await Promise.allSettled(open.map(({ id }) => this.advance(id)));
    const errors = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    if (errors.length) throw new AggregateError(errors, `${errors.length} imports could not continue`);
  }

  async removeOld(now = Date.now()): Promise<void> {
    await this.db.import.deleteMany({
      where: { activeShop: null, createdAt: { lt: new Date(now - KEEP_DAYS * 24 * 60 * 60 * 1000) } },
    });
  }

  /** The merchant confirmed the preview. A second click changes nothing. */
  async apply(shop: string, id: string): Promise<void> {
    await this.db.import.updateMany({
      where: { id, shop, status: "PREVIEW" },
      data: { status: "APPLYING", error: null },
    });
  }

  /** Stops writing. Changes that Shopify has already made stay in the store. */
  async stop(shop: string, id: string): Promise<void> {
    await this.db.import.updateMany({
      where: { id, shop, status: "APPLYING" },
      data: { status: "STOPPING" },
    });
  }

  async discard(shop: string, id: string): Promise<void> {
    const item = await this.db.import.findFirst({ where: { id, shop } });
    if (!item) return;
    const { count } = await this.db.import.updateMany({
      where: { id, status: { in: ["READING", "PREVIEW"] } },
      data: { status: "CANCELLED", activeShop: null },
    });
    if (count && item.status === "READING" && item.snapshotId) {
      await cancelOperation(await this.connect(shop), item.snapshotId);
    }
  }

  /** Keeps the reason of a failure for the page, because the step is repeated without the merchant. */
  private async step(id: string): Promise<void> {
    try {
      await this.nextStep(id);
      await this.db.import.updateMany({ where: { id, stepError: { not: null } }, data: { stepError: null } });
    } catch (error) {
      await this.db.import.updateMany({
        where: { id, status: { in: WORKING } },
        data: { stepError: error instanceof Error ? error.message : String(error) },
      });
      throw error;
    }
  }

  private async nextStep(id: string): Promise<void> {
    const item = await this.db.import.findUnique({ where: { id } });
    if (item?.status === "APPLYING" || item?.status === "STOPPING") return this.writeStore(item);
    if (item?.status !== "READING") return;
    try {
      await this.readStore(item);
    } catch (error) {
      if (error instanceof ExpiredError) return this.fail(id, `${error.message}. Upload the file again.`);
      if (!isRefused(error)) throw error;
      await this.fail(id, error.message);
    }
  }

  private async readStore(item: Import) {
    const api = await this.connect(item.shop);
    if (!item.snapshotId) {
      const snapshotId = await startSnapshot(api, item.locationId);
      const { count } = await this.db.import.updateMany({
        where: { id: item.id, status: "READING" },
        data: { snapshotId },
      });
      // The merchant discarded the import while the query was starting.
      if (!count) await cancelOperation(api, snapshotId);
      return;
    }

    const operation = await getOperation(api, item.snapshotId);
    if (isRunning(operation)) {
      await this.db.import.update({
        where: { id: item.id },
        data: { snapshotCount: Number(operation?.objectCount) },
      });
      return;
    }
    if (operation?.status !== "COMPLETED") {
      const reason = operation?.errorCode ?? operation?.status ?? "not found";
      return this.fail(item.id, `Shopify could not read the store (${reason}). Upload the file again.`);
    }

    const records = await this.records(item.id);
    // An operation without results has no file.
    const snapshot = operation.url
      ? readJsonl<SnapshotVariant>(await api.download(operation.url))
      : nothing();
    const rows = await compare(records.map(fromRecord), snapshot);

    await this.db.$transaction(
      async (tx) => {
        const { count } = await tx.import.updateMany({
          where: { id: item.id, status: "READING" },
          data: { status: "PREVIEW" },
        });
        if (!count) return;
        await tx.importRow.deleteMany({ where: { importId: item.id } });
        await insertRows(tx, item.id, rows.map(toComparedRecord));
      },
      { timeout: 60_000 },
    );
  }

  private async writeStore(item: Import) {
    const api = await this.connect(item.shop);
    const results = await Promise.allSettled(
      Object.values(WRITES).map((write) => this.writePart(api, item, write)),
    );
    const failed = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
    const setup = failed.find((error) => error instanceof SetupError);
    if (setup) {
      // Nothing was sent, so the merchant can correct the setting and apply again.
      const { count } = await this.db.import.updateMany({
        where: { id: item.id, status: "APPLYING", pricesId: null, stockId: null },
        data: { status: "PREVIEW", error: setup.message, pricesDone: false, stockDone: false },
      });
      if (!count) throw setup;
      return;
    }
    if (failed.length) throw failed[0];
    await this.finish(api, item.id);
  }

  /**
   * Shopify gives no results for a cancelled operation and not all results for a
   * failed one, although a part of the changes is made. So the app reads the
   * store again to find out which ones.
   */
  private async finish(api: ShopifyApi, id: string) {
    const item = await this.db.import.findUnique({ where: { id } });
    if (!item?.pricesDone || !item.stockDone) return;
    const unconfirmed = {
      importId: id,
      OR: [{ priceError: { in: UNCONFIRMED } }, { stockError: { in: UNCONFIRMED } }],
    };

    if (await this.db.importRow.count({ where: unconfirmed })) {
      if (!item.checkId) {
        try {
          const checkId = await startSnapshot(api, item.locationId);
          await this.db.import.update({ where: { id }, data: { checkId } });
          return;
        } catch (error) {
          // The changes stay unconfirmed, so that the import does not stay open for ever.
          if (!isRefused(error)) throw error;
        }
      } else {
        const operation = await getOperation(api, item.checkId);
        if (isRunning(operation)) return;
        // Without a file the changes stay unconfirmed, which is still true.
        if (operation?.status === "COMPLETED" && operation.url) {
          const file = await downloadIfKept(api, operation.url);
          if (file) await this.confirm(id, readJsonl<SnapshotVariant>(file));
        }
      }
    }

    const left = await this.db.importRow.count({ where: unconfirmed });
    const failed = await this.db.importRow.count({
      where: { importId: id, OR: [{ priceError: { not: null } }, { stockError: { not: null } }] },
    });
    const stopped = item.status === "STOPPING" && left > 0;
    await this.db.import.updateMany({
      where: { id, status: item.status },
      data: { status: stopped ? "STOPPED" : failed ? "PARTIAL" : "DONE", activeShop: null },
    });
  }

  /** Removes the error from the rows that already have the new value in the store. */
  private async confirm(importId: string, snapshot: AsyncIterable<SnapshotVariant>) {
    const rows = await compare((await this.records(importId)).map(fromRecord), snapshot);
    // A row with a problem was not compared, for example because its variant was deleted.
    const compared = rows.filter((row) => !row.problem);
    const prices = compared.filter((row) => !row.priceChange && !row.compareAtPriceChange);
    const stock = compared.filter((row) => !row.quantityChange && !row.stockProblem);
    const clear = async (made: ComparedRow[], error: Write["error"]) => {
      for (let start = 0; start < made.length; start += BATCH) {
        const lines = made.slice(start, start + BATCH).map((row) => row.line);
        await this.db.importRow.updateMany({
          where: { importId, line: { in: lines }, [error]: { in: UNCONFIRMED } },
          data: { [error]: null },
        });
      }
    };
    await clear(prices, "priceError");
    await clear(stock, "stockError");
  }

  /** Starts or stops one of the two operations, or reads its results when it has ended. */
  private async writePart(api: ShopifyApi, item: Import, write: Write) {
    if (item[write.done]) return;
    const operationId = item[write.id];
    const operation = operationId ? await getOperation(api, operationId) : null;
    const stopping = item.status === "STOPPING";
    if (operation && isRunning(operation)) {
      // Shopify resets the count of an operation that it cancels.
      if (stopping) {
        if (operation.status !== "CANCELING") await cancelOperation(api, operation.id);
        return;
      }
      await this.db.import.update({
        where: { id: item.id },
        data: { [write.count]: Number(operation.objectCount) },
      });
      return;
    }

    // The rows do not change after the preview, so the lines are the same every time.
    const lines = write.lines((await this.records(item.id)).map(fromComparedRecord), item);
    const rows = lines.map((line) => line.rows);
    if (!lines.length) return this.finishPart(item.id, write, new Map());

    if (!operationId) {
      if (stopping) {
        return this.finishPart(item.id, write, new Map(rows.flat().map((row) => [row, STOPPED])));
      }
      try {
        const started = await write.start(api, toJsonl(lines.map((line) => line.variables)));
        await this.db.import.update({
          where: { id: item.id },
          data: { [write.id]: started, [write.total]: lines.length },
        });
      } catch (error) {
        if (!(error instanceof StartError)) throw error;
        await this.finishPart(item.id, write, new Map(rows.flat().map((row) => [row, error.message])));
      }
      return;
    }

    const url = operation?.url ?? operation?.partialDataUrl;
    const file = url ? await downloadIfKept(api, url) : null;
    if (!stopping && operation?.status !== "COMPLETED") {
      const reason = operation?.errorCode ?? operation?.status ?? "not found";
      await this.db.import.update({
        where: { id: item.id },
        data: {
          error: `Shopify did not finish the update (${reason}). The problems show what was not changed.`,
        },
      });
    }
    const failed = await readResults(
      rows,
      file ? readJsonl<ResultLine>(file) : nothing(),
      stopping ? STOPPED : NOT_PROCESSED,
    );
    await this.finishPart(item.id, write, failed);
  }

  private async finishPart(importId: string, write: Write, failed: Map<number, string>) {
    const byMessage = new Map<string, number[]>();
    for (const [line, message] of failed) {
      const lines = byMessage.get(message);
      if (lines) lines.push(line);
      else byMessage.set(message, [line]);
    }
    await this.db.$transaction(
      async (tx) => {
        for (const [message, lines] of byMessage) {
          for (let start = 0; start < lines.length; start += BATCH) {
            await tx.importRow.updateMany({
              where: { importId, line: { in: lines.slice(start, start + BATCH) } },
              data: { [write.error]: message },
            });
          }
        }
        await tx.import.update({ where: { id: importId }, data: { [write.done]: true } });
      },
      { timeout: 60_000 },
    );
  }

  private records(importId: string) {
    return this.db.importRow.findMany({ where: { importId }, orderBy: { line: "asc" } });
  }

  private async fail(id: string, error: string) {
    await this.db.import.updateMany({
      where: { id, status: "READING" },
      data: { status: "FAILED", error, activeShop: null },
    });
  }

  async summary(importId: string): Promise<Summary> {
    const count = (where: Prisma.ImportRowWhereInput) =>
      this.db.importRow.count({ where: { importId, ...where } });
    const [total, prices, stock, same, problems, bigPriceChanges, pricesFailed, stockFailed] =
      await Promise.all([
        count({}),
        count({ OR: [{ priceChange: { not: null } }, { compareChange: { not: null } }] }),
        count({ quantityChange: { not: null } }),
        count({ result: "SAME" }),
        count(PROBLEMS),
        count({ bigPriceChange: true }),
        count({ priceError: { not: null } }),
        count({ stockError: { not: null } }),
      ]);
    return { total, prices, stock, same, problems, bigPriceChanges, pricesFailed, stockFailed };
  }
}

/** Shopify would refuse the same request again. */
const isRefused = (error: unknown): error is Error =>
  error instanceof SetupError || error instanceof StartError;

/** Without the file the changes are unconfirmed, and the import can still end. */
async function downloadIfKept(api: ShopifyApi, url: string) {
  try {
    return await api.download(url);
  } catch (error) {
    if (error instanceof ExpiredError) return null;
    throw error;
  }
}

type RowRecord = Omit<Prisma.ImportRowCreateManyInput, "importId">;

async function insertRows(tx: Prisma.TransactionClient, importId: string, rows: RowRecord[]) {
  for (let start = 0; start < rows.length; start += BATCH) {
    await tx.importRow.createMany({
      data: rows.slice(start, start + BATCH).map((row) => ({ ...row, importId })),
    });
  }
}

function toRecord({ line, cells, problem }: FileRow): RowRecord {
  return {
    line,
    sku: cells.sku,
    price: cells.price,
    compareAtPrice: cells.compare_at_price,
    quantity: cells.quantity,
    problem,
  };
}

function toComparedRecord(row: ComparedRow): RowRecord {
  const { priceChange, compareAtPriceChange, quantityChange } = row;
  const changed = priceChange || compareAtPriceChange || quantityChange;
  const result: RowResult = changed ? "CHANGE" : row.problem || row.stockProblem ? "PROBLEM" : "SAME";
  const json = (change?: object) => change && JSON.stringify(change);
  return {
    ...toRecord(row),
    result,
    stockProblem: row.stockProblem,
    variantId: row.variantId,
    productId: row.productId,
    inventoryItemId: row.inventoryItemId,
    priceChange: json(priceChange),
    bigPriceChange: row.bigPriceChange,
    compareChange: json(compareAtPriceChange),
    quantityChange: json(quantityChange),
    stockKey: quantityChange && randomUUID(),
  };
}

/** The cells were checked at the upload, so only their meaning is restored here. */
function fromRecord(record: ImportRow): FileRow {
  const { line, sku, price, compareAtPrice, quantity, problem } = record;
  return {
    line,
    cells: { sku, price, compare_at_price: compareAtPrice, quantity },
    ...(problem ? { sku, problem } : cellValues({ sku, price, compare_at_price: compareAtPrice, quantity })),
  };
}

type StoredRow = ComparedRow & { stockKey?: string };

function fromComparedRecord(record: ImportRow): StoredRow {
  const change = (text: string | null) => (text ? JSON.parse(text) : undefined);
  return {
    ...fromRecord(record),
    variantId: record.variantId ?? undefined,
    productId: record.productId ?? undefined,
    inventoryItemId: record.inventoryItemId ?? undefined,
    priceChange: change(record.priceChange),
    compareAtPriceChange: change(record.compareChange),
    quantityChange: change(record.quantityChange),
    stockKey: record.stockKey ?? undefined,
  };
}

async function* nothing(): AsyncGenerator<never> {}
