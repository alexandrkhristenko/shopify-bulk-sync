import type { ShopifyApi } from "./api.server";

export interface Location {
  id: string;
  name: string;
}

export async function getLocations(api: Pick<ShopifyApi, "graphql">): Promise<Location[]> {
  const data = await api.graphql<{ locations: { nodes: Location[] } }>(
    `#graphql
    query Locations {
      locations(first: 250) { nodes { id name } }
    }`,
  );
  return data.locations.nodes;
}
