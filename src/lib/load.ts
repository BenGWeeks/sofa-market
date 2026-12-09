/** Small helpers screens share for loading lists from the relays. */
import { app } from './app.svelte';
import type { Product } from './market/model';

/** Shop display names for the merchants behind these products. */
export async function shopNames(products: Product[]): Promise<Map<string, string>> {
  try {
    const profiles = await app.catalog.profilesFor([...new Set(products.map((p) => p.pubkey))]);
    return new Map([...profiles].map(([pk, p]) => [pk, p.name || '']));
  } catch {
    return new Map();
  }
}
