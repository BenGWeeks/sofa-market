/** "Delivers to UK" and "Shop in the UK" from what shops write, in the ways and languages they write it. */
import { describe, expect, it } from 'vitest';
import type { ShippingOption } from '../src/lib/market/model';
import { deliversTo, reach } from '../src/lib/market/places';

const KEY = 'a'.repeat(64);
const option = (over: Partial<ShippingOption> = {}): ShippingOption => ({ coord: `30406:${KEY}:${over.d ?? 's'}`, pubkey: KEY, d: 's', title: 'Post', price: { amount: 5, currency: 'GBP' }, countries: [], service: 'standard', duration: '', ...over });
const says = (description: string, options: ShippingOption[] = [], where = '') =>
  reach({ format: 'physical', formatStated: true, shipping: options.map((o) => ({ coord: o.coord, extraCost: 0 })), where, handover: '', summary: '', description }, options, 'GB');

describe('delivers to the UK, in the shop’s own words', () => {
  // Yes only when it names the country, with nothing that denies, limits, delays or conditions it.
  it.each([
    'Delivery to the UK: £4.50', 'Free UK delivery', 'We ship to France, Germany and the United Kingdom.', 'Based in Paris; UK shipping available', 'Postage UK £3, EU £9', 'We ship worldwide. Free UK delivery',
    'Envíos al Reino Unido y Francia', 'Entregamos no Reino Unido', 'Spediamo nel Regno Unito', 'Nous livrons au Royaume-Uni', 'Versand nach Großbritannien',
  ])('yes: %s', (t) => { expect(says(t).to).toBe('yes'); });

  // No only when it says delivery to the country is refused, stopped, excluded or ended.
  it.each([
    'Sorry, no UK delivery', 'Ships worldwide except the UK', 'We ship worldwide. UK excluded.', 'We cannot deliver to the United Kingdom since Brexit. Worldwide shipping otherwise', 'UK shipping is suspended', 'Shipping to the UK is on hold',
    'UK delivery is temporarily disabled', 'Livraison au Royaume-Uni temporairement indisponible', 'We do not currently ship to the UK', 'We ship worldwide but not to the UK',
    'No enviamos al Reino Unido', 'Não enviamos para o Reino Unido', 'Envio para todo o mundo, exceto Reino Unido', 'Spedizione in tutto il mondo tranne Regno Unito', 'Livraison dans le monde entier sauf Royaume-Uni', 'Wir liefern nicht nach Großbritannien',
  ])('no: %s', (t) => { expect(says(t).to).toBe('no'); });

  it.each([
    // "Worldwide" doesn't name the country, in any language, however it is put.
    'We ship worldwide.', 'Handmade in Kent. Worldwide shipping available', 'Free tracked shipping worldwide!', 'Shipping: worldwide', 'Orders are shipped all over the world', 'Ships worldwide. We do not ship to Russia.', 'Shipping not included. We ship worldwide.',
    'Enviamos a todo el mundo', 'Envio para todo o mundo', 'Spedizione in tutto il mondo', 'Livraison dans le monde entier', 'Weltweiter Versand möglich',
    'We don’t ship worldwide', 'Worldwide shipping is unavailable', 'No worldwide shipping', 'Non spediamo in tutto il mondo', 'Nous ne livrons pas dans le monde entier', 'Kein weltweiter Versand',
    // A limit, a condition, a "for now", or any other word that makes it less than a plain yes.
    'UK shipping only', 'Postage to mainland UK only', 'UK delivery is £4, no returns', 'UK shipping is £5, no tracking', 'UK delivery is temporarily free', 'Temporarily free shipping to the UK', 'We ship to the UK, but slowly', 'We only ship in the EU', 'Ships within the US only. Loved worldwide',
    // To be fetched.
    'Local collection only – UK', 'Collection only from Leeds, UK', 'UK buyer must collect', 'Solo recogida en Londres, Reino Unido', 'Somente retirada, Reino Unido', 'Solo ritiro a mano, Regno Unito', 'Retrait uniquement, Royaume-Uni', 'Nur Abholung, Großbritannien',
    // Not yet, not for certain, or only a question.
    'UK shipping coming soon', 'Ask about UK shipping', 'We may ship to the UK', 'Do you ship to the UK?', 'Versand nach Großbritannien auf Anfrage', 'We used to ship to the UK.',
    // Not about delivering there.
    'Ships from the UK', 'Posted from our UK workshop', 'Comes with a UK plug. Fast delivery', 'Old UK post box money bank', 'Vintage UK postage stamps', 'Made in the UK', 'Deliver joy. UK edition', 'Ship it to us', 'Enviado desde Reino Unido', 'Versand aus Großbritannien', 'Shipping to New England', 'Shipping takes 3 days',
  ])('doesn’t say: %s', (t) => { expect(says(t).to).toBe('unknown'); });

  it('"US" is a country and "us" isn’t', () => {
    expect([deliversTo('Ships to the US', 'US'), deliversTo('Ships to the U.S.', 'US'), deliversTo('Ship it to us', 'US')]).toEqual(['yes', 'yes', 'unknown']);
  });

  it('an option made for it beats the text, and one that has to be collected isn’t delivery', () => {
    const pickup = option({ d: 'p', title: 'Collection', service: 'pickup', countries: ['GB'], place: 'Leeds, UK' }), france = option({ d: 'f', countries: ['FR'] });
    expect(says('Ships worldwide', [pickup, france])).toMatchObject({ to: 'no', from: 'yes' });
    expect(says('Ships worldwide', [pickup]).to).toBe('no');
    expect(says('Ships worldwide', [france]).to).toBe('no');
    expect(says('', [option({ countries: ['GB'] })]).to).toBe('yes');
    for (const title of ['Local collection only – UK', 'Collect in person, UK', 'Ritiro a mano (UK)', 'No UK', 'Worldwide except UK', 'Ships from UK', 'EU only', 'UK coming soon']) expect(says('', [option({ title })]).to, title).not.toBe('yes');
    // An option's name alone is never a yes, however clear: only its list of countries is.
    for (const title of ['Royal Mail, UK', 'Worldwide', 'International', 'UK delivery', 'Envío mundial', 'UK parcel shop pickup point']) expect(says('', [option({ title })]).to, title).toBe('unknown');
    // With such an option, the words decide.
    expect(says('Free UK delivery', [option({ title: 'Worldwide' })]).to).toBe('yes');
    // Options that can't be found might say anything.
    expect(reach({ format: 'physical', formatStated: true, shipping: [{ coord: france.coord, extraCost: 0 }], summary: 'Ships worldwide', description: '' }, [], 'GB').to).toBe('unknown');
  });
});

describe('a shop in the UK', () => {
  it.each(['London, UK', 'Whitstable, Kent, UK', 'Based in Leeds, UK', 'Bristol', 'U.K.', 'Ships from the UK', 'Edinburgh, Scotland. Worldwide shipping', 'Regno Unito'])('yes: %s', (t) => { expect(says('', [], t).from).toBe('yes'); });
  it.each(['Based in Paris; UK shipping available', 'Based in Paris, ships to the UK', 'Based in Paris. UK and EU shipping', 'UK shipping only', 'Delivery to UK', 'UK customers welcome', 'UK sizes', 'Not in the UK', 'Serving the UK', 'Con sede a Milano. Regno Unito', 'Worldwide', 'Envíos al Reino Unido', 'Paris and London, France', 'Dublin, shipping to UK', 'New England'])('not yes: %s', (t) => { expect(says('', [], t).from).not.toBe('yes'); });
  it('where it is sent from, in the field for it, counts first', () => {
    expect(says('', [option({ from: 'FR' })], 'London, UK').from).toBe('no');
    expect(says('', [option({ from: 'GB' })], 'Paris').from).toBe('yes');
  });
});

describe('a second reviewer’s twenty, with the answers they should have', () => {
  // [delivery wording, delivers to UK, location wording, shop in UK]
  it.each([
    ['Ships to the UK on Tuesdays', 'yes', 'Workshop in Cardiff', 'yes'],
    ['Free UK postage on all mugs', 'yes', 'Ely, Cambridgeshire, UK', 'yes'],
    ['We used to ship to the UK.', 'unknown', 'Paris, France', 'no'],
    ['Delivery to the UK has ended', 'no', 'Lyon, France', 'no'],
    ['Shipping to the UK is on hold', 'no', 'Warehouse in Spain', 'no'],
    ['Delivery to the UK is currently blocked', 'no', 'Berlin, Germany', 'no'],
    ['We ship worldwide. Destinations outside the EU are blocked.', 'unknown', 'Dublin, Ireland', 'no'],
    ['UK delivery? Please enquire.', 'unknown', 'London, Ontario, Canada', 'no'],
    ['UK delivery is £4, no returns', 'unknown', 'Ships from Glasgow, UK', 'yes'],
    ['Postage to mainland UK only', 'unknown', 'Leeds, West Yorkshire', 'yes'],
    ['Livraison suivie au Royaume-Uni', 'yes', 'Atelier à Cardiff, Royaume-Uni', 'yes'],
    ['Livraison au Royaume-Uni interrompue', 'no', 'Clientèle du Royaume-Uni', 'unknown'],
    ['Nous expédions depuis le Royaume-Uni', 'unknown', 'Expédié de Bristol, Royaume-Uni', 'yes'],
    ['Enviamos al Reino Unido cada lunes', 'yes', 'Taller en Gales, Reino Unido', 'yes'],
    ['Envíos al Reino Unido cancelados', 'no', 'Precios para Reino Unido', 'unknown'],
    ['Spediamo nel Regno Unito ogni lunedì', 'yes', 'Milano, Italia', 'no'],
    ['Spedizione nel Regno Unito sospesa', 'no', 'Clienti del Regno Unito', 'unknown'],
    ['Versand nach Großbritannien eingestellt', 'no', 'Kunden in Großbritannien', 'unknown'],
    ['Versand nach Großbritannien per DHL', 'yes', 'Werkstatt in Glasgow, Großbritannien', 'yes'],
    ['Entregamos no Reino Unido às sextas', 'yes', 'Lisboa, Portugal', 'no'],
  ])('%s → %s; %s → %s', (text, to, where, from) => {
    expect(says(text, [], where)).toMatchObject({ to, from });
  });

  it.each(['Le Royaume-Uni ne reçoit plus nos colis', 'Shipping to the UK is paused for now', 'Ab sofort kein Versand mehr nach Großbritannien', 'Spedizioni verso il Regno Unito al momento non disponibili', 'Envios ao Reino Unido suspensos', 'Ships worldwide. UK orders temporarily on hold.'])('a stop beats a promise: %s', (t) => {
    expect(says(`We ship to the UK. ${t}`).to).toBe('no');
  });

  it('an option whose name says it doesn’t come here is a no', () => {
    expect(says('Ships worldwide', [option({ title: 'No UK delivery' })]).to).toBe('no');
    expect(says('Ships worldwide', [option({ title: 'Worldwide' }), option({ d: 't', title: 'No UK delivery' })]).to).toBe('no');
    expect(says('Ships worldwide', [option({ title: 'Worldwide' })]).to).toBe('unknown');
  });

  it('with an option named "Worldwide", a stop, an exclusion or a limit in the words is never a yes', () => {
    expect(says('Shipping to the UK is on hold', [option({ title: 'Worldwide' })]).to).toBe('no');
    expect(says('Lovely mug. Delivery to the UK has ended.', [option({ title: 'Worldwide' }), option({ d: 't', title: 'International' })]).to).toBe('no');
    expect(says('Ships worldwide. UK excluded.', [option({ title: 'Worldwide' })]).to).toBe('no');
    expect(says('We only ship within the EU', [option({ title: 'Worldwide' })]).to).toBe('unknown');
    expect(says('UK shipping is £5, no tracking', [option({ title: 'Worldwide' })]).to).toBe('unknown');
    expect(says('Shipping to France is on hold', [option({ title: 'Worldwide' })]).to).toBe('unknown');
  });

  it('an option listing the country is a yes, unless the words say no: then it isn’t clear', () => {
    const gb = option({ title: 'Worldwide', countries: ['GB'] });
    expect(says('', [gb]).to).toBe('yes');
    expect(says('UK shipping is £5, no tracking', [gb]).to).toBe('yes');
    expect(says('Shipping to the UK is on hold', [gb]).to).toBe('unknown');
    expect(says('', [gb, option({ d: 't', title: 'No UK delivery' })]).to).toBe('unknown');
  });

  it.each(['UK delivery is temporarily free', 'Temporarily free shipping to the UK', 'Spedizione nel Regno Unito temporaneamente gratuita', 'Livraison au Royaume-Uni temporairement offerte', 'Versand nach Großbritannien vorübergehend kostenlos'])('"for now" is never a plain yes, even about the price: %s', (t) => {
    expect(says(t).to).toBe('unknown');
  });

  it.each(['UK orders temporarily on hold', 'Shipping to the UK is temporarily suspended', 'UK delivery temporarily unavailable', 'We do not currently ship to the UK', 'Spedizione nel Regno Unito temporaneamente sospesa', 'Versand nach Großbritannien vorübergehend eingestellt'])('a word that stops it still does: %s', (t) => {
    expect(says(`Ships worldwide. ${t}`).to).toBe('no');
  });

  it('reads a stop however far down the description it is', () => {
    expect(says(`Ships worldwide. ${'A lovely mug. '.repeat(600)}Shipping to the UK is on hold.`).to).toBe('no');
  });
});
