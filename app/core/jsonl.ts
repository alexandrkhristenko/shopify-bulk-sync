import type { Readable } from "node:stream";
import { createInterface } from "node:readline";

/** Reads a JSONL stream line by line, so a file of any size fits in memory. */
export async function* readJsonl<T>(input: Readable): AsyncGenerator<T> {
  // readline does not pass on errors of its input, for example a lost connection.
  let failure: Error | undefined;
  const lines = createInterface({ input, crlfDelay: Infinity });
  input.once("error", (error) => {
    failure = error;
    lines.close();
  });
  for await (const line of lines) {
    if (line) yield JSON.parse(line) as T;
  }
  if (failure) throw failure;
}

export const toJsonl = (values: unknown[]) =>
  values.map((value) => `${JSON.stringify(value)}\n`).join("");
