/**
 * A whole little market in memory: relays, a shop, a buyer with a phone, and a payment provider.
 * Nothing here opens a connection. (helpers/servers does the same over real sockets on 127.0.0.1.)
 */
import { matchFilter, type Filter } from 'nostr-tools/filter';
import type { NostrEvent } from 'nostr-tools/core';
import { generateSecretKey } from 'nostr-tools/pure';
import { Cart, type CartLine } from '../../src/lib/market/cart';
import { Dispatcher } from '../../src/lib/market/dispatch';
import type { Checkup } from '../../src/lib/market/fresh';
import { OrderHistory, stepOf, unresolvedOf, type Step, type OrderRecord, type PaymentAttempt, type Saved } from '../../src/lib/market/history';
import type { OrderDraft, Delivery } from '../../src/lib/market/order';
import { Orders, type OrderDeps, type OrderForm, type PlaceResult } from '../../src/lib/market/orders';
import { parseProduct } from '../../src/lib/market/parse';
import { Catalog } from '../../src/lib/market/catalog';
import type { Answers, Delivery as Handed, Ear, Mailbox, SignLogin } from '../../src/lib/nostr/mailbox';
import { makeQuery } from '../../src/lib/nostr/query';
import { SafetyError } from '../../src/lib/nostr/giftwrap';
import { MERCHANT, MERCHANT_SK, delivery, fakeSigner, signed, type FakeSigner } from './fakes';
import { makeInvoice } from './invoice';
import { shopOpens, wrapFrom } from './shop';

export const NOW = 1_765_000_000;
export const READ = ['wss://read-one.example', 'wss://read-two.example'];
/** The one a marketplace runs. */
export const MARKET = READ[1]!;
export const DIRECTORY = 'wss://directory.example';
export const SHOP_INBOX = ['wss://shop-inbox.example', 'wss://shop-inbox-two.example'];
export const MY_INBOX = 'wss://my-inbox.example', MY_SECOND = 'wss://my-second-inbox.example';
export const SHIP = `30406:${MERCHANT}:post`;
export const MUG = `30402:${MERCHANT}:mug`;
export const ORDER_ID = '7c1f2f0e-0000-4000-8000-000000000001';

export interface RelayDouble { events: NostrEvent[]; down?: boolean; /** Nobody reads here without a login. */ wantsLogin?: boolean; /** Has more than this TV will read. */ cut?: boolean; refuses?: string; /** Takes it in, but its answer never comes, and it doesn't keep it. */ unanswered?: boolean; /** Keeps it, but its answer is lost on the way back. */ ackLost?: boolean; asked: unknown[]; received: NostrEvent[] }

export const listing = (tags: string[][] = [], d = 'mug', at = NOW - 1000): NostrEvent => signed(MERCHANT_SK, 30402, [
  ['d', d], ['title', 'Hand-thrown mug'], ['price', '21000', 'SATS'], ['type', 'simple', 'physical'], ['stock', '5'], ['shipping_option', SHIP, '500'], ...tags,
], '', at);
export const without = (ev: NostrEvent, ...names: string[]): NostrEvent => signed(MERCHANT_SK, ev.kind, ev.tags.filter((t) => !names.includes(t[0]!)), ev.content, ev.created_at);
export const shippingEvent = (tags: string[][] = [['country', 'GB', 'DE']], price = ['2000', 'SATS']): NostrEvent => signed(MERCHANT_SK, 30406, [['d', 'post'], ['title', 'Post'], ['price', ...price], ['service', 'standard'], ...tags], '', NOW - 1000);
export const profile = (tags: string[][] = [], meta: object = { name: 'Mug shop', lud16: 'shop@wallet.example' }, at = NOW - 1000): NostrEvent => signed(MERCHANT_SK, 0, tags, JSON.stringify(meta), at);
export const inboxList = (sk: Uint8Array, relays: string[], at = NOW - 1000): NostrEvent => signed(sk, 10050, relays.map((r) => ['relay', r]), '', at);

export class World {
  now = NOW;
  relays = new Map<string, RelayDouble>();
  buyerSk = generateSecretKey();
  phone: FakeSigner = fakeSigner(this.buyerSk);
  /** What the TV's browser storage holds: survives `restart()`. */
  disk = new Map<string, string>();
  requests: string[] = [];
  provider: { metadata: string; min: number; max: number; /** Every invoice it made, oldest first. `proof`: what it answers once settled ('' = no proof). */ invoices: { preimage: string; settled: boolean; proof?: string }[]; verify: boolean; down: boolean; callback: string; invoice?: string } = {
    metadata: '[["text/plain","Mug shop"]]', min: 1000, max: 1e12, invoices: [], verify: true, down: false, callback: 'https://pay.provider.example/cb',
  };
  signedIn = true;
  /** Called before each delivery: throw to pull the plug there. */
  beforePut: (relay: string, wrap: NostrEvent) => void = () => {};
  storageFull = false;
  rates = { rates: { USD: 100_000 } as Record<string, number>, at: NOW };
  refreshed: Record<string, number> | null = { USD: 100_000 };
  lud16Payment: OrderDeps['lud16Payment'];
  orders!: Orders;
  deps!: OrderDeps;
  check!: OrderDeps['check'];
  history!: OrderHistory;
  dispatcher!: Dispatcher;

  constructor() {
    for (const url of [...READ, DIRECTORY, ...SHOP_INBOX, MY_INBOX, MY_SECOND]) this.relays.set(url, { events: [], asked: [], received: [] });
    this.publish(READ, listing(), shippingEvent(), profile(), inboxList(MERCHANT_SK, SHOP_INBOX));
    this.publish([DIRECTORY], inboxList(this.buyerSk, [MY_INBOX]));
    this.restart();
    this.dispatcher.goLive(true);
  }

  relay(url: string): RelayDouble { return this.relays.get(url)!; }
  /** Put public events on relays, replacing older versions of the same address. */
  publish(urls: string[], ...events: NostrEvent[]): void {
    const key = (e: NostrEvent) => (e.kind === 0 || e.kind === 10050 ? `${e.kind}:${e.pubkey}` : e.kind >= 30000 ? `${e.kind}:${e.pubkey}:${e.tags.find((t) => t[0] === 'd')?.[1]}` : e.id);
    for (const url of urls) for (const e of events) { const r = this.relay(url); r.events = [...r.events.filter((x) => key(x) !== key(e)), e]; }
  }
  drop(kind: number, pubkey = MERCHANT): void { for (const r of this.relays.values()) r.events = r.events.filter((e) => e.kind !== kind || e.pubkey !== pubkey); }

  /** Connections to the buyer's own inbox: how many are open, and a way to cut them all. */
  lines = new Set<string>();
  /** Listeners on the buyer's own inbox that are still open, and the connections they have (by relay). */
  ears = 0;
  earLines = new Set<string>();
  /** Runs once a listener has started. */
  onListen?: () => Promise<void>;
  private async listen(relays: string[], filters: Filter[], login: SignLogin): Promise<Ear> {
    const matching = (url: string) => (this.relays.get(url)?.events ?? []).filter((e) => filters.some((f) => matchFilter(f, e))).map((e) => e.id);
    const before = new Set(relays.flatMap(matching));
    let broken = false, over = false;
    for (const url of relays) {
      const r = this.relays.get(url);
      if (!r || r.down) { broken = true; continue; }
      if (r.wantsLogin && !this.earLines.has(url)) {
        try { await login({ kind: 22242, created_at: this.now, content: '', tags: [['relay', url], ['challenge', 'x']] }); } catch { broken = true; continue; }
      }
      this.earLines.add(url);
    }
    this.ears++;
    await this.onListen?.();
    return {
      heard: () => relays.flatMap(matching).filter((id) => !before.has(id)),
      broken: () => broken || relays.some((u) => this.relays.get(u)?.down),
      close: () => { if (!over) { over = true; this.ears--; } },
    };
  }
  private async ask(relays: string[], filters: Filter[], login?: SignLogin | null, lines?: Set<string>): Promise<Answers> {
      let cut = false;
      const events = new Map<string, NostrEvent>(), answered: string[] = [], failed: { url: string; reason: string }[] = [];
      for (const url of relays) {
        const r = this.relays.get(url);
        if (!r || r.down) { failed.push({ url, reason: 'connection failed' }); continue; }
        if (r.wantsLogin && !lines?.has(url)) {
          if (!login) { failed.push({ url, reason: 'auth-required: log in first' }); continue; }
          try { await login({ kind: 22242, created_at: this.now, content: '', tags: [['relay', url], ['challenge', 'x']] }); } catch (e) { failed.push({ url, reason: (e as Error).message }); continue; }
        }
        lines?.add(url);
        r.asked.push(...filters);
        // Newest first, and no more than a filter's `limit`, as a relay does.
        for (const f of filters) for (const e of r.events.filter((x) => matchFilter(f, x)).sort((a, b) => b.created_at - a.created_at).slice(0, f.limit ?? Infinity)) events.set(e.id, e);
        answered.push(url);
        cut ||= !!r.cut;
      }
      return { events: [...events.values()], asked: relays.length, answered, failed, cut };
  }
  mailbox: Mailbox = {
    ask: (relays, filters) => this.ask(relays, filters),
    ownInbox: () => ({
      read: (relays, filters, login) => this.ask(relays, filters, login, this.lines),
      listen: (relays, filters, login) => this.listen(relays, filters, login),
      rest: () => { if (!this.ears) { this.lines.clear(); this.earLines.clear(); } },
      close: () => { this.lines.clear(); this.earLines.clear(); },
    }),
    put: async (relays, wrap, ready = () => true) => {
      if (wrap.kind !== 1059) throw new SafetyError('not a wrap');
      const accepted: string[] = [], refused: Handed['refused'] = [];
      for (const url of relays) {
        this.beforePut(url, wrap);
        const r = this.relays.get(url);
        if (!r || r.down) { refused.push({ url, reason: 'connection failed' }); continue; }
        if (!ready()) { refused.push({ url, reason: 'stopped' }); continue; }
        r.received.push(wrap);
        if (r.unanswered) { refused.push({ url, reason: 'publish timed out', unclear: true }); continue; }
        if (r.ackLost) { if (!r.events.some((e) => e.id === wrap.id)) r.events.push(wrap); refused.push({ url, reason: 'publish timed out', unclear: true }); continue; }
        if (r.refuses) { refused.push({ url, reason: r.refuses }); continue; }
        if (!r.events.some((e) => e.id === wrap.id)) r.events.push(wrap);
        accepted.push(url);
      }
      return { accepted, refused };
    },
  };

  fetch = (async (input: string) => {
    this.requests.push(input);
    const p = this.provider, url = new URL(input);
    if (p.down) throw new TypeError('Failed to fetch');
    const json = (body: unknown) => new Response(JSON.stringify(body));
    if (url.pathname.startsWith('/.well-known/lnurlp/')) return json({ tag: 'payRequest', callback: p.callback, minSendable: p.min, maxSendable: p.max, metadata: p.metadata, commentAllowed: 200 });
    if (url.pathname === '/cb') {
      const n = p.invoices.length, preimage = `${n + 21}`.repeat(32);
      p.invoices.push({ preimage, settled: false });
      const pr = p.invoice ?? makeInvoice({ sats: Number(url.searchParams.get('amount')) / 1000, preimage, metadata: p.metadata, at: this.now, expiry: 600 });
      return json({ pr, ...(p.verify ? { verify: `https://pay.provider.example/verify/${n}` } : {}) });
    }
    if (url.pathname.startsWith('/verify/')) { const i = p.invoices[Number(url.pathname.slice(8))]!; return json({ status: 'OK', settled: i.settled, preimage: i.settled ? i.proof ?? i.preimage : null }); }
    throw new Error(`Nothing at ${input}`);
  }) as unknown as typeof fetch;

  /** Turn the TV off and on: only what is on disk comes back, and practice mode is on again. */
  restart(): void {
    const store = {
      load: () => JSON.parse(this.disk.get('orders') ?? 'null') as unknown,
      save: (r: Saved) => { if (this.storageFull) throw new Error('QuotaExceededError'); this.disk.set('orders', JSON.stringify(r)); },
    };
    // The app's own catalogue, asking these relays.
    const catalog = new Catalog({
      relays: READ, marketRelays: [MARKET], query: makeQuery(async (url) => {
        const r = this.relay(url);
        if (r.down) throw new Error('connection failed');
        return { subscribe: (filters, on) => { queueMicrotask(() => { for (const e of r.events) if (filters.some((f) => matchFilter(f, e))) on.onevent(e); on.oneose(); }); return { close() {} }; } };
      }),
    });
    this.check = (address) => catalog.check(address, Date.now(), 0);
    const skip = { load: (who: string) => JSON.parse(this.disk.get(`skip:${who}`) ?? '[]') as unknown, save: (who: string, ids: string[]) => { this.disk.set(`skip:${who}`, JSON.stringify(ids)); } };
    const listStore = { load: (who: string) => JSON.parse(this.disk.get(`list:${who}`) ?? 'null') as unknown, save: (who: string, list: unknown) => { this.disk.set(`list:${who}`, JSON.stringify(list)); } };
    this.history = new OrderHistory(store).open({ held: true });
    this.dispatcher = new Dispatcher(true, { now: () => this.now });
    this.deps = {
      dispatcher: this.dispatcher, history: this.history, mailbox: this.mailbox, relays: READ, marketRelays: [MARKET], directories: [DIRECTORY], fetch: this.fetch, skipStore: skip, listStore,
      check: this.check,
      account: () => (this.signedIn ? { signer: this.phone, pubkey: this.phone.pubkey } : null),
      rates: () => this.rates,
      refreshRates: async () => { if (!this.refreshed) throw new Error('offline'); this.rates = { rates: this.refreshed, at: this.now }; return this.rates; },
      now: () => this.now, lud16Payment: this.lud16Payment,
    };
    this.orders = new Orders(this.deps);
  }

  // --- the buyer ---
  cartLines: CartLine[] = this.linesFor(listing());
  linesFor(...events: NostrEvent[]): CartLine[] { const c = new Cart(); for (const e of events) c.add(parseProduct(e, NOW)!); return c.lines; }
  form(over: Partial<OrderForm> = {}): OrderForm { return { orderId: ORDER_ID, merchant: MERCHANT, shipping: SHIP, delivery: { ...delivery, country: 'GB' } as Delivery, note: 'Blue if you have it', posted: null, ...over }; }
  checkUp(): Promise<Checkup> { return this.orders.checkUp(MERCHANT, this.cartLines); }
  async draft(form = this.form()): Promise<OrderDraft> {
    const c = await this.checkUp();
    return this.orders.draft(form, c, await this.orders.ratesFor([...c.lines, ...c.options]), this.phone.pubkey);
  }
  async place(form = this.form(), orHere = false): Promise<PlaceResult> { return this.orders.place(form, await this.draft(form), this.cartLines, orHere); }
  get record(): OrderRecord { return this.history.get(ORDER_ID)!; }
  /** What the order's page would show. */
  get step(): Step { return stepOf(this.record, this.now); }
  /** "Show code to pay": 'code' if one is shown, else why not ('' when the order says it, such as a cancellation). */
  async show(): Promise<string> { const r = await this.orders.show(ORDER_ID); return 'until' in r ? 'code' : r.problem; }
  /** The invoice a buyer would see as a code to scan, and the latest one, shown or not. */
  get due(): PaymentAttempt | null { return this.step === 'pay' ? unresolvedOf(this.record)[0]! : null; }
  get current(): PaymentAttempt | undefined { return this.record.attempts.at(-1); }
  /** The buyer's wallet pays: the latest invoice of the provider's, unless another is named. */
  pay(n = this.provider.invoices.length - 1, proof?: string): void { Object.assign(this.provider.invoices[n]!, { settled: true, proof }); }

  // --- the shop ---
  /** Everything in the shop's inbox, opened with the shop's key, oldest first. */
  async shopReads() {
    const wraps = new Map(SHOP_INBOX.flatMap((u) => this.relay(u).events.filter((e) => e.kind === 1059)).map((e) => [e.id, e]));
    const opened = await Promise.all([...wraps.values()].map(shopOpens));
    return opened.sort((a, b) => a.rumor.created_at - b.rumor.created_at);
  }
  async shopSays(t: Parameters<typeof wrapFrom>[0], sk?: Uint8Array): Promise<void> {
    this.relay(MY_INBOX).events.push(await wrapFrom(t, this.phone.pubkey, sk));
  }
}
