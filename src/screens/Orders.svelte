<script lang="ts">
  import { app } from '../lib/app.svelte';
  import { agreedOf, progress, type OrderRecord } from '../lib/market/history';
  const records = $derived(app.myOrders());
  let reordering = $state('');
  async function buyAgain(r: OrderRecord) {
    reordering = r.orderId;
    try { await app.buyAgain(r); } finally { reordering = ''; }
  }
  const when = (s: number) => new Date(s * 1000).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
</script>

<section class="screen">
  <h1>Orders</h1>
  {#if !records.length}<p class="empty">{app.userPubkey ? 'No orders yet. Orders you place from this TV appear here.' : 'Sign in with your phone to see your orders.'}</p>{/if}
  <div class="stack">
    {#each records as r (r.orderId)}
      <div class="item">
        <button class="order" data-focusable data-key="o-{r.orderId}" onclick={() => app.router.push({ name: 'order', orderId: r.orderId })}>
          <span class="mode-label" class:live={r.mode === 'live'}>{r.mode === 'live' ? 'LIVE' : r.mode === 'unclear' ? 'OLD' : 'DRY RUN'}</span>
          <span class="what"><span class="items">{r.lines.map((l) => `${l.quantity} × ${l.title}`).join(', ')}</span><span class="muted small">{when(r.createdAt)}</span></span>
          <span class="price">{agreedOf(r).toLocaleString('en')} sats</span>
          <span class="small">{progress(r) /* the code itself needs a check, on the order's page */}</span>
        </button>
        <button class="btn" data-focusable data-key="again-{r.orderId}" disabled={!!reordering || !r.lines.length} onclick={() => buyAgain(r)}>{reordering === r.orderId ? 'Checking…' : 'Buy again'}</button>
      </div>
    {/each}
  </div>
</section>

<style>
  .item { display: grid; grid-template-columns: minmax(0, 1fr) 14rem; gap: 1.2rem; align-items: stretch; }
  .order { display: grid; grid-template-columns: 8rem minmax(0, 1fr) auto 15rem; gap: 1.6rem; align-items: center; padding: 1.4rem 1.8rem; border-radius: var(--radius); background: var(--surface); }
  .what { display: grid; gap: 0.3rem; min-width: 0; }
  .items { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
</style>
