<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { Catalog, type Category, type Shop } from '../lib/market/catalog';
  import type { Product } from '../lib/market/model';
  import { shopNames } from '../lib/load';
  import Loading from '../components/Loading.svelte';
  import FavouriteShops from '../components/FavouriteShops.svelte';
  import ProductGrid from '../components/ProductGrid.svelte';

  let featured = $state<Product[]>([]);
  let latest = $state<Product[]>([]);
  let shops = $state<Shop[]>([]);
  let categories = $state<Category[]>([]);
  let names = $state(new Map<string, string>());
  let loading = $state(true);
  let failed = $state(false);

  onMount(async () => {
    void app.catalog.profilesFor(app.favourites.shops.map((f) => f.pubkey)).then((p) => app.refreshFavourites(p)).catch(() => {});
    try {
      const [f, l] = await Promise.all([app.catalog.featured().catch(() => []), app.catalog.latest(120)]);
      featured = f.slice(0, 10);
      latest = l.filter((p) => p.images.length).slice(0, 15);
      shops = Catalog.shops(l).slice(0, 5);
      categories = Catalog.categories(l, 14);
      names = await shopNames([...featured, ...latest, ...l.filter((p) => shops.some((s) => s.pubkey === p.pubkey))]);
    } catch {
      failed = true;
    } finally {
      loading = false;
    }
  });
</script>

<section class="screen home">
  <header class="hero">
    <h1>Shop with Bitcoin, from the sofa</h1>
    <p class="muted"><strong>Shops from Plebeian, Conduit and more.</strong> Prices in sats; pay with your phone wallet.</p>
  </header>

  <FavouriteShops />
  {#if loading}<Loading />
  {:else if failed}<p class="empty">Couldn’t reach the relays. Check the TV’s connection and try again.</p>
  {:else}
    {#if featured.length}
      <h2>Featured</h2>
      <ProductGrid products={featured} {names} />
    {/if}
    <h2>Just listed</h2>
    {#if latest.length}<ProductGrid products={latest} {names} />{:else}<p class="empty">No listings found yet.</p>{/if}

    {#if shops.length}
      <h2>Busy shops</h2>
      <div class="row">
        {#each shops as s (s.pubkey)}
          <button class="btn" data-focusable data-key="shop-{s.pubkey}" onclick={() => app.router.push({ name: 'shop', pubkey: s.pubkey, market: s.market })}>{names.get(s.pubkey) || 'Unnamed shop'} · {s.count}</button>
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
