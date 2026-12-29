# Bulk Sync

[![CI](https://github.com/alexandrkhristenko/shopify-bulk-sync/actions/workflows/ci.yml/badge.svg)](https://github.com/alexandrkhristenko/shopify-bulk-sync/actions/workflows/ci.yml)

A Shopify app that updates prices and stock from a supplier's CSV file with up to 50,000 rows. The merchant sees every change before it is made. A bad row does not stop the others, and uploading the same file again is safe.

```csv
sku,price,compare_at_price,quantity
SKI-WAX-01,24.95,29.95,120
SKI-WAX-02,19.95,,40
```

An empty cell changes nothing, and `none` removes a compare-at price.

![Preview of 5,000 rows with the old and new prices and stock. Two prices are marked as a big change.](docs/images/preview.png)

## How it works

```mermaid
flowchart LR
  file[CSV file] --> check[Check every row]
  check --> snapshot[Read the store<br>bulk query]
  snapshot --> preview[Preview]
  preview -->|merchant applies| prices[Prices<br>bulk mutation]
  preview -->|merchant applies| stock[Stock<br>bulk mutation]
  prices --> report[Report]
  stock --> report
  report -->|CSV with the reasons| file
```

1. **Upload.** The app checks every row and reports problems with the line number.
2. **Preview.** A bulk query reads the store, and the app shows what will change. A price that goes up or down more than 2 times gets a warning.
3. **Apply.** Two bulk mutations write only the values that differ. The page shows the progress, and the merchant can stop them.
4. **Report.** The merchant downloads the failed rows as a CSV file with the reasons, corrects them and uploads them again.

![Import in progress: all prices are written, and 841 of 4,997 stock values. Three rows have a problem with the reason next to them.](docs/images/progress.png)

| Part | What it does |
| --- | --- |
| [`app/core`](app/core) | Reads the file, compares it with the store, builds the mutations and reads the results. No network and no database |
| [`app/shopify`](app/shopify) | Starts, checks and cancels bulk operations |
| [`app/imports`](app/imports) | Moves an import through its steps and keeps its state in the database |
| [`app/routes`](app/routes) | Pages in the admin and webhooks |

Built with TypeScript, React Router, Prisma with SQLite, and Polaris web components.

## Decisions

- **A sale is never overwritten.** Every stock change includes the quantity from the preview. If an order changed the stock in the meantime, Shopify refuses this row, and the report says so.
- **A repeated request cannot change the stock twice.** Each stock change has an idempotency key, which is stored before the request is sent.
- **An import survives a restart and a lost webhook.** Its state is in the database. Webhooks, the open page and a timer all call the same step, and calling it again is harmless.
- **The report after a stop is based on the store.** Shopify gives no results for a cancelled operation, although a part of its changes is made. The app reads the store again to find out which ones.
- **Memory does not grow with the store.** Snapshots and results are read as streams. A test runs the largest file against a store with 500,000 variants with a 256 MB limit on the JavaScript heap.

The [spec](docs/SPEC.md) has the full rules and the facts that were confirmed on a demo store.

## Speed

Measured on a demo store: 5,000 prices and 5,000 stock values were written in 3 minutes 18 seconds, from the click on **Apply changes** to the report. The prices took 17 seconds. Stock takes longer, about 26 variants per second, because each variant is its own request. This lets Shopify refuse one variant that was just sold and update the others.

## Run it

You need:

- Node.js 24.5 or later, or 22.20 or later in version 22
- a Shopify development store

```sh
git clone https://github.com/alexandrkhristenko/shopify-bulk-sync.git
cd shopify-bulk-sync
npm install
```

Create an app in the [Dev Dashboard](https://dev.shopify.com/dashboard):

1. Put its client ID in `client_id` in `shopify.app.toml`. Do not use `shopify app config link`: it can remove settings that this app needs from the file.
2. In the Dev Dashboard, open the settings of the app, go to **Access requests**, and enable bulk queries and bulk mutations. Shopify turns them off after 60 days without use.

Start the app. The first start creates the database:

```sh
npm run dev
```

Then, in the admin of your store:

1. Give a product variant a SKU, and turn on stock tracking for it.
2. Open **Bulk Sync**, choose the location that stocks this variant, add a CSV file with this SKU and click **Check the file**.
3. Look at the changes and click **Apply changes**.

## Test

```sh
npm test
npm run typecheck
npm run lint
```

The tests need no Shopify account. They use a real SQLite database and a fake Shopify API, and cover restarts, lost and repeated webhooks, failed operations and stops. CI also builds the app and checks every GraphQL operation against the Shopify schema.

## Limitations

- Stock for 50,000 variants takes about half an hour at the measured speed. The page can be closed in the meantime.
- After **Stop**, Shopify can go on writing for about half a minute.
- The app updates variants that exist. It does not create or delete products.
- One file updates the stock of one location.
- A store has one open import at a time.
- The repository has no hosting setup. SQLite and the timer expect one server process, and `SHOPIFY_APP_URL` must be set for the build too.

## License

[MIT](LICENSE). The project setup is based on the [Shopify app template for React Router](https://github.com/Shopify/shopify-app-template-react-router), copyright Shopify Inc., also under the MIT license.
