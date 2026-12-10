<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import type { CartLine } from '../lib/market/cart';
  import { toSats } from '../lib/market/price';
  import type { MerchantProfile } from '../lib/market/model';

  const groups = $derived((app.cartTick, [...app.cart.byMerchant()]));
  let profiles = $state(new Map<string, MerchantProfile>());
  onMount(async () => {
    try { profiles = await app.catalog.profilesFor(groups.map(([m]) => m)); } catch { /* names optional */ }
  });

  // The whole line is rounded once, as in the order.
  const lineSats = (l: CartLine) => toSats({ amount: l.price.amount * l.quantity, currency: l.price.currency }, app.rates);
  const total = (lines: CartLine[]) => lines.reduce<number | null>((n, l) => { const s = lineSats(l); return n === null || s === null ? null : n + s; }, 0);
  function qty(l: CartLine, delta: number) {
    app.cart.setQuantity(l.address, l.quantity + delta);
    app.cartChanged();
  }
</script>

<section class="screen">
  <h1>Cart</h1>
  {#if !groups.length}<p class="empty">Your cart is empty.</p>{/if}
  {#each groups as [merchant, lines] (merchant)}
    {@const t = total(lines)}
    <div class="panel stack">
      <div class="head">
        <h2>{profiles.get(merchant)?.name || 'Shop'}</h2>
        <span class="muted small">Each shop is a separate order and payment.</span>
      </div>
      {#each lines as l (l.address)}
        <div class="line">
          {#if l.image}<img src={l.image} alt="" referrerpolicy="no-referrer" />{:else}<span class="img"></span>{/if}
          <button class="title fill" data-focusable data-key="cl-{l.address}" onclick={() => app.router.push({ name: 'product', address: l.address })}>{l.title}</button>
          <div class="qty">
            <button class="btn" data-focusable aria-label="One fewer" onclick={() => qty(l, -1)}>−</button>
            <span class="n">{l.quantity}</span>
            <button class="btn" data-focusable aria-label="One more" onclick={() => qty(l, +1)}>+</button>
          </div>
          <span class="price">{lineSats(l) === null ? '—' : `${lineSats(l)!.toLocaleString('en')} sats`}</span>
        </div>
      {/each}
      <div class="foot">
        <span>Items: <span class="price">{t === null ? 'needs an exchange rate' : app.satsWithFiat(t)}</span> <span class="muted small">+ shipping</span></span>
        <button class="btn primary" data-focusable data-key="co-{merchant}" onclick={() => app.router.push({ name: 'checkout', merchant })}>Check out with this shop</button>
      </div>
    </div>
  {/each}
</section>

<style>
  .head { display: flex; align-items: baseline; gap: 2rem; }
  .line { display: grid; grid-template-columns: 8rem 1fr auto 16rem; gap: 2rem; align-items: center; }
  img, .img { width: 8rem; height: 6rem; border-radius: var(--radius); object-fit: cover; background: var(--surface-2); }
  .title { font-weight: 600; padding: 0.6rem 1rem; border-radius: var(--radius); }
  .qty { display: flex; align-items: center; gap: 1rem; }
  .qty .btn { min-width: 4.2rem; padding: 0.6rem; }
  .n { min-width: 3rem; text-align: center; font-size: 1.8rem; font-weight: 700; }
  .line .price { text-align: right; }
  .foot { display: flex; justify-content: space-between; align-items: center; }
</style>
