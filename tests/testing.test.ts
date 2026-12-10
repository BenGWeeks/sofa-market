import { describe, expect, it } from 'vitest';
import { Catalog } from '../src/lib/market/catalog';
import { isTestListing, type Tested } from '../src/lib/market/testing';
import { MERCHANT, MERCHANT_SK, fakeQuery, signed } from './helpers/fakes';

const is = (title: string, over: Partial<Tested> = {}) => isTestListing({ title, summary: '', description: '', tags: [], marked: false, ...over });

describe('test listings', () => {
  // All but a few of these titles are real ones from the marketplaces' relays, December 2026.
  it.each([
    'journey widget', 'Test', 'test test', 'È UN TEST', 'testing', 'TEST 2', 'probe', 'Prueba 1', 'Test mug', 'Test product', 'Test bike — click-through', 'Test Widget 1782990995463', 'E2E Widget 1784280310169', 'Test Service E2E 1777573434183', 'E2E Run Widget 1782823130',
    '[TEST r1127a] Custom haiku, delivered in 24h', '[test] camel saddle mw4l4mzg', '[TEST -NOT FOR SALE] Jersey - Autographed', '[NOT FOR SALE - TEST] Ball', 'Laptop (test)', 'Lightning Piggy v1 (TEST SALE)', '【Test linsting】Wooden Rose Brooch', '[Demo] Refurbished node box', 'DEMO — Paper Moon Notebook', 'Demo Auction — Vintage Bitcoin Poster',
    'Koopa Troopa Test Item #2', 'Gamma Test Product', 'ALREADY EXPIRED test listing', 'test product don\'t buy', 'OGGETTO DI TEST', 'SERVIZIO TEST', '[TEST] Servicio de prueba PlazaP2P', 'Teste Mutinynet 2 - cancelamento', 'Cvetlični med - test',
    'CND-315 Router QA Digital 2026-09-24', 'Event Router QA 2026-10-19', 'Pricing History QA Nov 9', 'probe-order-mtrprvv9 — Probe Print', 'Company C synthetic recovery probe', 'PixelBazaar relay probe',
  ])('hides “%s”', (title) => { expect(is(title)).toBe(true); });

  it.each([
    'Bitcoin test kit', 'Bitcoin Webhook Replay & Idempotency Test Kit v1', 'Test kit for aquarium water', 'Test strips, 50 pack', 'Test equipment bench supply', 'Water quality (test kit)', 'Pregnancy test', 'Rapid antigen test', 'DNA test', 'Mixed PDF Extraction Test Kit', 'Garmin fēnix 7 – difettoso, per test o riparazione',
    'Testosterone booster', 'Testament of Satoshi (paperback)', 'Contest entry', 'Crash Test Dummies — vinyl LP', 'The Electric Kool-Aid Acid Test', 'Don\'t Buy Bitcoin T-shirt', 'Not for Sale: a memoir', 'Demo tape, 1994', 'Space probe model', 'Meat probe thermometer', 'Oscilloscope probe', 'Smoke from a ferry in the Eemshaven',
    'End-to-end (E2E) encrypted chat server', 'Playwright E2E tests for your site', '48-Hour Browser QA Audit — Reproduction Steps', 'One-page website QA report', 'CSV data-cleaning script with tests — 15 USD', 'Bug reproduction with failing test (Node/Python) — by an AI agent', 'Verification Art Book', 'Widget', 'Mock turtleneck sweater', 'Sample pack of coffee',
  ])('keeps “%s”', (title) => { expect(is(title)).toBe(false); });

  it('goes by what a program or the shop says about it, not by a passing word', () => {
    expect(is('Vintage chair', { marked: true })).toBe(true);
    for (const t of ['e2e', 'conduit-smoke-test', 'test-fixture', 'blockbay95-e2e-1796699728486', 'company-c-synthetic']) expect(is('Mug', { tags: [t] }), t).toBe(true);
    for (const t of ['test', 'testing', 'qa', 'demo', 'synthetic', 'e2e-encryption-guide']) expect(is('Mug', { tags: [t] }), t).toBe(false);
    for (const description of ['This is a test.', 'This is just a test listing', 'A test item for the marketplace', 'For testing purposes only.']) expect(is('Mug', { description }), description).toBe(true);
    for (const description of ['This is a test of strength and will.', 'Tested and working. Please ignore the dust.', 'A test tube holder', 'Passed every test.', 'Not for sale to minors']) expect(is('Mug', { description }), description).toBe(false);
  });

  it('are left out of lists, but a shop’s own page still shows what it has', async () => {
    const listing = (d: string, title: string) => signed(MERCHANT_SK, 30402, [['d', d], ['title', title], ['price', '1', 'SATS'], ['t', 'mugs']]);
    const c = new Catalog({ relays: ['wss://r.example'], query: fakeQuery([listing('a', 'Test mug'), listing('b', 'Blue mug')]) });
    for (const read of [() => c.latest(), () => c.recent(10), () => c.byTag('mugs'), () => c.search('mug')]) expect((await read()).map((p) => p.title)).toEqual(['Blue mug']);
    expect(await c.byMerchant(MERCHANT)).toHaveLength(2);
  });
});
