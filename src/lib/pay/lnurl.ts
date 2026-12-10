/**
 * Lightning address (LUD-16) to invoice, for a shop whose `payment_preference` is `lud16`, or
 * whose own payment request names a lightning address instead of an invoice.
 *
 * The TV only ever *shows* the invoice as a QR code for a phone wallet. It holds no wallet and
 * pays nothing. LUD-21 `verify` (when the provider offers it) tells us when it was paid.
 *
 * What the provider learns: the amount, this TV's internet address and that somebody is paying
 * this shop. Never the order id, the items or who the buyer is: no LNURL `comment` is sent.
 *
 * Every answer is checked. Many providers put the callback on another domain (blink.sv,
 * walletofsatoshi.com), so that is allowed, as long as it is https on a public host.
 */
import { bech32 } from '@scure/base';
import { isPublicHost } from '../market/parse';
import { checkInvoice, sha256Hex, tidyInvoice } from './bolt11';

export class LnurlError extends Error {}

export interface PayParams {
  callback: string;
  /** Millisats. */
  minSendable: number;
  maxSendable: number;
  /** The raw string, exactly as sent: invoices commit to its hash. */
  metadata: string;
}

export interface Invoice {
  pr: string;
  paymentHash: string;
  /** Unix seconds. */
  expiresAt: number;
  verify?: string;
}

export interface FetchDeps {
  fetch: typeof fetch;
  /** Unix seconds. */
  now?: () => number;
}

/** An https URL on a public host (no IP addresses, localhost or home-network names), or ''. */
export function publicHttps(value: unknown): string {
  if (typeof value !== 'string' || value.length > 4096) return '';
  try {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && isPublicHost(u.hostname) ? u.href : '';
  } catch {
    return '';
  }
}

/** name@domain -> https://domain/.well-known/lnurlp/name ; lnurl1... -> its decoded https URL. */
export function lnurlEndpoint(address: string): string {
  const a = address.trim().toLowerCase();
  if (a.startsWith('lnurl1')) {
    let url = '';
    try { url = publicHttps(new TextDecoder().decode(bech32.fromWords(bech32.decode(a as `${string}1${string}`, 2000).words))); } catch { /* refused below */ }
    if (!url) throw new LnurlError('LNURL must be https, on a public address');
    return url;
  }
  const m = /^([a-z0-9._+-]+)@([a-z0-9.-]+\.[a-z]{2,})$/.exec(a);
  if (!m || !isPublicHost(m[2]!)) throw new LnurlError('Not a lightning address');
  return `https://${m[2]}/.well-known/lnurlp/${m[1]}`;
}

const reasonOf = (j: Record<string, unknown> | null, otherwise: string): string => (typeof j?.reason === 'string' ? j.reason.slice(0, 200) : otherwise);

export function parsePayParams(json: unknown): PayParams {
  const j = json as Record<string, unknown> | null;
  if (!j || j.tag !== 'payRequest') throw new LnurlError(reasonOf(j, 'Not an LNURL-pay endpoint'));
  const callback = publicHttps(j.callback);
  if (!callback) throw new LnurlError('The payment provider’s address isn’t one this TV will open.');
  const minSendable = Number(j.minSendable), maxSendable = Number(j.maxSendable);
  if (!Number.isFinite(minSendable) || !Number.isFinite(maxSendable) || minSendable <= 0 || maxSendable < minSendable) throw new LnurlError('Bad amount limits');
  if (typeof j.metadata !== 'string') throw new LnurlError('The payment provider’s answer is incomplete.');
  return { callback, minSendable, maxSendable, metadata: j.metadata };
}

async function getJson(deps: FetchDeps, url: string): Promise<unknown> {
  const res = await deps.fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
  // A redirect can lead anywhere; where we ended up has to pass the same test.
  if (res.url && !publicHttps(res.url)) throw new LnurlError('The payment provider’s address isn’t one this TV will open.');
  if (!res.ok) throw new LnurlError(`HTTP ${res.status}`);
  return res.json();
}

/** Step 1: does the address work, and does it take this amount? Creates no invoice. */
export async function payParams(address: string, sats: number, deps: FetchDeps): Promise<PayParams> {
  const params = parsePayParams(await getJson(deps, lnurlEndpoint(address)));
  const msats = sats * 1000;
  if (msats < params.minSendable || msats > params.maxSendable) throw new LnurlError(`This shop’s wallet accepts ${Math.ceil(params.minSendable / 1000).toLocaleString('en')} to ${Math.floor(params.maxSendable / 1000).toLocaleString('en')} sats per payment.`);
  return params;
}

/** Step 2: an invoice for exactly `sats`, fully checked. */
export async function requestInvoice(address: string, sats: number, deps: FetchDeps): Promise<Invoice> {
  const params = await payParams(address, sats, deps);
  const url = new URL(params.callback);
  url.searchParams.set('amount', String(sats * 1000));
  const j = (await getJson(deps, url.href)) as Record<string, unknown> | null;
  if (!j || typeof j.pr !== 'string') throw new LnurlError(reasonOf(j, 'No invoice returned'));
  const pr = tidyInvoice(j.pr);
  const now = deps.now?.() ?? Date.now() / 1000;
  const { paymentHash, expiresAt } = checkInvoice(pr, { sats, now, metadataHash: await sha256Hex(params.metadata) });
  const verify = publicHttps(j.verify);
  return { pr, paymentHash, expiresAt, ...(verify ? { verify } : {}) };
}

/** LUD-21: has it been paid? `preimage` is as the provider gave it: still to be checked. */
export async function checkSettled(verifyUrl: string, deps: FetchDeps): Promise<{ settled: boolean; preimage?: string }> {
  if (!publicHttps(verifyUrl)) return { settled: false };
  const j = (await getJson(deps, verifyUrl)) as Record<string, unknown> | null;
  if (j?.status !== 'OK' || j.settled !== true) return { settled: false };
  return { settled: true, ...(typeof j.preimage === 'string' && j.preimage ? { preimage: j.preimage.toLowerCase() } : {}) };
}
