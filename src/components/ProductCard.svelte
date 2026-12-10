<script lang="ts">
  import { app } from '../lib/app.svelte';
  import { inStock, type Product } from '../lib/market/model';
  /** shopName: undefined hides the shop line (a shop's own page); '' keeps the space for it. */
  let { product, shopName, autofocus = false }: { product: Product; shopName?: string; autofocus?: boolean } = $props();
  const image = $derived(product.images[0]?.url ?? '');
</script>

<button class="card" data-focusable data-autofocus={autofocus ? '' : undefined} data-key="p-{product.address}" onclick={() => app.router.push({ name: 'product', address: product.address })}>
  <div class="art">
    {#if image}<img src={image} alt="" loading="lazy" referrerpolicy="no-referrer" />{:else}<span class="ph">{product.title.slice(0, 1)}</span>{/if}
    {#if !inStock(product)}<span class="badge">Sold out</span>{:else if product.visibility === 'pre-order'}<span class="badge">Pre-order</span>{/if}
  </div>
  <div class="meta">
    <p class="title">{product.title}</p>
    <p class="price">{app.priceMain(product)}</p>
    <p class="small muted line">{app.priceSub(product) || '\u00a0'}</p>
    {#if shopName !== undefined}<p class="small muted line">{shopName || '\u00a0'}</p>{/if}
  </div>
</button>

<style>
  /* Every card is the same shape: a fixed 3:2 picture (cropped to fit, whatever its own shape)
     over a fixed-height text block, so rows line up and nothing is pushed out of view. */
  .card { display: grid; grid-template-rows: auto 1fr; align-content: start; border-radius: calc(var(--radius) * 1.3); background: var(--surface); border: 0.1rem solid var(--line); overflow: hidden; width: 100%; min-width: 0; }
  .card:focus { transform: scale(1.04); border-color: var(--accent); }
  .art { position: relative; aspect-ratio: 3 / 2; overflow: hidden; background: var(--surface-2); display: grid; place-items: center; }
  img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }
  .ph { font-size: 5rem; font-weight: 900; color: var(--line); text-transform: uppercase; }
  .badge { position: absolute; top: 1rem; left: 1rem; padding: 0.3rem 1rem; border-radius: 999rem; background: rgba(13, 16, 19, 0.82); font-size: var(--text-min); font-weight: 700; }
  .meta { display: grid; gap: 0.25rem; padding: 0.9rem 1.3rem 1.1rem; align-content: start; min-width: 0; }
  .title {
    font-weight: 700; font-size: 1.5rem; line-height: 1.25; height: calc(1.5rem * 1.25 * 2); margin-bottom: 0.2rem;
    overflow-wrap: anywhere; word-break: break-word; hyphens: auto;
    display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  }
  .price { font-size: 1.5rem; line-height: 1.25; }
  .line { line-height: 1.3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
