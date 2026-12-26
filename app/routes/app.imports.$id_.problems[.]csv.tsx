import type { LoaderFunctionArgs } from "react-router";
import { failedRowsCsv } from "../core/report";
import db from "../db.server";
import { PROBLEMS } from "../imports/imports";
import { authenticate } from "../shopify.server";

export const loader = async ({ request, params }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const rows = await db.importRow.findMany({
    where: { importId: params.id, import: { shop: session.shop }, ...PROBLEMS },
    orderBy: { line: "asc" },
  });
  const csv = failedRowsCsv(
    rows.map((row) => ({
      cells: {
        sku: row.sku,
        price: row.price,
        compare_at_price: row.compareAtPrice,
        quantity: row.quantity,
      },
      problem: row.problem,
      priceError: row.priceError,
      stockError: row.stockProblem ?? row.stockError,
    })),
  );
  // The mark tells Excel that the file is UTF-8. The upload ignores it.
  return new Response(`\uFEFF${csv}`, { headers: { "Content-Type": "text/csv; charset=utf-8" } });
};
