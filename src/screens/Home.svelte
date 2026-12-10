<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { Catalog, type Listings } from '../lib/market/catalog';
  import type { Product } from '../lib/market/model';
  import { listOf } from '../lib/market/live.svelte';
  import Loading from '../components/Loading.svelte';
  import FavouriteShops from '../components/FavouriteShops.svelte';
  import ShopName from '../components/ShopName.svelte';
  import Incomplete from '../components/Incomplete.svelte';
  import Unreachable from '../components/Unreachable.svelte';
  import ProductGrid from '../components/ProductGrid.svelte';

  /** "Just listed" starts with this many, and has room for as many late ones after them. */
  const SHOWN = 15;
  const live = listOf(app.router.current);
  const pictured = (l: Product[]) => l.filter((p) => p.images.length).slice(0, SHOWN);
  const latest = $derived([...pictured(live.products.slice(0, live.first)), ...pictured(live.products.slice(live.first))]);
  // Below the listings, and only once those have stopped growing, so nothing here is pushed down.
  const shops = $derived(live.ended ? Catalog.shops(live.products).slice(0, 5) : []);
  const categories = $derived(live.ended ? Catalog.categories(live.products, 14) : []);

  async function ask(): Promise<Listings> {
    const [f, l] = await Promise.all([app.catalog.featured().catch(() => []), app.catalog.recent(120)]);
    // For Shops, Categories and Search, so they open at once. Not yet: names come first.
    setTimeout(() => void app.catalog.recent(500).catch(() => {}), 4000);
    live.featured = f.slice(0, 10);
    return l;
  }
  const load = () => live.read(ask);
  onMount(() => void live.open(ask, (l) => app.catalog.standing(l)));
</script>

<section class="screen home">
  <header class="hero">
    <h1>Shop with Bitcoin, from the sofa</h1>
    <p class="muted"><strong>Shops from Plebeian, Conduit and more.</strong> Prices in sats; buy on your phone.</p>
  </header>

  <FavouriteShops />
  {#if live.loading}<Loading />
  {:else if live.down}<Unreachable onretry={load} />
  {:else}
    {#if live.featured.length}
      <h2>Featured</h2>
      <ProductGrid products={live.featured} />
    {/if}
    <div class="headline"><h2>Just listed</h2>{#if live.ended}<Incomplete partial={live.partial} onretry={load} />{/if}</div>
    {#if latest.length}<ProductGrid products={latest} />{:else if !live.ended}<Loading />{:else}<p class="empty">No listings found yet.</p>{/if}
    {#if latest.length && !live.ended}<Loading text="Looking for more…" />{/if}

    {#if shops.length}
      <h2>Busy shops</h2>
      <div class="row">
        {#each shops as s (s.pubkey)}
          <button class="btn" data-focusable data-key="shop-{s.pubkey}" onclick={() => app.router.push({ name: 'shop', pubkey: s.pubkey, market: s.market })}><ShopName pubkey={s.pubkey} /> · {s.count}</button>
        {/each}
        <button class="btn" data-focusable onclick={() => app.router.tabTo({ name: 'shops' })}>All shops →</button>
      </div>
    {/if}
    {#if categories.length}
      <h2>Browse by category</h2>
      <div class="row">
        {#each categories as c (c.tag)}
          <button class="btn" data-focusable data-key="cat-{c.tag}" onclick={() => app.router.push({ name: 'category', tag: c.tag })}>{c.tag}</button>
        {/each}
      </div>
    {/if}
  {/if}
</section>

<style>
  .home { gap: 1.6rem; }
  .home h2 { font-size: 1.8rem; margin-top: 0.4rem; }
  .hero { display: grid; gap: 0.4rem; }
  .hero h1 { font-size: 2.4rem; }
  .hero p { font-size: 1.4rem; }
  .hero strong { color: var(--fg); font-weight: 700; }
</style>
