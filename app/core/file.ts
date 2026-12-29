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

const PRICE = /^\d{1,12}(\.\d+)?$/;
const QUANTITY = /^\d{1,9}$/;
const REMOVE = "none";

/**
 * Reads the supplier's file. Bad rows are returned with a problem, so that one
 * of them does not stop the others.
 * @param decimals The number of decimals in the currency of the store
 */
export async function readFile(input: Readable, decimals = 2): Promise<FileRow[]> {
  const parser = parse({
    bom: true,
    info: true,
    // Without this list, the first line decides which line ends are counted.
    record_delimiter: ["\r\n", "\n", "\r"],
    relax_column_count: true,
    // An inch mark in a product name is not an error.
    relax_quotes: true,
    skip_empty_lines: true,
    trim: true,
  });
  input.on("error", (error) => parser.destroy(error));
  input.pipe(parser);

  let header: string[] | undefined;
  let extraLines = 0;
  const rows: FileRow[] = [];
  try {
    for await (const { record, info } of parser as AsyncIterable<{
      record: string[];
      info: { lines: number };
    }>) {
      // The parser gives the last line of a row, and counts a Windows line end inside quotes twice.
      const text = record.join("");
      const line = info.lines - extraLines - (text.match(/[\r\n]/g)?.length ?? 0);
      extraLines += text.match(/\r\n/g)?.length ?? 0;
      if (!header) {
        header = readHeader(record);
        continue;
      }
      if (rows.length === MAX_ROWS) {
        throw new FileError(
          `The file has more than ${MAX_ROWS.toLocaleString("en")} rows. Split it into smaller files.`,
        );
      }
      rows.push(readRow(header, record, line, decimals));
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

function readRow(header: string[], record: string[], line: number, decimals: number): FileRow {
  const complete = record.length === header.length;
  // In a row with a wrong number of cells, nobody knows which column a value belongs to. The values
  // are dropped, so that the report cannot turn a stock of 10 into a stock of 50.
  const cell = (name: Column) =>
    complete || name === "sku" ? withoutGuard(record[header.indexOf(name)] ?? "") : "";
  const cells: Cells = {
    sku: cell("sku"),
    price: cell("price"),
    compare_at_price: cell("compare_at_price"),
    quantity: cell("quantity"),
  };
  if (cells.sku.includes("\uFFFD")) {
    throw new FileError(`Line ${line} has characters that cannot be read. Save the file as "CSV UTF-8".`);
  }
  const row: FileRow = { line, cells, sku: cells.sku };
  const prices = [cells.price, cells.compare_at_price];

  if (!complete) {
    row.problem = `The row has ${record.length} cells, but the header has ${header.length}`;
  } else if (!cells.sku) {
    row.problem = "The SKU is missing";
  } else if (!cells.price && !cells.compare_at_price && !cells.quantity) {
    row.problem = "The row has no price and no quantity";
  } else if (cells.price && !PRICE.test(cells.price)) {
    row.problem = `"${cells.price}" is not a valid price`;
  } else if (
    cells.compare_at_price &&
    cells.compare_at_price.toLowerCase() !== REMOVE &&
    !PRICE.test(cells.compare_at_price)
  ) {
    row.problem = `"${cells.compare_at_price}" is not a valid compare-at price`;
  } else if (prices.some((price) => hasMoreDecimals(price, decimals))) {
    // Shopify would round the price, and the same file would show a change again and again.
    row.problem = `The currency of the store has ${decimals || "no"} decimals, but the price has more`;
  } else if (cells.quantity && !QUANTITY.test(cells.quantity)) {
    row.problem = `"${cells.quantity}" is not a valid quantity`;
  }
  if (row.problem) return row;

  return { ...row, ...cellValues(cells) };
}

function hasMoreDecimals(price: string, decimals: number) {
  const used = /\.(\d*[1-9])0*$/.exec(price)?.[1].length ?? 0;
  return used > decimals;
}

/** A spreadsheet runs a cell that starts with one of these characters as a formula. */
const FORMULA = /^[=+\-@]/;

/** An apostrophe tells the spreadsheet that the cell is text. */
export const withGuard = (cell: string) => (FORMULA.test(cell) ? `'${cell}` : cell);
/** Removes the apostrophe when the report is uploaded again. */
const withoutGuard = (cell: string) =>
  cell[0] === "'" && FORMULA.test(cell.slice(1)) ? cell.slice(1) : cell;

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
