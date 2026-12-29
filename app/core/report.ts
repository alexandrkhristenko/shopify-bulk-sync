import { COLUMNS, withGuard, type Cells } from "./file";

export interface FailedRow {
  cells: Cells;
  /** The whole row was refused, for example because the SKU is unknown. */
  problem?: string | null;
  priceError?: string | null;
  stockError?: string | null;
}

/**
 * A file with the failed rows that can be corrected and uploaded again. Cells
 * that were already applied are left empty, so they are not sent twice.
 */
export function failedRowsCsv(rows: FailedRow[]): string {
  const lines = [[...COLUMNS, "reason"]];
  for (const { cells, problem, priceError, stockError } of rows) {
    if (!problem && !priceError && !stockError) continue;
    lines.push([
      cells.sku,
      problem || priceError ? cells.price : "",
      problem || priceError ? cells.compare_at_price : "",
      problem || stockError ? cells.quantity : "",
      [problem, priceError, stockError].filter(Boolean).join(". "),
    ]);
  }
  return lines.map((line) => `${line.map((cell) => quote(withGuard(cell))).join(",")}\r\n`).join("");
}

const quote = (cell: string) => (/[",\r\n]/.test(cell) ? `"${cell.replaceAll('"', '""')}"` : cell);
