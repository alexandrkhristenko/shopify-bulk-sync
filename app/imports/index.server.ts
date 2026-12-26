import db from "../db.server";
import { connect } from "../shopify/api.server";
import { Imports } from "./imports";

export const imports = new Imports(db, connect);

/** Goes on after the response. A failed step is tried again by the next call. */
export function inBackground(work: Promise<void>) {
  work.catch((error) => console.error("Import step failed:", error));
}
