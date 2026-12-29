import db from "../db.server";
import { connect } from "../shopify/api.server";
import { Imports } from "./imports";

declare global {
  // eslint-disable-next-line no-var
  var importsTimer: NodeJS.Timeout | undefined;
}

export const imports = new Imports(db, connect);

/** Goes on after the response. A failed step is tried again by the next call. */
export function inBackground(work: Promise<void>) {
  work.catch((error) => console.error("Import step failed:", error));
}

const RESUME_INTERVAL = 30_000;

/**
 * Continues open imports after a restart or a lost webhook, also when no page is
 * open. A reload of this file during development replaces the timer.
 */
export function keepGoing() {
  clearInterval(global.importsTimer);
  inBackground(imports.resume());
  global.importsTimer = setInterval(() => {
    inBackground(imports.resume());
    inBackground(imports.removeOld());
  }, RESUME_INTERVAL);
  global.importsTimer.unref();
}
