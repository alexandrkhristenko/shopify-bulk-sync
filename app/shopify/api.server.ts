import { Readable } from "node:stream";
import type { ReadableStream } from "node:stream/web";
import { ExpiredError } from "./bulk";
import { unauthenticated } from "../shopify.server";

export interface UploadTarget {
  url: string;
  parameters: { name: string; value: string }[];
}

/** The part of Shopify that imports need. Tests replace it with a fake. */
export interface ShopifyApi {
  graphql<T>(query: string, variables?: Record<string, unknown>): Promise<T>;
  download(url: string): Promise<Readable>;
  upload(target: UploadTarget, content: string): Promise<void>;
}

export type Connect = (shop: string) => Promise<ShopifyApi>;

/** Works without a merchant's request, so an import goes on when the page is closed. */
export const connect: Connect = async (shop) => {
  const { admin } = await unauthenticated.admin(shop);
  return {
    async graphql<T>(query: string, variables?: Record<string, unknown>) {
      const response = await admin.graphql(query, { variables });
      const { data } = (await response.json()) as { data: T };
      return data;
    },
    async download(url) {
      const response = await fetch(url);
      if ([403, 404, 410].includes(response.status)) throw new ExpiredError();
      if (!response.ok || !response.body) {
        throw new Error(`The download failed with status ${response.status}`);
      }
      return Readable.fromWeb(response.body as ReadableStream);
    },
    async upload({ url, parameters }, content) {
      const form = new FormData();
      for (const { name, value } of parameters) form.append(name, value);
      // The storage accepts the file only as the last field.
      form.append("file", new Blob([content], { type: "text/jsonl" }));
      const response = await fetch(url, { method: "POST", body: form });
      if (!response.ok) throw new Error(`The upload failed with status ${response.status}`);
    },
  };
};
