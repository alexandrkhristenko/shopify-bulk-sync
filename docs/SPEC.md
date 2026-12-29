# Bulk Sync: spec

Status: approved on 2026-12-27.

## Goal

A supplier sends a price and stock list as a CSV file with tens of thousands of rows. The merchant uploads it, sees what will change, and applies it. A row that fails does not stop the others, and running the same file again is safe.

## File

```csv
sku,price,compare_at_price,quantity
SKI-WAX-01,24.95,29.95,120
SKI-WAX-02,19.95,,40
```

- `sku` is required, together with at least one of the other columns. The order of columns is free, and unknown columns are ignored.
- An empty cell means "do not change". To remove a compare-at price, the cell says `none`.
- Prices use a dot and the currency of the store. Quantities are whole numbers from 0.
- Stock is set as the `available` quantity at one location, which the merchant picks before the upload.
- The app only updates variants that exist. It never creates or deletes products.

## Flow

1. **Upload.** The app checks every row. A bad row gets a message with its line number.
2. **Snapshot.** A bulk query reads the SKU, prices and stock of all variants in the store.
3. **Preview.** The app compares the file with the snapshot and shows the number of rows in each group: price changes, stock changes, no change, problems. A price that goes up or down more than 2 times gets a warning, because it can be a typing error. The merchant can still apply it. Nothing is written yet.
4. **Apply.** The merchant confirms. The app sends only the changed rows, in one bulk mutation for prices and one for stock. The page shows the progress of both, and the merchant can stop them.
5. **Report.** The app reads the result files and shows what was updated and what failed. The merchant can download the failed rows as a CSV file with a reason column, correct them and upload them again.

## Problems found before writing

| Problem | Result |
| --- | --- |
| Missing SKU, invalid number, wrong number of cells | The row is skipped |
| The SKU is in the file twice | All rows with this SKU are skipped, because the app cannot know which one is right |
| The SKU is not in the store | The row is skipped |
| The SKU belongs to several variants | The row is skipped |
| Stock is not tracked, or the item is not stocked at the location | The stock part is skipped, the price is still updated |

## Safe repeats

- **Stock changed in the meantime.** Every stock row sends the quantity from the snapshot as `changeFromQuantity`. If an order changed the stock after the preview, Shopify refuses the row, and the report says so. The app never overwrites a sale.
- **Same request twice.** Every stock row has its own idempotency key, stored before the request is sent. A repeated request cannot change the stock twice.
- **Same file twice.** The second preview shows no changes, so there is nothing to send.
- **Restart.** The state of an import is in the database. After a restart the app asks Shopify about the operations it started and continues, also when no page is open.
- **Lost or repeated webhook.** `bulk_operations/finish` moves the import forward. The open import page and a timer on the server (every 30 seconds) also ask for the status, so a lost webhook only delays the result. A repeated one changes nothing.
- **Stop.** Stopping cancels both operations. Changes that are already made stay in the store. The app then reads the store again, so the report shows which changes were made.
- **One at a time.** A store has one active import. A second one is refused until the first ends or is cancelled.

## Parts

Bulk operations do not work through Direct API access, so this app needs a server, unlike the other two showcase apps.

- **Server:** TypeScript and React Router, from the official Shopify template.
- **Database:** SQLite through Prisma. It holds sessions, imports and rows.
- **Pages:** the list of imports with the upload form, and the page of one import with preview, progress and report.
- **Core:** plain functions without network or database: read the CSV, compare it with the snapshot, build the JSONL files, read the results. Most tests are here.

The snapshot and the result files are read as streams, so the memory use does not grow with the size of the store. The uploaded file has a fixed limit, so its rows are kept in memory while they are compared.

## Shopify API

- Version `2026-07` or later.
- Scopes: `write_products`, `write_inventory`, `read_locations`. The write scopes include reading.
- `bulkOperationRunQuery` for the snapshot, `stagedUploadsCreate` and `bulkOperationRunMutation` for the changes, `bulkOperationCancel` for cancelling.
- Prices: `productVariantsBulkUpdate`, one line per product, with `allowPartialUpdates`, so one bad variant does not block the others.
- Stock: `inventorySetQuantities` with `@idempotent`, one line per variant.
- Bulk queries and bulk mutations must be enabled once for the app in the Dev Dashboard. If they are not, the app says so and explains where to do it.

## Limits

- One file has at most 50,000 rows and 10 MB.
- Shopify accepts JSONL files up to 100 MB, and result files can be downloaded for 7 days. The app saves the results in its database as soon as they are ready.

## Tests

- Unit tests of the core: CSV with quotes, a byte order mark and Windows line ends, every problem from the table, comparing, reading of results.
- Tests of the import steps with a fake Shopify API: repeated webhook, lost webhook, restart, failed operation, cancel.
- A test with 50,000 rows and a store with 500,000 variants, with a limit of 256 MB on the JavaScript heap.
- A check on the demo store with generated test products: preview, apply, a sale between preview and apply, the same file again.

## Not included

- Creating and deleting products, images, translations.
- Several locations in one file.
- Import on a schedule, from a URL or FTP.
- Hosting. The app runs locally with `shopify app dev`, and the README shows it with screenshots or a video.

## Confirmed on the demo store

- With `allowPartialUpdates`, the result line of a product names the bad variant by its position, such as `["variants", "4", "id"]`. The other variants are updated.
- A stock row refused with `CHANGE_FROM_QUANTITY_STALE` leaves the stock as it was. The next import reads the new quantity and sends the row again with a new key.
- `bulk_operations/finish` moves an import forward while its page is closed.
- Shopify gives no results for a cancelled operation: `url` and `partialDataUrl` are empty, and `objectCount` goes back to 0. Changes made before the cancel stay in the store.
- For a bulk mutation, `objectCount` is the number of processed lines.
- An import goes on after the server stops in the middle of writing, without an open page.
- Shopify accepts a price of 999,999,999,999, so a price that is far too high is visible only in the preview.

## To confirm while building

- How long 10,000 real changes take on the demo store. The README will give the measured number.

## Order of work

1. App from the template, core with tests.
2. Snapshot and preview, without writing to the store.
3. Apply and report.
4. Restart, webhooks, cancel.
5. Large file check, CI, README, screenshots.
