/**
 * Everything an order depends on, read fresh from the relays: once when checkout opens, and
 * again the moment the buyer places the order. The cart may be days old and the shop may have
 * changed its price, stock, shipping, inbox or preferences since.
 *
 * It reads every listing the same way, whichever app published it: the NIP-89 `client` tag plays
 * no part in ordering.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { inboxFrom, SHOP_INBOX_PROBLEM } from '../nostr/inbox';
import { believable, type Mailbox } from '../nostr/mailbox';
import { parseRelays } from '../nostr/relays';
import { Cart, MAX_QTY, type CartLine } from './cart';
import { inStock, KIND, parseAddress, type ShippingOption, type ShippingRef } from './model';
import { clean, isPublicHost, parseProduct, parseProfile, parseShippingOption } from './parse';
import { lightningOf, paymentPreference, pickApp, recommendedAddresses, routeFor, type Preferences, type Route } from './preferences';
import { formatListed } from './price';

export interface CheckoutOption extends ShippingOption {
  /**
   * Limits and charges this TV can't check or add up. With any of them the listed price isn't an
   * offer to agree to: the order goes out, and payment waits for the shop's own figure.
   */
  unsure: string[];
}

export interface Checkup {
  /** The cart's lines for this shop as the shop lists them now. */
  lines: CartLine[];
  /** What is different from the cart, in words. */
  changes: string[];
  /** Why this can't be ordered from here; empty = it can. Says nothing about the shop's own app (`route`), which always comes first. */
  blockers: string[];
  /** One of them is about the shop itself: it can't take a direct order, so its marketplace's website may be offered. */
  shopCant: boolean;
  /** Lines whose listing doesn't say whether they are posted or digital, though it names a way to ship. The buyer is asked. */
  unstated: string[];
  /** Shipping options that cover everything in the cart that has to be delivered. */
  options: CheckoutOption[];
  shopName: string;
  preferences: Preferences;
  route: Route;
  /** The shop's inbox relays (kind 10050); empty if there is a blocker about them. */
  inbox: string[];
}

export interface FreshDeps {
  mailbox: Mailbox;
  /** Where listings are read. */
  relays: string[];
  /** Also asked for profiles, inbox lists and recommendations. */
  directories: string[];
}

const valueOf = (ev: NostrEvent, name: string): string | undefined => ev.tags.find((t) => t[0] === name)?.[1];
const addressOf = (ev: NostrEvent): string => `${ev.kind}:${ev.pubkey}:${valueOf(ev, 'd') ?? ''}`;

/** The newest version of each address, whether or not it still parses: an unreadable update replaces a readable old one. */
function newestByAddress(events: NostrEvent[]): Map<string, NostrEvent> {
  const out = new Map<string, NostrEvent>();
  for (const ev of events) { const prev = out.get(addressOf(ev)); if (!prev || prev.created_at < ev.created_at) out.set(addressOf(ev), ev); }
  return out;
}

/** NIP-09: the shop's own deletion of this listing, not older than it. */
const deleted = (ev: NostrEvent, deletions: NostrEvent[]): boolean => deletions.some((d) => d.kind === KIND.DELETION && d.pubkey === ev.pubkey
  && d.tags.some((t) => (t[0] === 'e' && t[1] === ev.id) || (t[0] === 'a' && t[1] === addressOf(ev) && d.created_at >= ev.created_at)));

/** The spec: no type = digital. 'unstated' if such a listing names a way to ship all the same: then nobody has to guess, the buyer can say. */
export function formatOf(ev: NostrEvent): 'physical' | 'digital' | 'unstated' {
  const said = (ev.tags.find((t) => t[0] === 'type') ?? []).slice(1).map((v) => String(v).toLowerCase());
  if (said.includes('physical')) return 'physical';
  if (said.includes('digital')) return 'digital';
  return ev.tags.some((t) => t[0] === 'shipping_option') ? 'unstated' : 'digital';
}

/**
 * The spec: "Validate package constraints before offering options." Listings hardly ever say what
 * a parcel weighs or measures, and how far it goes is for the shop to know, so none of these can
 * be worked out here.
 */
const LIMITS: [RegExp, string][] = [
  [/^weight-(min|max)$/, 'It has a weight limit.'],
  [/^dim-(min|max)$/, 'It has a size limit.'],
  [/^price-weight$/, 'The price also depends on the weight.'],
  [/^price-volume$/, 'The price also depends on the size.'],
  [/^price-distance$/, 'The price also depends on the distance.'],
];
export function unsureOf(ev: NostrEvent): string[] {
  const regions = ev.tags.filter((t) => t[0] === 'region').flatMap((t) => t.slice(1)).map((r) => clean(r, 12)).filter(Boolean);
  return [
    ...LIMITS.filter(([name]) => ev.tags.some((t) => name.test(t[0] ?? ''))).map(([, text]) => text),
    ...(regions.length ? [`Only for ${regions.slice(0, 8).join(', ')}${regions.length > 8 ? '…' : ''}.`] : []),
  ];
}

export async function checkUp(merchant: string, cart: CartLine[], deps: FreshDeps): Promise<Checkup> {
  const { mailbox, relays } = deps;
  const everywhere = [...new Set([...relays, ...deps.directories])];
  const wanted = cart.map((l) => parseAddress(l.address)).filter((a): a is NonNullable<typeof a> => !!a && a.kind === KIND.PRODUCT && a.pubkey === merchant);

  const [listings, shop] = await Promise.all([
    mailbox.ask(relays, [
      { kinds: [KIND.PRODUCT], authors: [merchant], '#d': wanted.map((w) => w.d) },
      { kinds: [KIND.DELETION], authors: [merchant], limit: 500 },
    ]),
    // Asked about the shop alone. (Who is asking is looked up separately, see orders.ts.)
    mailbox.ask(everywhere, [{ kinds: [KIND.PROFILE, KIND.DM_RELAYS, KIND.APP_RECOMMENDATION], authors: [merchant] }]),
  ]);

  const blockers: string[] = [], changes: string[] = [];
  let shopCant = false;
  const notFrom = (shop: string) => { blockers.push(shop); shopCant = true; };
  const newest = newestByAddress(listings.events.filter((e) => e.kind === KIND.PRODUCT && e.pubkey === merchant));

  // --- what is for sale ---
  const lines: CartLine[] = [], unstated: string[] = [];
  const refs = new Map<string, ShippingRef[]>();
  for (const line of cart) {
    const ev = newest.get(line.address);
    if (!ev && !believable(listings)) { blockers.push(`Couldn’t read the shop’s listing of “${line.title}” just now. Try again in a moment.`); continue; }
    const p = ev && !deleted(ev, listings.events) ? parseProduct(ev) : null;
    if (!ev || !p) { changes.push(`“${line.title}” is no longer listed by the shop.`); continue; }
    if (!inStock(p)) { changes.push(`“${p.title}” is sold out.`); continue; }
    if (p.hasOptions) { blockers.push(`“${p.title}” comes in several options, each listed on its own. Remove it and pick the one you want.`); continue; }
    if (ev.tags.find((t) => t[0] === 'price')?.[3]) { notFrom(`“${p.title}” is a subscription, which can’t be ordered from this TV.`); continue; }
    const stock = p.visibility === 'pre-order' ? null : p.stock;
    const quantity = Math.min(line.quantity, stock === null ? MAX_QTY : Cart.cap(stock));
    if (quantity < line.quantity) changes.push(`“${p.title}”: only ${quantity} left.`);
    if (p.price.amount !== line.price.amount || p.price.currency !== line.price.currency) changes.push(`“${p.title}” now costs ${formatListed(p.price)} (it was ${formatListed(line.price)}).`);
    refs.set(line.address, p.shipping);
    const format = formatOf(ev);
    if (format === 'unstated') unstated.push(line.address);
    lines.push({ ...line, title: p.title, image: p.images[0]?.url ?? '', price: p.price, quantity, stock, format: format === 'digital' ? 'digital' : 'physical', shipping: [] });
  }
  if (!lines.length && !blockers.length) blockers.push('Nothing in your cart from this shop can be bought any more.');

  // --- how to get it there: direct options, and those of the collections a listing points at ---
  const coords = [...new Set([...refs.values()].flat().map((r) => r.coord))].map(parseAddress).filter((a): a is NonNullable<typeof a> => !!a);
  const byCoord = async (kind: number, list: { pubkey: string; d: string }[]) => (list.length ? mailbox.ask(relays, [{ kinds: [kind], authors: [...new Set(list.map((c) => c.pubkey))], '#d': [...new Set(list.map((c) => c.d))] }]) : null);
  const collections = await byCoord(KIND.COLLECTION, coords.filter((c) => c.kind === KIND.COLLECTION));
  const inCollection = new Map([...newestByAddress(collections?.events ?? [])].map(([a, ev]) => [a, ev.tags.filter((t) => t[0] === 'shipping_option' && /^30406:[0-9a-f]{64}:.+/.test(t[1] ?? '')).map((t) => t[1]!)]));
  for (const line of lines) {
    const merged = new Map<string, number>();
    const own = refs.get(line.address) ?? [];
    for (const r of own) if (r.coord.startsWith(`${KIND.SHIPPING}:`)) merged.set(r.coord, r.extraCost);
    for (const r of own) for (const c of inCollection.get(r.coord) ?? []) if (!merged.has(c)) merged.set(c, r.extraCost);
    line.shipping = [...merged].map(([coord, extraCost]) => ({ coord, extraCost }));
  }
  const physical = lines.filter((l) => l.format === 'physical');
  const common = physical.length ? physical[0]!.shipping.map((s) => s.coord).filter((c) => physical.every((l) => l.shipping.some((s) => s.coord === c))) : [];
  const shipping = await byCoord(KIND.SHIPPING, common.map(parseAddress).filter((a): a is NonNullable<typeof a> => !!a));
  const shippingEvents = newestByAddress(shipping?.events ?? []);
  const options = common.flatMap((c): CheckoutOption[] => {
    const ev = shippingEvents.get(c);
    const o = ev ? parseShippingOption(ev) : null;
    return ev && o ? [{ ...o, unsure: unsureOf(ev) }] : [];
  });
  // What might be digital after all isn't held up by this: buildDraft asks for an option if it is to be posted.
  if (physical.some((l) => !unstated.includes(l.address)) && !options.length && !blockers.length) {
    const unread = [collections, shipping].some((a) => a && !believable(a));
    if (unread) blockers.push('Couldn’t read the shop’s shipping options just now. Try again in a moment.');
    else notFrom('This shop lists no shipping option that covers everything in your cart, so it can’t be ordered from here.');
  }

  // --- the shop: where it gets messages, how it wants to be paid ---
  const inbox = inboxFrom(shop, merchant);
  if (inbox.state === 'unreadable') blockers.push(SHOP_INBOX_PROBLEM.unreadable);
  else if (inbox.state !== 'ok') notFrom(SHOP_INBOX_PROBLEM[inbox.state]);
  const profile = shop.events.filter((e) => e.kind === KIND.PROFILE && e.pubkey === merchant).sort((a, b) => b.created_at - a.created_at)[0];
  if (!believable(shop) && inbox.state !== 'unreadable') blockers.push('Couldn’t read how this shop wants to be paid: too few relays answered. Try again in a moment.');
  const recommended = recommendedAddresses(shop.events, merchant);
  let handlers: NostrEvent[] = [];
  if (recommended.length) {
    const hints = parseRelays(shop.events.filter((e) => e.kind === KIND.APP_RECOMMENDATION).flatMap((e) => e.tags.filter((t) => t[0] === 'a' && recommended.includes(t[1] ?? '')).map((t) => t[2] ?? '')), 3).filter((u) => isPublicHost(new URL(u).hostname));
    const a = recommended.map((r) => r.split(':'));
    const answer = await mailbox.ask([...new Set([...everywhere, ...hints])], [{ kinds: [KIND.APP_HANDLER], authors: [...new Set(a.map((x) => x[1]!))], '#d': [...new Set(a.map((x) => x.slice(2).join(':')))] }]);
    handlers = answer.events;
    if (!handlers.length && !believable(answer)) blockers.push('This shop recommends an app for ordering, but it couldn’t be looked up just now. Try again in a moment.');
  }
  const preferences: Preferences = { payment: paymentPreference(profile), lightning: lightningOf(profile), app: pickApp(recommended, handlers, lines.map((l) => l.address), merchant) };
  const route = routeFor(preferences);
  if (route.kind === 'unsupported') notFrom(route.reason);

  return { lines, changes, blockers, shopCant, unstated, options, shopName: (profile ? parseProfile(profile)?.name : '') || '', preferences, route, inbox: inbox.state === 'ok' ? inbox.relays : [] };
}

/** Just the shop's payment wishes, read again right before paying its lightning address. */
export async function freshPreferences(merchant: string, deps: FreshDeps): Promise<{ payment: Preferences['payment']; lightning: string } | null> {
  const a = await deps.mailbox.ask([...new Set([...deps.relays, ...deps.directories])], [{ kinds: [KIND.PROFILE], authors: [merchant] }]);
  const profile = a.events.filter((e) => e.kind === KIND.PROFILE && e.pubkey === merchant).sort((x, y) => y.created_at - x.created_at)[0];
  return profile ? { payment: paymentPreference(profile), lightning: lightningOf(profile) } : null;
}

/** The lines with the buyer's answer about the unstated ones filled in. null: not answered yet. */
export function linesAs(c: Pick<Checkup, 'lines' | 'unstated'>, posted: boolean | null): CartLine[] | null {
  if (!c.unstated.length) return c.lines;
  return posted === null ? null : c.lines.map((l) => (c.unstated.includes(l.address) ? { ...l, format: posted ? 'physical' as const : 'digital' as const } : l));
}
