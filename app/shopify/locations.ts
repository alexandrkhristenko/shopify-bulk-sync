import type { ShopifyApi } from "./api.server";

export interface Location {
  id: string;
  name: string;
}

export interface Shop {
  locations: Location[];
  /** 2 for most currencies, 0 for yen, 3 for Kuwaiti dinar. */
  decimals: number;
}

export async function getShop(api: Pick<ShopifyApi, "graphql">): Promise<Shop> {
  const data = await api.graphql<{
    shop: { currencyCode: string };
    locations: { nodes: Location[] };
  }>(
    `#graphql
    query Locations {
      shop { currencyCode }
      locations(first: 250) { nodes { id name } }
    }`,
  );
  const { currencyCode: currency } = data.shop;
  const { maximumFractionDigits } = new Intl.NumberFormat("en", {
    style: "currency",
    currency,
  }).resolvedOptions();
  return { locations: data.locations.nodes, decimals: maximumFractionDigits ?? 2 };
}
