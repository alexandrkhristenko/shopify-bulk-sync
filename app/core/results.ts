interface UserError {
  field?: string[] | null;
  message: string;
  code?: string | null;
}

/** One line of the result file of a bulk mutation. */
export interface ResultLine {
  __lineNumber?: number;
  data?: Record<string, { userErrors?: UserError[] } | null> | null;
  errors?: { message: string }[];
}

const MESSAGES: Record<string, string> = {
  CHANGE_FROM_QUANTITY_STALE: "The stock has changed since the preview, so it was not overwritten",
};

export const NOT_PROCESSED = "Shopify did not confirm this change";
export const STOPPED = "The import was stopped before Shopify confirmed this change";

/**
 * Matches the results with the rows of the file.
 * @param lines For each line of the sent file, the rows that it updated
 * @param unconfirmed The reason for rows without a result
 * @returns The reason for each row that failed. All other rows succeeded.
 */
export async function readResults(
  lines: number[][],
  results: AsyncIterable<ResultLine>,
  unconfirmed = NOT_PROCESSED,
): Promise<Map<number, string>> {
  const failed = new Map<number, string>();
  const seen = new Set<number>();
  for await (const result of results) {
    const index = result.__lineNumber;
    if (index === undefined || !lines[index]) {
      // Without a number the result cannot be matched, so its rows stay unconfirmed.
      continue;
    }
    seen.add(index);
    readLine(lines[index], result, failed);
  }
  lines.forEach((rows, index) => {
    if (!seen.has(index)) rows.forEach((row) => failed.set(row, unconfirmed));
  });
  return failed;
}

function readLine(rows: number[], result: ResultLine, failed: Map<number, string>) {
  const fail = (row: number, text: string) => {
    // Messages are joined into one sentence list, and only some of them end with a dot.
    const message = text.replace(/\.$/, "");
    const before = failed.get(row);
    if (!before?.includes(message)) failed.set(row, before ? `${before}. ${message}` : message);
  };

  const payload = result.data && Object.values(result.data)[0];
  if (result.errors?.length || !payload) {
    const message = result.errors?.map((error) => error.message).join(". ") || NOT_PROCESSED;
    rows.forEach((row) => fail(row, message));
    return;
  }
  for (const { field, message, code } of payload.userErrors ?? []) {
    const text = (code && MESSAGES[code]) || message;
    // For example ["variants", "3", "price"]: only the fourth variant failed.
    const position = field?.[0] === "variants" ? Number(field[1]) : NaN;
    const row = rows[position];
    if (row === undefined) rows.forEach((each) => fail(each, text));
    else fail(row, text);
  }
}
