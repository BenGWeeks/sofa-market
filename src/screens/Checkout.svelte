<script lang="ts">
  /**
   * Checkout with one shop. Everything shown here is read fresh from the relays when it opens
   * (lib/market/fresh) and again when the order is placed (lib/market/orders).
   *
   * Delivery details are typed with the on-screen keyboard (or filled from a saved address the
   * phone unlocks) and held ONLY in this component's memory: wiped when the screen closes, and
   * sent only inside a gift wrap encrypted to the shop. The one exception is "Save this address
   * on this TV", which the buyer turns on and confirms: the phone encrypts the address to the
   * buyer's own key and only that ciphertext is stored (see lib/market/addresses).
   */
  import { onDestroy, onMount } from 'svelte';
  import { app, PREVIEW_BUYER } from '../lib/app.svelte';
  import { addressSummary, MAX_NICKNAME, unlockForCheckout, type SavedAddress } from '../lib/market/addresses';
  import { coversCountry, isCountry } from '../lib/market/countries';
  import { linesAs, optionsFor, type Checkup } from '../lib/market/fresh';
  import { orderMessage, redact } from '../lib/market/gamma';
  import { emptyDelivery, MAX_RATE_AGE_S, needsDelivery, type Delivery, type OrderDraft } from '../lib/market/order';
  import { marketplaceOf, MARKETPLACES } from '../lib/market/phone';
  import type { Product, ShippingOption } from '../lib/market/model';
  import type { OrderForm, RatesNow } from '../lib/market/orders';
  import { deliveryOf } from '../lib/market/history';
  import { LUD16_PAYMENT, paysFor } from '../lib/market/preferences';
  import { formatListed } from '../lib/market/price';
  import { buyerInboxProblem } from '../lib/nostr/inbox';
  import Loading from '../components/Loading.svelte';
  import QrCode from '../components/QrCode.svelte';
  import ShopName from '../components/ShopName.svelte';

  let { merchant }: { merchant: string } = $props();

  const cart = $derived((app.cartTick, app.cart.forMerchant(merchant)));
  let checkup = $state.raw<Checkup | null>(null);
  let rates = $state.raw<RatesNow>({ rates: app.rates, at: app.ratesAt });
  let problem = $state('');
  /** For a listing that doesn't say whether it is posted: the buyer's answer. */
  let posted = $state<boolean | null>(null);
  const unstated = $derived(checkup?.lines.find((l) => l.address === checkup!.unstated));
  const options = $derived(checkup ? optionsFor(checkup, posted) : []);
  const lines = $derived(checkup ? linesAs(checkup, posted) ?? [] : []);
  const physical = $derived(needsDelivery(lines));
  let shipping = $state<string | null>(null);
  let loading = $state(true);
  let orHere = $state(false);
  let delivery = $state<Delivery>(emptyDelivery());
  let note = $state('');
  let step = $state<'details' | 'review'>('details');
  let busy = $state(false);
  /** The same one if this very cart was being checked out before (a restart, say), so it can't become two orders. */
  let orderId = $state('');
  /** For when this can't be ordered from here: the listing, to buy on a phone instead. */
  let elsewhere = $state.raw<Product | null>(null);

  // Saved addresses: unlocked copies live only here, and only until the screen closes.
  const savedCount = $derived((app.addressTick, app.userPubkey && app.signer ? app.addresses.count(app.userPubkey) : 0));
  let choices = $state<(SavedAddress & { id: string })[]>([]);
  let unlocking = $state(false);
  let saveIt = $state(false);
  let nickname = $state('');
  let saving = $state(false);
  let closed = false;

  function take(c: Checkup) {
    checkup = c;
    const can = optionsFor(c, posted);
    if (!can.some((o) => o.coord === shipping)) shipping = can.length === 1 ? can[0]!.coord : null;
  }

  async function load() {
    loading = true;
    problem = '';
    elsewhere = null;
    try {
      if (!cart.length) return;
      orderId = app.orders.intend(merchant, cart);
      const [c] = await Promise.all([
        app.orders.checkUp(merchant, cart),
        // Say now, not after all the typing, if the shop could never answer this account.
        app.userPubkey ? app.orders.myInbox(app.userPubkey).then((i) => { problem = buyerInboxProblem(i); }) : null,
      ]);
      if (closed) return;
      take(c);
      if (c.route.kind !== 'app') elsewhere = await app.catalog.product(cart[0]!.address).catch(() => null);
      rates = await app.orders.ratesFor([...c.lines, ...c.options]).catch((e: Error) => { problem ||= e.message; return rates; });
    } catch (e) {
      problem = (e as Error).message;
    } finally {
      loading = false;
    }
  }
  /** Pressed "Buy" again while this shop's order is still on its way: that one is shown, not a second form. */
  const underWay = $derived(!busy && !!app.placingWith(merchant));
  /** One open order at a time: while there is one, this is where it is. */
  const current = $derived(!busy && app.mode === 'live' ? app.openOrder() : '');
  const unheard = $derived(!busy && app.mode === 'live' && !current ? app.cancellingWith(merchant) : '');
  /** Tried with no answer: it may well be with the shop, so it isn't said not to have reached it. */
  const unheardRecord = $derived(unheard ? app.myOrder(unheard) : undefined);
  const unheardTried = $derived(!!unheardRecord && deliveryOf(unheardRecord, 'cancel') === 'unconfirmed');
  onMount(load);
  // Rates age while somebody types: fetch new ones in place, well before they are too old to use.
  const keepFresh = setInterval(() => {
    if (!checkup || busy) return;
    const priced = [...checkup.lines, ...checkup.options], old = Date.now() / 1000 - rates.at > MAX_RATE_AGE_S;
    void app.orders.ratesFor(priced).then((r) => { if (!closed && !busy && (old || r.at !== rates.at)) rates = r; }, () => {});
  }, 15_000);
  // Forget the delivery details (and any unlocked saved addresses) as soon as checkout closes.
  onDestroy(() => { closed = true; clearInterval(keepFresh); delivery = emptyDelivery(); note = ''; choices = []; nickname = ''; saveIt = false; });

  const blockers = $derived([...(checkup?.blockers ?? []), ...(problem ? [problem] : [])]);
  const appFirst = $derived(checkup?.route.kind === 'app' && !orHere ? checkup.route : null);
  const form = $derived<OrderForm>({ orderId, merchant, shipping, delivery, note, posted: unstated ? posted : null });
  const draft = $derived.by((): { ok: OrderDraft } | { error: string } => {
    if (!checkup) return { error: '' };
    try { return { ok: app.orders.draft(form, checkup, rates, app.userPubkey || PREVIEW_BUYER) }; } catch (e) { return { error: (e as Error).message }; }
  });
  const pays = $derived(checkup ? paysFor(checkup.preferences) : 'shop-request');

  const answer = (yes: boolean) => { posted = yes; if (checkup) take(checkup); };
  /** Whether it is known to deliver to the country typed so far ('' = none yet). */
  const covers = (o: ShippingOption) => (isCountry(delivery.country) ? coversCountry(o.countries, delivery.country) : '');
  const coverNote = (o: ShippingOption): string => {
    const to = delivery.country.trim().toUpperCase();
    return { '': '', yes: '', no: `Doesn’t deliver to ${to}`, unknown: `Doesn’t say clearly whether it delivers to ${to}` }[covers(o)];
  };
  /** Nothing the buyer can fill in will make this orderable: there is no way to have it delivered. */
  const noWay = $derived(physical && options.every((o) => ['no', 'unknown'].includes(covers(o))));

  type Field = { key: keyof Delivery; label: string; hint?: string; optional?: boolean };
  const parcel: Field[] = [
    { key: 'name', label: 'Name' },
    { key: 'street', label: 'Street address' },
    { key: 'extra', label: 'Flat, building', optional: true },
    { key: 'city', label: 'Town or city' },
    { key: 'state', label: 'County or state', optional: true },
    { key: 'postcode', label: 'Postcode' },
    { key: 'country', label: 'Country code', hint: 'Two letters, e.g. GB, US, DE' },
    { key: 'email', label: 'Email', optional: true, hint: 'Optional: lets the shop contact you' },
    { key: 'phone', label: 'Phone', optional: true },
  ];
  const digital: Field[] = [
    { key: 'email', label: 'Email', hint: 'Where the shop sends what you buy' },
    { key: 'phone', label: 'Phone', optional: true },
  ];
  // Something digital in a parcel order still needs somewhere to go.
  const alsoDigital = $derived(lines.some((l) => l.format === 'digital'));
  const fields = $derived(physical ? parcel.map((f) => (f.key === 'email' && alsoDigital ? digital[0]! : f)) : digital);

  function edit(f: Field) {
    app.router.openDialog({
      kind: 'keyboard', title: f.label, value: delivery[f.key], submitLabel: 'Done',
      hint: `${f.hint ?? ''}${f.hint ? ' · ' : ''}Only sent encrypted to the shop. Not stored on this TV unless you choose to save it, locked to your key.`,
      onSubmit: (v) => { delivery[f.key] = v.slice(0, 120); },
    });
  }
  function editNickname() {
    app.router.openDialog({ kind: 'keyboard', title: 'Nickname for this address', value: nickname, hint: 'Optional, e.g. Home or Work. Encrypted with the address.', onSubmit: (v) => { nickname = v.slice(0, MAX_NICKNAME); } });
  }

  function fill(a: SavedAddress, i: number) {
    delivery = { ...a.delivery };
    choices = [];
    app.toast(`Filled from ${a.nickname || `saved address ${i + 1}`}. You can still change anything.`, 'ok');
  }

  async function useSaved() {
    unlocking = true;
    app.toast('Unlock the saved address on your phone…');
    try {
      const r = await unlockForCheckout(app.addresses, app.userPubkey, app.signer);
      if (closed) return;
      if (r.kind === 'failed') app.toast(r.message, 'error');
      else if (r.kind === 'filled') fill({ nickname: r.nickname, delivery: r.delivery }, 0);
      else {
        choices = r.options;
        if (r.notice) app.toast(r.notice, 'error');
      }
    } finally {
      unlocking = false;
    }
  }

  async function saveAddress(a: SavedAddress, same: () => boolean) {
    if (!same()) return;
    const signer = app.signer, pubkey = app.userPubkey;
    if (!signer || !pubkey) { step = 'review'; return; }
    saving = true;
    app.toast('Confirm on your phone to lock the address to your key…');
    try {
      await app.addresses.save(pubkey, signer, a);
      app.addressesChanged();
      if (!same()) return;
      if (!closed) { saveIt = false; nickname = ''; }
      app.toast('Address saved on this TV, locked to your Nostr key.', 'ok');
    } catch (e) {
      if (same()) app.toast(`${(e as Error).message} Your order is not affected.`, 'error');
    } finally {
      saving = false;
      if (!closed) step = 'review';
    }
  }

  /** "Review order". If the buyer turned on "Save this address", confirm that first. */
  function toReview() {
    const d = physical && 'ok' in draft ? draft.ok.delivery : null;
    if (!saveIt || !d || !app.signer || !app.userPubkey) { step = 'review'; return; }
    const toSave: SavedAddress = { nickname: nickname.trim(), delivery: { ...d } };
    const same = app.samePerson();
    app.router.openDialog({
      kind: 'confirm', title: 'Save this address on this TV?',
      body: `Your phone encrypts it${toSave.nickname ? ` (with its nickname “${toSave.nickname}”)` : ''} to your own Nostr key, and only that locked copy is kept, on this TV only. Using it later takes a tap on your phone.\nSaving sends nothing to a shop or relay. If you lose your Nostr key, the saved address can’t be opened again.`,
      confirmLabel: 'Save on this TV', cancelLabel: 'Don’t save',
      onConfirm: () => saveAddress(toSave, same),
      onCancel: () => { saveIt = false; step = 'review'; },
    });
  }

  function editNote() {
    app.router.openDialog({ kind: 'keyboard', title: 'Note for the shop', value: note, hint: 'Optional', onSubmit: (v) => { note = v.slice(0, 500); } });
  }

  const asJson = (messages: unknown[]) => messages.map((m) => JSON.stringify(m, null, 2)).join('\n\n');
  function showMessage(d: OrderDraft) {
    app.router.openDialog({
      kind: 'preview', title: 'The order message',
      body: 'Your phone locks it so only the shop can open it, then it goes into the shop’s inbox. A second copy, locked to you, goes into your own inbox. Your details and your note are hidden here.',
      json: asJson([redact(orderMessage(d))]),
    });
  }

  /** Exactly what the buyer confirmed, apart from the screen: editing it, or leaving, changes nothing that is sent. */
  const frozen = (): OrderForm => ({ ...form, delivery: { ...form.delivery } });

  async function send(d: OrderDraft, confirmed: OrderForm, same = app.samePerson()) {
    if (!same()) return;
    busy = true;
    const rev = app.cart.revision(merchant);
    /** To the order, unless the buyer has gone to look at something else. */
    const show = (): boolean => {
      const at = app.router.current.screen;
      if (at.name !== 'checkout' || at.merchant !== merchant) return false;
      app.router.push({ name: 'order', orderId: d.orderId });
      return true;
    };
    try {
      const r = await app.orders.place(confirmed, d, cart, orHere);
      // It is spent, whoever is here now. What was changed in it meanwhile stays.
      const kept = r.state === 'placed' && !app.cart.clearOrdered(merchant, rev);
      if (r.state === 'placed') app.cartChanged();
      if (!same()) return;
      if (r.state === 'refused') { app.toast(r.reason, 'error'); return; }
      if (r.state === 'changed') {
        if (closed) return;
        take(r.checkup);
        rates = await app.orders.ratesFor([...r.checkup.lines, ...r.checkup.options]).catch(() => rates);
        app.toast('Something has changed at the shop. Nothing was sent: please check the order again.', 'error');
        return;
      }
      if (r.state === 'practice') {
        if (show()) app.router.openDialog({ kind: 'preview', title: 'DRY RUN: order not sent', body: 'Nothing was signed, encrypted or sent, and no invoice was created. This is the message the shop would have got.', json: asJson(r.messages) });
        return;
      }
      app.toast(r.waiting || 'The shop’s inbox relay accepted your order.', r.waiting ? 'info' : 'ok');
      if (kept) app.toast('You changed your cart meanwhile, so it’s still there. Look through it before you order again.');
      show();
    } catch (e) {
      if (same()) app.toast((e as Error).message, 'error');
    } finally {
      busy = false;
    }
  }

  function place() {
    if (!('ok' in draft)) return;
    const d = draft.ok, confirmed = frozen();
    const same = app.samePerson();
    if (app.mode === 'live') {
      if (!app.signer) { app.router.openDialog({ kind: 'pair' }); return; }
      app.router.openDialog({
        kind: 'confirm', danger: true, title: 'Place a real order?',
        body: `This sends a real order for ${app.satsWithFiat(d.totalSats)} straight to the shop. Your phone will ask you to approve it, up to four times.\nYou pay later, with your phone wallet. The TV never pays anything itself.`,
        confirmLabel: 'Place real order', onConfirm: () => send(d, confirmed, same),
      });
    } else void send(d, confirmed);
  }
</script>

{#snippet leave()}
  {#if elsewhere}
    {@const site = marketplaceOf(elsewhere)}
    <button class="btn" data-focusable data-key="leave" onclick={() => app.openOnPhone(elsewhere!)}>{site ? `Leave for ${MARKETPLACES[site].label}’s website` : 'Buy on your phone'}</button>
    <p class="small muted">That opens on your phone{site ? `. An order made there goes through ${MARKETPLACES[site].label}, not straight from this TV to the shop` : ', in an app that shows Nostr listings'}.</p>
  {/if}
{/snippet}

<section class="screen">
  <header class="row spread">
    <h1>Checkout · <ShopName pubkey={merchant} known={checkup?.shopName} /></h1>
    <span class="mode-label" class:live={app.mode === 'live'}>{app.mode === 'live' ? 'LIVE: real order' : 'DRY RUN: nothing will be sent'}</span>
  </header>

  {#if underWay}
    <div class="panel stack" data-key="under-way">
      <h2>This order is already on its way</h2>
      <p>This TV is still placing your last order with this shop. {app.mode === 'live' ? 'Approve it on your phone if it asks.' : ''} It opens here when that’s done.</p>
      <p class="muted">There is nothing to do again.</p>
      <div class="row"><button class="btn" data-focusable data-autofocus onclick={() => app.router.tabTo({ name: 'orders' })}>All orders</button></div>
    </div>
  {:else if current}
    <div class="panel stack" data-key="finish-first">
      <h2>Finish your current order first</h2>
      <p>This TV takes one order at a time. Your last one is still open: it closes when it’s completed, or cancelled, or once it has been sent and you say you’ve received it.</p>
      <p class="muted">Nothing has been sent, and your cart is still here.</p>
      <div class="row">
        <button class="btn primary" data-focusable data-autofocus data-key="open-current" onclick={() => app.router.push({ name: 'order', orderId: current })}>Open that order</button>
        <button class="btn" data-focusable data-key="back-cart" onclick={() => app.router.tabTo({ name: 'cart' })}>Back to the cart</button>
      </div>
    </div>
  {:else if unheard}
    <div class="panel stack" data-key="cancel-first">
      {#if unheardTried}
        <h2>Your cancellation went out</h2>
        <p>Delivery hasn’t been confirmed. This TV keeps trying. Until it is, the shop may still act on your last order, so this TV doesn’t send it another. Open that order to send the cancellation again.</p>
      {:else}
        <h2>Your cancellation hasn’t reached the shop yet</h2>
        <p>Until it has, the shop may still act on your last order, so this TV doesn’t send it another. Open that order to send the cancellation again.</p>
      {/if}
      <p class="muted">Nothing has been sent, and your cart is still here.</p>
      <div class="row">
        <button class="btn primary" data-focusable data-autofocus data-key="open-current" onclick={() => app.router.push({ name: 'order', orderId: unheard })}>Open that order</button>
        <button class="btn" data-focusable data-key="back-cart" onclick={() => app.router.tabTo({ name: 'cart' })}>Back to the cart</button>
      </div>
    </div>
  {:else if loading}<Loading />
  {:else if !cart.length}<p class="empty">Nothing in the cart for this shop.</p>
  {:else if appFirst}
    <!-- Before any of our own checks: the shop wants its orders there, whatever this TV could or couldn't do. -->
    <div class="cols qr">
      {#if appFirst.app.link}<QrCode text={appFirst.app.link} size="32rem" />{/if}
      <div class="stack">
        <h2>This shop takes orders in {appFirst.app.name}</h2>
        {#if appFirst.app.host}
          <p>This leaves Sofa Market: point your phone’s camera at the code to order on that website, {appFirst.app.host}.</p>
        {:else if appFirst.app.link}
          <p>This leaves Sofa Market: scan the code with {appFirst.app.phone === 'ios' ? 'an iPhone or iPad' : 'an Android phone'} that has the app.</p>
        {:else}
          <p>The app doesn’t give a link this TV can show. Look for the shop in {appFirst.app.name} on your phone or computer.</p>
        {/if}
        <p class="muted">The shop chose this app itself. Nothing has been sent from this TV, and your cart is still here.</p>
        <div class="row">
          {#if appFirst.orHere && !blockers.length}<button class="btn" data-focusable data-key="or-here" onclick={() => (orHere = true)}>Order from this TV instead</button>{/if}
          <button class="btn" data-focusable data-autofocus data-key="back-cart" onclick={() => app.router.tabTo({ name: 'cart' })}>Back to the cart</button>
        </div>
      </div>
    </div>
  {:else if blockers.length}
    <div class="panel stack">
      <h2>This can’t be ordered from here right now</h2>
      {#each blockers as b (b)}<p class="warn">{b}</p>{/each}
      {#each checkup?.changes ?? [] as c (c)}<p class="muted">{c}</p>{/each}
      <p class="muted">Nothing has been sent.</p>
      <div class="row">
        <button class="btn primary" data-focusable data-autofocus data-key="recheck" onclick={load}>Try again</button>
        <button class="btn" data-focusable onclick={() => app.router.push({ name: 'shop', pubkey: merchant })}>Visit the shop</button>
        {#if checkup?.shopCant}{@render leave()}{/if}
      </div>
    </div>
  {:else if step === 'details'}
    <div class="cols">
      <div class="stack">
        {#if unstated}
          <h2>Is it something to be posted?</h2>
          <p class="muted">The shop doesn’t say for “{unstated.title}”. It only needs your address if it has to post something.</p>
          <div class="row">
            <button class="opt" class:on={posted === true} data-focusable data-autofocus data-key="posted" onclick={() => answer(true)}><span>Yes, post it to me</span></button>
            <button class="opt" class:on={posted === false} data-focusable data-key="digital" onclick={() => answer(false)}><span>No, it’s digital</span></button>
          </div>
        {/if}
        {#if unstated && posted === null}
          <p class="small muted">Nothing about you is asked or sent before you choose.</p>
        {:else}
        {#if physical}
          <h2>Shipping</h2>
          {#each options as o (o.coord)}
            <button class="opt" class:on={shipping === o.coord} data-focusable data-key="ship-{o.coord}" onclick={() => (shipping = o.coord)}>
              <span>{[o.title, o.duration].filter(Boolean).join(' · ')}</span><span class="price">{formatListed(o.price)}</span>
            </button>
            {#if o.service.includes('pickup')}<p class="small muted">You pick it up at: {o.pickupAt || o.place || 'not stated'}</p>{/if}
            {#if coverNote(o)}<p class="small muted">{coverNote(o)}</p>{/if}
          {/each}

          <h2>Deliver to</h2>
          {#if savedCount}
            <div class="row">
              <button class="btn" data-focusable data-key="use-saved" disabled={unlocking} onclick={useSaved}>{unlocking ? 'Unlock on your phone…' : 'Use a saved address'}</button>
              <span class="small muted">{savedCount} saved on this TV, locked to your Nostr key</span>
            </div>
            {#if choices.length}
              <div class="stack">
                {#each choices as c, i (c.id)}
                  <button class="opt" data-focusable data-key="saved-{i}" onclick={() => fill(c, i)}>
                    <span>{c.nickname || `Saved address ${i + 1}`}</span><span class="small muted sum">{addressSummary(c)}</span>
                  </button>
                {/each}
              </div>
            {/if}
          {/if}
        {:else}<h2>Send it to</h2>{/if}
        <div class="fields">
          {#each fields as f (f.key)}
            <button class="field" data-focusable data-key="f-{f.key}" onclick={() => edit(f)}>
              <span class="small muted">{f.label}{f.optional ? ' (optional)' : ''}</span>
              <span class="val">{delivery[f.key] || '—'}</span>
            </button>
          {/each}
        </div>
        {#if physical && app.userPubkey && app.signer}
          <div class="save">
            <button class="opt" class:on={saveIt} data-focusable data-key="save-addr" role="switch" aria-checked={saveIt} onclick={() => (saveIt = !saveIt)}>
              <span>Save this address on this TV</span><span class="small">{saveIt ? 'On' : 'Off'}</span>
            </button>
            {#if saveIt}
              <button class="field" data-focusable data-key="save-nick" onclick={editNickname}><span class="small muted">Nickname (optional)</span><span class="val">{nickname || '—'}</span></button>
            {/if}
          </div>
          {#if saveIt}<p class="small muted">Your phone encrypts it to your own Nostr key; only that locked copy stays on this TV. You’ll be asked to confirm.</p>{/if}
        {/if}
        <button class="field" data-focusable data-key="note" onclick={editNote}><span class="small muted">Note for the shop (optional)</span><span class="val">{note || '—'}</span></button>
        {/if}
      </div>
      <aside class="panel stack">
        <h2>Summary</h2>
        {#each checkup?.changes ?? [] as c (c)}<p class="warn">{c}</p>{/each}
        {#each checkup?.lines ?? [] as l (l.address)}<p>{l.quantity} × {l.title}</p>{/each}
        {#if 'ok' in draft}
          <p>Items <span class="price">{draft.ok.subtotalSats.toLocaleString('en')} sats</span></p>
          {#if physical}<p>Shipping <span class="price">{draft.ok.shippingSats.toLocaleString('en')} sats</span></p>{/if}
          <p class="total">Total <span class="price">{app.satsWithFiat(draft.ok.totalSats)}</span></p>
          <button class="btn primary" data-focusable data-key="review" disabled={saving} onclick={toReview}>{saving ? 'Saving on your phone…' : 'Review order'}</button>
        {:else}<p class="warn">{draft.error}</p>{#if noWay}{@render leave()}{/if}{/if}
      </aside>
    </div>
  {:else if 'ok' in draft}
    {@const d = draft.ok}
    <div class="cols">
      <div class="panel stack">
        <h2>Review</h2>
        {#each checkup?.changes ?? [] as c (c)}<p class="warn">{c}</p>{/each}
        {#each d.lines as l (l.address)}<p>{l.quantity} × {l.title} · <span class="price">{l.sats.toLocaleString('en')} sats</span></p>{/each}
        {#if d.shipping}<p>Shipping: {d.shipping.title} · <span class="price">{d.shippingSats.toLocaleString('en')} sats</span></p>{/if}
        <p class="total">Total <span class="price">{app.satsWithFiat(d.totalSats)}</span></p>
        <p>{d.physical ? `Delivering to ${d.delivery.name}, ${d.delivery.city}, ${d.delivery.country}` : `Sent to ${d.delivery.email}`}</p>
        <h3>Paying</h3>
        <p class="small muted">{pays === 'lightning-address'
          ? LUD16_PAYMENT === 'straight-away' ? 'An invoice appears as soon as the order is in the shop’s inbox.' : 'Once the shop answers, an invoice appears here for your phone wallet. Until then there is nothing to pay.'
          : 'The shop sends its own payment request. Until then there is nothing to pay.'} The shop picks the payment provider; this TV can’t prove that the provider passes the money on.</p>
      </div>
      <aside class="stack">
        <button class="btn primary" data-focusable data-autofocus data-key="place" disabled={busy} onclick={place}>{busy ? (app.mode === 'live' ? 'Approve it on your phone…' : 'Checking…') : app.mode === 'live' ? 'Place order' : 'Place order (dry run)'}</button>
        <button class="btn" data-focusable data-key="message" onclick={() => showMessage(d)}>Show the message</button>
        <button class="btn" data-focusable data-key="change" disabled={busy} onclick={() => (step = 'details')}>Change details</button>
        {#if app.mode === 'live' && !app.userPubkey}<p class="warn">Sign in with your phone to place a live order.</p>{/if}
        <h3>Who can see what</h3>
        <p class="small muted">This order and {d.physical ? 'your delivery details' : 'your email address'} are private between you and the shop. They go straight to the shop, and not through a marketplace. Only your own phone also sees them, to lock them.</p>
        <p class="small muted">Relays still see some facts: that this shop got a message and that you did (it’s your copy), when and how big, and this TV’s internet address. They can also see which listings, shop and account this TV looks up.</p>
        <p class="small muted">The payment provider sees the amount and when it’s paid{pays === 'lightning-address' ? ', and this TV’s internet address' : ''}. It isn’t told what you bought or where it goes.</p>
      </aside>
    </div>
  {:else}
    <p class="warn">{draft.error}</p>
    <button class="btn" data-focusable data-autofocus onclick={() => (step = 'details')}>Back to details</button>
  {/if}
</section>

<style>
  .spread { justify-content: space-between; }
  .cols { display: grid; grid-template-columns: 1.4fr 1fr; gap: 3rem; align-items: start; }
  .cols.qr { grid-template-columns: auto 1fr; align-items: center; }
  .opt { display: flex; justify-content: space-between; padding: 1.3rem 1.8rem; border-radius: var(--radius); background: var(--surface); }
  .opt.on { background: var(--raised); font-weight: 700; }
  .opt.on > :first-child::before { content: '✓ '; }
  .fields { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1.2rem; }
  .field { display: grid; gap: 0.3rem; padding: 1.1rem 1.4rem; border-radius: var(--radius); background: var(--surface); }
  .val { font-size: 1.7rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .total { font-size: 2rem; font-weight: 700; }
  .warn { color: var(--warn); }
  .sum { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 60%; }
  .save { display: grid; grid-template-columns: 1fr 1fr; gap: 1.2rem; align-items: stretch; }
</style>
