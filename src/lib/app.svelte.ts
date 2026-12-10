/**
 * The app's shared state: config, router, catalogue, cart, orders, saved addresses, signer and
 * the dry-run / live switch. Screens read from here; all side effects go through the modules it wires up.
 */
import { readConfig } from './config';
import { canDictate } from './dictation';
import { AddressBook, localAddressStore } from './market/addresses';
import { conduitAdapter } from './market/adapters';
import type { PlannedEvent } from './market/adapters/types';
import { Cart, localCartStore } from './market/cart';
import { Catalog, merged, type Listings } from './market/catalog';
import type { CheckoutDeps } from './market/checkout';
import { Dispatcher, type Mode, type SendContext, type SentEvent } from './market/dispatch';
import { isProfile, localAccountStore, NO_PROFILE, parseAccount, type Account, type Kept } from './market/account';
import { isPublicKey } from './nostr/keys';
import { Faces, localFaceStore, type Face } from './market/faces';
import { Favourites, localFavouriteStore } from './market/favourites';
import { localHistoryStore, OrderHistory, type OrderRecord } from './market/history';
import { inStock, KIND, type Market, type MerchantProfile, type Product } from './market/model';
import { localPlaceStore, type Filters } from './market/filters';
import { Place } from './market/place.svelte';
import { localShelfStore } from './market/saved';
import { Looks, memoryHistory, openHistory } from './suggest/history';
import { canSuggest, PLENTY, Suggester } from './suggest/suggestions';
import { newSeed, Visit, VISIT_MS } from './market/visit.svelte';
import { parseProfile } from './market/parse';
import { approxFiat, fetchRates, formatListed, formatSats, satsToFiat, toSats, type Rates } from './market/price';
import { applyReorder, describeIssue, prepareReorder, type ReorderPlan } from './market/reorder';
import { shareNote } from './market/share';
import { focusedKey } from './nav/focus';
import { Router } from './nav/router.svelte';
import { ORDERING } from './ordering';
import { phoneLink } from './market/phone';
import { publishToRelays, queryRelays, relaysFromList, warmUp } from './nostr/relays';
import { isSavedSession, resumeSession, type RemoteSigner, type SavedSession } from './nostr/signer';
import { checkSettled, requestInvoice } from './pay/lnurl';

export interface Toast { id: number; text: string; tone: 'info' | 'ok' | 'error' }

const SESSION_KEY = 'sofa-market:signer';
/** With ordering off: who signed in, and nothing else (no signer, no client secret). */
/** How many keys' profile lookups a session remembers (so a key isn't asked about twice). */
const MAX_ACCOUNT_OUTCOMES = 16;
const IDENTITY_KEY = 'sofa-market:identity';
const isKey = isPublicKey;
/** Used as the buyer in DRY RUN previews when nobody has signed in. */
export const PREVIEW_BUYER = '0'.repeat(64);

/** Reviewers asked about in one question. */
const REVIEWER_BATCH = 150;

export class AppState {
  config = readConfig(import.meta.env);
  router = new Router();
  catalog = new Catalog({ relays: this.config.readRelays, marketRelays: this.config.marketRelays, query: queryRelays, curatorPubkey: this.config.curatorPubkey });

  /** Where they are, and which delivery filters are on. */
  place = new Place(this.catalog, localPlaceStore(), this.config.country);
  #visit: Visit | null = null;

  cart = new Cart(localCartStore());
  /** Bumped on every cart change so screens re-read `cart`. */
  cartTick = $state(0);
  history = new OrderHistory(localHistoryStore());
  historyTick = $state(0);
  /** Saved delivery addresses: ciphertext only, locked to the signed-in key (see market/addresses). */
  addresses = new AddressBook(localAddressStore());
  addressTick = $state(0);

  /** Favourite shops: on this TV only, signed in or not. */
  favourites = new Favourites(localFavouriteStore());
  favouriteTick = $state(0);

  /** Shops' names and pictures for lists: remembered on this TV, refreshed as relays answer. */
  faces = new Faces({ ask: (pubkeys, found) => this.askProfiles(pubkeys, found), store: localFaceStore(), onChange: () => this.facesChanged() });
  faceTick = $state(0);
  /** Bumped (at most every tenth of a second) when there is news of listings or deletions. */
  newsTick = $state(0);
  #newsTimer: ReturnType<typeof setTimeout> | undefined;
  #faceFrame = 0;

  dispatcher = new Dispatcher();
  /** Always 'dry-run' at start-up: live mode is never remembered. */
  mode = $state<Mode>('dry-run');

  signer: RemoteSigner | null = null;
  userPubkey = $state('');

  rates = $state<Rates>({});
  fiat = $state(this.config.fiatCurrency);

  /** Whether Sofa is there to listen for a voice search. */
  dictation = $state(false);

  toasts = $state<Toast[]>([]);
  #toastId = 0;

  constructor() {
    this.catalog.listen(() => { this.#newsTimer ??= setTimeout(() => { this.#newsTimer = undefined; this.newsTick++; }, 100); });
    if (ORDERING) {
      try {
        const saved = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null') as unknown;
        if (isSavedSession(saved)) this.adopt(resumeSession(saved), saved, false);
      } catch { /* no saved session */ }
      return;
    }
    // With ordering off there is nothing to sign, so the phone's signer isn't even contacted:
    // signing in only says who you are (the menu's account item). An older build's whole session
    // counts for its key alone, and goes: no client secret is left on this TV.
    let legacy: unknown = null;
    try { legacy = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null'); } catch { /* unreadable: just removed */ }
    // The secret goes first, whatever happens next: even if storage is too full to keep the key.
    try { localStorage.removeItem(SESSION_KEY); } catch { /* storage unavailable */ }
    try {
      if (isSavedSession(legacy) && isKey(legacy.userPubkey) && !isKey(localStorage.getItem(IDENTITY_KEY))) localStorage.setItem(IDENTITY_KEY, legacy.userPubkey);
    } catch { /* full: signed out, but nothing secret is left */ }
    try {
      const who = localStorage.getItem(IDENTITY_KEY);
      if (isKey(who)) { this.userPubkey = who; this.#knowAccount(who); }
    } catch { /* not signed in */ }
  }

  start(): void {
    const q = new URLSearchParams(location.search).get('q')?.trim();
    this.router.start(window, q ? { name: 'search', query: q.slice(0, 120) } : undefined);
    warmUp([...this.config.profileRelays, ...this.config.readRelays]);
    void this.refreshRates();
    void this.refreshDictation();
  }

  async refreshDictation(): Promise<void> {
    this.dictation = await canDictate((input, init) => fetch(input, init));
  }

  async refreshRates(): Promise<void> {
    try { this.rates = await fetchRates(); this.#visit?.changed(); } catch { /* fiat display just stays off */ }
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
  /** The same on a card, where it has one line whatever it is: from 1 BTC up, in BTC. */
  priceCard(p: Pick<Product, 'price'> & { per?: string }): { amount: string; per: string } {
    const s = this.sats(p), main = this.priceMain({ price: p.price });
    return { amount: s !== null && s >= 1e8 ? `${(s / 1e8).toLocaleString('en', { maximumFractionDigits: 4 })} BTC` : main, per: this.priceMain(p).slice(main.length) };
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

  /** A card on screen as it is now: its newest version, or gone. It keeps its place either way. */
  latest(p: Product): { product: Product; gone: boolean } {
    void this.newsTick;
    const now = this.catalog.cached(p.address);
    return { product: now ?? p, gone: this.catalog.withdrawn(p.address) || (!now && !!this.#visit?.gone.has(p.address)) };
  }

  // --- Home, and the delivery filters -------------------------------------------------------
  /** This visit's shelves: the same ones until Home has been left alone for half an hour. */
  visit(now = Date.now()): Visit {
    if (this.#visit && !(this.#visit.leftAt && now - this.#visit.leftAt > VISIT_MS)) return this.#visit;
    this.#visit?.end();
    return (this.#visit = new Visit({
      catalog: this.catalog, place: this.place, store: localShelfStore(), rates: () => this.rates, fiat: () => this.fiat,
      favourites: () => this.favourites.shops.map((f) => f.pubkey), viewed: () => (this.looks.on ? this.looks.looks.map((l) => l.address) : []),
      names: (pubkeys) => this.faces.want(pubkeys), focused: focusedKey,
      ...(this.config.curatorPubkey ? { featured: () => this.catalog.featured() } : {}),
    }, newSeed(), now));
  }
  /** On Home: the half hour only counts from leaving it. */
  enterHome(): Visit {
    const v = this.visit(); v.leftAt = 0; this.#onHome = true;
    // What was looked at came while Home wasn't showing: "Recently viewed" fills now.
    if (this.#recallFor === v) v.recall();
    this.#recallFor = null;
    return v;
  }
  /** Suggestions are only worked out while Home is open. What is done by then is kept. */
  leaveHome(): void { if (this.#visit) this.#visit.leftAt = Date.now(); this.#onHome = false; this.#stopSuggesting(); }
  /** Home is showing. (A list opened first makes a visit too, but isn't Home.) */
  #onHome = false;
  /** A visit whose "Recently viewed" is to be filled when Home next shows it. */
  #recallFor: Visit | null = null;
  setFilters(change: Partial<Filters>): void { this.place.set(change); this.#startOver(); }
  setCountry(code: string): void { this.place.move(code); this.#startOver(); }
  #startOver(): void { this.#stopSuggesting(); this.#visit?.withdraw('suggested'); this.#visit?.refilter(); }

  // --- suggestions ----------------------------------------------------------------------------
  /** What was looked at, on this TV only. */
  /** Until `remember` has read what is kept, nothing. */
  looks = new Looks(memoryHistory());
  /**
   * What was looked at, as kept on this TV (in IndexedDB). Read alongside everything else, never
   * before it: Home's first requests, its seed and its shelf are the same however long this takes.
   * When it comes, the rows about the viewer fill their places, and nothing else changes.
   */
  async remember(): Promise<void> {
    const store = await openHistory();
    store.heard?.((ok) => { this.looksSaved = ok; });
    this.looks = new Looks(store);
    this.looksStore = store.kept ? 'kept' : 'session';
    this.looksTick++;
    const visit = this.#visit;
    if (visit && this.#onHome) { visit.recall(); void this.suggest(visit); }
    else if (visit) this.#recallFor = visit;
  }
  /** Where what was looked at is kept: not read yet, on this TV, or (its storage unavailable) for this session only. */
  looksStore = $state<'loading' | 'kept' | 'session'>('loading');
  /** Bumped when that, or the setting, changes. */
  looksTick = $state(0);
  get remembering(): boolean { void this.looksTick; return this.looks.on; }
  /** The server has a model to compare things with. */
  canSuggest = $state(false);
  #suggester = new Suggester((input, init) => fetch(input, init));
  #suggesting: { visit: Visit; stop: AbortController } | null = null;
  #stopSuggesting(): void { this.#suggesting?.stop.abort(); this.#suggesting = null; }
  /** Why each suggested card is there. */
  because = $state.raw<ReadonlyMap<string, string>>(new Map());

  /** Work out the row for this visit, if it has none yet. Home is usable all along. */
  async suggest(visit: Visit): Promise<void> {
    // Only on Home, and only once whether suggestions are wanted is known.
    if (this.looksStore === 'loading' || !this.#onHome || visit !== this.#visit) return;
    if (this.#suggesting?.visit === visit || visit.has('suggested') || !Suggester.enough(this.looks, this.favourites.shops)) return;
    this.#stopSuggesting();
    const mine = this.#suggesting = { visit, stop: new AbortController() }, { signal } = mine.stop;
    const pick = () => this.#suggester.pick(this.looks, visit.pool(), this.favourites.shops, visit.seed, { signal });
    try {
      this.canSuggest = await canSuggest((input, init) => fetch(input, init));
      if (!this.canSuggest || signal.aborted) return;
      // What is here already may do, above all when the last visit's shelf has some. If not, wait for the rest.
      let picks = await pick();
      if (picks.length < PLENTY && !signal.aborted) { await visit.whenRead(); if (!signal.aborted) picks = await pick(); }
      if (!picks.length || signal.aborted || !this.looks.on) return;
      this.because = new Map(picks.map((p) => [p.product.address, p.because]));
      visit.offer({ id: 'suggested', label: 'Suggested for you', products: picks.map((p) => p.product) });
    } finally { if (this.#suggesting === mine) this.#suggesting = null; }
  }
  looked(p: Product, ms: number): void { this.looks.looked(p, ms); this.looksTick++; }
  isRefused(p: Product): boolean { void this.looksTick; return this.looks.refused.some((r) => r.address === p.address); }
  toggleRefused(p: Product): void { if (this.isRefused(p)) this.looks.unrefuse(p.address); else this.looks.refuse(p); this.looksTick++; }
  setSuggestions(on: boolean): void {
    if (this.looksStore === 'loading') return;
    this.looks.set(on); this.looksTick++; this.#forgetSuggested();
    const looks = this.looks;
    void looks.saved().then((ok) => {
      if (!ok && looks === this.looks && this.looksStore === 'kept') this.toast('Couldn’t save this; it lasts for this session only.', 'error');
    });
  }
  /** What is kept on this TV is what is here: the newest write of any kind worked. (False: for this session only, until one does.) */
  looksSaved = $state(true);
  /** Also what was worked out from it, and last time's shelf, which is made anew from what is read next. */
  async clearLooks(): Promise<void> {
    if (this.looksStore === 'loading') return;
    const session = this.looksStore === 'session', kept = this.looks.clear(); this.looksTick++; localShelfStore().clear(); this.#forgetSuggested();
    // Said only once both are done: the history's own store, and what the model worked out from it.
    const [gone, forgotten] = await Promise.all([kept, this.#suggester.forget()]);
    if (session) this.toast('This TV’s storage isn’t available right now, so nothing was cleared from it.', 'error');
    else if (!gone) this.toast('Viewing history couldn’t be cleared from this TV’s storage. Try again.', 'error');
    else if (!forgotten) this.toast('Viewing history cleared, but what was worked out from it couldn’t be deleted. Try again.', 'error');
    else this.toast('Viewing history cleared.');
  }
  /** Rows made from what was looked at go at once, not at the next visit. */
  #forgetSuggested(): void {
    this.because = new Map();
    this.#startOver();
  }
  /** With a filter on, also what the shops that fit it sell: the newest listings alone hold few. */
  fitting(list: Promise<Listings>, is: (p: Product) => boolean): Promise<Listings> {
    if (!this.place.on) return list;
    return merged([list, this.place.reaching()], ([own, more]) => { const have = new Set(own!.map((p) => p.address)); return [...own!, ...more!.filter((p) => is(p) && !have.has(p.address))]; });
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

  /**
   * Reviewers' names and pictures, for one page, to show and nothing else: every one is asked for,
   * together (sorted, in batches), whatever this TV has seen before, and what comes back is kept
   * nowhere, least of all with shops' names. So no page's questions depend on what was viewed before.
   */
  async reviewers(pubkeys: Iterable<string>): Promise<Map<string, { name: string; picture: string }>> {
    const all = [...new Set(pubkeys)].sort(), got = new Map<string, { name: string; picture: string; at: number }>();
    const relays = [...new Set([...this.config.readRelays, ...this.config.profileRelays])];
    const batches: string[][] = [];
    for (let i = 0; i < all.length; i += REVIEWER_BATCH) batches.push(all.slice(i, i + REVIEWER_BATCH));
    await Promise.all(batches.map(async (batch) => {
      const want = new Set(batch);
      await queryRelays(relays, { kinds: [KIND.PROFILE], authors: batch }, {
        onEvent: (ev) => {
          const p = parseProfile(ev), had = p && got.get(p.pubkey);
          if (p && want.has(p.pubkey) && (!had || ev.created_at > had.at)) got.set(p.pubkey, { name: p.name, picture: p.picture, at: ev.created_at });
        },
        enough: () => batch.every((k) => got.has(k)),
      }).catch(() => { /* nobody answered: their keys stand in */ });
    }));
    return got;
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
  adopt(signer: RemoteSigner, saved: SavedSession, persist = true): void {
    this.signer = signer;
    this.userPubkey = saved.userPubkey;
    if (persist) localStorage.setItem(SESSION_KEY, JSON.stringify(saved));
    this.#knowAccount(saved.userPubkey);
  }

  /** Signed in with ordering off: the key only. The signer that gave it has already been let go. */
  /** False (and nothing changes) for a key that isn't one. */
  adoptIdentity(pubkey: string): boolean {
    if (!isKey(pubkey)) return false;
    this.signer = null;
    this.userPubkey = pubkey;
    try { localStorage.setItem(IDENTITY_KEY, pubkey); } catch { /* for this session only */ }
    this.#knowAccount(pubkey);
    return true;
  }

  /** The signed-in key's own profile (kind 0): name and picture for the menu and the Account screen. */
  account = $state.raw<Account | null>(null);
  #accounts = localAccountStore();
  /**
   * What this session's lookups came to, per key: the profile found (or the one kept, if that was
   * newer), NO_PROFILE, or failed (no relay answered), with the profile shown then, so it stays
   * shown even if it is later pushed out of what is kept. A key in here, or being looked up, is not
   * asked for again this session, whatever happened to what is kept on the TV (storage full, or
   * pushed out by other keys). Only the newest few are remembered; one that drops out may be asked again.
   */
  #accountOutcomes = new Map<string, Kept | { failed: true; profile: Account | null }>();
  #accountAsking = new Set<string>();
  #knowAccount(pubkey: string): void {
    const outcome = this.#accountOutcomes.get(pubkey), kept = this.#accounts.load(pubkey);
    const known = outcome && 'failed' in outcome ? outcome.profile : outcome;
    this.account = isProfile(known) ? known : isProfile(kept) ? kept : null;
    if (this.#accountAsking.has(pubkey) || outcome) return;
    this.#accountAsking.add(pubkey);
    void this.#askAccount(pubkey).finally(() => this.#accountAsking.delete(pubkey));
  }
  #accountOutcome(pubkey: string, outcome: Kept | { failed: true; profile: Account | null }): void {
    this.#accountOutcomes.delete(pubkey);
    this.#accountOutcomes.set(pubkey, outcome);
    for (const k of this.#accountOutcomes.keys()) { if (this.#accountOutcomes.size <= MAX_ACCOUNT_OUTCOMES) break; this.#accountOutcomes.delete(k); }
  }
  async #askAccount(pubkey: string): Promise<void> {
    let newest: Account | null = null;
    try {
      const found = await queryRelays([...new Set([...this.config.readRelays, ...this.config.profileRelays])], { kinds: [KIND.PROFILE], authors: [pubkey] });
      for (const ev of found) { const a = ev.pubkey === pubkey ? parseAccount(ev) : null; if (a && (!newest || a.at > newest.at)) newest = a; }
    } catch {
      // What was shown stays shown (and kept, if it is), for the rest of the session.
      const kept = this.#accounts.load(pubkey), shown = this.userPubkey === pubkey ? this.account : null;
      this.#accountOutcome(pubkey, { failed: true, profile: shown ?? (isProfile(kept) ? kept : null) });
      return;
    }
    const had = this.#accounts.load(pubkey);
    const now: Kept = isProfile(had) && (!newest || had.at >= newest.at) ? had : newest ?? (had ?? NO_PROFILE);
    this.#accountOutcome(pubkey, now);
    if (now !== had) this.#accounts.save(pubkey, now);
    if (this.userPubkey === pubkey) this.account = isProfile(now) ? now : null;
  }

  async signOut(): Promise<void> {
    try { await this.signer?.close?.(); } catch { /* ignore */ }
    this.signer = null;
    this.userPubkey = '';
    this.account = null;
    localStorage.removeItem(SESSION_KEY);
    localStorage.removeItem(IDENTITY_KEY);
    this.setMode('dry-run');
  }

  // --- dry run / live -----------------------------------------------------------------------
  setMode(mode: Mode, confirmed = false): void {
    if (mode === 'live') this.dispatcher.goLive(confirmed); else this.dispatcher.goDryRun();
    this.mode = this.dispatcher.mode;
  }

  /** Where each planned event goes. Conduit merchants are reached at their DM inbox relays. */
  sendContext(market: Market, extraRelays?: string[]): SendContext {
    return {
      signer: this.signer,
      buyer: this.userPubkey || PREVIEW_BUYER,
      publish: publishToRelays,
      relaysFor: async (p: PlannedEvent) => {
        if (extraRelays) return extraRelays;
        if (p.audience === 'private' && market === 'conduit' && p.recipient) {
          const { dm, nip65 } = await this.catalog.inboxRelayEvents(p.recipient);
          const inbox = relaysFromList(dm);
          return inbox.length ? inbox : relaysFromList(nip65).length ? relaysFromList(nip65) : this.config.conduitOrderRelays;
        }
        return market === 'conduit' ? this.config.conduitOrderRelays : this.config.gammaOrderRelays;
      },
    };
  }

  checkoutDeps(market: Market): CheckoutDeps {
    const f = { fetch: (input: RequestInfo | URL, init?: RequestInit) => fetch(input, init) };
    return {
      dispatcher: this.dispatcher,
      ctx: this.sendContext(market),
      history: this.history,
      freshLud16: (pk) => this.catalog.freshLud16(pk),
      requestInvoice: (a, s, c) => requestInvoice(a, s, c, f),
      checkSettled: (u) => checkSettled(u, f),
    };
  }

  /**
   * "Buy on your phone": a QR code for the listing, as it is now. It is checked first, afresh
   * (the page's own check may be a minute old), so a code never leads to something the shop has since
   * taken down. Nothing is signed or sent.
   */
  async openOnPhone(p: Product): Promise<void> {
    const here = this.router.current;
    let now: Product | null, unchecked = true;
    try {
      const c = await Promise.race([this.catalog.check(p.address, Date.now(), 0), new Promise<never>((_, no) => setTimeout(no, 4000))]);
      now = c.product;
      unchecked = !c.sure;
    } catch {
      // Not answered in time, or not by everyone: say so, unless we have since heard that it's gone.
      now = this.catalog.cached(p.address) ?? (this.catalog.withdrawn(p.address) ? null : p);
    }
    // They went elsewhere while it was being checked.
    if (this.router.current !== here || this.router.dialogs.length) return;
    if (!now) { this.toast('The shop has taken this listing down.', 'error'); return; }
    this.looks.wanted(now);
    this.looksTick++;
    this.router.openDialog({ kind: 'phone', product: now.title, address: now.address, pubkey: now.pubkey, unchecked, soldOut: !inStock(now), ...this.phoneLink(now) });
  }

  phoneLink(p: Product): ReturnType<typeof phoneLink> { return phoneLink(p, this.config.readRelays); }

  /** Share a product as a kind 1 note: only from the Share button. Dry run shows it instead. */
  async share(p: Product): Promise<SentEvent[]> {
    const template = shareNote(p, this.priceMain(p), Date.now() / 1000, this.config.readRelays.slice(0, 2));
    const planned: PlannedEvent = { label: 'Note (public)', audience: 'public', template, personal: false };
    return this.dispatcher.send([planned], this.sendContext('gamma', this.config.noteRelays));
  }

  /**
   * "Buy again": the order's items, at their latest listing, back in that shop's cart, then the
   * cart opens. Anything gone, sold out, short or re-priced is spelled out first. It never
   * places an order: checkout (and its confirmations) still does that.
   */
  async buyAgain(r: OrderRecord): Promise<void> {
    let plan: ReorderPlan;
    try {
      plan = await prepareReorder(r, (addresses) => this.catalog.byAddresses(addresses));
    } catch (e) {
      this.toast(`Couldn’t check the shop’s listings: ${(e as Error).message}`, 'error');
      return;
    }
    const issues = plan.issues.map((i) => `• ${describeIssue(i)}`).join('\n');
    const fill = () => {
      const n = applyReorder(this.cart, plan);
      this.cartChanged();
      this.router.tabTo({ name: 'cart' });
      this.toast(`In your cart: ${n} item${n === 1 ? '' : 's'} from this order. Nothing is ordered until you check out.`, 'ok');
    };
    if (!plan.add.length) {
      this.router.openDialog({
        kind: 'confirm', title: 'Can’t buy this again', body: `${issues}\nNothing was added to your cart.`,
        confirmLabel: 'Visit the shop', cancelLabel: 'Close', onConfirm: () => this.router.push({ name: 'shop', pubkey: r.merchant, market: r.market }),
      });
    } else if (plan.issues.length) {
      this.router.openDialog({
        kind: 'confirm', title: 'Some things have changed', body: `${issues}\nThe rest goes in your cart at today’s prices. Nothing is ordered until you check out.`,
        confirmLabel: 'Add to cart', onConfirm: fill,
      });
    } else fill();
  }

  marketLabel(market: Market): string {
    return market === 'conduit' ? conduitAdapter.label : 'Gamma market spec (Plebeian Market and others)';
  }
}

export const app = new AppState();

export const shortKey = (pubkey: string): string => `${pubkey.slice(0, 8)}…${pubkey.slice(-4)}`;
