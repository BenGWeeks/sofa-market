/**
 * The app's shared state: config, router, catalogue, cart, orders, saved addresses, signer and
 * the dry-run / live switch. Screens read from here; all side effects go through the modules it wires up.
 */
import type { EventTemplate, NostrEvent } from 'nostr-tools/core';
import { readConfig } from './config';
import { canDictate } from './dictation';
import { AddressBook, localAddressStore } from './market/addresses';
import { Cart, localCartStore } from './market/cart';
import { Catalog, merged, SHOPS_PER_QUESTION, type Listings } from './market/catalog';
import { Dispatcher, type Mode } from './market/dispatch';
import { accountName, isProfile, localAccountStore, NO_PROFILE, parseAccount, shortNpub, type Account, type Kept } from './market/account';
import { cleanSession as phoneSession, IDENTITY_KEY, loadAccount, loadPaired, MAX_PAIRED, nextPaired, PAIRED_KEY, savePaired, withoutPaired, withPaired, withSession, type FollowAccount, type Paired, type PhoneSession } from './market/accounts';
import { FOLLOWING } from './features';
import { FOLLOW_IN_PROGRESS, FollowCancelled, FollowEditor, FollowRefused, MAYBE_SAVED, PAIR_AGAIN, RelayRefused, SKIP_CONFIRM_BODY, SKIP_CONFIRM_LABEL, SKIP_LABEL, SKIP_OFFER_BODY, skipConfirmTitle, skipOfferTitle, skippedRelay, skipping, stillListed, type FollowDone, type FollowPlan } from './follow/change';
import { FOLLOW_LIST_KIND, followsOf as listFollows, knownKey, listAge, loadKnown, RELAY_LIST_KIND, unconfirmed, type FollowAction, type Known } from './follow/edit';
import { PairingCancelled, PairingOverBudget, pairingId, PhoneSilent, publishFollowList, samePairing, SignatureRefused, signOnPhone, type PhoneSigner, type Publisher } from './follow/phone';
import { signedEvent, SocketReader, type RelayReader } from './follow/reader';
import { isPublicKey } from './nostr/keys';
import { Faces, localFaceStore, type Face } from './market/faces';
import { Favourites, localFavouriteStore } from './market/favourites';
import { cleanRecord, Follows, FOLLOWS_OFF, FOLLOWS_ON, FOLLOWS_SEEN, localFollowStore, localFollowSwitch } from './market/follows';
import { localHistoryStore, OrderHistory, ordersOf, type OrderRecord } from './market/history';
import { OnlyWindow } from './market/lock';
import { inStock, KIND, type Market, type MerchantProfile, type Product } from './market/model';
import { Orders } from './market/orders';
import { localPlaceStore, type Filters } from './market/filters';
import { Place } from './market/place.svelte';
import { localShelfStore } from './market/saved';
import { Looks, memoryHistory, openHistory } from './suggest/history';
import { canSuggest, PLENTY, Suggester, type Shop as Liked } from './suggest/suggestions';
import { newSeed, Visit, VISIT_MS, type Row } from './market/visit.svelte';
import { readAgain } from './market/live.svelte';
import { parseProfile, supersedes } from './market/parse';
import { approxFiat, fetchRates, formatListed, formatSats, satsToFiat, toSats, type Rates } from './market/price';
import { applyReorder, describeIssue, prepareReorder, type ReorderPlan } from './market/reorder';
import { shareNote } from './market/share';
import { localSkipStore } from './market/updates';
import { focusedKey } from './nav/focus';
import { Router } from './nav/router.svelte';
import { ORDERING } from './ordering';
import { phoneLink } from './market/phone';
import { makeMailbox } from './nostr/mailbox';
import { localListStore } from './nostr/inbox';
import { publishToRelays, queryRelays, warmUp } from './nostr/relays';
import { cleanSession, clientOf, isSavedSession, needsCleaning, resumeSession, type RemoteSigner, type SavedSession } from './nostr/signer';

export interface Toast { id: number; text: string; tone: 'info' | 'ok' | 'error' }

const SESSION_KEY = 'sofa-market:signer';
/** How often to look for anything an order still has to send (it may have been interrupted). */
const RESUME_EVERY_MS = 60_000;
/** With ordering off: who signed in, and nothing else (no signer, no client secret). */
/** How many keys' profile lookups a session remembers (so a key isn't asked about twice). */
const MAX_ACCOUNT_OUTCOMES = 16;
/** Whose follows something was asked about, or kept, on the strength of: written before the first such question. */
const FOLLOW_OWNER = 'sofa-market:follow-owner';
/** Changed every time what was read for somebody's follows is cleared, so every window starts afresh too. */
const FOLLOW_EPOCH = 'sofa-market:follows-epoch';
/** Clearing it began and hasn't finished (the page went meanwhile): the next start finishes it. */
const PURGE_PENDING = 'sofa-market:purge-pending';
/**
 * The follows epoch the suggestions server still owes a forget for (it may not have heard): asked again
 * before anything else is sent to it. Only an answer to a forget for this epoch, or a later one, clears it.
 */
const VECTOR_FORGET_PENDING = 'sofa-market:vector-forget-pending';
/** The epoch a forget is owed for, if one is. */
function owedForget(): number | null {
  let kept: string | null = null;
  try { kept = localStorage.getItem(VECTOR_FORGET_PENDING); } catch { /* none known */ }
  if (kept === null) return null;
  const n = Number(kept);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}
/** The server forgot, for this epoch: a debt for it, or an older one, is paid; a newer one isn't. */
function paid(epoch: number): void {
  const owed = owedForget();
  if (owed !== null && owed <= epoch) step(() => localStorage.removeItem(VECTOR_FORGET_PENDING));
}
/** Set once the viewer has been told, the first time, that follow lists are public. */
export const FOLLOW_EXPLAINED_KEY = 'sofa-market:follow-explained';
/** Follow refused: this TV has had a newer follow list than the relays sent just now. */
export const OLDER_THAN_KEPT = 'This TV has seen a newer follow list than your relays sent just now, so nothing was changed. It is being read again: try again in a moment';
/** One-shot, for the page after a reload: what to say, and where to be. */
const AFTER_RELOAD = 'sofa-market:after-reload';
/**
 * The epoch of a forget owed that localStorage wouldn't keep, handed on in this tab's sessionStorage from
 * page to page until the suggestions server has had it (for that epoch, or a later one).
 */
const FORGET_HANDOFF = 'sofa-market:forget-owed';
function handedOn(): number | null {
  let kept: string | null = null;
  try { kept = sessionStorage.getItem(FORGET_HANDOFF); } catch { /* none */ }
  const n = kept === null ? NaN : Number(kept);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}
/** `forget`: a forget storage wouldn't keep didn't reach the suggestions server before the reload (see FORGET_HANDOFF). */
type After = { signedOut?: boolean; settings?: boolean; forget?: boolean; switchedTo?: string };
/** How long a reload waits for a forget that storage wouldn't keep. */
const FORGET_BEFORE_RELOAD_MS = 3000;
const NOT_FORGOTTEN = 'What was worked out from the shops you follow couldn’t be deleted yet. The TV keeps trying while Sofa Market is open.';
const has = (key: string): boolean => { try { return localStorage.getItem(key) !== null; } catch { return false; } };
const step = (f: () => void): void => { try { f(); } catch { /* storage unavailable: on to the next */ } };

/**
 * The follows epoch now: a number (milliseconds), so the suggestions server can tell older from newer.
 * None kept (never cleared, or storage lost it), or unreadable: the clock, never 0, which every forget
 * the server has had is newer than.
 */
function currentEpoch(): number {
  let kept: string | null = null;
  try { kept = localStorage.getItem(FOLLOW_EPOCH); } catch { /* none */ }
  const n = kept === null ? NaN : Number(kept);
  return Number.isSafeInteger(n) && n > 0 ? n : Date.now();
}

/** The follows epoch as this TV's storage keeps it (null: none, or unreadable). */
function keptEpoch(): string | null { try { return localStorage.getItem(FOLLOW_EPOCH); } catch { return null; } }

/** Who this TV's storage says is signed in now ('' nobody). */
function storedIdentity(): string {
  try {
    if (!ORDERING) return localStorage.getItem(IDENTITY_KEY) ?? '';
    const saved = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null') as unknown;
    return isSavedSession(saved) ? saved.userPubkey : '';
  } catch { return ''; }
}

/**
 * Clear from this TV's storage everything that may have been read, or kept, for somebody's follows, in
 * an order that the next start can finish from wherever the page went: the flag first, the marker and
 * the flag last. `forget` asks the suggestions server to forget, for the new epoch (owed until it has).
 * Null, or the epoch of a forget owed that storage wouldn't keep (it is the caller's to hold).
 */
function purgeStorage(forget: (epoch: number) => void = () => {}): number | null {
  const epoch = Math.max(Date.now(), currentEpoch() + 1);
  step(() => localStorage.setItem(PURGE_PENDING, '1'));
  localShelfStore().clear();
  step(() => localStorage.removeItem(FACES_KEY));
  localFollowStore().clear();
  let unkept: number | null = null;
  try { localStorage.setItem(VECTOR_FORGET_PENDING, String(epoch)); } catch { unkept = epoch; }
  forget(epoch);
  // Not kept, the old epoch mustn't stay: none reads as the clock, which is past this one.
  step(() => { try { localStorage.setItem(FOLLOW_EPOCH, String(epoch)); } catch { localStorage.removeItem(FOLLOW_EPOCH); } });
  step(() => localStorage.removeItem(FOLLOW_OWNER));
  step(() => localStorage.removeItem(PURGE_PENDING));
  return unkept;
}

/**
 * What may have come from somebody's follows (the shelf, shops' faces) is kept stamped with whose they
 * were, in the same write: `{ '~by': owner, '~data': … }`. Kept signed out, or with follows off, it isn't
 * stamped, and is anybody's.
 */
const BY = '~by', DATA = '~data';
const stamp = (data: unknown, by: string): unknown => (by ? { [BY]: by, [DATA]: data } : data);
/** What was kept, if it may be used now (`keep`: whoever is signed in with follows on, '' nobody); undefined if not. */
function unstamp(v: unknown, keep: string): unknown {
  if (!v || typeof v !== 'object' || !(BY in v)) return v;
  return (v as Record<string, unknown>)[BY] === keep ? (v as Record<string, unknown>)[DATA] : undefined;
}
const SHELF_KEY = 'sofa-market:last-visit', FACES_KEY = 'sofa-market:shop-faces';
/** A stamped shelf or faces that aren't `keep`'s go. */
function dropStamped(keep: string): void {
  for (const key of [SHELF_KEY, FACES_KEY]) {
    let v: unknown = null;
    try { v = JSON.parse(localStorage.getItem(key) ?? 'null'); } catch { /* unreadable: left to its own reader */ }
    if (v !== null && unstamp(v, keep) === undefined) step(() => localStorage.removeItem(key));
  }
}

/** Whoever is signed in, as this TV's storage says, with "Use who I follow on Nostr" on ('' nobody). */
function followOwner(): string {
  const who = storedIdentity();
  return isPublicKey(who) && localFollowSwitch().load(who) ? who : '';
}

/**
 * At start, before anything is read or asked: a clearing that didn't finish is finished, and so is one
 * that never began (a window closed, or crashed, after somebody's follows were used and before it could
 * clear them: the marker says whose they were). No list is kept unless it is that of whoever is signed
 * in, with "Use who I follow on Nostr" on, and dated no later than the clock allows.
 */
function cleanAtStart(): number | null {
  seenFollows();
  const keep = followOwner();
  let marked: string | null = null;
  try { marked = localStorage.getItem(FOLLOW_OWNER); } catch { /* nothing kept */ }
  const unkept = has(PURGE_PENDING) || (marked && marked !== keep) ? purgeStorage() : null;
  // Written by another window, as it was being cleared, for somebody who isn't signed in now.
  dropStamped(keep);
  const store = localFollowStore(), kept = store.load();
  // (A list dated ahead doesn't come through cleanRecord.)
  if (kept !== null && kept !== undefined && (!keep || cleanRecord(kept)?.owner !== keep)) store.clear();
  return unkept;
}

/**
 * Signed in already when this build first ran, before "Use who I follow on Nostr" was there: on, as it
 * is for anybody signing in (unless it was switched off on this TV before). Once only: signing in, or
 * switching off, says it has been seen too. The marker goes first: if storage won't keep it, nothing is
 * switched on (to be tried again at the next start), so a switch-off that storage couldn't remember is
 * never undone by this.
 */
function seenFollows(): void {
  const who = storedIdentity();
  if (!has(FOLLOWS_SEEN) && isPublicKey(who)) {
    try { localStorage.setItem(FOLLOWS_SEEN, '1'); } catch { return; }
    step(() => { if (localStorage.getItem(FOLLOWS_OFF) !== 'off') localStorage.setItem(FOLLOWS_ON, who); });
  }
  // The TV-wide "off" an older build remembered is carried over to whoever was signed in, just above, and
  // then goes: the setting is each account's own, and a newly signed-in one starts on.
  if (has(FOLLOWS_SEEN) || !isPublicKey(who)) step(() => localStorage.removeItem(FOLLOWS_OFF));
}
const isKey = isPublicKey;
/** Used as the buyer in DRY RUN previews when nobody has signed in. */
export const PREVIEW_BUYER = '0'.repeat(64);

/** Followed keys asked about in one question, when looking for which of them sell. */
const FOLLOW_BATCH = SHOPS_PER_QUESTION;
/** Looking for which follows sell waits for Home to show its first cards, or this long. */
const SWEEP_AFTER_MS = 4000;
/** Reviewers asked about in one question. */
const REVIEWER_BATCH = 150;

/** Said when a follow setting was confirmed for an account no longer the one signed in (as Sofa Live says it). */
export const ACCOUNTS_CHANGED = 'Accounts changed on this TV. Try again.';

export class AppState {
  #config = readConfig(import.meta.env);
  /** The build's config (its relays). A change ends, at once, every skip (when down) a relay it names had. */
  get config(): ReturnType<typeof readConfig> { return this.#config; }
  // Never assign it inside $derived or $effect: it writes storage (skips ended) as it is set.
  set config(next: ReturnType<typeof readConfig>) {
    this.#config = next;
    this.#skipsMayHaveEnded();
  }
  /**
   * First of all, storage is cleaned: nothing below reads it before. What comes of it is a forget the
   * suggestions server is owed that this TV's storage wouldn't keep, if any: held here (see #owed).
   */
  #owedHere: number | null = ((unkept, handed) => (unkept === null ? handed : Math.max(unkept, handed ?? 0)))(cleanAtStart(), handedOn());
  /** The follows epoch as this page began: it reloads when it changes, so a different one means it hasn't heard yet. */
  readonly #began = keptEpoch();
  router = new Router();
  catalog = new Catalog({ relays: this.config.readRelays, marketRelays: this.config.marketRelays, query: queryRelays, curatorPubkey: this.config.curatorPubkey, epoch: () => this.#epoch() });

  /** Where they are, and which delivery filters are on. */
  place = new Place(this.catalog, localPlaceStore(), this.config.country, () => this.#epoch());
  #visit: Visit | null = null;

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

  /** Shops saved on this TV by an older build: only shown signed in, to be followed or forgotten (see market/favourites). */
  favourites = new Favourites(localFavouriteStore());
  favouriteTick = $state(0);

  /**
   * Shops followed on Nostr, while signed in and "Use who I follow on Nostr" is on (see market/follows).
   * Only read: nothing is published or signed. Forgotten on sign-out.
   */
  /** The follow list (and who among them sells) is being read now. */
  followsReading = $state(false);
  follows = new Follows({
    // Signed in for this session only: nothing about it is kept on this TV either.
    store: ((kept) => ({ ...kept, save: (r) => { if (!this.#sessionOnly) this.#keep(() => kept.save(r)); } }))(localFollowStore()), setting: localFollowSwitch(), fresh: () => this.#started,
    // purplepag.es has most lists, and is often slow: it isn't left behind after a moment, like other stragglers.
    read: async (owner) => {
      this.#mark(owner);
      // Every list read is one Follow knows too (K), told as each arrives (it only ever takes a newer one):
      // a newer list in this read counts against a change being sent meanwhile, not only once all have answered.
      const see = (e: NostrEvent) => { if (this.#following()) this.#editor().see(FOLLOW_LIST_KIND, owner, e); };
      const lists = await queryRelays(this.#accountRelays(), { kinds: [KIND.CONTACTS], authors: [owner], limit: 1 }, { key: this.config.profileRelays, onEvent: see });
      for (const e of lists) see(e);
      return lists;
    },
    known: (owner) => this.#knownList(owner),
    busy: (reading) => { this.followsReading = reading; },
    sellers: (pubkeys, alive) => this.#sellers(pubkeys, alive),
    onChange: (reset) => this.#followsChanged(reset),
    stored: () => this.#storedIdentity(),
    claim: (owner) => { this.purgeFollowData(owner); if (owner) this.#mark(owner); },
  });
  /** Bumped when the shops followed, or the setting, change. */
  followTick = $state(0);
  #shown = () => {};
  /** Home has shown its first cards, or a few seconds have gone by: time to look for which follows sell. */
  #settled = new Promise<void>((done) => { this.#shown = done; setTimeout(done, SWEEP_AFTER_MS); });
  /** Home's first cards are on screen. */
  homeShown(): void { this.#shown(); }

  /** Shops' names and pictures for lists: remembered on this TV, refreshed as relays answer. */
  faces = new Faces({ ask: (pubkeys, found) => this.askProfiles(pubkeys, found), store: ((kept) => ({
    // Stamped for somebody who isn't signed in now (with follows on): it goes.
    load: () => { const v = unstamp(kept.load(), followOwner()); if (v === undefined) step(() => localStorage.removeItem(FACES_KEY)); return v ?? {}; },
    save: (f) => this.#keep((by) => kept.save(stamp(f, by) as typeof f)),
  }))(localFaceStore()), onChange: () => this.facesChanged(), epoch: () => this.#epoch() });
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
  #session = 0;
  /** The client key of the session this window signed in with ('' for none). */
  #client = '';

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
    this.catalog.listen(() => { this.#newsTimer ??= setTimeout(() => { this.#newsTimer = undefined; this.newsTick++; }, 100); });
    // A followed seller found anywhere (Home, a search, a shop's page) is a shop you follow from then on.
    this.catalog.arrived((products) => this.follows.seen(products));
    // A note store from a test build that was never given out: one open order at a time made it unneeded.
    try { localStorage.removeItem('sofa-market:journal'); } catch { /* nothing kept */ }
    // A forget the suggestions server may not have had: asked for until it has.
    if (this.#owed() !== null) void this.#payForget();
    if (ORDERING) {
      this.followSession();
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
      if (isKey(who)) { this.userPubkey = who; this.#knowAccount(who); this.#showKnownFor(who); this.follows.start(who); }
    } catch { /* not signed in */ }
    // The accounts on this TV. One signed in before there could be several is the first, and the active
    // one, with nothing else changing. Signed out, none is left listed.
    const listed = loadPaired();
    if (!this.userPubkey) { if (listed.length) this.#savePaired([]); return; }
    const mine = listed.find((p) => p.pubkey === this.userPubkey);
    this.paired = mine ? listed : withPaired(listed, this.userPubkey, Date.now(), this.follows.on).slice(0, MAX_PAIRED);
    if (!mine) this.#savePaired(this.paired);
  }

  /** Started: a key signed in from now on is a sign-in, not one still signed in from before. */
  #started = false;
  start(): void {
    this.#started = true;
    const q = new URLSearchParams(location.search).get('q')?.trim();
    this.router.start(window, q ? { name: 'search', query: q.slice(0, 120) } : undefined);
    // Reloaded after signing out, or switching follows off: said, and back where it was done.
    let after = null as After | null;
    try { after = JSON.parse(sessionStorage.getItem(AFTER_RELOAD) ?? 'null') as After | null; sessionStorage.removeItem(AFTER_RELOAD); } catch { /* nothing to say */ }
    if (after?.switchedTo && after.switchedTo === this.userPubkey) this.toast(`${after.signedOut ? 'Signed out. ' : ''}Now signed in as ${accountName(this.userPubkey, this.account)}`, 'ok');
    else if (after?.signedOut !== undefined) this.signedOutToast(after.signedOut);
    if (after?.settings) this.router.tabTo({ name: 'settings' });
    // A forget that storage wouldn't keep, and the server didn't have before the reload: said (it is asked for again, see FORGET_HANDOFF).
    if (after?.forget) this.toast(NOT_FORGOTTEN, 'error');
    warmUp([...this.config.profileRelays, ...this.config.readRelays]);
    void this.refreshRates();
    void this.refreshDictation();
    // Another window signed out, or in with another key, or changed the follows setting (null: its storage was cleared).
    window.addEventListener('storage', (e) => {
      // Another window cleared what was read for somebody's follows, signed in or out, or switched
      // follows on or off: this one starts afresh from what storage says now, holding nothing from before.
      if (e.key === FOLLOW_EPOCH || e.key === FOLLOWS_ON || e.key === FOLLOWS_OFF || (!ORDERING && (e.key === IDENTITY_KEY || e.key === null))) {
        // A follow change of this window's stops now, before the reload: it was for whoever was signed in.
        this.#follow?.stop();
        this.reloadPage();
        return;
      }
      // Another window changed what Follow knows of this account's list (sent, or saw a newer one): shown here too.
      if (this.userPubkey && e.key === knownKey(FOLLOW_LIST_KIND, this.userPubkey)) { this.#showKnownFor(this.userPubkey); return; }
      // Another window added or signed out of an account that isn't the active one: listed as it says.
      if (!ORDERING && e.key === PAIRED_KEY) { this.#rereadPaired(); return; }
      if (!ORDERING || (e.key !== null && e.key !== SESSION_KEY)) return;
      // Another window wrote who is signed in: this TV's storage works, and says who it is from now on.
      this.#sessionOnly = false;
      this.followSession();
    });
    if (!ORDERING) return;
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
    this.#visit?.changed();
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
  /** The orders of whoever is signed in, and nobody else's. */
  myOrders(): OrderRecord[] { void this.historyTick; return ordersOf(this.history.records, this.userPubkey, PREVIEW_BUYER); }
  myOrder(orderId: string): OrderRecord | undefined { return this.myOrders().find((r) => r.orderId === orderId); }
  /** The signed-in buyer's open order, or '': only one at a time. */
  openOrder(): string { void this.historyTick; return this.userPubkey ? this.orders?.openOrder(this.userPubkey) ?? '' : ''; }
  /** The signed-in buyer's order with this shop whose cancellation hasn't reached it yet, or '': it holds back another order there. */
  cancellingWith(merchant: string): string { void this.historyTick; return this.userPubkey ? this.orders?.cancelling(this.userPubkey, merchant) ?? '' : ''; }
  /** The order being placed with this shop at the moment, or ''. */
  placingWith(merchant: string): string { void this.historyTick; return this.orders?.underWay(merchant, this.userPubkey || PREVIEW_BUYER) ?? ''; }
  addressesChanged(): void { this.addressTick++; }

  // --- shops followed on Nostr -----------------------------------------------------------------
  /** The relays asked about the signed-in account itself: its profile, and whom it follows. */
  /**
   * Where Follow reads and sends the follow list (with the write relays the person's own relay list
   * names, which the editor adds): the general relays that carry follow lists, and purplepag.es (for
   * relay lists too). Not the marketplaces' own relays, nor the phone's (NIP-46) relays, unless the
   * person's relay list names them.
   */
  followListRelays(): string[] {
    const market = new Set(this.config.marketRelays);
    return [...new Set([...this.config.readRelays.filter((r) => !market.has(r)), ...this.config.profileRelays])];
  }
  #accountRelays(): string[] { return [...new Set([...this.config.readRelays, ...this.config.profileRelays])]; }

  /**
   * Which of these keys sell here: FOLLOW_BATCH keys to a question, one question at a time, once Home
   * has had its first answer, so it never waits behind them.
   */
  async #sellers(pubkeys: string[], alive: () => boolean): Promise<{ found: Product[]; complete: boolean }> {
    const all = [...new Set(pubkeys)].sort(), found: Product[] = [];
    let complete = true;
    const epoch = this.#epoch(), still = () => alive() && this.#epoch() === epoch;
    await this.#settled;
    if (still() && this.follows.owner) this.#mark(this.follows.owner);
    for (let i = 0; i < all.length; i += FOLLOW_BATCH) {
      // Signed out, another account, or switched off meanwhile, here or in another window: not one more key is asked about.
      if (!still()) return { found: [], complete: false };
      try {
        const some = await this.catalog.sellers(all.slice(i, i + FOLLOW_BATCH), undefined, still);
        if (!some.complete) complete = false;
        found.push(...some.found);
      } catch { complete = false; }
    }
    return { found, complete };
  }

  #followsChanged(reset: boolean): void {
    this.followTick++;
    if (!reset) {
      // Before Home asks about any of them.
      if (this.follows.owner) this.#mark(this.follows.owner);
      this.#visit?.follow();
      // Somebody else's shops now (a newer list): a "See all" of the row, open or to go Back to, is read again for them.
      const who = this.follows.discovered.map((s) => s.pubkey).join();
      if (who !== this.#followedWho) {
        this.#followedWho = who;
        for (const e of this.router.stack) if (e.screen.name === 'list' && e.screen.id === 'followed') readAgain(e);
      }
      return;
    }
    // Taken away (signed out, another account, switched off, no list any more): all that may have been
    // read for those shops goes from this TV's storage, and every window reloads.
    this.purgeFollowData('', true);
  }
  /** Whose shops the followed row was last about. */
  #followedWho = '';

  /**
   * The follows epoch, as this TV's storage says now: what was begun before it changed asks nothing more.
   * Once cleared (the page is about to reload), never the same twice: nothing is shown or asked from then on.
   */
  #epoch(): string | null { return this.#purged ? `cleared ${++this.#cleared}` : keptEpoch(); }
  #cleared = 0;
  /** Whom this window has marked (in case storage didn't keep it then: it is written again before anything else is kept). */
  #markedHere = '';
  #mark(owner: string): void {
    this.#markedHere = owner;
    step(() => { if (localStorage.getItem(FOLLOW_OWNER) !== owner) localStorage.setItem(FOLLOW_OWNER, owner); });
  }
  /** Cleared, and about to start afresh: nothing more is written. */
  #purged = false;
  /** Write what may have come from somebody's follows: not once cleared, and never without the marker that says whose. */
  #keep(write: (by: string) => void): void {
    if (this.#purged) return;
    if (this.#markedHere) this.#mark(this.#markedHere);
    write(this.#markedHere);
  }

  /**
   * Start afresh (a page reload): every socket, timer, question and thing held in memory goes. Done a
   * moment later (the next task), so a step back in history taken in this same task (closing dialogs, or
   * a tab change, go back) can't cancel it. Tests replace it, or `reloadNow`.
   */
  reloadPage: () => void = () => { setTimeout(() => this.reloadNow(), 0); };
  reloadNow: () => void = () => { try { location.reload(); } catch { /* nothing to reload: what is kept is clean all the same */ } };

  /**
   * Clear everything that may have been read, or kept, for somebody's follows, unless they are `keep`
   * (the one signed in, with follows on), or `force` (they are being taken away): this TV's storage
   * (see purgeStorage), then a reload, here and in every other window (the epoch changes). Nothing
   * happens if nothing was asked on anybody's behalf. True if it cleared.
   */
  purgeFollowData(keep: string, force = false): boolean {
    let marked = this.#markedHere;
    try { marked = localStorage.getItem(FOLLOW_OWNER) ?? marked; } catch { /* as this window knows it */ }
    if (!force && (!marked || marked === keep)) return false;
    this.#purged = true;
    this.#markedHere = '';
    let sent: Promise<boolean> = Promise.resolve(false);
    const unkept = purgeStorage((epoch) => { sent = this.#suggester.forget(epoch); });
    if (unkept === null) { this.reloadPage(); return true; }
    // Storage wouldn't keep the debt, so the next page wouldn't know of it: the server is given a moment to
    // say it has forgotten before the reload. If it doesn't, the next page says so, and asks again.
    this.#owedHere = Math.max(this.#owedHere ?? 0, unkept);
    // Handed on to the pages after too, until it is paid (see #paid).
    step(() => sessionStorage.setItem(FORGET_HANDOFF, String(this.#owedHere)));
    void Promise.race([sent, new Promise<false>((r) => setTimeout(() => r(false), FORGET_BEFORE_RELOAD_MS))]).then((ok) => {
      if (!ok) {
        step(() => {
          let after: After = {};
          try { after = (JSON.parse(sessionStorage.getItem(AFTER_RELOAD) ?? 'null') as After | null) ?? {}; } catch { /* only this */ }
          sessionStorage.setItem(AFTER_RELOAD, JSON.stringify({ ...after, forget: true }));
        });
      }
      this.reloadPage();
    });
    return true;
  }

  /** A forget owed, as storage keeps it or this page holds it: the newer. */
  #owed(): number | null {
    const kept = owedForget(), here = this.#owedHere;
    return kept === null ? here : here === null ? kept : Math.max(kept, here);
  }
  /** The server forgot, for this epoch: see paid. */
  #paid(epoch: number): void {
    paid(epoch);
    if (this.#owedHere !== null && this.#owedHere <= epoch) this.#owedHere = null;
    const handed = handedOn();
    if (handed !== null && handed <= epoch) step(() => sessionStorage.removeItem(FORGET_HANDOFF));
  }
  /** Asking for it already. */
  #paying = false;
  /** Ask the suggestions server to forget until it has (it is asked first anyway, before anything else is sent to it). */
  async #payForget(): Promise<void> {
    if (this.#paying) return;
    this.#paying = true;
    try {
      for (let owed = this.#owed(); owed !== null; owed = this.#owed()) {
        if (!(await this.#suggester.forget(owed))) await new Promise((r) => setTimeout(r, 60_000));
      }
    } finally { this.#paying = false; }
  }

  /** Signed in, but this TV's storage wouldn't keep it: for this session only, and no other window can have changed it. */
  #sessionOnly = false;

  /** Who this TV's storage says is signed in now: another window may have changed it. */
  #storedIdentity(): string { return this.#sessionOnly ? this.userPubkey : storedIdentity(); }

  /** "Use who I follow on Nostr". */
  setUseFollows(on: boolean): void { this.#reloadingTo({ settings: true }, () => this.follows.setOn(on)); this.followTick++; }

  /** Do this; if it reloads the page (see purgeFollowData), the next page says, or shows, `after`. */
  #reloadingTo(after: After, act: () => void): void {
    step(() => sessionStorage.setItem(AFTER_RELOAD, JSON.stringify(after)));
    act();
    if (!this.#purged) step(() => sessionStorage.removeItem(AFTER_RELOAD));
  }
  /** `forgot`: what signing out returned. */
  signedOutToast(forgot: boolean): void {
    this.toast(forgot ? 'Signed out' : 'Signed out here, but the TV couldn’t forget the saved login: it may sign you back in after a restart.', forgot ? 'info' : 'error');
  }

  /** Shops followed on Nostr that sell here, most recently followed first (none signed out, or switched off). */
  followedShops(): readonly { pubkey: string; market: Market }[] { void this.followTick; return this.follows.shops; }
  /**
   * Home's first row: "New from shops you follow" once it has cards; 'waiting' while it may still come
   * (signed in, follows on, and the list being read for the first time, or those shops' listings still
   * being read), so its place is kept at the top; null otherwise (signed out, follows off, or nothing to show).
   */
  followedSlot(visit: Visit): Row | 'waiting' | null {
    void this.followTick;
    if (!this.userPubkey || !this.follows.on) return null;
    const row = visit.rows.find((r) => r.id === 'followed' && r.cards.length > 0);
    if (row) return row;
    if (visit.down) return null;
    return (this.followsReading && !this.follows.at) || visit.followedWaiting ? 'waiting' : null;
  }

  /** For suggestions: a weaker sign than a saved shop. */
  #followedLiked(): Liked[] {
    const at = this.follows.at * 1000;
    return this.follows.shops.map((s) => ({ pubkey: s.pubkey, name: this.shopName(s.pubkey) || shortNpub(s.pubkey), addedAt: at }));
  }

  // --- favourite shops ----------------------------------------------------------------------
  /**
   * Shops saved on this TV by an older build, not followed yet: shown signed in (with follows on), each
   * with Follow, until followed. Nothing is published for them unless Follow is pressed.
   */
  savedOnTv(): readonly { pubkey: string; market: Market; name: string; picture: string }[] {
    void this.favouriteTick; void this.followTick; void this.knownTick;
    if (!this.userPubkey || !this.follows.on) return [];
    return this.favourites.shops.filter((f) => !this.followingShop(f.pubkey));
  }
  /** "Forget these": what was saved on this TV goes. */
  forgetSaved(): void {
    try { this.favourites.clear(); this.toast('Forgotten', 'ok'); } catch { this.toast('This TV’s storage wouldn’t forget them. Try again.', 'error'); }
    this.favouriteTick++;
  }

  // --- Follow and Unfollow (FOLLOWING: see follow/change.ts) --------------------------------------
  /** What Follow reads, signs and sends with: the real ones, unless a test puts fakes in before the first Follow. */
  followDeps: { reader: RelayReader; phone: PhoneSigner; publish: Publisher; locks: LockManager | null; channel?: Pick<BroadcastChannel, 'postMessage' | 'addEventListener'> | null; now: () => number } = {
    reader: new SocketReader(), phone: signOnPhone, publish: publishFollowList,
    locks: typeof navigator !== 'undefined' && navigator.locks ? navigator.locks : null,
    now: () => Math.floor(Date.now() / 1000),
  };
  #follow: FollowEditor | null = null;
  /** Follow is in this build, and can be used (never in a build that can order: it keeps one session of its own). */
  #following(): boolean { return FOLLOWING && !ORDERING; }
  #editor(): FollowEditor {
    if (this.#follow) return this.#follow;
    const d = this.followDeps;
    // How windows tell each other to stop a follow change (a switch, or a sign-out). Without Web Locks there is no Follow, so none is needed.
    if (d.channel === undefined) d.channel = d.locks && typeof BroadcastChannel === 'function' ? new BroadcastChannel('sofa-market-follow') : null;
    d.channel?.addEventListener('message', (m) => {
      const stop = (m as MessageEvent).data as { stopFollow?: unknown } | null;
      if (typeof stop?.stopFollow === 'string') this.#follow?.stop(stop.stopFollow);
    });
    this.#follow = new FollowEditor({
      reader: { query: (relays, filters, options) => this.followDeps.reader.query(relays, filters, options) },
      storage: localStorage,
      now: () => this.followDeps.now(),
      verify: signedEvent,
      relays: () => this.followListRelays(),
      accountFor: (pairing) => this.#accountFor(pairing),
      signOnPhone: (template, pairing, signal) => this.#signFollow(template, pairing, signal),
      publish: (event, relays, options) => this.followDeps.publish(event, relays, options),
      knownChanged: (pubkey, known) => this.#knownChanged(pubkey, known),
      // Nothing here is a note (kind 1): the clock is checked with the relays each time.
      recentFromOthers: () => [],
    }, d.locks);
    // Skips (when down) that no longer hold end now: this build's relays, or a stored account's signer, may name the
    // relay. Nothing has shown them yet, so no state changes (this may run inside Settings' $derived).
    this.#endStaleSkips();
    return this.#follow;
  }

  /** The accounts on this TV, written: an account (its signer's relays) may be new or gone, so skips (when down) that no longer hold end now. */
  #savePaired(list: readonly Paired[]): boolean {
    const saved = savePaired(list);
    this.#skipsMayHaveEnded();
    return saved;
  }

  /**
   * Skip `relay` when it's down, for the account of `pairing` (the one the question was asked
   * for), checked again now (FollowEditor.skipWhenDown). Says what went wrong; true if done.
   */
  async skipRelayWhenDown(pairing: string | null, relay: string): Promise<boolean> {
    if (!this.#following()) return false;
    const how = await this.#editor().skipWhenDown(pairing, relay);
    this.#relaysRev++;
    if (how === 'skipping') return true;
    if (how === 'busy') this.toast(FOLLOW_IN_PROGRESS, 'error');
    else if (how === 'listed') this.toast(stillListed(relay), 'error');
    else if (how === 'changed') this.toast(ACCOUNTS_CHANGED, 'error');
    else this.toast('This TV’s storage won’t keep that, so nothing was changed', 'error');
    return false;
  }

  /** Always wait for a relay skipped when down (Settings), checked again now (FollowEditor.alwaysWait). Says what went wrong; true if done. */
  async alwaysWaitFor(pairing: string | null, relay: string): Promise<boolean> {
    if (!this.#following()) return false;
    const how = await this.#editor().alwaysWait(pairing, relay);
    this.#relaysRev++;
    if (how === 'waiting') return true;
    if (how === 'busy') this.toast(FOLLOW_IN_PROGRESS, 'error');
    else if (how === 'changed') this.toast(ACCOUNTS_CHANGED, 'error');
    else this.toast('This TV’s storage won’t keep that, so nothing was changed', 'error');
    return false;
  }

  #relaysRev = $state(0);
  /** The configuration or a stored account changed: skips (when down) that no longer hold end now, for every account. */
  #skipsMayHaveEnded(): void {
    if (!this.#follow) return; // (not yet made: nothing has been read; made, it ends them first)
    this.#endStaleSkips();
    this.#relaysRev++;
  }
  #endStaleSkips(): void {
    const accounts: { pubkey: string; signer: string[] }[] = [];
    try { for (const a of [...loadPaired(), loadAccount()]) if (a) accounts.push({ pubkey: a.pubkey, signer: a.session?.bunker.relays ?? [] }); } catch { /* each read checks again */ }
    this.#follow?.endStaleSkipsEverywhere(accounts);
  }

  /** The signed-in account's relays for Settings: those that may be skipped when down, and those that are. Null if none, or storage can't be read. */
  get followRelays(): { skippable: string[]; skipped: string[] } | null {
    void this.#relaysRev;
    if (!this.#following()) return null;
    const account = loadAccount();
    if (!account?.session || account.pubkey !== this.userPubkey) return null;
    return this.#editor().relaysChecked(account.pubkey, account.session.bunker.relays);
  }

  /** The active pairing, as this TV's storage says now (null: nobody, or a build that can order). Follow, and its question, are bound to it. */
  pairing(): string | null {
    if (!this.#following()) return null;
    const a = loadAccount();
    return a ? pairingId(a) : null;
  }
  /** The account for `pairing`, if it is still the one signed in (storage read first). */
  #accountFor(pairing: string | null): FollowAccount | null {
    if (!this.#following() || !pairing) return null;
    const a = loadAccount();
    return a && pairingId(a) === pairing ? a : null;
  }
  async #signFollow(template: EventTemplate, pairing: string | null, signal: AbortSignal) {
    const account = this.#accountFor(pairing);
    if (!account) throw new FollowCancelled('Accounts changed on this TV');
    try {
      const signed = await this.followDeps.phone(account, template, { signal });
      this.#markSilent(account, false);
      // Storage is read again: another window may have signed out, or switched, while the phone was asked.
      if (signal.aborted || !this.#accountFor(pairing)) throw new FollowCancelled('Accounts changed on this TV');
      return signed;
    } catch (e) {
      if (e instanceof PhoneSilent) this.#markSilent(account, true);
      throw e;
    }
  }

  /** Who the signed-in account follows, as Follow knows it (K); null until known. */
  followsKnown = $state.raw<ReadonlySet<string> | null>(null);
  /** People whose follow is this TV's own change, not yet confirmed by a relay: their button sends it again. */
  followsUnsent = $state.raw<ReadonlySet<string>>(new Set());
  /** Bumped when either changes. */
  knownTick = $state(0);
  /** K for `pubkey`, if it can be read (storage that can't: as if none). */
  #known(pubkey: string): Known | null {
    if (!this.#following() || !isKey(pubkey)) return null;
    try { return this.#follow ? this.#follow.known(FOLLOW_LIST_KIND, pubkey) : loadKnown(localStorage, FOLLOW_LIST_KIND, pubkey, signedEvent); } catch { return null; }
  }
  #knownList(owner: string) { return this.#known(owner)?.list ?? null; }
  #showKnownFor(pubkey: string): void { const k = this.#known(pubkey); if (k) this.#showKnown(k); }
  #showKnown(k: Known): void {
    const now = listFollows(k.list);
    const before = unconfirmed(k) ? listFollows(k.parent!) : now;
    this.followsKnown = now;
    this.followsUnsent = new Set([...now].filter((p) => !before.has(p)).concat([...before].filter((p) => !now.has(p))));
    this.knownTick++;
  }
  /** K changed (a change made or settled, or a newer list seen): the button, the rows, and what was saved on this TV. */
  #knownChanged(pubkey: string, k: Known): void {
    if (pubkey !== this.userPubkey) return;
    this.#showKnown(k);
    void this.follows.take(pubkey, k.list);
  }
  /**
   * Shops saved on this TV that the signed-in account follows go from there: only after a read in full
   * (Follow's, which every relay it needs has answered) or a change a relay has confirmed, never on a
   * list as it arrives (a later relay may have a newer one without them), and never on one of this TV's
   * own changes no relay has confirmed yet.
   */
  #pruneSaved(pubkey: string): void {
    if (pubkey !== this.userPubkey) return;
    const k = this.#known(pubkey);
    if (k && !unconfirmed(k) && this.favourites.remove(listFollows(k.list))) this.favouriteTick++;
  }

  /** Is the signed-in account following this shop? A change of this TV's that no relay has confirmed shows as not made yet: pressing again sends it again. */
  followingShop(pubkey: string): boolean {
    void this.followTick; void this.knownTick;
    if (!this.userPubkey) return false;
    const has = this.followsKnown ? this.followsKnown.has(pubkey) : this.follows.following.has(pubkey);
    return has !== this.followsUnsent.has(pubkey);
  }

  /** Follow or Unfollow, step one: read in full and work out the change; nothing is signed or sent. */
  async prepareFollow(pubkey: string, action: FollowAction, pairing: string | null, signal?: AbortSignal): Promise<FollowPlan> {
    if (!this.#following()) throw new FollowRefused('Following isn’t in this version');
    const plan = await this.#editor().prepare(pubkey, action, pairing, signal);
    const owner = plan.base.pubkey;
    // The list this TV kept for the follows row (by this build or an earlier one, which kept no signed
    // copy) is a floor: never build on a list older than it. Read again, everywhere the row reads, and
    // the newer one comes into K as it arrives.
    const floor = this.follows.owner === owner ? this.follows.list : null;
    if (floor && floor.id !== plan.base.id && supersedes(floor, { at: plan.base.created_at, id: plan.base.id })) {
      void this.follows.refresh(true);
      throw new FollowRefused(OLDER_THAN_KEPT);
    }
    this.#pruneSaved(owner);
    return plan;
  }
  /** Follow or Unfollow, step two, once confirmed: the change, signed on the phone and sent. */
  async commitFollow(plan: FollowPlan, signal?: AbortSignal): Promise<FollowDone> {
    if (!this.#following()) throw new FollowRefused('Following isn’t in this version');
    const done = await this.#editor().commit(plan, signal);
    this.#pruneSaved(plan.base.pubkey);
    return done;
  }

  /** Has this TV told the viewer, once, that follow lists are public? */
  get followExplained(): boolean { try { return localStorage.getItem(FOLLOW_EXPLAINED_KEY) === '1'; } catch { return false; } }
  followIsExplained(): void { step(() => localStorage.setItem(FOLLOW_EXPLAINED_KEY, '1')); }

  /** Shops with a Follow or Unfollow under way from this window. */
  followBusy = $state.raw<ReadonlySet<string>>(new Set());
  #busy(pubkey: string, on: boolean): void {
    const next = new Set(this.followBusy);
    if (on) next.add(pubkey); else next.delete(pubkey);
    this.followBusy = next;
  }
  /** A Follow asked for while signed out (or before pairing this build): carried on with once the phone is paired. */
  #followAfterPairing: { pubkey: string; name: string; action: FollowAction } | null = null;
  /** The last sign-in's own work (a switch, or a session kept, waits for any follow change first): done when this settles. */
  #adopted: Promise<unknown> = Promise.resolve();

  /**
   * Follow or Unfollow a shop, as its button asks. Signed out (or signed in before this build, with no
   * way to reach the phone): says why and opens the sign-in; once paired, it carries on. Then, as in
   * Sofa Live: the list is read in full, the question asked with what was read ("Your list: N people,
   * last changed …"; the first time, that follow lists are public), bound to the pairing it was asked
   * for, and the one change made, signed on the phone. `signal`: the page it was asked from has gone
   * (before the question: nothing is asked).
   */
  async askFollow(shop: { pubkey: string; name: string }, signal?: AbortSignal, want?: FollowAction): Promise<void> {
    if (!this.#following() || this.followBusy.has(shop.pubkey)) return;
    if (!this.userPubkey) {
      this.toast('Sign in to follow shops');
      // The button read "Follow": that is what carries on, whatever the list turns out to hold.
      this.#followAfterPairing = { ...shop, action: 'follow' };
      this.router.openDialog({ kind: 'pair' });
      return;
    }
    const account = loadAccount();
    if (!account || account.pubkey !== this.userPubkey) return; // another window has changed who it is: this one is about to reload
    if (!account.session) {
      this.toast(PAIR_AGAIN);
      this.#followAfterPairing = { ...shop, action: want ?? (this.followingShop(shop.pubkey) ? 'unfollow' : 'follow') };
      this.router.openDialog({ kind: 'pair', again: true });
      return;
    }
    const pairing = pairingId(account), { pubkey, name } = shop;
    const action: FollowAction = want ?? (this.followingShop(pubkey) ? 'unfollow' : 'follow');
    this.#busy(pubkey, true);
    this.toast('Reading your follow list');
    try {
      const plan = await this.prepareFollow(pubkey, action, pairing, signal);
      // Still this account, and still on that page: else no question (they have moved on).
      if (this.pairing() !== pairing || signal?.aborted) return;
      if (!plan.tags && !plan.resend) { this.toast(action === 'follow' ? `Already following ${name}` : `You don’t follow ${name}`); return; }
      const verb = action === 'follow' ? 'Follow' : 'Unfollow';
      const first = !this.followExplained;
      const list = plan.resend
        ? `No relay has confirmed your last change, which already ${action === 'follow' ? 'follows' : 'unfollows'} them: ${verb} sends it again.`
        : `Your list: ${plan.count} ${plan.count === 1 ? 'person' : 'people'}, last changed ${listAge(plan.base.created_at, this.followDeps.now())}.`;
      this.router.openDialog({
        kind: 'confirm', title: `${verb} ${name}?`, confirmLabel: verb,
        body: `This updates your public Nostr follow list. ${list}${plan.skipped.map((r) => ` ${skippedRelay(r)}`).join('')}${first ? ' Follow lists on Nostr are public: anyone can see who you follow. Your phone asks you to approve each change, and nothing else in your list is touched.' : ''}`,
        onConfirm: () => { this.followIsExplained(); void this.#runFollow(plan, name); },
      });
    } catch (e) {
      // Before the question: nothing to say once they have moved on.
      if (!signal?.aborted) this.#sayWhy(e, pairing);
    } finally {
      this.#busy(pubkey, false);
    }
  }
  async #runFollow(plan: FollowPlan, name: string): Promise<void> {
    this.#busy(plan.pubkey, true);
    this.toast('Your phone will ask you to approve');
    try {
      const done = await this.commitFollow(plan);
      if (this.pairing() === plan.pairing) this.toast(done === 'saved' ? 'Already saved' : done === 'followed' ? `Following ${name}` : `Unfollowed ${name}`, 'ok');
    } catch (e) {
      this.#sayWhy(e, plan.pairing);
    } finally {
      this.#busy(plan.pubkey, false);
    }
  }
  /**
   * A relay no current list names couldn't be reached, didn't answer, or wants a log-in: say so,
   * and offer to skip it when down (asked first). Nothing else changes; no Follow runs.
   */
  #offerToSkip(e: RelayRefused, pairing: string | null): void {
    const { relay } = e;
    this.router.openDialog({
      kind: 'confirm', title: skipOfferTitle(e), body: SKIP_OFFER_BODY, confirmLabel: SKIP_LABEL, cancelLabel: 'Close',
      onConfirm: () => this.router.openDialog({
        kind: 'confirm', title: skipConfirmTitle(relay), body: SKIP_CONFIRM_BODY, confirmLabel: SKIP_CONFIRM_LABEL, danger: true,
        onConfirm: () => { void this.skipRelayWhenDown(pairing, relay).then((done) => { if (done) this.toast(skipping(relay)); }); },
      }),
    });
  }
  /** Say what went wrong, unless the account changed meanwhile (nothing is said for an old one, unless it may have been sent). */
  #sayWhy(e: unknown, pairing: string | null): void {
    if (e instanceof FollowRefused && e.message === MAYBE_SAVED) { this.toast(e.message, 'error'); return; }
    if (this.pairing() !== pairing) return;
    if (e instanceof RelayRefused && e.stoppable) { this.#offerToSkip(e, pairing); return; }
    if (e instanceof FollowCancelled) this.toast('Cancelled, so nothing was changed', 'error');
    else if (e instanceof FollowRefused && e.message === PAIR_AGAIN) { this.toast(e.message, 'error'); }
    else if (e instanceof FollowRefused || e instanceof SignatureRefused) this.toast(e.message, 'error');
    else if (e instanceof PairingOverBudget) this.toast('Your phone’s answer was more than this TV takes, so nothing was changed', 'error');
    else if (e instanceof PhoneSilent) this.toast(e.message, 'error'); // says to pair again (and the Account page offers it)
    else if (e instanceof PairingCancelled) this.toast(`${e.message}, so nothing was changed`, 'error');
    else this.toast('Something went wrong, so nothing was changed. Try again', 'error');
  }
  /** Paired (signed in, or paired again): a Follow asked for before that carries on once the sign-in has `closed`, for whoever is signed in then. */
  pairedForFollow(closed: Promise<void>): void {
    const shop = this.#followAfterPairing;
    this.#followAfterPairing = null;
    // Once the sign-in has closed and its own work is done (the session kept, under the follow lock).
    if (shop) void Promise.all([closed, this.#adopted.catch(() => undefined)]).then(() => {
      if (this.userPubkey && loadAccount()?.session) void this.askFollow(shop, undefined, shop.action);
    });
  }
  /** The sign-in was given up: the Follow waiting for it goes too. */
  pairingGivenUp(): void { this.#followAfterPairing = null; }

  /** Mark a pairing "Phone not answering" (a signature timed out), or clear it (one was signed). */
  #markSilent(account: FollowAccount, silent: boolean): void {
    const list = loadPaired();
    const i = list.findIndex((p) => samePairing({ pubkey: p.pubkey, pairedAt: p.pairedAt ?? 0, session: p.session ?? null }, account));
    if (i < 0 || !!list[i]!.silent === silent) return;
    const next = list.map((p, j) => (j === i ? { ...p, silent } : p));
    if (this.#savePaired(next)) this.paired = next;
  }

  /**
   * Ask every window to stop the follow change of whoever is signed in (as storage says), then do
   * `work` once none is under way (the follow lock, in every window); if someone else is signed in by
   * then, their turn too. Without Web Locks there is no Follow: at once. Every change of accounts goes
   * this way, except signing out of one that isn't active (nothing of Follow's uses it).
   */
  #waitForFollow<T>(work: () => T): T | Promise<T> {
    if (!this.#following() || !this.followDeps.locks) { this.#follow?.stop(); return work(); }
    const editor = this.#editor(), active = () => loadAccount()?.pubkey ?? '';
    return (async () => {
      for (let round = 0; ; round++) {
        const pk = active();
        try { this.followDeps.channel?.postMessage({ stopFollow: pk }); } catch { /* closed */ }
        if (!pk) return work();
        editor.stop(pk);
        const got = await editor.exclusive(pk, async () => (active() === pk || round >= 8 ? { done: await work() } : null));
        if (got) return got.done;
      }
    })();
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
      catalog: this.catalog, place: this.place, store: ((kept) => ({
        ...kept,
        load: () => { const v = unstamp(kept.load(), followOwner()); if (v === undefined) kept.clear(); return v ?? null; },
        save: (json: string) => this.#keep((by) => kept.save(by ? JSON.stringify(stamp(JSON.parse(json) as unknown, by)) : json)),
      }))(localShelfStore()), rates: () => this.rates, fiat: () => this.fiat,
      // Only those found by asking about the whole list: never one that was merely opened, so what Home
      // asks for doesn't depend on what was looked at.
      followed: () => this.follows.discovered.map((s) => s.pubkey), following: () => this.follows.following,
      viewed: () => (this.looks.on ? this.looks.looks.map((l) => l.address) : []),
      names: (pubkeys) => this.faces.want(pubkeys), focused: focusedKey,
      ...(this.config.curatorPubkey ? { featured: () => this.catalog.featured() } : {}),
    }, newSeed(), now));
  }
  /** On Home: the half hour only counts from leaving it. */
  enterHome(): Visit {
    const v = this.visit(); v.leftAt = 0; this.#onHome = true;
    // A long-running TV: the list kept is read again now and then (only if it is old).
    void this.follows.refresh();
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
  #suggester = new Suggester((input, init) => fetch(input, init), { owed: () => this.#owed(), paid: (epoch) => this.#paid(epoch), epoch: currentEpoch });
  #suggesting: { visit: Visit; stop: AbortController } | null = null;
  #stopSuggesting(): void { this.#suggesting?.stop.abort(); this.#suggesting = null; }
  /** Why each suggested card is there. */
  because = $state.raw<ReadonlyMap<string, string>>(new Map());

  /** Work out the row for this visit, if it has none yet. Home is usable all along. */
  async suggest(visit: Visit): Promise<void> {
    // The follows epoch as this began, before anything is waited for: every question it leads to says it,
    // so the suggestions server refuses them all once somebody signs out, or switches follows off, anywhere.
    const epoch = currentEpoch();
    // Another window has done so already, and this one hasn't heard (it is about to reload): nothing is asked.
    if (this.#epoch() !== this.#began) return;
    // Only on Home, and only once whether suggestions are wanted is known.
    if (this.looksStore === 'loading' || !this.#onHome || visit !== this.#visit) return;
    const followed = this.#followedLiked();
    // Shops count only as followed on Nostr, under "Use who I follow on Nostr" (none signed out, or switched off).
    if (this.#suggesting?.visit === visit || visit.has('suggested') || !Suggester.enough(this.looks, [], followed)) return;
    this.#stopSuggesting();
    const mine = this.#suggesting = { visit, stop: new AbortController() }, { signal } = mine.stop;
    const pick = () => this.#suggester.pick(this.looks, visit.pool(), [], visit.seed, { signal, followed, epoch });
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
    // One signer at a time: the one before is let go (closed, and its relay pool destroyed).
    const before = this.signer;
    if (before && before !== signer) void Promise.resolve().then(() => before.close?.()).catch(() => { /* closed anyway */ });
    this.signer = signer;
    this.userPubkey = saved.userPubkey;
    this.#client = clientOf(saved);
    // Only what resuming needs: never a pairing secret.
    if (persist) localStorage.setItem(SESSION_KEY, JSON.stringify(cleanSession(saved)));
    this.#knowAccount(saved.userPubkey);
    this.follows.start(saved.userPubkey);
  }

  /** Signed in with ordering off: the key only. The signer that gave it has already been let go. */
  /** False (and nothing changes) for a key that isn't one. */
  /** Signed in as somebody else already: another account, added (see #switchTo). False too with MAX_PAIRED already, if it is a new one. */
  /**
   * `session`: how to reach the phone for Follow (the pairing's own client key, the phone's key and
   * relays: never a secret of the person's), kept with the account. Paired again as the one signed in:
   * the new session takes the old one's place, once any follow change under way has stopped.
   */
  adoptIdentity(pubkey: string, session?: PhoneSession): boolean {
    if (!isKey(pubkey)) return false;
    const phone = !ORDERING && FOLLOWING && session ? phoneSession(session) : null;
    if (!ORDERING && this.userPubkey && pubkey !== this.userPubkey) {
      if (this.accountsFull(pubkey)) return false;
      const done = this.#waitForFollow(() => this.#switchTo(pubkey, {}, '', phone));
      if (done instanceof Promise) this.#adopted = done;
      return done instanceof Promise ? true : done;
    }
    if (!ORDERING && phone && pubkey === this.userPubkey) {
      const done = this.#waitForFollow(() => this.#pairedAgain(pubkey, phone));
      if (done instanceof Promise) this.#adopted = done;
      return done instanceof Promise ? true : done;
    }
    this.signer = null;
    this.userPubkey = pubkey;
    try { localStorage.setItem(IDENTITY_KEY, pubkey); this.#sessionOnly = false; } catch { this.#sessionOnly = true; /* for this session only */ }
    this.#knowAccount(pubkey);
    this.#showKnownFor(pubkey);
    this.follows.start(pubkey);
    if (!ORDERING) {
      this.paired = withPaired(this.paired, pubkey, Date.now(), this.follows.on);
      if (phone) this.paired = withSession(this.paired, pubkey, phone, Date.now());
      this.#savePaired(this.paired);
    }
    return true;
  }
  /** The one signed in, paired again: its new session (and no "Phone not answering"). */
  #pairedAgain(pubkey: string, phone: PhoneSession): boolean {
    if (pubkey !== this.userPubkey) return false;
    const was = this.paired.find((p) => p.pubkey === pubkey)?.pairedAt ?? 0;
    const list = withSession(withPaired(this.paired, pubkey, Date.now(), this.follows.on), pubkey, phone, Math.max(Date.now(), was + 1));
    if (!this.#savePaired(list)) { this.toast('Couldn’t save this: this TV’s storage is full.', 'error'); return false; }
    this.paired = list;
    return true;
  }
  /** The active account's phone: whether this TV can reach it for Follow, and whether it stopped answering. */
  phoneOf(pubkey: string): { paired: boolean; silent: boolean } {
    const p = this.paired.find((x) => x.pubkey === pubkey);
    return { paired: !!p?.session, silent: !!p?.session && !!p.silent };
  }

  // --- accounts (ordering off: see market/accounts.ts) -----------------------------------------
  /** The accounts signed in on this TV, the most recently used first, the active one among them. With ordering on, none: one session, as ever. */
  paired = $state.raw<readonly Paired[]>([]);
  /** Bumped as profiles of listed accounts arrive. */
  #profilesTick = $state(0);
  /** There is room for `pubkey` (one already listed always has). */
  accountsFull(pubkey = ''): boolean { return !this.paired.some((p) => p.pubkey === pubkey) && this.paired.length >= MAX_PAIRED; }
  /** For the Account page: each listed account, with its name and picture as known, the active one marked. */
  pairedAccounts(): { pubkey: string; name: string; picture: string; active: boolean }[] {
    void this.#profilesTick;
    return this.paired.map(({ pubkey }) => {
      const p = pubkey === this.userPubkey ? this.account : this.#profileOf(pubkey);
      return { pubkey, name: accountName(pubkey, p), picture: p?.picture ?? '', active: pubkey === this.userPubkey };
    });
  }
  /** Look up the profiles of listed accounts not known yet this session (as the active one's is). */
  knowPaired(): void {
    for (const { pubkey } of this.paired) {
      if (pubkey === this.userPubkey || this.#accountAsking.has(pubkey) || this.#accountOutcomes.has(pubkey)) continue;
      this.#accountAsking.add(pubkey);
      void this.#askAccount(pubkey).finally(() => this.#accountAsking.delete(pubkey));
    }
  }
  #profileOf(pubkey: string): Account | null {
    const outcome = this.#accountOutcomes.get(pubkey), kept = this.#accounts.load(pubkey);
    const known = outcome && 'failed' in outcome ? outcome.profile : outcome;
    return isProfile(known) ? known : isProfile(kept) ? kept : null;
  }
  #rereadPaired(): void {
    const listed = loadPaired();
    this.paired = !this.userPubkey || listed.some((p) => p.pubkey === this.userPubkey) ? listed : withPaired(listed, this.userPubkey, Date.now(), this.follows.on).slice(0, MAX_PAIRED);
  }

  /** Switch to another account on this TV, with no phone needed. False if it can't be (not listed, or storage refused). */
  switchAccount(pubkey: string): boolean {
    if (ORDERING || !this.userPubkey || pubkey === this.userPubkey || !this.paired.some((p) => p.pubkey === pubkey)) return false;
    // A follow change under way for the one signed in (in any window) stops first, and the switch waits for it.
    const done = this.#waitForFollow(() => this.#switchTo(pubkey));
    return done instanceof Promise ? true : done;
  }

  /**
   * Be `to` from now on, as signing out and in again would be, without forgetting who was signed in
   * (unless `dropping` them: signing out of the active one, with others left). The list, then who is
   * active, then the follows switch as it was left for `to`, are written first; then, as for a sign-out,
   * off the screen, and everything read for anybody's follows is cleared (the suggestions server is asked
   * to forget, with a new epoch), and the page reloads, in every window.
   */
  #switchTo(to: string, after: After = {}, dropping = '', phone: PhoneSession | null = null): boolean {
    const from = this.userPubkey;
    let list = withoutPaired(this.paired, dropping);
    // Leaving: its follows switch is kept for it, as it was.
    const left = list.find((p) => p.pubkey === from);
    if (left) list = withPaired(list, from, left.usedAt, this.follows.on);
    // Each account has its own: a new one here starts on, whatever another chose.
    const follows = list.find((p) => p.pubkey === to)?.follows ?? true;
    // The most recently used from now on, even within the same millisecond.
    list = withPaired(list, to, Math.max(Date.now(), ...list.map((p) => p.usedAt + 1)), follows);
    // Paired just now: how to reach the phone for Follow goes with it.
    if (phone) list = withSession(list, to, phone, Date.now());
    this.#savePaired(list);
    try { localStorage.setItem(IDENTITY_KEY, to); } catch {
      this.toast('Couldn’t switch: this TV’s storage is full.', 'error');
      return false;
    }
    this.paired = list;
    step(() => { if (follows) localStorage.setItem(FOLLOWS_ON, to); else localStorage.removeItem(FOLLOWS_ON); });
    this.#reloadingTo({ ...after, switchedTo: to }, () => {
      void this.leave();
      if (!this.#purged) this.purgeFollowData('', true);
    });
    return true;
  }

  /**
   * Sign out of one account: only it is forgotten. The active one: if others are left, the most recently
   * used of them takes over (see #switchTo); if not, signed out, as ever. False if storage refused.
   */
  async signOutOf(pubkey: string): Promise<boolean> {
    if (!ORDERING && pubkey && pubkey !== this.userPubkey) {
      if (!this.paired.some((p) => p.pubkey === pubkey)) return true;
      this.paired = withoutPaired(this.paired, pubkey);
      const saved = this.#savePaired(this.paired);
      await this.#forgetKnown(pubkey);
      return saved;
    }
    // A follow change under way for them (in any window) stops first, and the sign-out waits for it.
    const leaving = this.userPubkey;
    return this.#waitForFollow(() => {
      const go = () => {
        const next = ORDERING || !this.userPubkey ? null : nextPaired(this.paired, this.userPubkey);
        if (next) return this.#switchTo(next.pubkey, { signedOut: true }, this.userPubkey);
        return this.#signOutLast();
      };
      const forgot = this.#forgetKnown(leaving);
      return forgot ? forgot.then(go) : go();
    });
  }
  /**
   * Signed out of `pubkey`: the follow list (and relay list) Follow kept for them (K) goes too, unless
   * it holds a change of this TV's that no relay has confirmed yet (then it stays, so that change is
   * never lost or undone: signing in again sends it, or settles it). Checked under K's own lock.
   */
  #forgetKnown(pubkey: string): Promise<void> | void {
    if (!this.#following() || !isKey(pubkey)) return;
    const drop = () => {
      let k: Known | null;
      try { k = loadKnown(localStorage, FOLLOW_LIST_KIND, pubkey, signedEvent); } catch { return; /* can't tell: kept */ }
      if (k && unconfirmed(k)) return;
      try { localStorage.removeItem(knownKey(FOLLOW_LIST_KIND, pubkey)); localStorage.removeItem(knownKey(RELAY_LIST_KIND, pubkey)); } catch { /* storage unavailable */ }
    };
    const locks = this.followDeps.locks;
    if (!locks) { drop(); return; }
    return locks.request(`sofa-market-known:${pubkey}`, { mode: 'exclusive' }, () => drop()).then(() => undefined, () => undefined);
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
    this.#profilesTick++;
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

  /** Be signed in as whoever the stored session says, in every window at once. */
  private followSession(): void {
    let saved: unknown = null;
    try { saved = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null'); } catch { /* as if there were none */ }
    const next = isSavedSession(saved) ? cleanSession(saved) : null, sameBuyer = (next?.userPubkey ?? '') === this.userPubkey;
    // An older record with more in it (a pairing secret) is written back with only what resuming needs.
    if (next && needsCleaning(saved as SavedSession)) { try { localStorage.setItem(SESSION_KEY, JSON.stringify(next)); } catch { /* kept as it was */ } }
    // The same buyer, paired again elsewhere, is a new phone link too: this window takes it up, and lets the old go.
    if (sameBuyer && (next ? clientOf(next) : '') === this.#client) return;
    // A different buyer leaves first; the same buyer's old link is let go by adopt().
    if (this.userPubkey && !sameBuyer) void this.leave();
    try { if (next) this.adopt(resumeSession(next), next, false); } catch { /* not a session we can use */ }
  }

  /** Sign out of the active account (see signOutOf). False if the TV couldn't forget the saved login (storage refused): it may sign in again after a restart. */
  signOut(): Promise<boolean> { return this.signOutOf(this.userPubkey); }

  async #signOutLast(): Promise<boolean> {
    const mine = this.#client;
    let forgot = true;
    // What is kept goes first: what was read for their follows is cleared after (see purgeFollowData), so
    // the page going at any point in between never leaves them signed in. With ordering on, only the
    // session this window signed in with: one that another window has just saved, before this one heard
    // of it, stays.
    let saved: unknown = null;
    try { saved = JSON.parse(localStorage.getItem(SESSION_KEY) ?? 'null'); } catch { /* unreadable: nobody's */ }
    try { if (!ORDERING || !isSavedSession(saved) || clientOf(saved) === mine) localStorage.removeItem(SESSION_KEY); } catch { forgot = false; }
    try { localStorage.removeItem(IDENTITY_KEY); } catch { forgot = false; }
    // Whether their follows are used goes with them (a remembered "off" stays, for whoever signs in next).
    step(() => localStorage.removeItem(FOLLOWS_ON));
    // Signed out of the last account on this TV: none is left listed, and nothing of theirs carries over
    // to the next to sign in (whose follows switch starts on). (With others left, see signOutOf.)
    if (!ORDERING) { this.paired = []; this.#savePaired([]); }
    step(() => localStorage.removeItem(FOLLOWS_OFF));
    // Then off the screen (and, if their follows were used, the page reloads, saying so).
    let left: Promise<void> = Promise.resolve();
    this.#reloadingTo({ signedOut: forgot }, () => { left = this.leave(); });
    await left;
    return forgot;
  }

  private async leave(): Promise<void> {
    const leaving = this.signer;
    this.signer = null;
    this.userPubkey = '';
    this.#client = '';
    this.#sessionOnly = false;
    this.#session++;
    this.orders?.forget();
    this.account = null;
    // Whom they follow goes with them, from this TV's storage too. (What Follow knows of their public
    // list, K, stays per account, as in Sofa Live: a relay that missed a change can't undo it later.)
    this.follows.forget();
    this.#follow?.stop();
    this.followsKnown = null;
    this.followsUnsent = new Set();
    this.knownTick++;
    this.#followAfterPairing = null;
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
  async share(p: Product): Promise<{ mode: Mode; ok: number; note: EventTemplate }> {
    const note = shareNote(p, this.priceMain(p), Date.now() / 1000, this.config.readRelays.slice(0, 2));
    return { ...(await this.dispatcher.shareNote(note, this.signer, publishToRelays, this.config.noteRelays, this.userPubkey)), note };
  }

  /**
   * "Buy again": the order's items, at their latest listing, back in that shop's cart, then the
   * cart opens. Anything gone, sold out, short or re-priced is spelled out first. It never
   * places an order: checkout (and its confirmations) still does that.
   */
  async buyAgain(r: OrderRecord): Promise<void> {
    if (!ORDERING) return; // there are no orders to buy again from, and no cart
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
