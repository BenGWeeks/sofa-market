/**
 * The shared catalogue model. Both Plebeian Market and Conduit Market publish their listings in
 * the Gamma market spec (an extension of NIP-99), so one parser reads both:
 *
 *   30402  product listing      (NIP-99 classified, Gamma tags)
 *   30405  collection           (Plebeian also uses one, d=featured_products, as a curated list)
 *   30406  shipping option
 *   0      merchant profile     (a "shop" is just a merchant's pubkey + profile; no NIP-15 stall)
 *
 * Orders follow the same spec (see ./gamma), whichever app a listing came from.
 */
export const KIND = {
  PROFILE: 0,
  NOTE: 1,
  /** A contact list (NIP-02): who the signed-in account follows. Only ever read. */
  CONTACTS: 3,
  DELETION: 5,
  DM_CHAT: 14,
  ORDER: 16,
  RECEIPT: 17,
  SEAL: 13,
  GIFT_WRAP: 1059,
  MUTE_LIST: 10000,
  DM_RELAYS: 10050,
  RELAY_LIST: 10002,
  APP_DATA: 30078,
  PRODUCT: 30402,
  COLLECTION: 30405,
  SHIPPING: 30406,
  LIST_SET: 30003,
  APP_RECOMMENDATION: 31989,
  APP_HANDLER: 31990,
} as const;

/** Which app a shop's listings came from. A label for browsing: ordering never looks at it. */
export type Market = 'gamma' | 'conduit';

export interface Price {
  amount: number;
  /** Upper-case ISO 4217, or SATS / BTC. */
  currency: string;
}

export interface ProductImage {
  url: string;
  order: number;
}

export interface ShippingRef {
  /** "30406:<pubkey>:<d>" (or a 30405 collection coordinate). */
  coord: string;
  /** Extra cost for this product with this option, in the product's currency. */
  extraCost: number;
}

export interface Product {
  /** "30402:<pubkey>:<d>": the addressable coordinate, stable across edits. */
  address: string;
  id: string;
  pubkey: string;
  d: string;
  createdAt: number;
  title: string;
  summary: string;
  /** Markdown or plain text, shown as plain text (never as HTML). */
  description: string;
  images: ProductImage[];
  price: Price;
  /** For rent or a subscription: 'month', 'request'…, or 'recurring' if it doesn't say how often ('' = a one-off price). */
  per: string;
  /** Lower-case category tags, de-duplicated. */
  tags: string[];
  specs: [string, string][];
  /** null = the listing does not say. */
  stock: number | null;
  /** The shop marked it sold (NIP-99 status). */
  sold: boolean;
  /** Not to be shown from this time on (NIP-40, in seconds); 0 = no limit. */
  expires: number;
  visibility: 'on-sale' | 'pre-order' | 'hidden';
  format: 'physical' | 'digital';
  /** False when the listing doesn't say, and `format` is only the spec's default. */
  formatStated: boolean;
  /** Comes in several options (sizes, colours), each a listing of its own naming this one as `parent`. */
  hasOptions: boolean;
  /** For one of those options, the main listing's address; else ''. */
  parent: string;
  shipping: ShippingRef[];
  /** The publishing app, from the NIP-89 `client` tag. */
  client: string;
  market: Market;
  contentWarning: boolean;
  /** Somebody trying out their software, not something for sale (see ./testing). */
  test: boolean;
  /** Kept without its description, which had something in it that is nobody else's business (see ./unfit). */
  delicate?: boolean;
  /** Read back from the TV's own shelf: what it says about delivery waits until a relay has sent it again. */
  shelved?: boolean;
  /** Where the item or shop is, in the shop's own words ('' or missing = it doesn't say). */
  where?: string;
  /** What its own delivery tags say, if anything: 'pickup', 'digital', or free text about shipping. */
  handover?: string;
}

export interface ShippingOption {
  coord: string;
  pubkey: string;
  d: string;
  title: string;
  price: Price;
  /** Country codes as published (Plebeian writes alpha-3, Conduit and the spec alpha-2). Empty = anywhere. */
  countries: string[];
  service: string;
  duration: string;
  /** The country it is sent or collected from (alpha-2), if it says. */
  from?: string;
  /** For collection in person: the town or address, in the shop's words. */
  place?: string;
  /** For collection in person: all it says of where, the address with its town ("Stall 4, Bristol"). */
  pickupAt?: string;
}

export interface MerchantProfile {
  pubkey: string;
  name: string;
  picture: string;
  banner: string;
  about: string;
  lud16: string;
  lud06: string;
}

export interface Collection {
  address: string;
  pubkey: string;
  d: string;
  title: string;
  summary: string;
  image: string;
  products: string[];
}

export const productAddress = (pubkey: string, d: string): string => `${KIND.PRODUCT}:${pubkey}:${d}`;

/** Split "kind:pubkey:d". The d part may itself contain colons. */
export function parseAddress(address: string): { kind: number; pubkey: string; d: string } | null {
  const m = /^(\d+):([0-9a-f]{64}):(.*)$/.exec(address);
  if (!m) return null;
  return { kind: Number(m[1]), pubkey: m[2]!, d: m[3]! };
}

export const inStock = (p: Product): boolean => !p.sold && (p.visibility === 'pre-order' || p.stock === null || p.stock > 0);
