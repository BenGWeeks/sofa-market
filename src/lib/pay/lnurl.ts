/**
 * LNURL-pay (LUD-06/16) to get a Lightning invoice from the merchant's own lightning address,
 * which is how both Plebeian Market and Conduit ("pay now") take payment: the buyer's client
 * asks the merchant's LNURL server for an invoice, and the buyer pays it from their own wallet.
 *
 * The TV only ever *shows* the invoice as a QR code for a phone wallet to scan. It holds no
 * wallet and pays nothing. LUD-21 `verify` (when the server offers it) lets us notice payment
 * without any wallet access.
 *
 * Safety: every response is checked. We refuse an invoice whose amount differs from what we
 * asked for, and only follow https URLs on the lightning address's own domain.
 */
import { isPublicHost } from '../market/parse';
import { bech32 } from '@scure/base';
import { invoiceAmountMsats } from './bolt11';

export class LnurlError extends Error {}

export interface PayParams {
  callback: string;
  minSendable: number;
  maxSendable: number;
  commentAllowed: number;
}

export interface Invoice {
  pr: string;
  verify?: string;
}

/** name@domain -> https://domain/.well-known/lnurlp/name ; lnurl1... -> its decoded https URL. */
export function lnurlEndpoint(address: string): string {
  const a = address.trim().toLowerCase();
  if (a.startsWith('lnurl1')) {
    const { words } = bech32.decode(a as `${string}1${string}`, 2000);
    const url = new TextDecoder().decode(bech32.fromWords(words));
    let host = '';
    try { host = new URL(url).hostname; } catch { /* refused below */ }
    if (!url.startsWith('https://') || !isPublicHost(host)) throw new LnurlError('LNURL must be https, on a public address');
    return url;
  }
  const m = /^([a-z0-9._+-]+)@([a-z0-9.-]+\.[a-z]{2,})$/.exec(a);
  if (!m || !isPublicHost(m[2]!)) throw new LnurlError('Not a lightning address');
  return `https://${m[2]}/.well-known/lnurlp/${m[1]}`;
}

export function parsePayParams(json: unknown, endpoint: string): PayParams {
  const j = json as Record<string, unknown>;
  if (!j || j.tag !== 'payRequest') throw new LnurlError(typeof j?.reason === 'string' ? j.reason.slice(0, 200) : 'Not an LNURL-pay endpoint');
  const callback = typeof j.callback === 'string' ? j.callback : '';
  let cb: URL;
  try { cb = new URL(callback); } catch { throw new LnurlError('Bad callback'); }
  if (cb.protocol !== 'https:' || cb.hostname !== new URL(endpoint).hostname) throw new LnurlError('Callback must be https on the same domain');
  const minSendable = Number(j.minSendable), maxSendable = Number(j.maxSendable);
  if (!Number.isFinite(minSendable) || !Number.isFinite(maxSendable) || minSendable <= 0 || maxSendable < minSendable) throw new LnurlError('Bad amount limits');
  return { callback: cb.href, minSendable, maxSendable, commentAllowed: Number(j.commentAllowed) || 0 };
}

export function parseInvoice(json: unknown, expectedMsats: number, callback: string): Invoice {
  const j = json as Record<string, unknown>;
  if (!j || typeof j.pr !== 'string') throw new LnurlError(typeof j?.reason === 'string' ? j.reason.slice(0, 200) : 'No invoice returned');
  const pr = j.pr.trim().toLowerCase();
  if (invoiceAmountMsats(pr) !== expectedMsats) throw new LnurlError('The invoice amount does not match the order. Not showing it.');
  let verify: string | undefined;
  if (typeof j.verify === 'string') {
    try {
      const v = new URL(j.verify);
      if (v.protocol === 'https:' && v.hostname === new URL(callback).hostname) verify = v.href;
    } catch { /* ignore */ }
  }
  return verify ? { pr, verify } : { pr };
}

export interface FetchDeps { fetch: typeof fetch }

const getJson = async (deps: FetchDeps, url: string): Promise<unknown> => {
  const res = await deps.fetch(url, { credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!res.ok) throw new LnurlError(`HTTP ${res.status}`);
  return res.json();
};

/** Ask the merchant's LNURL server for an invoice of exactly `sats`. Only called in LIVE mode. */
export async function requestInvoice(address: string, sats: number, comment: string, deps: FetchDeps): Promise<Invoice> {
  const endpoint = lnurlEndpoint(address);
  const params = parsePayParams(await getJson(deps, endpoint), endpoint);
  const msats = sats * 1000;
  if (msats < params.minSendable || msats > params.maxSendable) throw new LnurlError(`This shop's wallet accepts ${Math.ceil(params.minSendable / 1000)}–${Math.floor(params.maxSendable / 1000)} sats per payment.`);
  const url = new URL(params.callback);
  url.searchParams.set('amount', String(msats));
  if (comment && params.commentAllowed > 0) url.searchParams.set('comment', comment.slice(0, params.commentAllowed));
  return parseInvoice(await getJson(deps, url.href), msats, params.callback);
}

/** LUD-21: has it been paid? Returns the preimage once settled. */
export async function checkSettled(verifyUrl: string, deps: FetchDeps): Promise<{ settled: boolean; preimage?: string }> {
  const j = (await getJson(deps, verifyUrl)) as Record<string, unknown>;
  if (j?.status !== 'OK') return { settled: false };
  const preimage = typeof j.preimage === 'string' && /^[0-9a-f]{64}$/i.test(j.preimage) ? j.preimage.toLowerCase() : undefined;
  return { settled: j.settled === true, ...(preimage ? { preimage } : {}) };
}
