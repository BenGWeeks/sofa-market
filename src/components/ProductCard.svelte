<script lang="ts">
  import { app } from '../lib/app.svelte';
  import { inStock, type Product } from '../lib/market/model';
  let { product, shopName = '' }: { product: Product; shopName?: string } = $props();
  const image = $derived(product.images[0]?.url ?? '');
</script>

<button class="card" data-focusable data-key="p-{product.address}" onclick={() => app.router.push({ name: 'product', address: product.address })}>
  <div class="art">
    {#if image}<img src={image} alt="" loading="lazy" referrerpolicy="no-referrer" />{:else}<span class="ph">{product.title.slice(0, 1)}</span>{/if}
    {#if !inStock(product)}<span class="badge">Sold out</span>{:else if product.visibility === 'pre-order'}<span class="badge">Pre-order</span>{/if}
  </div>
  <div class="meta">
    <p class="title">{product.title}</p>
    <p class="price">{app.priceMain(product)}</p>
    {#if app.priceSub(product)}<p class="small muted">{app.priceSub(product)}</p>{/if}
    {#if shopName}<p class="small muted shop">{shopName}</p>{/if}
  </div>
</button>

<style>
  .card { display: grid; grid-template-rows: auto 1fr; border-radius: calc(var(--radius) * 1.3); background: var(--surface); border: 0.1rem solid var(--line); overflow: hidden; width: 100%; }
  .card:focus { transform: scale(1.04); }
  .art { position: relative; aspect-ratio: 4 / 3; background: var(--surface-2); display: grid; place-items: center; }
  img { width: 100%; height: 100%; object-fit: cover; display: block; }
  .ph { font-size: 5rem; font-weight: 800; color: var(--line); text-transform: uppercase; }
  .badge { position: absolute; top: 1rem; left: 1rem; padding: 0.3rem 1rem; border-radius: 999rem; background: rgba(0, 0, 0, 0.7); font-size: var(--text-min); }
  .meta { display: grid; gap: 0.3rem; padding: 1.1rem 1.3rem 1.3rem; align-content: start; }
  .title { font-weight: 600; font-size: 1.6rem; display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .shop { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
