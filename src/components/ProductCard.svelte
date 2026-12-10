<script lang="ts">
  import { app } from '../lib/app.svelte';
  import { inStock, type Product } from '../lib/market/model';
  import { notForHome } from '../lib/market/unfit';
  import ShopName from './ShopName.svelte';
  let { product: given, shops = true, autofocus = false, name = '', ask = true, bare = false, home = false }: { /** None: an empty card, the same size, that shows nothing and takes no focus. */ product?: Product; shops?: boolean; autofocus?: boolean; /** Which row it is in, when a page may show it twice. */ name?: string; /** Look up the shop's name. Home does that itself, for all it has read. */ ask?: boolean; /** Never with its picture: in a row about the viewer, asking a shop's server for it would tell the shop. */ bare?: boolean; /** On Home: a newer version that isn't fit for it shows only a plain notice, in the same place. */ home?: boolean } = $props();
  const now = $derived(given && app.latest(given)), product = $derived(now?.product), gone = $derived(!!now?.gone), hidden = $derived(!!product && home && notForHome(product));
  const open = () => { if (product) (hidden ? app.toast('This listing is no longer shown here.', 'error') : gone ? app.toast('The shop has taken this listing down.', 'error') : app.router.push({ name: 'product', address: product.address })); };
  const delivery = $derived(product ? app.place.label(product) : '');
  const image = $derived(bare || !product ? '' : product.images[0]?.url ?? '');
  const price = $derived(product ? app.priceCard(product) : { amount: '', per: '' });
  let broken = $state('');
</script>

{#if !product}
<!-- The same element and the same rules as a card with a listing, so it is exactly as tall; nothing shows, nothing can be focused. -->
<button class="card blank" disabled tabindex="-1" aria-hidden="true">
  <div class="art"></div>
  <div class="meta"><p class="title">&nbsp;</p><p class="price">&nbsp;</p><p class="small muted line">&nbsp;</p>{#if shops}<p class="small muted line">&nbsp;</p>{/if}</div>
</button>
{:else}
<!-- One button, whatever it shows: if its contents change while it has the focus, the focus stays on it. -->
<button class="card" class:gone={gone || hidden} data-focusable data-autofocus={autofocus ? '' : undefined} data-key="{name}p-{product.address}" onclick={open}>
  {#if hidden}
  <div class="art"><span class="ph">&nbsp;</span></div>
  <div class="meta"><p class="title">No longer shown here</p><p class="price">&nbsp;</p><p class="small muted line">&nbsp;</p>{#if shops}<p class="small muted line">&nbsp;</p>{/if}</div>
  {:else}
  <div class="art">
    {#if image && broken !== image}<img src={image} alt="" loading="lazy" referrerpolicy="no-referrer" onerror={() => (broken = image)} />{:else}<span class="ph">{(bare ? app.face(product.pubkey).name : product.title).slice(0, 1)}</span>{/if}
    {#if gone}<span class="badge">No longer listed</span>{:else if !inStock(product)}<span class="badge">Sold out</span>{:else if product.visibility === 'pre-order'}<span class="badge">Pre-order</span>{/if}
    <!-- Over the picture, as it is often known only later: nothing moves when it comes. -->
    {#if delivery && !gone}<span class="badge where">{delivery}</span>{/if}
  </div>
  <div class="meta">
    <p class="title">{product.title}</p>
    <p class="price" class:long={(price.amount + price.per).length > 12}><span>{price.amount}</span>{price.per}</p>
    <p class="small muted line">{app.priceSub(product) || '\u00a0'}</p>
    {#if shops}<p class="small muted line"><ShopName pubkey={product.pubkey} {ask} /></p>{/if}
  </div>
  {/if}
</button>
{/if}

<style>
  /* Every card is the same shape: a fixed 3:2 picture (cropped to fit, whatever its own shape)
     over a fixed-height text block, so rows line up and nothing is pushed out of view. */
  .card { display: grid; grid-template-rows: auto 1fr; align-content: start; border-radius: calc(var(--radius) * 1.3); background: var(--surface); overflow: hidden; width: 100%; min-width: 0; }
  .card:focus { transform: scale(1.03); }
  .blank { visibility: hidden; }
  /* Kept in its place, so nothing else moves, but plainly not for sale. */
  .gone img, .gone .meta { opacity: 0.35; }
  .art { position: relative; aspect-ratio: 3 / 2; overflow: hidden; background: var(--surface-2); display: grid; place-items: center; }
  img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: cover; display: block; }
  .ph { font-size: 5rem; font-weight: 900; color: var(--raised); text-transform: uppercase; }
  .badge { position: absolute; top: 1rem; left: 1rem; padding: 0.3rem 1rem; border-radius: 999rem; background: rgba(13, 16, 19, 0.82); font-size: var(--text-min); font-weight: 700; }
  .where { top: auto; bottom: 0.8rem; left: 0.8rem; }
  .meta { display: grid; gap: 0.25rem; padding: 0.9rem 1.3rem 1.1rem; align-content: start; min-width: 0; }
  .title {
    font-weight: 700; font-size: 1.5rem; line-height: 1.25; height: calc(1.5rem * 1.25 * 2); margin-bottom: 0.2rem;
    overflow-wrap: anywhere; word-break: break-word; hyphens: auto;
    display: -webkit-box; -webkit-line-clamp: 2; line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden;
  }
  /* One line, always: prices change when exchange rates arrive, and nothing below may move. */
  .price { font-size: 1.5rem; line-height: 1.9rem; height: 1.9rem; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .price.long { font-size: 1.2rem; }
  .line { line-height: 1.3; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
</style>
