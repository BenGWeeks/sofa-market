<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import type { Market, MerchantProfile, Product } from '../lib/market/model';
  import FavouriteButton from '../components/FavouriteButton.svelte';
  import Loading from '../components/Loading.svelte';
  import ProductGrid from '../components/ProductGrid.svelte';
  import ShopAvatar from '../components/ShopAvatar.svelte';
  import ShopName from '../components/ShopName.svelte';
  import Incomplete from '../components/Incomplete.svelte';
  import Unreachable from '../components/Unreachable.svelte';

  let { pubkey, market: opened }: { pubkey: string; market?: Market } = $props();
  let profile = $state<MerchantProfile | undefined>();
  let products = $state<Product[]>([]);
  let loading = $state(true);
  let down = $state(false);
  let partial = $state.raw<Promise<boolean>>();

  async function load() {
    loading = true;
    down = false;
    try {
      const about = app.catalog.profile(pubkey).then((p) => { profile = p; }, () => {});
      const found = await app.catalog.byMerchant(pubkey);
      partial = found.partial;
      products = found;
      loading = false;
      await about;
    } catch {
      down = true;
    } finally {
      loading = false;
    }
  }
  onMount(load);
  // What this TV remembers about a favourite stands in until (or unless) the shop answers.
  const favourite = $derived((app.favouriteTick, app.favourites.find(pubkey)));
  const market = $derived(opened ?? favourite?.market ?? products[0]?.market ?? (loading ? undefined : 'gamma'));
  const banner = $derived(profile?.banner ?? '');
  let broken = $state('');
  const name = $derived(profile?.name || app.shopName(pubkey) || favourite?.name || '');
  const picture = $derived(profile?.picture || app.face(pubkey).picture || favourite?.picture || '');
</script>

<section class="screen">
  <header class="shop">
    <!-- On its own: banners often have words in them, which must not run behind ours. -->
    {#if banner && broken !== banner}<img class="banner" src={banner} alt="" referrerpolicy="no-referrer" onerror={() => (broken = banner)} />{/if}
    <div class="head">
    {#if picture}<ShopAvatar {picture} {name} size="12rem" />{/if}
    <div class="stack">
      <h1><ShopName {pubkey} known={name} /></h1>
      {#if profile?.about}<p class="about muted">{profile.about}</p>{/if}
      <div class="row">
        {#if market}<FavouriteButton {pubkey} {market} {name} {picture} />{/if}
        {#if !loading}<span class="chip">{products.length} listing{products.length === 1 ? '' : 's'}</span>{/if}
      </div>
    </div>
    </div>
  </header>
  {#if !loading && !down}<Incomplete {partial} onretry={load} />{/if}
  {#if loading}<Loading />
  {:else if products.length}<ProductGrid {products} shops={false} autofocus />
  {:else if down}<Unreachable onretry={load} />
  {:else}<p class="empty">This shop has nothing listed right now.</p>{/if}
</section>

<style>
  .shop { border-radius: calc(var(--radius) * 1.5); overflow: hidden; background: var(--surface); }
  .banner { display: block; width: 100%; height: 11rem; object-fit: cover; }
  .head { display: flex; gap: 2.4rem; align-items: center; padding: 2rem 2.4rem; }
  .about { max-width: 70rem; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-line; }
</style>
