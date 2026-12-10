/**
 * How a shop wants to be ordered from and paid: the Gamma spec's "Merchant Preferences".
 *
 *   payment_preference (a tag on the shop's kind 0)    manual | ecash | lud16, `manual` if absent
 *   recommended app    (the shop's kind 31989, pointing at the app's kind 31990)
 *
 *   manual, no app    order here, then wait for the shop's own payment request
 *   manual + app      MUST direct the buyer to that app: no order from here
 *   lud16             order here and pay the shop's lightning address; with an app, the app comes
 *                     first and ordering here is the second choice
 *   ecash             not supported here yet (the app is still shown if there is one)
 */
import type { NostrEvent } from 'nostr-tools/core';
import { naddrEncode, nprofileEncode, npubEncode } from 'nostr-tools/nip19';
import { publicHttps } from '../pay/lnurl';
import { KIND, parseAddress } from './model';
import { clean, parseProfile } from './parse';

/**
 * SETTING, for a shop whose preference is `lud16`. The spec allows paying its lightning address
 * straight away. But most shops' software can't read these orders yet, so the buyer could pay for
 * an order nobody ever sees. So payment is offered only once the shop has answered the order.
 * Change to 'straight-away' to follow the spec's quicker path.
 */
export const LUD16_PAYMENT: 'after-shop-answers' | 'straight-away' = 'after-shop-answers';

export type PaymentPreference = 'manual' | 'ecash' | 'lud16';

export interface RecommendedApp {
  name: string;
  /** What the QR code says: the app's own link, from its kind 31990; '' if it has none to show. */
  link: string;
  /** Shown beside the code, so the buyer sees where it goes; '' for a phone app's own link. */
  host: string;
  /** Which phone the link is for, if it isn't a web page. */
  phone: '' | 'android' | 'ios';
}

export interface Preferences {
  payment: PaymentPreference;
  /** The lightning address (or LNURL) on the profile; '' if there is none. */
  lightning: string;
  app: RecommendedApp | null;
}

export type Route =
  | { kind: 'order'; pays: 'shop-request' | 'lightning-address' }
  /** Not from here: the shop's own app. `orHere` says the buyer may also go on. */
  | { kind: 'app'; app: RecommendedApp; orHere: boolean }
  | { kind: 'unsupported'; reason: string };

export function routeFor(p: Preferences): Route {
  if (p.payment === 'ecash') return p.app ? { kind: 'app', app: p.app, orHere: false } : { kind: 'unsupported', reason: 'This shop takes payment in ecash, which this TV can’t do yet.' };
  if (p.app) return { kind: 'app', app: p.app, orHere: p.payment === 'lud16' && !!p.lightning };
  return { kind: 'order', pays: paysFor(p) };
}

/** `lud16` without a lightning address can't work, so the shop's own request is awaited instead. */
export const paysFor = (p: Preferences): 'shop-request' | 'lightning-address' => (p.payment === 'lud16' && p.lightning ? 'lightning-address' : 'shop-request');

export function paymentPreference(profile: NostrEvent | undefined): PaymentPreference {
  const value = profile?.tags.find((t) => t[0] === 'payment_preference')?.[1]?.trim().toLowerCase();
  return value === 'lud16' || value === 'ecash' ? value : 'manual';
}

export function lightningOf(profile: NostrEvent | undefined): string {
  const p = profile ? parseProfile(profile) : null;
  return p?.lud16 || p?.lud06 || '';
}

/** The apps a shop recommends for opening its listings, best first: `31990:<pubkey>:<d>` addresses. */
export function recommendedAddresses(events: NostrEvent[], shop: string): string[] {
  const newest = events.filter((e) => e.kind === KIND.APP_RECOMMENDATION && e.pubkey === shop && e.tags.some((t) => t[0] === 'd' && t[1] === String(KIND.PRODUCT)))
    .sort((a, b) => b.created_at - a.created_at)[0];
  const apps = (newest?.tags ?? []).filter((t) => t[0] === 'a' && /^31990:[0-9a-f]{64}:/.test(t[1] ?? ''));
  return [...apps.filter((t) => t[3] === 'web'), ...apps.filter((t) => t[3] !== 'web')].map((t) => t[1]!);
}

/** NIP-89 says <bech32>; Shopstr writes <bech-32>. */
const PLACEHOLDER = /<bech-?32>/gi;

/**
 * A phone app's own link. Its scheme can be anything (`damus:`, `intent:`), so what is refused is
 * what isn't an app: pages (those go under `web`, checked there), files, calls and scripts, and an
 * Android link that quietly names a web page to open instead.
 */
const NOT_AN_APP = /^(https?|wss?|ftp|file|data|blob|javascript|vbscript|about|view-source|tel|sms|smsto|mailto|geo|wifi|bitcoin|lightning):/i;
function appLink(link: string): string {
  const url = link.trim();
  return /^[a-z][a-z0-9+.-]*:./i.test(url) && url.length <= 800 && !/[\u0000-\u0020\u007f]/.test(url) && !NOT_AN_APP.test(url) && !/browser_fallback_url/i.test(url) ? url : '';
}

/** The app's own link for this shop's listing(s) on one platform, or '' if it has none that a phone could open. */
export function handlerLink(handler: NostrEvent, items: string[], shop: string, platform: 'web' | 'android' | 'ios' = 'web'): string {
  const product = parseAddress(items[0] ?? '');
  const codes: Record<string, string> = { nprofile: nprofileEncode({ pubkey: shop }), npub: npubEncode(shop) };
  if (product) codes.naddr = naddrEncode({ kind: product.kind, pubkey: product.pubkey, identifier: product.d, relays: [] });
  // One item: straight to it. Several: to the shop, if the app can show one.
  const order = items.length === 1 ? ['naddr', '', 'npub', 'nprofile'] : ['npub', 'nprofile', 'naddr', ''];
  const links = handler.tags.filter((t) => t[0] === platform && typeof t[1] === 'string');
  for (const entity of order) {
    const code = entity ? codes[entity] : codes.naddr;
    for (const t of links) {
      if ((t[2] ?? '') !== entity || !code) continue;
      const filled = t[1]!.replace(PLACEHOLDER, code), link = publicHttps(filled) || (platform === 'web' ? '' : appLink(filled));
      if (link) return link;
    }
  }
  return '';
}

/**
 * The app to direct the buyer to. A recommendation counts only with the app's own kind 31990
 * event (the spec: "the recommended application MUST publish" one) that says it can open product
 * listings (NIP-89: its `k` tags). The first with a web page wins, as any phone opens that; then
 * the first with a link of its own; then just its name. Never a plain nostr: link, which could
 * open some other app than the one the shop chose.
 */
export function pickApp(addresses: string[], handlers: NostrEvent[], items: string[], shop: string): RecommendedApp | null {
  const apps = addresses.flatMap((address): RecommendedApp[] => {
    const [, pubkey, ...d] = address.split(':');
    const handler = handlers.filter((e) => e.kind === KIND.APP_HANDLER && e.pubkey === pubkey && e.tags.some((t) => t[0] === 'd' && t[1] === d.join(':'))).sort((a, b) => b.created_at - a.created_at)[0];
    if (!handler?.tags.some((t) => t[0] === 'k' && t[1] === String(KIND.PRODUCT))) return [];
    let name = '';
    try { const j = JSON.parse(handler.content || '{}') as Record<string, unknown>; name = clean(j.display_name, 40) || clean(j.name, 40); } catch { /* unnamed */ }
    const found = (['web', 'android', 'ios'] as const).map((p) => [p, handlerLink(handler, items, shop, p)] as const).find(([, link]) => link);
    if (!found) return [{ name: name || 'its own app', link: '', host: '', phone: '' }];
    const [platform, link] = found, host = /^https:/.test(link) ? new URL(link).host : '';
    return [{ name: name || host || 'its own app', link, host, phone: platform === 'web' ? '' : platform }];
  });
  return apps.find((a) => a.link && !a.phone) ?? apps.find((a) => a.link) ?? apps[0] ?? null;
}
