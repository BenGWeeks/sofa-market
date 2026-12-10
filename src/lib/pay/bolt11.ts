/**
 * Reads a BOLT 11 invoice well enough to decide whether to show it. The TV never pays: it only
 * shows a QR code, so this is the one check between a wrong invoice and the buyer's wallet.
 *
 * `checkInvoice` refuses an invoice with a bad checksum or signature, for another network,
 * without an amount or for a different one, that has expired (or is about to), or (for an invoice
 * from a lightning address) whose description hash is not the hash of that address's own metadata.
 *
 * What that proves: the invoice is exactly as the node `payee` made it. Not who runs that node.
 */
import { secp256k1 } from '@noble/curves/secp256k1.js';
import { bech32 } from '@scure/base';

export class InvoiceError extends Error {}

export interface DecodedInvoice {
  network: string;
  /** null = the invoice doesn't name an amount. */
  amountMsats: number | null;
  /** Unix seconds. */
  createdAt: number;
  expiresAt: number;
  /** 64 hex characters. */
  paymentHash: string;
  /** SHA-256 of a description kept elsewhere; '' if it has a plain `description` instead. */
  descriptionHash: string;
  /** The node that signed it (33-byte key, hex): where the money goes first. */
  payee: string;
}

const HRP = /^ln(bcrt|bc|tbs|tb|sb)(?:([1-9]\d*)([munp]?))?$/;
const MSATS_PER_BTC = 100_000_000_000n;
const DIVISOR: Record<string, bigint> = { '': 1n, m: 1_000n, u: 1_000_000n, n: 1_000_000_000n, p: 1_000_000_000_000n };
const SIGNATURE_WORDS = 104;
const TAG = { p: 1, x: 6, d: 13, s: 16, n: 19, h: 23 } as const;
const DEFAULT_EXPIRY = 3600;

const toNumber = (words: number[]): number => words.reduce((n, w) => n * 32 + w, 0);
const toHex = (bytes: Uint8Array): string => [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
/** Five-bit words to bytes. `pad`: the last few bits become a byte too, filled with zeros. */
const toBytes = (words: number[], pad = false): Uint8Array => {
  let bits = 0, value = 0;
  const out: number[] = [];
  for (const w of words) {
    value = (value << 5) | w;
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((value >> bits) & 255); value &= (1 << bits) - 1; }
  }
  if (pad && bits) out.push((value << (8 - bits)) & 255);
  return Uint8Array.from(out);
};
/** 52 words hold 256 bits and 4 of padding; 53 hold a 33-byte key and 1. */
const hash256 = (words: number[]): string => toHex(toBytes(words).slice(0, 32));

/** Whose signature is on it? BOLT 11: over SHA-256 of the prefix, then the data as bytes. */
function signerOf(prefix: string, words: number[], named: string): string {
  const signature = toBytes(words.slice(-SIGNATURE_WORDS));
  const signed = new Uint8Array([...new TextEncoder().encode(prefix), ...toBytes(words.slice(0, -SIGNATURE_WORDS), true)]);
  try {
    // The library wants the recovery id first, and hashes `signed` itself.
    const signer = toHex(secp256k1.recoverPublicKey(Uint8Array.from([signature[64]!, ...signature.slice(0, 64)]), signed));
    if (named && named !== signer) throw new Error('signed by somebody else');
    return signer;
  } catch {
    throw new InvoiceError('The invoice’s signature is wrong, so it can’t be trusted.');
  }
}

/** Upper-case, "lightning:" prefix and stray spaces are all fine in a QR code or a message. */
export const tidyInvoice = (text: string): string => text.trim().toLowerCase().replace(/^lightning:/, '');

export const looksLikeInvoice = (text: string): boolean => /^ln(bcrt|bc|tbs|tb|sb)\d*[munp]?1[02-9ac-hj-np-z]{20,}$/.test(tidyInvoice(text));

function amountOf(digits: string | undefined, multiplier: string | undefined): number | null {
  if (!digits) return null;
  const scaled = BigInt(digits) * MSATS_PER_BTC;
  const divisor = DIVISOR[multiplier ?? '']!;
  if (scaled % divisor !== 0n) throw new InvoiceError('The invoice’s amount makes no sense.');
  const msats = scaled / divisor;
  if (msats > BigInt(Number.MAX_SAFE_INTEGER)) throw new InvoiceError('The invoice’s amount makes no sense.');
  return Number(msats);
}

/** Throws InvoiceError for anything that isn't a well-formed invoice, properly signed. */
export function decodeInvoice(invoice: string): DecodedInvoice {
  const text = tidyInvoice(invoice);
  if (text.length > 4096) throw new InvoiceError('That isn’t a Lightning invoice.');
  let prefix: string, words: number[];
  try {
    const d = bech32.decode(text as `${string}1${string}`, false);
    prefix = d.prefix;
    words = Array.from(d.words);
  } catch {
    throw new InvoiceError('The invoice is damaged (its checksum is wrong).');
  }
  const m = HRP.exec(prefix);
  if (!m || words.length < 7 + SIGNATURE_WORDS) throw new InvoiceError('That isn’t a Lightning invoice.');
  const createdAt = toNumber(words.slice(0, 7));
  const fields = words.slice(7, -SIGNATURE_WORDS);
  const found: { paymentHash: string[]; secrets: number; plain: number; descriptionHash: string[]; expiry: number; payee: string } = { paymentHash: [], secrets: 0, plain: 0, descriptionHash: [], expiry: DEFAULT_EXPIRY, payee: '' };
  for (let i = 0; i < fields.length;) {
    if (i + 3 > fields.length) throw new InvoiceError('The invoice is damaged.');
    const type = fields[i]!, length = fields[i + 1]! * 32 + fields[i + 2]!;
    const data = fields.slice(i + 3, i + 3 + length);
    if (data.length !== length) throw new InvoiceError('The invoice is damaged.');
    i += 3 + length;
    if ((type === TAG.p || type === TAG.h || type === TAG.s) && length !== 52) throw new InvoiceError('The invoice is damaged.');
    if (type === TAG.p) found.paymentHash.push(hash256(data));
    else if (type === TAG.h) found.descriptionHash.push(hash256(data));
    else if (type === TAG.s) found.secrets++;
    else if (type === TAG.d) found.plain++;
    else if (type === TAG.x) found.expiry = toNumber(data);
    else if (type === TAG.n && length === 53) found.payee = toHex(toBytes(data).slice(0, 33));
  }
  if (found.paymentHash.length !== 1 || found.secrets !== 1) throw new InvoiceError('The invoice is missing something wallets need.');
  if (found.plain + found.descriptionHash.length !== 1) throw new InvoiceError('The invoice has no description, or two.');
  return {
    network: m[1]!, amountMsats: amountOf(m[2], m[3]), createdAt, expiresAt: createdAt + found.expiry,
    paymentHash: found.paymentHash[0]!, descriptionHash: found.descriptionHash[0] ?? '',
    payee: signerOf(prefix, words, found.payee),
  };
}

/** Too close to its end to scan, approve and pay. */
export const EXPIRY_MARGIN_S = 30;

export interface InvoiceRules {
  sats: number;
  /** Unix seconds. */
  now: number;
  /** For an invoice from a lightning address: SHA-256 (hex) of its LNURL `metadata` string. */
  metadataHash?: string;
}

export function checkInvoice(invoice: string, rules: InvoiceRules): DecodedInvoice {
  const d = decodeInvoice(invoice);
  if (d.network !== 'bc') throw new InvoiceError('The invoice is for a test network, not real bitcoin.');
  if (d.amountMsats === null) throw new InvoiceError('The invoice doesn’t say how much it is for.');
  if (d.amountMsats !== rules.sats * 1000) throw new InvoiceError(`The invoice is for ${(d.amountMsats / 1000).toLocaleString('en')} sats, not ${rules.sats.toLocaleString('en')} sats.`);
  if (d.expiresAt <= rules.now + EXPIRY_MARGIN_S) throw new InvoiceError('The invoice has expired.');
  if (rules.metadataHash && d.descriptionHash && d.descriptionHash !== rules.metadataHash) throw new InvoiceError('The invoice isn’t for this shop’s lightning address.');
  return d;
}

export async function sha256Hex(data: string | Uint8Array): Promise<string> {
  const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource)));
}

/** Is this really the proof of payment for that invoice? */
export async function preimageMatches(preimage: string, paymentHash: string): Promise<boolean> {
  if (!/^[0-9a-f]{64}$/i.test(preimage)) return false;
  const bytes = Uint8Array.from(preimage.match(/../g)!.map((h) => parseInt(h, 16)));
  return (await sha256Hex(bytes)) === paymentHash;
}
