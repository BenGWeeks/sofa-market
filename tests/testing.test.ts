import { describe, expect, it } from 'vitest';
import { Catalog } from '../src/lib/market/catalog';
import { isTestListing, type Tested } from '../src/lib/market/testing';
import { MERCHANT, MERCHANT_SK, fakeQuery, signed } from './helpers/fakes';

const is = (title: string, over: Partial<Tested> = {}) => isTestListing({ title, summary: '', description: '', tags: [], marked: false, sats: 50_000, ...over });

describe('test listings', () => {
  // Real titles from the marketplaces' relays, December 2026.
  it.each([
    'journey widget', 'Test', 'test test', 'testing', 'TEST 2', 'Prueba 1', 'È UN TEST', 'Test mug', 'Test product', 'Test item', 'Gamma Test Product', 'Test bike — click-through',
    'Test Widget 1782990995463', 'E2E Widget 1784280310169', 'Test Service E2E 1777573434183', 'E2E Run Widget 1782823130', 'probe-order-mtrprvv9 — Probe Print', 'Company C synthetic recovery probe', 'PixelBazaar relay probe',
    '[TEST r1127a] Custom haiku, delivered in 24h', '[test] camel saddle mw4l4mzg', '[TEST -NOT FOR SALE] Jersey - Autographed', '[NOT FOR SALE - TEST] Ball', '【Test linsting】Wooden Rose Brooch', '[TEST] Servicio de prueba PlazaP2P',
  ])('hides “%s” for its name alone', (title) => { expect(is(title)).toBe(true); });

  it.each([
    'PCB test fixture kit', 'Live at Leeds (Demo)', 'E2E encryption course',
    'Bitcoin test kit', 'Bitcoin Webhook Replay & Idempotency Test Kit v1', 'Test kit for aquarium water', 'Test strips, 50 pack', 'Test equipment bench supply', 'Pregnancy test', 'Rapid antigen test', 'DNA test', 'Garmin fēnix 7 – difettoso, per test o riparazione',
    'Testosterone booster', 'Contest entry', 'Crash Test Dummies — vinyl LP', 'The Electric Kool-Aid Acid Test', 'Don\'t Buy Bitcoin T-shirt', 'Not for Sale: a memoir', 'Demo tape, 1994', 'Space probe model', 'Oscilloscope probe', 'probe', 'Smoke from a ferry in the Eemshaven',
    'Automotive relay probe', 'Test pattern generator TG4001', 'Test socket for STM32F', 'Radon test', 'Saltwater salinity test',
    'Playwright E2E tests for your site', '48-Hour Browser QA Audit — Reproduction Steps', 'QA for agents — pay per confirmed finding (225 sats)', 'One-page website QA report', 'CSV data-cleaning script with tests — 15 USD', 'Bug reproduction with failing test (Node/Python) — by an AI agent', 'Verification Art Book', 'Widget', 'Mock turtleneck sweater', 'Laptop (test)',
  ])('keeps “%s”, even with a test hashtag for the real ones', (title) => {
    expect(is(title)).toBe(false);
    if (!/laptop/i.test(title)) expect(is(title, { tags: ['test', 'testing', 'qa', 'demo', 'synthetic'] })).toBe(false);
  });

  it('needs a second sign when the only one is a word', () => {
    const signs: Partial<Tested>[] = [{ tags: ['test'] }, { sats: 10 }, { description: 'Nice laptop. Test listing.' }, { summary: 'please ignore' }, { description: 'This is just a test' }];
    for (const s of signs) {
      expect(is('Laptop (test)', s), JSON.stringify(s)).toBe(true);
      expect(is('Laptop', s), JSON.stringify(s)).toBe(false);
    }
    // Saying the title again in the description isn't a second sign.
    expect(is('Vintage synth, test item', { description: 'Vintage synth, test item' })).toBe(false);
  });

  it('a hashtag or a passing phrase isn’t enough', () => {
    for (const t of ['test', 'testing', 'qa', 'demo', 'e2e', 'synthetic', 'motor-oil-synthetic', 'e2e-encryption', 'e2e-encryption-guide', 'test-fixture']) expect(is('Oil change kit', { tags: [t] }), t).toBe(false);
    for (const description of ['For testing purposes only', 'Calibration standard. For testing purposes only.', 'Tested and working.', 'This is a test of strength and will.', 'Not for sale to minors']) expect(is('Calibration standard', { description, tags: ['testing'] }), description).toBe(false);
  });

  it('believes a marker only a test program writes', () => {
    expect(is('Vintage chair', { marked: true })).toBe(true);
    for (const t of ['conduit-smoke-test', 'blockbay95-e2e-1796699728486', 'blockbay95-e2e-mxe8r80k-1aka0', 'company-c-synthetic', 'test-listing']) expect(is('Mug', { tags: [t] }), t).toBe(true);
  });

  it('are left out of lists, but a shop’s own page still shows what it has', async () => {
    const listing = (d: string, title: string) => signed(MERCHANT_SK, 30402, [['d', d], ['title', title], ['price', '1', 'SATS'], ['t', 'mugs']]);
    const c = new Catalog({ relays: ['wss://r.example'], query: fakeQuery([listing('a', 'Test mug'), listing('b', 'Blue mug')]) });
    for (const read of [() => c.latest(), () => c.recent(10), () => c.byTag('mugs'), () => c.search('mug')]) expect((await read()).map((p) => p.title)).toEqual(['Blue mug']);
    expect(await c.byMerchant(MERCHANT)).toHaveLength(2);
  });
});
