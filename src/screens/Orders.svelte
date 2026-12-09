<script lang="ts">
  import { app } from '../lib/app.svelte';
  import { statusLabel } from '../lib/market/adapters';
  import type { OrderRecord } from '../lib/market/history';
  const records = $derived((app.historyTick, app.history.records));
  let reordering = $state('');
  async function buyAgain(r: OrderRecord) {
    reordering = r.orderId;
    try { await app.buyAgain(r); } finally { reordering = ''; }
  }
  const when = (s: number) => new Date(s * 1000).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' });
</script>

<section class="screen">
  <h1>Orders</h1>
  {#if !records.length}<p class="empty">No orders yet. Orders placed from this TV appear here.</p>{/if}
  <div class="stack">
    {#each records as r (r.orderId)}
      <div class="item">
        <button class="order" data-focusable data-key="o-{r.orderId}" onclick={() => app.router.push({ name: 'order', orderId: r.orderId })}>
          <span class="tag" class:live={r.mode === 'live'}>{r.mode === 'live' ? 'LIVE' : 'DRY RUN'}</span>
          <span class="what">{r.lines.map((l) => `${l.quantity} × ${l.title}`).join(', ')}</span>
          <span class="muted small">{when(r.createdAt)}</span>
          <span class="price">{r.totalSats.toLocaleString('en')} sats</span>
          <span class="small">{r.mode === 'dry-run' ? 'Not sent' : r.paid ? 'Paid' : statusLabel(r.status ?? 'pending')}</span>
        </button>
        <button class="btn" data-focusable data-key="again-{r.orderId}" disabled={!!reordering || !r.lines.length} onclick={() => buyAgain(r)}>{reordering === r.orderId ? 'Checking…' : 'Buy again'}</button>
      </div>
    {/each}
  </div>
</section>

<style>
  .item { display: grid; grid-template-columns: 1fr 16rem; gap: 1.2rem; align-items: stretch; }
  .order { display: grid; grid-template-columns: 9rem 1fr 16rem 14rem 16rem; gap: 1.6rem; align-items: center; padding: 1.4rem 1.8rem; border-radius: var(--radius); background: var(--surface); border: 0.1rem solid var(--line); }
  .what { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-weight: 600; }
  .tag { justify-self: start; padding: 0.2rem 0.9rem; border-radius: 999rem; border: 0.12rem solid var(--dry); color: var(--dry); font-size: var(--text-min); font-weight: 700; }
  .tag.live { border-color: var(--live); color: var(--live); }
</style>
