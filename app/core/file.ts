import type { Readable } from "node:stream";
import { parse, CsvError } from "csv-parse";

export const COLUMNS = ["sku", "price", "compare_at_price", "quantity"] as const;
export type Column = (typeof COLUMNS)[number];
export type Cells = Record<Column, string>;

export const MAX_ROWS = 50_000;

/** One row of the file. An undefined value means "do not change". */
export interface FileRow {
  /** Line in the file, counted from 1. The header is line 1. */
  line: number;
  /** The text from the file, kept for the report of failed rows. */
  cells: Cells;
  sku: string;
  price?: string;
  /** null removes the compare-at price. */
  compareAtPrice?: string | null;
  quantity?: number;
  problem?: string;
}

/** The file as a whole cannot be used. */
export class FileError extends Error {}

const PRICE = /^\d{1,12}(\.\d{1,3})?$/;
const QUANTITY = /^\d{1,9}$/;
const REMOVE = "none";

/**
 * Reads the supplier's file. Bad rows are returned with a problem, so that one
 * of them does not stop the others.
 */
export async function readFile(input: Readable): Promise<FileRow[]> {
  const parser = parse({
    bom: true,
    info: true,
    relax_column_count: true,
    skip_empty_lines: true,
    trim: true,
  });
  input.on("error", (error) => parser.destroy(error));
  input.pipe(parser);

  let header: string[] | undefined;
  const rows: FileRow[] = [];
  try {
    for await (const { record, info } of parser as AsyncIterable<{
      record: string[];
      info: { lines: number };
    }>) {
      if (!header) {
        header = readHeader(record);
        continue;
      }
      if (rows.length === MAX_ROWS) {
        throw new FileError(
          `The file has more than ${MAX_ROWS.toLocaleString("en")} rows. Split it into smaller files.`,
        );
      }
      rows.push(readRow(header, record, info.lines));
    }
  } catch (error) {
    if (error instanceof CsvError) {
      throw new FileError(`The file is not a valid CSV file. ${error.message}`);
    }
    throw error;
  }

  if (!header) throw new FileError("The file is empty.");
  if (!rows.length) throw new FileError("The file has a header but no rows.");
  markDuplicates(rows);
  return rows;
}

function readHeader(record: string[]): string[] {
  const header = record.map((name) => name.toLowerCase());
  const known = header.filter((name) => (COLUMNS as readonly string[]).includes(name));
  if (!known.includes("sku")) {
    throw new FileError('The first line must have a column named "sku", and the separator must be a comma.');
  }
  if (known.length === 1) {
    throw new FileError('Add at least one of the columns "price", "compare_at_price" and "quantity".');
  }
  if (new Set(known).size < known.length) {
    throw new FileError("The first line has the same column twice.");
  }
  return header;
}

function readRow(header: string[], record: string[], line: number): FileRow {
  const cell = (name: Column) => record[header.indexOf(name)] ?? "";
  const cells: Cells = {
    sku: cell("sku"),
    price: cell("price"),
    compare_at_price: cell("compare_at_price"),
    quantity: cell("quantity"),
  };
  const row: FileRow = { line, cells, sku: cells.sku };

  if (record.length !== header.length) {
    row.problem = `The row has ${record.length} cells, but the header has ${header.length}`;
  } else if (!cells.sku) {
    row.problem = "The SKU is missing";
  } else if (cells.price && !PRICE.test(cells.price)) {
    row.problem = `"${cells.price}" is not a valid price`;
  } else if (
    cells.compare_at_price &&
    cells.compare_at_price.toLowerCase() !== REMOVE &&
    !PRICE.test(cells.compare_at_price)
  ) {
    row.problem = `"${cells.compare_at_price}" is not a valid compare-at price`;
  } else if (cells.quantity && !QUANTITY.test(cells.quantity)) {
    row.problem = `"${cells.quantity}" is not a valid quantity`;
  }
  if (row.problem) return row;

  return { ...row, ...cellValues(cells) };
}

/** The meaning of cells that were already checked. */
export function cellValues({ sku, price, compare_at_price: compareAt, quantity }: Cells) {
  return {
    sku,
    ...(price && { price }),
    ...(compareAt && { compareAtPrice: compareAt.toLowerCase() === REMOVE ? null : compareAt }),
    ...(quantity && { quantity: Number(quantity) }),
  };
}

/** Nobody can tell which of the rows is right, so none of them is used. */
function markDuplicates(rows: FileRow[]) {
  const lines = new Map<string, number[]>();
  for (const { sku, line } of rows) {
    if (!sku) continue;
    const same = lines.get(sku);
    if (same) same.push(line);
    else lines.set(sku, [line]);
  }
  for (const row of rows) {
    const same = lines.get(row.sku);
    if (!row.problem && same && same.length > 1) {
      // Four lines are enough for the message, also when the file repeats one SKU thousands of times.
      const others = same.slice(0, 4).filter((line) => line !== row.line);
      const shown = others.slice(0, 3).join(", ") + (same.length > 4 ? " and more" : "");
      row.problem = `The SKU is also on line ${shown}`;
    }
  }
}
