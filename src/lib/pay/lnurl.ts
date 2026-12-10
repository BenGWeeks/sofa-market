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
 * walletofsatoshi.com), so that is allowed, as long as it is https on a public host. Redirects
 * are refused before they are followed, and an answer has a time limit and a size limit.
 *
 * A limit: a browser can't see which address a name leads to. A provider could point its own name
 * at something in the home. https makes that harmless: that device would need a certificate for the
 * provider's name, so the browser hangs up before it sends the request. That is why these requests
 * aren't passed through this app's own server, which would be one more thing to attack.
 *
 * What can't be proved from here: that the provider passes the money on to the shop. The shop chose
 * the address; the screen says who is being paid.
 */
import { bech32 } from '@scure/base';
import { clean, isPublicHost } from '../market/parse';
import { checkInvoice, sha256Hex, tidyInvoice } from './bolt11';

export class LnurlError extends Error {}

export interface PayParams {
  callback: string;
  /** Millisats. */
  minSendable: number;
  maxSendable: number;
  /** The raw string, exactly as sent: invoices commit to its hash. */
  metadata: string;
  /** What the provider says the payment is for (its one `text/plain` entry). */
  description: string;
}

export interface Invoice {
  pr: string;
  /** The host asked for it, and what that host says the payment is for. */
  host: string;
  description: string;
  paymentHash: string;
  /** The node that signed the invoice. */
  payee: string;
  /** Unix seconds. */
  expiresAt: number;
  verify?: string;
}

export interface FetchDeps {
  fetch: typeof fetch;
  /** Unix seconds. */
  now?: () => number;
  timeLimitMs?: number;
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

/** LUD-06: an array of arrays, with exactly one `text/plain` entry and at most one picture. Throws for anything else. */
export function readMetadata(metadata: unknown): string {
  let list: unknown = null;
  try { if (typeof metadata === 'string') list = JSON.parse(metadata); } catch { /* refused below */ }
  const entries = Array.isArray(list) && list.every((e) => Array.isArray(e) && typeof e[0] === 'string') ? (list as [string, unknown][]) : [];
  const plain = entries.filter(([type]) => type === 'text/plain').map(([, text]) => text), images = entries.filter(([type]) => type.startsWith('image/'));
  if (plain.length !== 1 || typeof plain[0] !== 'string' || images.length > 1) throw new LnurlError('The payment provider’s answer is incomplete.');
  const text = clean(plain[0], 1000);
  return text.length > 120 ? `${text.slice(0, 119)}…` : text;
}

const NOT_OURS = 'The payment provider’s address isn’t one this TV will open.';

export function parsePayParams(json: unknown): PayParams {
  const j = json as Record<string, unknown> | null;
  if (!j || j.tag !== 'payRequest') throw new LnurlError('The payment provider doesn’t know this address.');
  const callback = publicHttps(j.callback);
  if (!callback) throw new LnurlError(NOT_OURS);
  const minSendable = Number(j.minSendable), maxSendable = Number(j.maxSendable);
  if (!Number.isFinite(minSendable) || !Number.isFinite(maxSendable) || minSendable <= 0 || maxSendable < minSendable) throw new LnurlError('Bad amount limits');
  return { callback, minSendable, maxSendable, description: readMetadata(j.metadata), metadata: j.metadata as string };
}

/** Long enough for a slow provider, short enough not to hold up everything else about the order. */
export const TIME_LIMIT_MS = 15_000;
/** Room for metadata with a picture in it (LUD-06 allows 136 kB of base64), and no more. */
export const SIZE_LIMIT = 256 * 1024;

async function getJson(deps: FetchDeps, url: string): Promise<unknown> {
  const signal = AbortSignal.timeout(deps.timeLimitMs ?? TIME_LIMIT_MS);
  try {
    const res = await deps.fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store', redirect: 'error', signal });
    if (!res.ok || !res.body) throw new LnurlError(`The payment provider answered with an error (${res.status}).`);
    const reader = res.body.getReader();
    const parts: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > SIZE_LIMIT) { void reader.cancel(); throw new LnurlError('The payment provider’s answer is too long.'); }
      parts.push(value);
    }
    const all = new Uint8Array(size);
    let at = 0;
    for (const p of parts) { all.set(p, at); at += p.byteLength; }
    return JSON.parse(new TextDecoder().decode(all)) as unknown;
  } catch (e) {
    if (e instanceof LnurlError) throw e;
    if (signal.aborted) throw new LnurlError('The payment provider didn’t answer in time.');
    throw new LnurlError(e instanceof SyntaxError ? 'The payment provider’s answer makes no sense.' : 'Couldn’t reach the payment provider.');
  }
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
  if (!j || typeof j.pr !== 'string') throw new LnurlError('The payment provider didn’t give an invoice.');
  const pr = tidyInvoice(j.pr);
  const now = deps.now?.() ?? Date.now() / 1000;
  const { paymentHash, expiresAt, payee } = checkInvoice(pr, { sats, now, metadataHash: await sha256Hex(params.metadata) });
  const verify = publicHttps(j.verify);
  return { pr, paymentHash, expiresAt, payee, host: new URL(lnurlEndpoint(address)).host, description: params.description, ...(verify ? { verify } : {}) };
}

/** LUD-21: has it been paid? `preimage` is as the provider gave it: still to be checked. */
export async function checkSettled(verifyUrl: string, deps: FetchDeps): Promise<{ settled: boolean; preimage?: string }> {
  if (!publicHttps(verifyUrl)) return { settled: false };
  const j = (await getJson(deps, verifyUrl)) as Record<string, unknown> | null;
  if (j?.status !== 'OK' || j.settled !== true) return { settled: false };
  return { settled: true, ...(typeof j.preimage === 'string' && j.preimage ? { preimage: j.preimage.toLowerCase() } : {}) };
}
