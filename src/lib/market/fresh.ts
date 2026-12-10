/**
 * Everything an order depends on, read fresh from the relays: once when checkout opens, and
 * again the moment the buyer places the order. The cart may be days old and the shop may have
 * changed its price, stock, shipping, inbox or preferences since.
 *
 * It reads every listing the same way, whichever app published it: the NIP-89 `client` tag plays
 * no part in ordering.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { expiryOf } from '../nostr/giftwrap';
import { inboxFrom, SHOP_INBOX_PROBLEM } from '../nostr/inbox';
import { believable, type Answers, type Mailbox } from '../nostr/mailbox';
import { parseRelays } from '../nostr/relays';
import { Cart, MAX_QTY, type CartLine } from './cart';
import type { Checked } from './catalog';
import { inStock, KIND, parseAddress, type ShippingOption, type ShippingRef } from './model';
import { isPublicHost, parseProduct, parseProfile, parseShippingOption, supersedes } from './parse';
import { commonShippingCoords } from './order';
import { lightningOf, paymentPreference, pickApp, recommendedAddresses, routeFor, type Preferences, type Route } from './preferences';
import { formatListed } from './price';

export interface Checkup {
  /** The cart's lines for this shop as the shop lists them now. */
  lines: CartLine[];
  /** What is different from the cart, in words. */
  changes: string[];
  /** Why this can't be ordered from here; empty = it can. Says nothing about the shop's own app (`route`), which always comes first. */
  blockers: string[];
  /** One of them is about the shop itself: it can't take a direct order, so its marketplace's website may be offered. */
  shopCant: boolean;
  /** The one line, if any, whose listing doesn't say whether it is posted or digital, though it names a way to ship. The buyer is asked. */
  unstated: string;
  /** Every shipping option the cart's lines name that this TV can price: see `optionsFor` for those that cover all of them. */
  options: ShippingOption[];
  shopName: string;
  preferences: Preferences;
  route: Route;
  /** The shop's inbox relays (kind 10050); empty if there is a blocker about them. */
  inbox: string[];
  /** When a listing (by address) or a shipping option (by coordinate) runs out, if it says. Checked again right before an order is saved. */
  expiry: Map<string, number>;
}

export interface FreshDeps {
  mailbox: Mailbox;
  /** Where listings are read. */
  relays: string[];
  /** Those of them that a marketplace runs. Without all of these, a newer version may have been missed. */
  marketRelays: string[];
  /** Also asked for profiles, inbox lists and recommendations. */
  directories: string[];
  /** Asks every marketplace's relay, now, whether something is still for sale. Throws, or isn't `sure`, unless all of them answered. */
  check: (address: string) => Promise<Checked>;
  /** Unix seconds. */
  now?: () => number;
}

const valueOf = (ev: NostrEvent, name: string): string | undefined => ev.tags.find((t) => t[0] === name)?.[1];
const addressOf = (ev: NostrEvent): string => `${ev.kind}:${ev.pubkey}:${valueOf(ev, 'd') ?? ''}`;

/** The newest version of each address, whether or not it still parses: an unreadable update replaces a readable old one. */
function newestByAddress(events: NostrEvent[]): Map<string, NostrEvent> {
  const out = new Map<string, NostrEvent>();
  for (const ev of events) { const prev = out.get(addressOf(ev)); if (!prev || supersedes({ at: ev.created_at, id: ev.id }, { at: prev.created_at, id: prev.id })) out.set(addressOf(ev), ev); }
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

/** A plain number, as an order's total needs. Browsing is less strict: `Number('')` is 0, and here that would be free delivery. */
const isAmount = (v: string | undefined): v is string => v !== undefined && /^\d+(\.\d+)?$/.test(v.trim()) && Number.isFinite(Number(v));
/** The spec's. */
const SERVICES = ['standard', 'express', 'overnight', 'pickup'];
const serviceOf = (ev: NostrEvent): string => (valueOf(ev, 'service') ?? '').trim().toLowerCase();

/**
 * Why this TV can't offer a shipping option, or ''. An order names its total, so it is only made
 * when that is certain. Listings hardly ever say what a parcel weighs or measures, and how far it
 * goes is for the shop to know, so limits and prices that depend on those can't be worked out.
 */
const UNSURE: [(ev: NostrEvent) => boolean, string][] = [
  [(ev) => !isAmount(valueOf(ev, 'price')), 'its price can’t be read'],
  [(ev) => !valueOf(ev, 'title')?.trim(), 'it has no name'],
  [(ev) => !valueOf(ev, 'country') || !SERVICES.includes(serviceOf(ev)), 'it doesn’t say where it delivers, or how'],
  [(ev) => ev.tags.some((t) => /^price-(weight|volume|distance)$/.test(t[0] ?? '')), 'its price depends on the weight, size or distance'],
  [(ev) => ev.tags.some((t) => /^(weight|dim)-(min|max)$/.test(t[0] ?? '')), 'it has a weight or size limit'],
  // Any region at all, even an empty or unreadable one, may narrow it: none of it counts as the whole country.
  [(ev) => ev.tags.some((t) => t[0] === 'region'), 'it covers only part of a country'],
  [(ev) => serviceOf(ev) === 'pickup' && !valueOf(ev, 'location')?.trim() && !(valueOf(ev, 'pickup-address')?.trim() && valueOf(ev, 'pickup-city')?.trim()), 'it doesn’t say where to pick things up'],
];
export const unsureOf = (ev: NostrEvent): string => UNSURE.find(([test]) => test(ev))?.[1] ?? '';

export async function checkUp(merchant: string, cart: CartLine[], deps: FreshDeps): Promise<Checkup> {
  const { mailbox, relays } = deps;
  const everywhere = [...new Set([...relays, ...deps.directories])];
  const wanted = cart.map((l) => parseAddress(l.address)).filter((a): a is NonNullable<typeof a> => !!a && a.kind === KIND.PRODUCT && a.pubkey === merchant);

  const [listings, shop, forSale] = await Promise.all([
    mailbox.ask(relays, [
      { kinds: [KIND.PRODUCT], authors: [merchant], '#d': wanted.map((w) => w.d) },
      { kinds: [KIND.DELETION], authors: [merchant], limit: 500 },
    ]),
    // Asked about the shop alone. (Who is asking is looked up separately, see orders.ts.)
    mailbox.ask(everywhere, [{ kinds: [KIND.PROFILE, KIND.DM_RELAYS, KIND.APP_RECOMMENDATION], authors: [merchant] }]),
    Promise.all(cart.map((l) => deps.check(l.address).catch(() => ({ product: null, sure: false })))),
  ]);

  const blockers: string[] = [], changes: string[] = [];
  let shopCant = false;
  const notFrom = (shop: string) => { blockers.push(shop); shopCant = true; };
  const newest = newestByAddress(listings.events.filter((e) => e.kind === KIND.PRODUCT && e.pubkey === merchant));

  // --- what is for sale ---
  const lines: CartLine[] = [], unclear: string[] = [];
  const refs = new Map<string, ShippingRef[]>(), unreadable = new Set<string>(), expiry = new Map<string, number>();
  const ends = (key: string, at: number | null | undefined) => { if (at) expiry.set(key, Math.min(at, expiry.get(key) ?? Infinity)); };
  for (const [i, line] of cart.entries()) {
    const ev = newest.get(line.address), now = forSale[i]!;
    // One marketplace that didn't answer may be the only one that knows it was changed, sold or taken down.
    const newer = now.product && (!ev || supersedes({ at: now.product.createdAt, id: now.product.id }, { at: ev.created_at, id: ev.id }));
    if (!now.sure || newer || listings.cut || (!ev && !believable(listings))) { blockers.push(`Couldn’t read the shop’s listing of “${line.title}” just now. Try again in a moment.`); continue; }
    const p = ev && now.product && !deleted(ev, listings.events) ? parseProduct(ev) : null;
    if (!ev || !p) { changes.push(`“${line.title}” is no longer listed by the shop.`); continue; }
    if (!inStock(p)) { changes.push(`“${p.title}” is sold out.`); continue; }
    if (p.hasOptions) { blockers.push(`“${p.title}” comes in several options, each listed on its own. Remove it and pick the one you want.`); continue; }
    if (!isAmount(valueOf(ev, 'price'))) { notFrom(`This TV can’t read the price of “${p.title}”.`); continue; }
    if (ev.tags.find((t) => t[0] === 'price')?.[3]) { notFrom(`“${p.title}” is a subscription, which can’t be ordered from this TV.`); continue; }
    const stock = p.visibility === 'pre-order' ? null : p.stock;
    const quantity = Math.min(line.quantity, stock === null ? MAX_QTY : Cart.cap(stock));
    if (quantity < line.quantity) changes.push(`“${p.title}”: only ${quantity} left.`);
    if (p.price.amount !== line.price.amount || p.price.currency !== line.price.currency) changes.push(`“${p.title}” now costs ${formatListed(p.price)} (it was ${formatListed(line.price)}).`);
    refs.set(line.address, p.shipping);
    ends(line.address, expiryOf(ev));
    // Left out, there is no extra cost. Written in a way we can't read, there is one we don't know.
    for (const [, coord, extra] of ev.tags.filter((t) => t[0] === 'shipping_option')) if (extra && !isAmount(extra)) unreadable.add(coord!);
    const format = formatOf(ev);
    if (format === 'unstated') unclear.push(line.address);
    lines.push({ ...line, title: p.title, image: p.images[0]?.url ?? '', price: p.price, quantity, stock, format: format === 'digital' ? 'digital' : 'physical', shipping: [] });
  }
  if (unclear.length > 1) notFrom('The shop doesn’t say which of these things it posts and which are digital, so this TV can’t tell what they cost altogether. Ordering them one at a time works.');
  if (!lines.length && !blockers.length) blockers.push('Nothing in your cart from this shop can be bought any more.');

  // --- how to get it there: direct options, and those of the collections a listing points at ---
  const coords = [...new Set([...refs.values()].flat().map((r) => r.coord))].map(parseAddress).filter((a): a is NonNullable<typeof a> => !!a);
  const complete = (a: Answers | null) => !a || (believable(a) && !a.cut && deps.marketRelays.every((url) => a.answered.includes(url)));
  const byCoord = async (kind: number, list: { pubkey: string; d: string }[]) => {
    if (!list.length) return null;
    const authors = [...new Set(list.map((c) => c.pubkey))];
    const answers = await mailbox.ask(relays, [
      { kinds: [kind], authors, '#d': [...new Set(list.map((c) => c.d))] },
      { kinds: [KIND.DELETION], authors, '#a': list.map((c) => `${kind}:${c.pubkey}:${c.d}`) },
    ], deps.marketRelays);
    const latest = newestByAddress(answers.events.filter((e) => e.kind === kind));
    // A deletion may name only the event's id.
    const byId = latest.size ? await mailbox.ask(relays, [{ kinds: [KIND.DELETION], authors, '#e': [...latest.values()].map((e) => e.id) }], deps.marketRelays) : null;
    const deletions = [...answers.events, ...(byId?.events ?? [])], at = deps.now?.() ?? Date.now() / 1000;
    // The newest of each, unless that one was taken back or has run out. An older one doesn't count again.
    const newest = [...latest].filter(([, ev]) => (expiryOf(ev) ?? Infinity) > at && !deleted(ev, deletions));
    for (const [address, ev] of newest) ends(address, expiryOf(ev));
    return { newest: new Map(newest), sure: complete(answers) && complete(byId) };
  };
  const collections = await byCoord(KIND.COLLECTION, coords.filter((c) => c.kind === KIND.COLLECTION));
  const inCollection = new Map([...(collections?.newest ?? [])].map(([a, ev]) => [a, ev.tags.filter((t) => t[0] === 'shipping_option' && /^30406:[0-9a-f]{64}:.+/.test(t[1] ?? '')).map((t) => t[1]!)]));
  for (const line of lines) {
    const merged = new Map<string, number>();
    const own = refs.get(line.address) ?? [];
    for (const r of own) if (r.coord.startsWith(`${KIND.SHIPPING}:`)) merged.set(r.coord, r.extraCost);
    for (const r of own) for (const c of inCollection.get(r.coord) ?? []) {
      if (merged.has(c)) continue;
      merged.set(c, r.extraCost);
      if (unreadable.has(r.coord)) unreadable.add(c);
      ends(c, expiry.get(r.coord)); // the collection that names it may run out first
    }
    line.shipping = [...merged].map(([coord, extraCost]) => ({ coord, extraCost }));
  }
  const named = [...new Set(lines.filter((l) => l.format === 'physical').flatMap((l) => l.shipping.map((s) => s.coord)))];
  const shipping = await byCoord(KIND.SHIPPING, named.map(parseAddress).filter((a): a is NonNullable<typeof a> => !!a));
  const options: ShippingOption[] = [], unsure = new Map<string, string>();
  for (const c of named) {
    const ev = shipping?.newest.get(c), o = ev ? parseShippingOption(ev) : null;
    if (!ev || !o) continue;
    const why = unreadable.has(c) ? 'the extra cost for one of these things can’t be read' : unsureOf(ev);
    if (why) unsure.set(c, why); else options.push(o);
  }
  // What might be digital after all isn't held up by this: without an option it just can't be posted.
  const certain = lines.filter((l) => l.format === 'physical' && !unclear.includes(l.address)), common = commonShippingCoords(certain);
  // An old price for delivery would make a wrong total, and only one marketplace may have the new one.
  if ([collections, shipping].some((a) => a && !a.sure)) {
    blockers.push('Couldn’t read the shop’s shipping options just now. Try again in a moment.');
  } else if (certain.length && !options.some((o) => common.includes(o.coord)) && !blockers.length) {
    const why = common.map((c) => unsure.get(c)).find(Boolean);
    notFrom(why ? `This TV can’t work out what delivery costs: ${why}. So it can’t say what the order would come to.` : 'This shop lists no shipping option that covers everything in your cart, so it can’t be ordered from here.');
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

  return { lines, changes, blockers, shopCant, unstated: unclear[0] ?? '', options, shopName: (profile ? parseProfile(profile)?.name : '') || '', preferences, route, inbox: inbox.state === 'ok' ? inbox.relays : [], expiry };
}

/** Just the shop's payment wishes, read again right before paying its lightning address. */
export async function freshPreferences(merchant: string, deps: FreshDeps): Promise<{ payment: Preferences['payment']; lightning: string } | null> {
  const a = await deps.mailbox.ask([...new Set([...deps.relays, ...deps.directories])], [{ kinds: [KIND.PROFILE], authors: [merchant] }]);
  const profile = a.events.filter((e) => e.kind === KIND.PROFILE && e.pubkey === merchant).sort((x, y) => y.created_at - x.created_at)[0];
  return profile ? { payment: paymentPreference(profile), lightning: lightningOf(profile) } : null;
}

/** The lines with the buyer's answer about the unstated one filled in. null: not answered yet. */
export function linesAs(c: Pick<Checkup, 'lines' | 'unstated'>, posted: boolean | null): CartLine[] | null {
  if (!c.unstated) return c.lines;
  return posted === null ? null : c.lines.map((l) => (l.address === c.unstated ? { ...l, format: posted ? 'physical' as const : 'digital' as const } : l));
}

/** The shipping options that cover everything to be posted, given that answer. */
export function optionsFor(c: Pick<Checkup, 'lines' | 'unstated' | 'options'>, posted: boolean | null): ShippingOption[] {
  const common = commonShippingCoords(linesAs(c, posted) ?? []);
  return c.options.filter((o) => common.includes(o.coord));
}
