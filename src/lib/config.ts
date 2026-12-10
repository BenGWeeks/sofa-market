/**
 * Settings, from Vite env vars at build time (see .env.example). All optional: the defaults are
 * the relays the two marketplaces themselves read (PlebeianApp/market src/lib/constants.ts and
 * Conduit-BTC/core-commerce conduit/shop/shop.config.ts).
 */
import { countryCode } from './market/places';
import { parseRelays } from './nostr/relays';

export interface AppConfig {
  /** Where listings, profiles and public order messages are read from. */
  readRelays: string[];
  /** Those of them run by a marketplace: without these, a list is missing a lot. */
  marketRelays: string[];
  /** Asked as well for shops' names and pictures: a public directory of Nostr profiles. */
  profileRelays: string[];
  /** Where Gamma-dialect (Plebeian) order events are published. */
  gammaOrderRelays: string[];
  /** Fallback inbox for Conduit merchants with no kind 10050 / 10002 relay list. */
  conduitOrderRelays: string[];
  /** Relays for the NIP-46 pairing conversation with the phone. */
  signerRelays: string[];
  /** Where a shared kind 1 note goes. */
  noteRelays: string[];
  /**
   * Optional curator pubkey (hex) whose kind 30405 d=featured_products list and kind 10000
   * mute list are honoured, as Plebeian Market does with its app key. Empty = latest products.
   */
  curatorPubkey: string;
  /** Where the viewer is (alpha-2), for "Delivers to …", until they choose another in Settings. */
  country: string;
  /** Fiat currency to show beside sats ('' = off). */
  fiatCurrency: string;
}

type Env = Record<string, string | boolean | undefined>;
const s = (env: Env, key: string): string => {
  const v = env[key];
  return typeof v === 'string' ? v.trim() : '';
};

export const DEFAULT_READ_RELAYS = [
  'wss://relay.plebeian.market',
  'wss://relay.conduit.market',
  'wss://relay.ditto.pub',
  'wss://nos.lol',
  'wss://relay.damus.io',
  'wss://relay.primal.net',
];

export function readConfig(env: Env): AppConfig {
  const curator = s(env, 'VITE_CURATOR_PUBKEY').toLowerCase();
  const fiat = s(env, 'VITE_FIAT_CURRENCY').toUpperCase();
  const readRelays = parseRelays(s(env, 'VITE_READ_RELAYS') || DEFAULT_READ_RELAYS.join(','));
  return {
    readRelays,
    marketRelays: readRelays.filter((url) => /^relay\.(plebeian|conduit)\.market$/.test(new URL(url).hostname)),
    profileRelays: parseRelays(s(env, 'VITE_PROFILE_RELAYS') || 'wss://purplepag.es'),
    gammaOrderRelays: parseRelays(s(env, 'VITE_GAMMA_ORDER_RELAYS') || 'wss://relay.plebeian.market,wss://nos.lol,wss://relay.damus.io,wss://relay.nostr.net'),
    conduitOrderRelays: parseRelays(s(env, 'VITE_CONDUIT_ORDER_RELAYS') || 'wss://relay.conduit.market,wss://relay.ditto.pub'),
    signerRelays: parseRelays(s(env, 'VITE_SIGNER_RELAYS') || 'wss://relay.nsec.app,wss://relay.primal.net'),
    noteRelays: parseRelays(s(env, 'VITE_NOTE_RELAYS') || 'wss://nos.lol,wss://relay.damus.io,wss://relay.primal.net'),
    curatorPubkey: /^[0-9a-f]{64}$/.test(curator) ? curator : '',
    country: countryCode(s(env, 'VITE_COUNTRY')) || 'GB',
    fiatCurrency: fiat === 'OFF' ? '' : /^[A-Z]{3}$/.test(fiat) ? fiat : 'GBP',
  };
}
