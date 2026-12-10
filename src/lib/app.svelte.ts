/**
 * The app's shared state: config, router, catalogue, cart, orders, saved addresses, signer and
 * the dry-run / live switch. Screens read from here; all side effects go through the modules it wires up.
 */
import type { EventTemplate } from 'nostr-tools/core';
import { readConfig } from './config';
import { canDictate } from './dictation';
import { AddressBook, localAddressStore } from './market/addresses';
import { Cart, localCartStore } from './market/cart';
import { Catalog } from './market/catalog';
import { Dispatcher, type Mode } from './market/dispatch';
import { Faces, localFaceStore, type Face } from './market/faces';
import { Favourites, localFavouriteStore } from './market/favourites';
import { localHistoryStore, OrderHistory, ordersOf, type OrderRecord } from './market/history';
import { OnlyWindow } from './market/lock';
import { KIND, type Market, type MerchantProfile, type Product } from './market/model';
import { Orders } from './market/orders';
import { parseProfile } from './market/parse';
import { approxFiat, fetchRates, formatListed, formatSats, satsToFiat, toSats, type Rates } from './market/price';
import { applyReorder, describeIssue, prepareReorder, type ReorderPlan } from './market/reorder';
import { shareNote } from './market/share';
import { localSkipStore } from './market/updates';
import { Router } from './nav/router.svelte';
import { ORDERING } from './ordering';
import { phoneLink } from './market/phone';
import { makeMailbox } from './nostr/mailbox';
import { localListStore } from './nostr/inbox';
import { publishToRelays, queryRelays, warmUp } from './nostr/relays';
import { isSavedSession, resumeSession, type RemoteSigner, type SavedSession } from './nostr/signer';

export interface Toast { id: number; text: string; tone: 'info' | 'ok' | 'error' }

const SESSION_KEY = 'sofa-market:signer';
/** How often to look for anything an order still has to send (it may have been interrupted). */
const RESUME_EVERY_MS = 60_000;
/** Used as the buyer in DRY RUN previews when nobody has signed in. */
export const PREVIEW_BUYER = '0'.repeat(64);

export class AppState {
  config = readConfig(import.meta.env);
  router = new Router();
  catalog = new Catalog({ relays: this.config.readRelays, marketRelays: this.config.marketRelays, query: queryRelays, curatorPubkey: this.config.curatorPubkey });

  cart = new Cart(localCartStore());
  /** Bumped on every cart change so screens re-read `cart`. */
  cartTick = $state(0);
  history = new OrderHistory(localHistoryStore());
  historyTick = $state(0);
  #window = new OnlyWindow();
  /** Whether this is the one window that may show and change the cart and orders: until it is, they aren't even read. */
  ordersHere = $state<'asking' | 'yes' | 'no'>('asking');
  /** Saved delivery addresses: ciphertext only, locked to the signed-in key (see market/addresses). */
  addresses = new AddressBook(localAddressStore());
  addressTick = $state(0);

  /** Favourite shops: on this TV only, signed in or not. */
  favourites = new Favourites(localFavouriteStore());
  favouriteTick = $state(0);

  /** Shops' names and pictures for lists: remembered on this TV, refreshed as relays answer. */
  faces = new Faces({ ask: (pubkeys, found) => this.askProfiles(pubkeys, found), store: localFaceStore(), onChange: () => this.facesChanged() });
  faceTick = $state(0);
  #faceFrame = 0;

  dispatcher = new Dispatcher();
  /** Always 'dry-run' at start-up: live mode is never remembered. */
  mode = $state<Mode>('dry-run');

  signer: RemoteSigner | null = null;
  userPubkey = $state('');
  #session = 0;

  rates = $state<Rates>({});
  /** When those rates were made, in Unix seconds: an order is never priced with old ones. */
  ratesAt = 0;

  /**
   * Everything about placing an order and what follows (see market/orders). Only made in a build
   * that can order, like the screens that use it: otherwise none of it is in the app at all.
   */
  orders = (ORDERING ? new Orders({
    dispatcher: this.dispatcher,
    history: this.history,
    mailbox: makeMailbox(),
    relays: this.config.readRelays,
    marketRelays: this.config.marketRelays,
    directories: this.config.profileRelays,
    // Asked again for every order, never the answer from a moment ago.
    check: (address) => this.catalog.check(address, Date.now(), 0),
    skipStore: localSkipStore(),
    listStore: localListStore(),
    fetch: (input, init) => fetch(input, init),
    account: () => (this.signer && this.userPubkey ? { signer: this.signer, pubkey: this.userPubkey } : null),
    rates: () => ({ rates: this.rates, at: this.ratesAt }),
    refreshRates: async () => { await this.fetchRates(); return { rates: this.rates, at: this.ratesAt }; },
    onChange: () => { this.historyTick++; },
  }) : undefined) as Orders;
  fiat = $state(this.config.fiatCurrency);

  /** Whether Sofa is there to listen for a voice search. */
  dictation = $state(false);

  toasts = $state<Toast[]>([]);
  #toastId = 0;

  constructor() {
    // With ordering off there is nothing to sign, so the phone's signer isn't even contacted.
    // A note store from a test build that was never given out: one open order at a time made it unneeded.
    try { localStorage.removeItem('sofa-market:journal'); } catch { /* nothing kept */ }
    if (!ORDERING) return;
    this.followSession();
  }

  start(): void {
    const q = new URLSearchParams(location.search).get('q')?.trim();
    this.router.start(window, q ? { name: 'search', query: q.slice(0, 120) } : undefined);
    warmUp([...this.config.profileRelays, ...this.config.readRelays]);
    void this.refreshRates();
    void this.refreshDictation();
    if (!ORDERING) return;
    // Another window signed out, or in with another key (null: its storage was cleared).
    window.addEventListener('storage', (e) => { if (e.key === SESSION_KEY || e.key === null) this.followSession(); });
    void this.openOrders();
  }

  /** Read the orders and the cart, if no other window has them. */
  async openOrders(): Promise<void> {
    if (!(await this.#window.claim())) { this.ordersHere = 'no'; return; }
    this.history.open(this.#window);
    this.cart.open(this.#window);
    this.ordersHere = 'yes';
    this.historyChanged();
    this.cartChanged();
    // The power went after an order was saved and before its cart was emptied? Empty it now.
    for (const merchant of this.cart.byMerchant().keys()) {
      const rev = this.cart.revision(merchant);
      if (this.history.spent(rev) && this.cart.clearOrdered(merchant, rev)) this.cartChanged();
    }
    // Finish whatever was interrupted: an order on its way out, a receipt still owed.
    void this.orders.work();
    setInterval(() => void this.orders.work(), RESUME_EVERY_MS);
  }

  async refreshDictation(): Promise<void> {
    this.dictation = await canDictate((input, init) => fetch(input, init));
  }

  async refreshRates(): Promise<void> {
    try { await this.fetchRates(); } catch { /* fiat display just stays off */ }
  }
  private async fetchRates(): Promise<void> {
    const { rates, at } = await fetchRates();
    this.rates = rates;
    this.ratesAt = at;
  }

  toast(text: string, tone: Toast['tone'] = 'info'): void {
    const id = ++this.#toastId;
    this.toasts = [...this.toasts, { id, text, tone }];
    setTimeout(() => { this.toasts = this.toasts.filter((t) => t.id !== id); }, tone === 'error' ? 7000 : 4000);
  }

  // --- prices -------------------------------------------------------------------------------
  sats(p: Pick<Product, 'price'>): number | null {
    return toSats(p.price, this.rates);
  }
  priceMain(p: Pick<Product, 'price'> & { per?: string }): string {
    const s = this.sats(p);
    return `${s === null ? formatListed(p.price) : formatSats(s)}${p.per === 'recurring' ? ', recurring' : p.per ? ` / ${p.per}` : ''}`;
  }
  /** Secondary line: the fiat equivalent (or the listed fiat price). */
  priceSub(p: Pick<Product, 'price'>): string {
    if (p.price.currency !== 'SATS' && p.price.currency !== 'BTC') return `listed at ${formatListed(p.price)}`;
    if (!this.fiat) return '';
    const s = this.sats(p);
    const f = s === null ? null : satsToFiat(s, this.fiat, this.rates);
    return f === null ? '' : approxFiat(f, this.fiat);
  }
  satsWithFiat(sats: number): string {
    const f = this.fiat ? satsToFiat(sats, this.fiat, this.rates) : null;
    const approx = f === null ? '' : approxFiat(f, this.fiat);
    return approx ? `${formatSats(sats)} (${approx})` : formatSats(sats);
  }

  // --- cart ---------------------------------------------------------------------------------
  cartChanged(): void { this.cartTick++; }
  historyChanged(): void { this.historyTick++; }
  /** The orders of whoever is signed in, and nobody else's. */
  myOrders(): OrderRecord[] { void this.historyTick; return ordersOf(this.history.records, this.userPubkey, PREVIEW_BUYER); }
  myOrder(orderId: string): OrderRecord | undefined { return this.myOrders().find((r) => r.orderId === orderId); }
  /** The signed-in buyer's open order, or '': only one at a time. */
  openOrder(): string { void this.historyTick; return this.userPubkey ? this.orders?.openOrder(this.userPubkey) ?? '' : ''; }
  /** The order being placed with this shop at the moment, or ''. */
  placingWith(merchant: string): string { void this.historyTick; return this.orders?.underWay(merchant, this.userPubkey || PREVIEW_BUYER) ?? ''; }
  addressesChanged(): void { this.addressTick++; }

  // --- favourite shops ----------------------------------------------------------------------
  toggleFavourite(shop: { pubkey: string; market: Market; name: string; picture: string }): void {
    try {
      const saved = this.favourites.toggle(shop);
      this.favouriteTick++;
      this.toast(saved ? 'Shop saved on this TV' : 'Shop removed from your favourites', 'ok');
    } catch (e) {
      this.toast(`Not saved: ${(e as Error).message}`, 'error');
    }
  }

  // --- shops' names and pictures ------------------------------------------------------------
  face(pubkey: string): Face { void this.faceTick; return this.faces.get(pubkey); }
  /** Its real name if we have one ('' otherwise, never a stand-in): what a favourite is saved with. */
  shopName(pubkey: string): string { const f = this.face(pubkey); return f.status === 'known' ? f.name : ''; }

  private async askProfiles(pubkeys: string[], found: (p: MerchantProfile, at: number) => void): Promise<void> {
    const waiting = new Set(pubkeys);
    await queryRelays([...new Set([...this.config.readRelays, ...this.config.profileRelays])], { kinds: [KIND.PROFILE], authors: pubkeys }, {
      onEvent: (ev) => { const p = parseProfile(ev); if (p) { waiting.delete(p.pubkey); found(p, ev.created_at); } },
      enough: () => !waiting.size,
    });
  }

  /** Names arrive in bursts: repaint once per frame, and keep the favourites' copies fresh too. */
  private facesChanged(): void {
    if (this.#faceFrame) return;
    this.#faceFrame = requestAnimationFrame(() => {
      this.#faceFrame = 0;
      this.faceTick++;
      const known = this.favourites.shops.map((f) => [f.pubkey, this.faces.get(f.pubkey)] as const).filter(([, f]) => f.status === 'known');
      try { if (this.favourites.refresh(new Map(known))) this.favouriteTick++; } catch { /* keep what we had */ }
    });
  }

  // --- signer -------------------------------------------------------------------------------
  /** Call this before waiting for anything, and what it returns afterwards: is it still the same person's turn? */
  samePerson(): () => boolean {
    const session = this.#session;
    return () => session === this.#session;
  }

  adopt(signer: RemoteSigner, saved: SavedSession, persist = true): void {
    if (this.userPubkey !== saved.userPubkey) {
      this.#session++;
      this.orders?.forget();
      this.router.closeDialogs();
    }
    this.signer = signer;
    this.userPubkey = saved.userPubkey;
    if (persist) localStorage.setItem(SESSION_KEY, JSON.stringify(saved));
  }

  /** Be signed in as whoever the stored session says, in every window at once. */
  private followSession(): void {
    let saved: unknown = null;
    try { saved = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null'); } catch { /* as if there were none */ }
    const next = isSavedSession(saved) ? saved : null;
    if ((next?.userPubkey ?? '') === this.userPubkey) return;
    if (this.userPubkey) void this.leave();
    try { if (next) this.adopt(resumeSession(next), next, false); } catch { /* not a session we can use */ }
  }

  async signOut(): Promise<void> {
    localStorage.removeItem(SESSION_KEY);
    await this.leave();
  }

  private async leave(): Promise<void> {
    const leaving = this.signer;
    this.signer = null;
    this.userPubkey = '';
    this.#session++;
    this.orders?.forget();
    this.setMode('dry-run');
    // What is on screen, or typed in at checkout, was theirs.
    this.toasts = [];
    if (['checkout', 'orders', 'order'].includes(this.router.current.screen.name)) this.router.tabTo({ name: 'home' });
    else this.router.closeDialogs();
    try { await leaving?.close?.(); } catch { /* ignore */ }
  }

  // --- dry run / live -----------------------------------------------------------------------
  setMode(mode: Mode, confirmed = false): void {
    if (mode === 'live') this.dispatcher.goLive(confirmed); else this.dispatcher.goDryRun();
    this.mode = this.dispatcher.mode;
  }

  /**
   * "Buy on your phone": a QR code for the listing, as it is now. It is checked first, so a code
   * never leads to something the shop has since taken down. Nothing is signed or sent.
   */
  async openOnPhone(p: Product): Promise<void> {
    const here = this.router.current;
    let now: Product | null, unchecked = true;
    try {
      const c = await Promise.race([this.catalog.check(p.address), new Promise<never>((_, no) => setTimeout(no, 4000))]);
      now = c.product;
      unchecked = !c.sure;
    } catch {
      // Not answered in time, or not by everyone: say so, unless we have since heard that it's gone.
      now = this.catalog.cached(p.address) ?? (this.catalog.withdrawn(p.address) ? null : p);
    }
    // They went elsewhere while it was being checked.
    if (this.router.current !== here || this.router.dialogs.length) return;
    if (!now) { this.toast('The shop has taken this listing down.', 'error'); return; }
    this.router.openDialog({ kind: 'phone', product: now.title, address: now.address, pubkey: now.pubkey, unchecked, ...phoneLink(now, this.config.readRelays) });
  }

  /** Share a product as a kind 1 note: only from the Share button. Dry run shows it instead. */
  async share(p: Product): Promise<{ mode: Mode; ok: number; note: EventTemplate }> {
    const note = shareNote(p, this.priceMain(p), Date.now() / 1000, this.config.readRelays.slice(0, 2));
    return { ...(await this.dispatcher.shareNote(note, this.signer, publishToRelays, this.config.noteRelays)), note };
  }

  /**
   * "Buy again": the order's items, at their latest listing, back in that shop's cart, then the
   * cart opens. Anything gone, sold out, short or re-priced is spelled out first. It never
   * places an order: checkout (and its confirmations) still does that.
   */
  async buyAgain(r: OrderRecord): Promise<void> {
    const same = this.samePerson();
    let plan: ReorderPlan;
    try {
      plan = await prepareReorder(r, (addresses) => this.catalog.byAddresses(addresses));
    } catch (e) {
      if (same()) this.toast(`Couldn’t check the shop’s listings: ${(e as Error).message}`, 'error');
      return;
    }
    if (!same()) return;
    const issues = plan.issues.map((i) => `• ${describeIssue(i)}`).join('\n');
    const fill = () => {
      if (!same()) return;
      const n = applyReorder(this.cart, plan);
      this.cartChanged();
      this.router.tabTo({ name: 'cart' });
      this.toast(`In your cart: ${n} item${n === 1 ? '' : 's'} from this order. Nothing is ordered until you check out.`, 'ok');
    };
    if (!plan.add.length) {
      this.router.openDialog({
        kind: 'confirm', title: 'Can’t buy this again', body: `${issues}\nNothing was added to your cart.`,
        confirmLabel: 'Visit the shop', cancelLabel: 'Close', onConfirm: () => { if (same()) this.router.push({ name: 'shop', pubkey: r.merchant }); },
      });
    } else if (plan.issues.length) {
      this.router.openDialog({
        kind: 'confirm', title: 'Some things have changed', body: `${issues}\nThe rest goes in your cart at today’s prices. Nothing is ordered until you check out.`,
        confirmLabel: 'Add to cart', onConfirm: fill,
      });
    } else fill();
  }
}

export const app = new AppState();

export const shortKey = (pubkey: string): string => `${pubkey.slice(0, 8)}…${pubkey.slice(-4)}`;
