/**
 * One-off, READ-ONLY check that the parsers understand real listings. Sends only REQ
 * subscriptions for public listing kinds (no authors, no personal data), closes them at EOSE
 * or after a timeout, and never publishes. Prints counts, not content.
 *
 *   npm run check:relays
 */
import { SimplePool } from 'nostr-tools/pool';
import type { NostrEvent } from 'nostr-tools/core';
import { Catalog } from '../src/lib/market/catalog';
import { parseProduct, parseShippingOption } from '../src/lib/market/parse';
import { fetchRates } from '../src/lib/market/price';

const SOURCES: Record<string, string[]> = {
  plebeian: ['wss://relay.plebeian.market'],
  conduit: ['wss://relay.conduit.market'],
  public: ['wss://nos.lol', 'wss://relay.damus.io'],
};

const pool = new SimplePool();
const query = (relays: string[], filter: Parameters<SimplePool['querySync']>[1]) => pool.querySync(relays, filter, { maxWait: 6000 });

function summarise(name: string, events: NostrEvent[]): void {
  const parsed = events.map(parseProduct);
  const ok = parsed.filter((p) => p !== null);
  const currencies: Record<string, number> = {};
  const markets: Record<string, number> = {};
  for (const p of ok) {
    currencies[p.price.currency] = (currencies[p.price.currency] ?? 0) + 1;
    markets[p.market] = (markets[p.market] ?? 0) + 1;
  }
  const dropped = events.filter((_, i) => parsed[i] === null);
  const reasons: Record<string, number> = {};
  for (const e of dropped) {
    const has = (t: string) => e.tags.some((x) => x[0] === t);
    const why = !has('title') ? 'no title' : !has('price') ? 'no price' : e.tags.some((x) => x[0] === 'visibility' && x[1] === 'hidden') ? 'hidden' : 'bad price/other';
    reasons[why] = (reasons[why] ?? 0) + 1;
  }
  console.log(`\n[${name}] ${events.length} kind-30402 events -> ${ok.length} parsed, ${dropped.length} dropped`, reasons);
  console.log('  dialect:', markets, ' currencies:', currencies);
  console.log('  with images:', ok.filter((p) => p.images.length).length, ' with shipping refs:', ok.filter((p) => p.shipping.length).length,
    ' with tags:', ok.filter((p) => p.tags.length).length, ' digital:', ok.filter((p) => p.format === 'digital').length);
  const clients = new Set(ok.map((p) => p.client).filter(Boolean));
  console.log('  client tags seen:', [...clients].slice(0, 8));
}

async function main(): Promise<void> {
  for (const [name, relays] of Object.entries(SOURCES)) {
    try {
      summarise(name, await query(relays, { kinds: [30402], limit: 150 }));
    } catch (e) {
      console.log(`[${name}] failed:`, (e as Error).message);
    }
  }
  const ship = await query([...SOURCES.plebeian!, ...SOURCES.conduit!], { kinds: [30406], limit: 100 });
  const opts = ship.map(parseShippingOption).filter((o) => o !== null);
  console.log(`\n[shipping] ${ship.length} kind-30406 -> ${opts.length} parsed; country code lengths:`,
    opts.reduce<Record<string, number>>((m, o) => { for (const c of o.countries) m[c.length] = (m[c.length] ?? 0) + 1; return m; }, {}));

  // The catalogue class end to end, against the default union of relays.
  const catalog = new Catalog({ relays: [...SOURCES.plebeian!, ...SOURCES.conduit!], query: (r, f, w) => pool.querySync(r, f, { maxWait: w ?? 6000 }) });
  const latest = await catalog.latest(100);
  const shops = Catalog.shops(latest);
  const profiles = await catalog.profilesFor(shops.slice(0, 20).map((s) => s.pubkey));
  console.log(`\n[catalog] latest=${latest.length} shops=${shops.length} profiles=${profiles.size}/${Math.min(20, shops.length)} with lud16=${[...profiles.values()].filter((p) => p.lud16).length}`);
  console.log('  top categories:', Catalog.categories(latest, 10).map((c) => `${c.tag}(${c.count})`).join(', '));
  const withShip = latest.find((p) => p.shipping.length);
  if (withShip) {
    const so = await catalog.shippingOptions(withShip.shipping.map((s) => s.coord));
    console.log(`  shipping refs resolved for one product: ${so.length}/${withShip.shipping.length}`);
  }
  const search = await catalog.search('bitcoin');
  console.log(`  search "bitcoin": ${search.length} results`);

  try {
    const rates = await fetchRates();
    console.log(`\n[rates] yadio: ${Object.keys(rates).length} currencies; has USD/GBP/EUR:`, ['USD', 'GBP', 'EUR'].map((c) => c in rates));
  } catch (e) {
    console.log('[rates] failed:', (e as Error).message);
  }
}

main().finally(() => {
  pool.close([...new Set(Object.values(SOURCES).flat())]);
  pool.destroy();
  setTimeout(() => process.exit(0), 200);
});
