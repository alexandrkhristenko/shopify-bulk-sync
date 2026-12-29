import { useRef } from "react";
import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import {
  data,
  redirect,
  useFetcher,
  useLoaderData,
  type ActionFunctionArgs,
  type LoaderFunctionArgs,
} from "react-router";
import { FileError, readFile } from "../core/file";
import db from "../db.server";
import { imports, inBackground } from "../imports/index.server";
import { ActiveImportError } from "../imports/imports";
import { StatusBadge } from "../imports/StatusBadge";
import { on } from "../polaris";
import { connect } from "../shopify/api.server";
import { getShop } from "../shopify/locations";
import { authenticate } from "../shopify.server";

const MAX_BYTES = 10 * 1024 * 1024;

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const { session } = await authenticate.admin(request);
  const [{ locations }, recent] = await Promise.all([
    connect(session.shop).then(getShop),
    db.import.findMany({
      where: { shop: session.shop },
      orderBy: { createdAt: "desc" },
      take: 20,
      select: { id: true, fileName: true, locationName: true, status: true, createdAt: true },
    }),
  ]);
  return { locations, recent };
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const { session, redirect: redirectInAdmin } = await authenticate.admin(request);
  const refuse = (error: string) => data({ error }, { status: 422 });
  // Leaves room for the other fields of the form.
  if (Number(request.headers.get("content-length")) > MAX_BYTES + 10_000) {
    return refuse("The file is larger than 10 MB. Split it into smaller files.");
  }
  const form = await request.formData();
  const file = form.get("file");
  if (!(file instanceof File) || !file.size) return refuse("Choose a CSV file.");
  if (file.size > MAX_BYTES) return refuse("The file is larger than 10 MB. Split it into smaller files.");

  const { locations, decimals } = await getShop(await connect(session.shop));
  const location = locations.find(({ id }) => id === form.get("location"));
  if (!location) return refuse("Choose a location.");

  try {
    const rows = await readFile(Readable.fromWeb(file.stream() as ReadableStream), decimals);
    const id = await imports.create(session.shop, file.name, location, rows);
    inBackground(imports.advance(id));
    return (redirectInAdmin ?? redirect)(`/app/imports/${id}`);
  } catch (error) {
    if (error instanceof FileError || error instanceof ActiveImportError) return refuse(error.message);
    throw error;
  }
};

export default function Index() {
  const { locations, recent } = useLoaderData<typeof loader>();
  const fetcher = useFetcher<typeof action>();
  const fileField = useRef<HTMLElementTagNameMap["s-drop-zone"]>(null);
  const locationField = useRef<HTMLElementTagNameMap["s-select"]>(null);
  const error = fetcher.data && "error" in fetcher.data ? fetcher.data.error : undefined;

  const upload = () => {
    const form = new FormData();
    const file = fileField.current?.files[0];
    if (file) form.set("file", file);
    form.set("location", locationField.current?.value ?? "");
    fetcher.submit(form, { method: "POST", encType: "multipart/form-data" });
  };

  return (
    <s-page heading="Bulk Sync">
      <s-section heading="Update prices and stock">
        <s-stack gap="base">
          <s-paragraph>
            Upload a CSV file with the column <s-text type="strong">sku</s-text> and at least one of{" "}
            <s-text type="strong">price</s-text>, <s-text type="strong">compare_at_price</s-text> and{" "}
            <s-text type="strong">quantity</s-text>. An empty cell changes nothing. You see all changes before
            they are applied.
          </s-paragraph>
          {error && <s-banner tone="critical">{error}</s-banner>}
          <s-select ref={locationField} label="Location for the stock" value={locations[0]?.id}>
            {locations.map(({ id, name }) => (
              <s-option key={id} value={id}>
                {name}
              </s-option>
            ))}
          </s-select>
          <s-drop-zone ref={fileField} label="CSV file, up to 50,000 rows" accept=".csv,text/csv" />
          <s-button variant="primary" onClick={upload} loading={on(fetcher.state !== "idle")}>
            Check the file
          </s-button>
        </s-stack>
      </s-section>
      {recent.length > 0 && (
        <s-section heading="Imports" padding="none">
          <s-table>
            <s-table-header-row>
              <s-table-header listSlot="primary">File</s-table-header>
              <s-table-header>Location</s-table-header>
              <s-table-header>Uploaded</s-table-header>
              <s-table-header listSlot="secondary">Status</s-table-header>
            </s-table-header-row>
            <s-table-body>
              {recent.map((item) => (
                <s-table-row key={item.id}>
                  <s-table-cell>
                    <s-link href={`/app/imports/${item.id}`}>{item.fileName}</s-link>
                  </s-table-cell>
                  <s-table-cell>{item.locationName}</s-table-cell>
                  <s-table-cell>
                    {new Date(item.createdAt).toISOString().slice(0, 16).replace("T", " ")} UTC
                  </s-table-cell>
                  <s-table-cell>
                    <StatusBadge status={item.status} />
                  </s-table-cell>
                </s-table-row>
              ))}
            </s-table-body>
          </s-table>
        </s-section>
      )}
    </s-page>
  );
}
