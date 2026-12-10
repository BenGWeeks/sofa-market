/**
 * Where somebody receives private messages: the relays in their kind 10050 list, and nowhere
 * else. NIP-17: "Clients MUST only publish events to the relays listed in the recipient's kind
 * 10050 event. If such a list is not found that indicates the user is not ready to receive
 * messages and clients shouldn't try." So there is no fallback to any other relay here.
 */
import type { NostrEvent } from 'nostr-tools/core';
import { isPublicHost, supersedes } from '../market/parse';
import { believable, type Answers, type Mailbox } from './mailbox';
import { parseRelays } from './relays';

export const DM_RELAYS_KIND = 10050;

/** One kind 10050 list, as signed: which one it is, when it was made, and every relay it names. */
export interface KnownList { id: string; at: number; urls: string[] }

export type Inbox =
  /** `unread`: in the list as well, but not for this TV (no wss://, not a public host, or one too many). */
  | { state: 'ok'; relays: string[]; unread: string[]; list?: KnownList }
  /** Enough relays answered, and none has a list. */
  | { state: 'none' }
  /** There is a list, but nothing in it that this TV can use (wss:// on a public host). `unread`: what it names. */
  | { state: 'unusable'; unread: string[]; list?: KnownList }
  /** Too few relays answered to know. */
  | { state: 'unreadable' };

/** NIP-17 suggests 1-3 relays; a few more are fine, hundreds are not. */
export const MAX_INBOX_RELAYS = 6;

export const urlsOf = (list: NostrEvent): string[] => list.tags.filter((t) => t[0] === 'relay' && typeof t[1] === 'string').map((t) => t[1]!);

export function inboxRelays(urls: string[]): { relays: string[]; unread: string[] } {
  const relays = parseRelays(urls, 50).filter((u) => isPublicHost(new URL(u).hostname)).slice(0, MAX_INBOX_RELAYS);
  const named = urls.map((u) => parseRelays([u])[0] ?? u.trim()).filter((u) => /^wss?:\/\/./i.test(u));
  return { relays, unread: [...new Set(named)].filter((u) => !relays.includes(u)) };
}

/** Read an answer that included `{ kinds: [10050], authors: [pubkey] }`. */
export function inboxFrom(answers: Answers, pubkey: string): Inbox {
  // The newest; of two from the same second, the one with the lower id (NIP-01).
  const list = answers.events.filter((e) => e.kind === DM_RELAYS_KIND && e.pubkey === pubkey).reduce<NostrEvent | undefined>((best, e) => (!best || supersedes({ at: e.created_at, id: e.id }, { at: best.created_at, id: best.id }) ? e : best), undefined);
  if (!list) return { state: believable(answers) ? 'none' : 'unreadable' };
  return inboxOf({ id: list.id, at: list.created_at, urls: urlsOf(list) });
}

export function inboxOf(list: KnownList): Inbox {
  const { relays, unread } = inboxRelays(list.urls);
  return relays.length ? { state: 'ok', relays, unread, list } : { state: 'unusable', unread, list };
}

/** The newest inbox list of a buyer's seen on this TV, so that an older one a relay still has can't take a relay off it. */
export interface ListStore { load(buyer: string): unknown; save(buyer: string, list: KnownList): void }
export const localListStore = (key = 'sofa-market:inbox-list'): ListStore => ({
  load: (buyer) => { try { return JSON.parse(localStorage.getItem(`${key}:${buyer}`) ?? 'null'); } catch { return null; } },
  /** Throws if it can't: then no code is shown, as a restart would forget the list. */
  save: (buyer, list) => localStorage.setItem(`${key}:${buyer}`, JSON.stringify(list)),
});
export const isKnownList = (v: unknown): v is KnownList => {
  const l = v as KnownList;
  return !!l && typeof l.id === 'string' && typeof l.at === 'number' && Array.isArray(l.urls) && l.urls.every((u) => typeof u === 'string');
};

export async function findInbox(mailbox: Mailbox, lookupRelays: string[], pubkey: string): Promise<Inbox> {
  return inboxFrom(await mailbox.ask(lookupRelays, [{ kinds: [DM_RELAYS_KIND], authors: [pubkey] }]), pubkey);
}

export const SHOP_INBOX_PROBLEM: Record<Exclude<Inbox['state'], 'ok'>, string> = {
  none: 'This shop hasn’t said where it receives private messages (it has no inbox list on Nostr), so an order can’t reach it.',
  unusable: 'This shop’s inbox list has no relay this TV can reach, so an order can’t be delivered.',
  unreadable: 'Couldn’t check where this shop receives private messages: too few relays answered. Try again in a moment.',
};
const BUYER_INBOX_PROBLEM: Record<Exclude<Inbox['state'], 'ok'>, string> = {
  none: 'Your Nostr account has no message inbox list (kind 10050), so the shop couldn’t answer you or ask for payment. Set up private messages in your Nostr app first.',
  unusable: 'Your own message inbox list has no relay this TV can reach, so it couldn’t read the shop’s answer.',
  unreadable: 'Couldn’t check where you receive private messages: too few relays answered. Try again in a moment.',
};

/** Relays by their short names, for a sentence. */
export const relayNames = (urls: string[]): string => {
  const names = urls.map((u) => u.replace(/^wss?:\/\//i, '').replace(/\/$/, '').slice(0, 80));
  return names.length > 3 ? `${names.slice(0, 3).join(', ')} and ${names.length - 3} more` : names.join(', ');
};
/** Why this TV can't count on reading everything the shop sends the buyer, or ''. */
export const buyerInboxProblem = (i: Inbox): string => (i.state === 'unusable' && i.unread.length ? `Your message inbox list names only ${relayNames(i.unread)}, which this TV can’t read, so it couldn’t read the shop’s answer. Add a relay that starts with wss:// in your Nostr app first.`
  : i.state !== 'ok' ? BUYER_INBOX_PROBLEM[i.state]
  : i.unread.length ? `Your message inbox list names ${relayNames(i.unread)}, which this TV can’t read, so it could miss what the shop says. Remove it from the list in your Nostr app first.` : '');
