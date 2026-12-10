/** "Delivers to UK" from shipping options only, and "Shop in the UK" from what shops write about where they are. */
import { describe, expect, it } from 'vitest';
import type { ShippingOption } from '../src/lib/market/model';
import { reach } from '../src/lib/market/places';

const KEY = 'a'.repeat(64);
const option = (over: Partial<ShippingOption> = {}): ShippingOption => ({ coord: `30406:${KEY}:${over.d ?? 's'}`, pubkey: KEY, d: 's', title: 'Post', price: { amount: 5, currency: 'GBP' }, countries: [], service: 'standard', duration: '', ...over });
const says = (description: string, options: ShippingOption[] = [], where = '') => {
  const p = { format: 'physical' as const, formatStated: true, shipping: options.map((o) => ({ coord: o.coord, extraCost: 0 })), where, handover: '', summary: description, description };
  return reach(p, options, 'GB');
};

describe('delivers to the UK: only what its shipping options say', () => {
  // Every wording earlier rules read, and the reviewers' own: none decides, either way.
  const wordings = [
    'Delivery to the UK: £4.50', 'Free UK delivery', 'We ship to France, Germany and the United Kingdom.', 'Based in Paris; UK shipping available',
    'Postage UK £3, EU £9', 'We ship worldwide. Free UK delivery', 'Envíos al Reino Unido y Francia', 'Entregamos no Reino Unido',
    'Spediamo nel Regno Unito', 'Nous livrons au Royaume-Uni', 'Versand nach Großbritannien', 'Sorry, no UK delivery',
    'Ships worldwide except the UK', 'We ship worldwide. UK excluded.', 'We cannot deliver to the United Kingdom since Brexit. Worldwide shipping otherwise', 'UK shipping is suspended',
    'Shipping to the UK is on hold', 'UK delivery is temporarily disabled', 'Livraison au Royaume-Uni temporairement indisponible', 'We do not currently ship to the UK',
    'We ship worldwide but not to the UK', 'No enviamos al Reino Unido', 'Não enviamos para o Reino Unido', 'Envio para todo o mundo, exceto Reino Unido',
    'Spedizione in tutto il mondo tranne Regno Unito', 'Livraison dans le monde entier sauf Royaume-Uni', 'Wir liefern nicht nach Großbritannien', 'We ship worldwide.',
    'Handmade in Kent. Worldwide shipping available', 'Free tracked shipping worldwide!', 'Shipping: worldwide', 'Orders are shipped all over the world',
    'Ships worldwide. We do not ship to Russia.', 'Shipping not included. We ship worldwide.', 'Enviamos a todo el mundo', 'Envio para todo o mundo',
    'Spedizione in tutto il mondo', 'Livraison dans le monde entier', 'Weltweiter Versand möglich', 'We don’t ship worldwide',
    'Worldwide shipping is unavailable', 'No worldwide shipping', 'Non spediamo in tutto il mondo', 'Nous ne livrons pas dans le monde entier',
    'Kein weltweiter Versand', 'UK shipping only', 'Postage to mainland UK only', 'UK delivery is £4, no returns',
    'UK shipping is £5, no tracking', 'UK delivery is temporarily free', 'Temporarily free shipping to the UK', 'We ship to the UK, but slowly',
    'We only ship in the EU', 'Ships within the US only. Loved worldwide', 'Local collection only – UK', 'Collection only from Leeds, UK',
    'UK buyer must collect', 'Solo recogida en Londres, Reino Unido', 'Somente retirada, Reino Unido', 'Solo ritiro a mano, Regno Unito',
    'Retrait uniquement, Royaume-Uni', 'Nur Abholung, Großbritannien', 'UK shipping coming soon', 'Ask about UK shipping',
    'We may ship to the UK', 'Do you ship to the UK?', 'Versand nach Großbritannien auf Anfrage', 'We used to ship to the UK.',
    'Ships from the UK', 'Posted from our UK workshop', 'Comes with a UK plug. Fast delivery', 'Old UK post box money bank',
    'Vintage UK postage stamps', 'Made in the UK', 'Deliver joy. UK edition', 'Ship it to us',
    'Enviado desde Reino Unido', 'Versand aus Großbritannien', 'Shipping to New England', 'Shipping takes 3 days',
    'Ships to the US', 'Ships to the U.S.', 'Ships worldwide', 'Collect in person, UK',
    'Ritiro a mano (UK)', 'Worldwide except UK', 'Ships from UK', 'EU only',
    'UK coming soon', 'Royal Mail, UK', 'Worldwide', 'International',
    'UK delivery', 'Envío mundial', 'UK parcel shop pickup point', 'Le Royaume-Uni ne reçoit plus nos colis',
    'Shipping to the UK is paused for now', 'Ab sofort kein Versand mehr nach Großbritannien', 'Spedizioni verso il Regno Unito al momento non disponibili', 'Envios ao Reino Unido suspensos',
    'Ships worldwide. UK orders temporarily on hold.', 'No UK delivery', 'Lovely mug. Delivery to the UK has ended.', 'Ships worldwide. UK excluded.',
    'We only ship within the EU', 'Shipping to France is on hold', 'Spedizione nel Regno Unito temporaneamente gratuita', 'Livraison au Royaume-Uni temporairement offerte',
    'Versand nach Großbritannien vorübergehend kostenlos', 'UK orders temporarily on hold', 'Shipping to the UK is temporarily suspended', 'UK delivery temporarily unavailable',
    'Spedizione nel Regno Unito temporaneamente sospesa', 'Versand nach Großbritannien vorübergehend eingestellt', 'UK delivery is impossible.', 'UK delivery is £4.50 for members only.',
    'UK delivery on orders over £75.', 'UK delivery is free, gift wrapping is unavailable.', 'Envíos al Reino Unido a partir de 80 euros.', 'Envíos al Reino Unido bajo reserva de confirmación.',
    'Frete para o Reino Unido mediante aprovação.', 'Spedizione nel Regno Unito a condizione di un ordine minimo.', 'Consegna nel Regno Unito, confezione regalo non disponibile.', 'Livraison au Royaume-Uni sous réserve de confirmation.',
    'Livraison au Royaume-Uni dès 60 euros.', 'Livraison au Royaume-Uni, sauf les jours fériés.', 'Versand nach Großbritannien ab 80 Euro Bestellwert.', 'Versand nach Großbritannien gegen vorherige Zusage.',
    'UK delivery: buyer must collect in Bristol', 'Enviamos paquetes al Reino Unido', 'Paketversand nach Großbritannien eingestellt',
  ];
  it.each(wordings)('words alone say nothing: %s', (t) => {
    expect(says(t).to).toBe('unknown');
    expect(says(t, [option({ title: 'Worldwide' })]).to).toBe('unknown');
    expect(says(t, [option({ countries: ['GB'] })]).to).toBe('yes');
    expect(says(t, [option({ countries: ['FR', 'DE'] })]).to).toBe('no');
  });

  it('an option listing the country is a yes; options that all list others are a no; anything else says nothing', () => {
    const france = option({ d: 'f', countries: ['FR'] });
    expect(says('', [option({ countries: ['GB'] })])).toMatchObject({ to: 'yes', by: [expect.objectContaining({ countries: ['GB'] })] });
    expect(says('', [option({ countries: ['GBR'] }), france]).to).toBe('yes');
    expect(says('', [france]).to).toBe('no');
    // One of its options can't be found: it might be the one.
    const p = { format: 'physical' as const, formatStated: true, shipping: [{ coord: france.coord, extraCost: 0 }, { coord: 'other', extraCost: 0 }] };
    expect(reach(p, [france], 'GB').to).toBe('unknown');
    // An option's name alone is never a yes or a no.
    for (const title of ['Worldwide', 'International', 'Royal Mail, UK', 'UK delivery', 'No UK delivery', 'Worldwide except UK', 'EU only']) expect(says('', [option({ title })]).to, title).toBe('unknown');
    expect(says('', [option({ title: 'Download', service: 'digital' })]).to).toBe('yes');
    expect(reach({ format: 'digital', formatStated: true, shipping: [] }, [], 'GB').to).toBe('digital');
  });

  it('a name that says otherwise than its countries leaves it unclear', () => {
    expect(says('', [option({ title: 'No UK delivery', countries: ['GB'] })]).to).toBe('unknown');
    expect(says('', [option({ title: 'Worldwide except the UK', countries: ['GB', 'FR'] })]).to).toBe('unknown');
    expect(says('', [option({ title: 'UK Standard', countries: ['FR'] })]).to).toBe('unknown');
    expect(says('', [option({ title: 'Royal Mail, UK', countries: ['GB'] })]).to).toBe('yes');
  });

  it('collecting isn’t delivery, even in the country', () => {
    const pickup = option({ d: 'p', title: 'Collection', service: 'pickup', countries: ['GB'], place: 'Leeds, UK' });
    expect(says('', [pickup])).toMatchObject({ to: 'no', from: 'yes', collect: ['Leeds, UK'] });
    expect(says('', [option({ title: 'Local pickup, Bristol', countries: ['GB'] })]).to).toBe('no');
    expect(says('', [option({ title: 'UK parcel shop pickup point', countries: ['GB'] })]).to).toBe('yes');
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

describe('a second reviewer’s twenty: where the shop is', () => {
  // [delivery wording, location wording, shop in UK]. The delivery wording says nothing now.
  it.each([
    ['Ships to the UK on Tuesdays', 'Workshop in Cardiff', 'yes'],
    ['Free UK postage on all mugs', 'Ely, Cambridgeshire, UK', 'yes'],
    ['We used to ship to the UK.', 'Paris, France', 'no'],
    ['Delivery to the UK has ended', 'Lyon, France', 'no'],
    ['Shipping to the UK is on hold', 'Warehouse in Spain', 'no'],
    ['Delivery to the UK is currently blocked', 'Berlin, Germany', 'no'],
    ['We ship worldwide. Destinations outside the EU are blocked.', 'Dublin, Ireland', 'no'],
    ['UK delivery? Please enquire.', 'London, Ontario, Canada', 'no'],
    ['UK delivery is £4, no returns', 'Ships from Glasgow, UK', 'yes'],
    ['Postage to mainland UK only', 'Leeds, West Yorkshire', 'yes'],
    ['Livraison suivie au Royaume-Uni', 'Atelier à Cardiff, Royaume-Uni', 'yes'],
    ['Livraison au Royaume-Uni interrompue', 'Clientèle du Royaume-Uni', 'unknown'],
    ['Nous expédions depuis le Royaume-Uni', 'Expédié de Bristol, Royaume-Uni', 'yes'],
    ['Enviamos al Reino Unido cada lunes', 'Taller en Gales, Reino Unido', 'yes'],
    ['Envíos al Reino Unido cancelados', 'Precios para Reino Unido', 'unknown'],
    ['Spediamo nel Regno Unito ogni lunedì', 'Milano, Italia', 'no'],
    ['Spedizione nel Regno Unito sospesa', 'Clienti del Regno Unito', 'unknown'],
    ['Versand nach Großbritannien eingestellt', 'Kunden in Großbritannien', 'unknown'],
    ['Versand nach Großbritannien per DHL', 'Werkstatt in Glasgow, Großbritannien', 'yes'],
    ['Entregamos no Reino Unido às sextas', 'Lisboa, Portugal', 'no'],
  ])('%s; %s → %s', (text, where, from) => {
    expect(says(text, [], where)).toMatchObject({ to: 'unknown', from });
  });
});
