/**
 * One read from several relays at once. Three things the library's own query doesn't do:
 *  - it hands over events as they arrive, so a page can fill in while slow relays catch up;
 *  - it doesn't wait for the slowest relay: once most of the working ones have answered, the rest
 *    get a moment more (a relay that is down can take 15 seconds to say so);
 *  - it knows the difference between "there is nothing" and "nobody answered", and says which of the
 *    relays that matter most didn't.
 *
 * Relays are strangers' servers, so what they may send is limited too: how big an event can be
 * (checked before its signature, which is the slow part), and how many and how much per question.
 */
import type { Filter } from 'nostr-tools/filter';
import type { NostrEvent } from 'nostr-tools/core';

export interface QueryOptions {
  maxWaitMs?: number;
  onEvent?: (ev: NostrEvent) => void;
  /**
   * For lists that should show at once. Answers soon after the first relay that leaves this saying
   * there is something to show, then reads on until every relay has answered or run out of time;
   * `onDone` then has everything. Until it says so there is no early answer, and no empty one.
   */
  first?: (found: NostrEvent[]) => boolean;
  /** The relays that matter most for this question: these get longer (KEY_WAIT_MS) to answer. */
  key?: string[];
  /**
   * Called once, when reading has really ended: everything found, and which key relays hadn't finished.
   * `everyone`: every relay asked sent all it had (none left behind, down, or cut off).
   */
  onDone?: (all: NostrEvent[], missing: string[], complete: boolean, everyone?: boolean) => void;
  /**
   * For strangers' content (reviews, comments): every event a relay sends counts, rejected ones
   * too. A relay that sends more than `perRelay` is cut off (only that relay); once `total` have
   * come from all of them, reading stops. `complete` (onDone) is false only if the answer was really
   * cut short: a relay was cut off, the total was reached, or no relay finished at all. A slow relay
   * left behind as usual (see GRACE_MS) is not that.
   */
  budget?: Budget;
  /** Wait for the `key` relays for as long as there is, not just a little longer than for the others. */
  patient?: boolean;
  /** Stop waiting for stragglers as soon as this says there is enough. `open`: key relays still to finish. */
  enough?: (open: number) => boolean;
}
/** `maxContent`: an event whose content is longer is counted, then dropped (never kept for later). */
export interface Budget { perRelay: number; total: number; maxContent?: number }
export type Query = (relays: string[], filter: Filter, options?: QueryOptions) => Promise<NostrEvent[]>;

/** Too few relays answered to say that there is nothing to show. */
export class RelaysDownError extends Error {
  constructor() { super('The marketplaces’ relays did not answer.'); }
}

/** The part of a relay connection this needs (so tests can stand in for one). */
export interface RelayLike {
  subscribe(filters: Filter[], on: { onevent: (ev: NostrEvent) => void; oneose: () => void; onclose: () => void; alreadyHaveEvent: (id: string) => boolean; eoseTimeout: number; oninvalidevent?: (ev: unknown) => void }): { close(): void };
}
export type Connect = (url: string, timeoutMs: number) => Promise<RelayLike>;

export const MAX_WAIT_MS = 5000;
export const GRACE_MS = 700;
/** How much longer to wait for a key relay, once the others would have been enough. */
export const KEY_WAIT_MS = 2000;

/** The largest real listing that isn't a picture pasted in as text is well under 64 KB. */
export const MAX_EVENT_CHARS = 256 * 1024;
export const MAX_EVENT_TAGS = 5000;
export const MAX_PER_RELAY = 1000;
export const MAX_TOTAL_CHARS = 24 * 1024 * 1024;

/**
 * A contact list (kind 3) has a line for everyone followed, so one of a few thousand is well over the
 * limit above. Only a question about contact lists can be answered with one (the relay library drops
 * events that don't match the question before anything else), and only the signed-in account's own is
 * asked for, once in a while; it is cut to the newest 2,000 after reading.
 */
export const MAX_LIST_CHARS = 2 * 1024 * 1024;
export const MAX_LIST_TAGS = 20_000;
const CONTACTS = 3;

/** Roughly how big an event is, giving up once it is too big. Infinity = don't even look at it. */
export function sizeOf(ev: Pick<NostrEvent, 'content' | 'tags'> & { kind?: number }): number {
  const list = ev.kind === CONTACTS, chars = list ? MAX_LIST_CHARS : MAX_EVENT_CHARS;
  if (typeof ev.content !== 'string' || !Array.isArray(ev.tags) || ev.tags.length > (list ? MAX_LIST_TAGS : MAX_EVENT_TAGS)) return Infinity;
  let n = ev.content.length;
  for (const tag of ev.tags) {
    if (!Array.isArray(tag)) return Infinity;
    for (const v of tag) n += typeof v === 'string' ? v.length + 1 : 1;
    if (n > chars) return Infinity;
  }
  return n > chars ? Infinity : n;
}

/**
 * Every list in a filter without repeats and in a fixed order: who is asked about, and in what order,
 * then depends only on what is asked, never on the order things happened to be seen or read in.
 */
export function tidy(filter: Filter): Filter {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(filter)) {
    out[k] = !Array.isArray(v) ? v : [...new Set<string | number>(v)].sort((a, b) => (typeof a === 'number' && typeof b === 'number' ? a - b : String(a) < String(b) ? -1 : String(a) > String(b) ? 1 : 0));
  }
  return out as Filter;
}

export const makeQuery = (connect: Connect): Query => (relays, asked, { maxWaitMs = MAX_WAIT_MS, onEvent, enough, first, patient = false, key = [], onDone, budget } = {}) =>
  new Promise((resolve, reject) => {
    // No relay to ask: with a budget (strangers' content) that is not a whole answer either.
    if (!relays.length) { onDone?.([], [], !budget, !budget); resolve([]); return; }
    const filter = tidy(asked);
    const found = new Map<string, NostrEvent>();
    const subs = new Set<{ close(): void }>();
    // Key relays that haven't sent everything (yet).
    const missing = new Set(key.filter((url) => relays.includes(url)));
    const keys = missing.size;
    const perRelay = budget?.perRelay ?? Math.min(filter.limit ?? MAX_PER_RELAY, MAX_PER_RELAY);
    let answered = 0, ended = 0, chars = 0, over = false, cut = false, received = 0;
    let keysOpen = keys;
    let grace: ReturnType<typeof setTimeout> | undefined, patience: ReturnType<typeof setTimeout> | undefined, early: ReturnType<typeof setTimeout> | undefined;
    const finish = () => {
      if (over) return;
      over = true;
      clearTimeout(limit);
      clearTimeout(grace);
      clearTimeout(patience);
      clearTimeout(early);
      for (const s of subs) s.close();
      // Nothing found proves nothing if most relays, or all the ones that matter, never answered.
      if (!found.size && (answered * 2 < relays.length || (keys && missing.size === keys))) reject(new RelaysDownError());
      else { onDone?.([...found.values()], [...missing], !cut && answered > 0, !cut && answered === relays.length); resolve([...found.values()]); }
    };
    const limit = setTimeout(finish, maxWaitMs);

    for (const url of relays) {
      let done = false, sent = 0;
      let sub: { close(): void } | undefined;
      const end = (ok: boolean) => {
        if (done || over) return;
        done = true;
        ended++;
        if (ok) answered++;
        if (key.includes(url)) keysOpen--;
        if (ok) missing.delete(url);
        if (ended === relays.length) finish();
        else if (first) {
          if (!early && first([...found.values()])) early = setTimeout(() => resolve([...found.values()]), GRACE_MS); // and read on
        } else if (enough?.(keysOpen)) grace ??= setTimeout(finish, GRACE_MS);
        else if (answered * 2 > relays.length - (ended - answered)) {
          if (!keysOpen) grace ??= setTimeout(finish, GRACE_MS);
          else if (!patient) patience ??= setTimeout(finish, KEY_WAIT_MS);
        }
      };
      /** One more event from this relay. False once it has sent more than it was asked for. */
      const within = (): boolean => {
        if (budget && ++received > budget.total) { cut = true; finish(); return false; }
        if (++sent <= perRelay) return true;
        if (!done) {
          // Taken out of subs first, so finish() (which this may lead to) won't close it again; and
          // closed only after its ending is recorded, because closing calls onclose at once (the
          // library does), which must find it already done rather than count it as a failure.
          const mine = sub;
          if (mine) subs.delete(mine);
          if (budget) {
            // Cut off: not an answer (so no grace for the others), just one relay fewer to wait for.
            cut = true;
            done = true;
            ended++;
            if (key.includes(url)) keysOpen--;
            mine?.close();
            if (ended === relays.length) finish();
          } else {
            end(true);
            mine?.close();
          }
        }
        return false;
      };
      connect(url, maxWaitMs).then((relay) => {
        if (over) return;
        sub = relay.subscribe([filter], {
          onevent: (ev) => {
            if (over || done) return;
            // With a budget every delivery counts, once, duplicates too (the library doesn't always
            // spot one by its id first); without, as it always was.
            if (budget ? !within() || found.has(ev.id) : found.has(ev.id) || !within()) return;
            // Charged, and then not kept if it is too big to be used at all.
            if (budget?.maxContent !== undefined && (typeof ev.content !== 'string' || ev.content.length > budget.maxContent)) return;
            const size = sizeOf(ev);
            if (size === Infinity) return;
            chars += size;
            // (With a budget, its event counts are the limit instead.)
            if (!budget && chars > MAX_TOTAL_CHARS) { cut = true; finish(); return; }
            found.set(ev.id, ev);
            onEvent?.(ev);
            if (enough?.(keysOpen)) grace ??= setTimeout(finish, GRACE_MS);
          },
          oneose: () => end(true),
          onclose: () => end(false),
          // Checking a signature is the slow part, so don't check the same event once per relay.
          alreadyHaveEvent: (id) => { const had = found.has(id); if (had && !done && !over) within(); return had || done; },
          // The library would otherwise call a silent relay "finished" after its own timeout.
          eoseTimeout: maxWaitMs + 60_000,
          // With a budget, what the library turned away (wrong kind, bad signature) counts as well.
          ...(budget ? { oninvalidevent: () => { if (!over && !done) within(); } } : {}),
        });
        if (over || done) sub.close(); else subs.add(sub);
      }).catch(() => end(false));
    }
  });
