import { useEffect } from "react";
import {
  useFetcher,
  useLoaderData,
  useRevalidator,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import { useAppBridge } from "@shopify/app-bridge-react";
import type { Import, Prisma } from "@prisma/client";
import type { Change } from "../core/compare";
import db from "../db.server";
import { imports, inBackground } from "../imports/index.server";
import { PROBLEMS, WORKING } from "../imports/imports";
import { StatusBadge } from "../imports/StatusBadge";
import { on } from "../polaris";
import { authenticate } from "../shopify.server";

const PAGE_SIZE = 50;
const OLD_PREVIEW = 60 * 60 * 1000;

const VIEWS = { changes: "Changes", prices: "Big price changes", problems: "Problems", same: "No change" };
type View = keyof typeof VIEWS;

/** Used only by the loader, so the browser does not get the server code behind it. */
const FILTERS: Record<View, Prisma.ImportRowWhereInput> = {
  changes: { result: "CHANGE" },
  prices: { bigPriceChange: true },
  problems: PROBLEMS,
  same: { result: "SAME" },
};

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const item = await db.import.findFirst({ where: { id: params.id, shop: session.shop } });
  if (!item) throw new Response("Not found", { status: 404 });

  const { searchParams } = new URL(request.url);
  const requested = searchParams.get("view") ?? "";
  const view: View = Object.hasOwn(VIEWS, requested) ? (requested as View) : "changes";
  const page = Math.max(1, Math.trunc(Number(searchParams.get("page"))) || 1);
  // The webhook does the same. This covers a webhook that never arrives.
  if (WORKING.includes(item.status)) inBackground(imports.advance(item.id));

  const where = { importId: item.id, ...FILTERS[view] };
  const [summary, rows] = await Promise.all([
    imports.summary(item.id),
    db.importRow.findMany({
      where,
      orderBy: { line: "asc" },
      skip: (page - 1) * PAGE_SIZE,
      take: PAGE_SIZE + 1,
    }),
  ]);
  return {
    id: item.id,
    fileName: item.fileName,
    locationName: item.locationName,
    status: item.status,
    error: item.error,
    stepError: item.stepError,
    // Shopify can refuse an old quantity, but not a price that was changed after the preview.
    oldPreview: item.status === "PREVIEW" && Date.now() - item.createdAt.getTime() > OLD_PREVIEW,
    working: WORKING.includes(item.status),
    progress: progress(item),
    summary,
    view,
    page,
    hasNext: rows.length > PAGE_SIZE,
    rows: rows.slice(0, PAGE_SIZE).map((row) => ({
      line: row.line,
      sku: row.sku,
      price: parseChange(row.priceChange),
      bigPriceChange: row.bigPriceChange,
      compareAtPrice: parseChange(row.compareChange),
      quantity: parseChange(row.quantityChange),
      problem: [row.problem, row.stockProblem, row.priceError, row.stockError].filter(Boolean).join(". "),
    })),
  };
};

/** Shopify counts products for prices, because one line of that operation updates one product. */
function progress(item: Import): string | null {
  const count = (value: number) => value.toLocaleString("en");
  if (item.status === "READING") {
    return item.snapshotCount ? `${count(item.snapshotCount)} variants read` : null;
  }
  if (item.pricesDone && item.stockDone) return "Checking which changes were made";
  if (item.status === "STOPPING") return "Waiting for Shopify, this can take a minute";
  const parts = [
    {
      name: "Prices",
      unit: "products",
      done: item.pricesDone,
      count: item.pricesCount,
      total: item.pricesTotal,
    },
    { name: "Stock", unit: "variants", done: item.stockDone, count: item.stockCount, total: item.stockTotal },
  ];
  return parts
    .filter(({ total }) => total)
    .map((part) => {
      const processed = part.done ? part.total : part.count;
      return `${part.name}: ${count(processed)} of ${count(part.total)} ${part.unit}`;
    })
    .join(" · ");
}

type AnyChange = Change<string | number | null>;
const parseChange = (text: string | null) => (text ? (JSON.parse(text) as AnyChange) : null);

export const action = async ({ request, params }: ActionFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const id = params.id!;
  const intent = (await request.formData()).get("intent");
  if (intent === "apply") await imports.apply(session.shop, id);
  if (intent === "stop") await imports.stop(session.shop, id);
  if (intent === "discard") await imports.discard(session.shop, id);
  return null;
};

export default function ImportPage() {
  const {
    id,
    fileName,
    locationName,
    status,
    working,
    progress,
    summary,
    view,
    page,
    hasNext,
    rows,
    ...item
  } = useLoaderData<typeof loader>();
  const { revalidate } = useRevalidator();
  const fetcher = useFetcher();
  const shopify = useAppBridge();
  const done = ["DONE", "PARTIAL", "STOPPED"].includes(status);
  // During a stop nobody knows yet which changes were made, so the page shows no numbers.
  const compared =
    status !== "STOPPING" && (summary.prices + summary.stock + summary.same > 0 || status === "PREVIEW");
  const changes = summary.prices + summary.stock;
  const send = (intent: "apply" | "stop" | "discard") => fetcher.submit({ intent }, { method: "POST" });
  const sending = fetcher.state === "idle" ? undefined : fetcher.formData?.get("intent");
  const link = (nextView: string, nextPage = 1) => `/app/imports/${id}?view=${nextView}&page=${nextPage}`;

  useEffect(() => {
    if (!working) return;
    const timer = setInterval(revalidate, 2000);
    return () => clearInterval(timer);
  }, [working, revalidate]);

  return (
    <s-page heading={fileName}>
      <s-link slot="breadcrumb-actions" href="/app">
        Bulk Sync
      </s-link>
      {status === "PREVIEW" && (
        <s-button
          slot="primary-action"
          variant="primary"
          onClick={() => send("apply")}
          disabled={on(!changes || sending === "discard")}
          loading={on(sending === "apply")}
        >
          Apply changes
        </s-button>
      )}
      {(status === "READING" || status === "PREVIEW") && (
        <s-button
          slot="secondary-actions"
          onClick={() => send("discard")}
          disabled={on(sending === "apply")}
          loading={on(sending === "discard")}
        >
          Discard
        </s-button>
      )}
      {status === "APPLYING" && (
        <s-button slot="secondary-actions" onClick={() => send("stop")} loading={on(sending === "stop")}>
          Stop
        </s-button>
      )}
      {status === "STOPPED" && (
        <s-banner tone="warning" heading="The import was stopped">
          Changes that Shopify has already made stay in the store. Upload the same file again to make the
          others.
        </s-banner>
      )}
      {status === "PREVIEW" && summary.bigPriceChanges > 0 && (
        <s-banner tone="warning" heading="Check the big price changes">
          Prices that go up or down more than 2 times: {summary.bigPriceChanges.toLocaleString("en")}.{" "}
          <s-link href={link("prices")}>Show them</s-link>
        </s-banner>
      )}
      {item.oldPreview && (
        <s-banner tone="warning" heading="This preview is more than an hour old">
          A price that someone changed in the meantime would be overwritten. To see the current prices,
          discard this import and upload the file again.
        </s-banner>
      )}
      {item.error && <s-banner tone="critical">{item.error}</s-banner>}
      {working && item.stepError && (
        <s-banner tone="warning" heading="The last step failed, and the app tries again">
          {item.stepError}
        </s-banner>
      )}
      <s-section>
        <s-stack gap="base">
          <s-stack direction="inline" gap="base" alignItems="center">
            <s-stack accessibilityRole="status">
              <StatusBadge status={status} />
            </s-stack>
            <s-text color="subdued">Stock at {locationName}</s-text>
            {working && <s-spinner accessibilityLabel="Working" />}
            {working && progress && <s-text>{progress}</s-text>}
          </s-stack>
          {compared && (
            <s-grid gridTemplateColumns="repeat(auto-fit, minmax(120px, 1fr))" gap="base">
              <Count
                label={done ? "Prices updated" : "Price changes"}
                value={summary.prices - summary.pricesFailed}
              />
              <Count
                label={done ? "Stock updated" : "Stock changes"}
                value={summary.stock - summary.stockFailed}
              />
              <Count label="No change" value={summary.same} />
              <Count label="Problems" value={summary.problems} />
            </s-grid>
          )}
          <s-text color="subdued">{summary.total.toLocaleString("en")} rows in the file</s-text>
        </s-stack>
      </s-section>
      {compared && (
        <s-section padding="none">
          <s-box padding="base">
            <s-stack direction="inline" gap="small-200">
              {Object.entries(VIEWS)
                .filter(([key]) => key !== "prices" || summary.bigPriceChanges > 0)
                .map(([key, label]) => (
                  <s-button
                    key={key}
                    href={link(key)}
                    variant={key === view ? "secondary" : "tertiary"}
                    accessibilityLabel={key === view ? `${label}, current view` : label}
                  >
                    {label}
                  </s-button>
                ))}
              {summary.problems > 0 && !working && (
                <s-button
                  icon="download"
                  variant="tertiary"
                  onClick={() =>
                    download(id).catch(() => shopify.toast.show("The download failed", { isError: true }))
                  }
                >
                  Download problems as CSV
                </s-button>
              )}
            </s-stack>
          </s-box>
          {rows.length ? (
            <s-table>
              <s-table-header-row>
                <s-table-header listSlot="primary">SKU</s-table-header>
                <s-table-header format="numeric">Line</s-table-header>
                <s-table-header>Price</s-table-header>
                <s-table-header>Compare-at price</s-table-header>
                <s-table-header>Stock</s-table-header>
                <s-table-header>Problem</s-table-header>
              </s-table-header-row>
              <s-table-body>
                {rows.map((row) => (
                  <s-table-row key={row.line}>
                    <s-table-cell>{row.sku || "—"}</s-table-cell>
                    <s-table-cell>{row.line}</s-table-cell>
                    <s-table-cell>
                      <ChangeText change={row.price} />
                      {row.bigPriceChange && (
                        <>
                          {" "}
                          <s-badge tone="warning">Big change</s-badge>
                        </>
                      )}
                    </s-table-cell>
                    <s-table-cell>
                      <ChangeText change={row.compareAtPrice} />
                    </s-table-cell>
                    <s-table-cell>
                      <ChangeText change={row.quantity} />
                    </s-table-cell>
                    <s-table-cell>{row.problem}</s-table-cell>
                  </s-table-row>
                ))}
              </s-table-body>
            </s-table>
          ) : (
            <s-box padding="base">
              <s-text color="subdued">No rows here.</s-text>
            </s-box>
          )}
          {(page > 1 || hasNext) && (
            <s-box padding="base">
              <s-stack direction="inline" gap="base">
                <s-button href={link(view, page - 1)} disabled={on(page === 1)}>
                  Previous
                </s-button>
                <s-button href={link(view, page + 1)} disabled={on(!hasNext)}>
                  Next
                </s-button>
              </s-stack>
            </s-box>
          )}
        </s-section>
      )}
    </s-page>
  );
}

/** App Bridge signs requests of `fetch`, but not of a plain link. */
async function download(id: string) {
  const response = await fetch(`/app/imports/${id}/problems.csv`);
  if (!response.ok) throw new Error(`Status ${response.status}`);
  const url = URL.createObjectURL(await response.blob());
  Object.assign(document.createElement("a"), { href: url, download: "problems.csv" }).click();
  URL.revokeObjectURL(url);
}

function Count({ label, value }: { label: string; value: number }) {
  return (
    <s-stack>
      <s-text color="subdued">{label}</s-text>
      <s-text type="strong">{value.toLocaleString("en")}</s-text>
    </s-stack>
  );
}

function ChangeText({ change }: { change: AnyChange | null }) {
  if (!change) return null;
  return (
    <>
      <s-text color="subdued">{change.from ?? "none"} → </s-text>
      <s-text type="strong">{change.to ?? "none"}</s-text>
    </>
  );
}
