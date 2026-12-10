<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import type { Market, MerchantProfile, Product } from '../lib/market/model';
  import FavouriteButton from '../components/FavouriteButton.svelte';
  import Loading from '../components/Loading.svelte';
  import ProductGrid from '../components/ProductGrid.svelte';
  import ShopAvatar from '../components/ShopAvatar.svelte';

  let { pubkey, market: opened }: { pubkey: string; market?: Market } = $props();
  let profile = $state<MerchantProfile | undefined>();
  let products = $state<Product[]>([]);
  let loading = $state(true);
  let failed = $state(false);

  onMount(async () => {
    try {
      [profile, products] = await Promise.all([app.catalog.profile(pubkey), app.catalog.byMerchant(pubkey)]);
      if (profile) app.refreshFavourites(new Map([[pubkey, profile]]));
    } catch {
      failed = true;
    } finally {
      loading = false;
    }
  });
  // What this TV remembers about a favourite stands in until (or unless) the shop answers.
  const favourite = $derived((app.favouriteTick, app.favourites.find(pubkey)));
  const market = $derived(opened ?? favourite?.market ?? products[0]?.market ?? (loading ? undefined : 'gamma'));
  const name = $derived(profile?.name || favourite?.name || '');
  const picture = $derived(profile?.picture || favourite?.picture || '');
</script>

<section class="screen">
  <header class="head" style:background-image={profile?.banner ? `linear-gradient(90deg, rgba(15,18,22,0.95) 35%, rgba(15,18,22,0.45)), url("${profile.banner}")` : undefined}>
    {#if picture}<ShopAvatar {picture} {name} size="12rem" />{/if}
    <div class="stack">
      <h1>{name || 'Unnamed shop'}</h1>
      {#if profile?.about}<p class="about muted">{profile.about}</p>{/if}
      <div class="row">
        {#if market}<FavouriteButton {pubkey} {market} {name} {picture} />{/if}
        {#if !loading}<span class="chip">{products.length} listing{products.length === 1 ? '' : 's'}</span>{/if}
        {#if products.length && market}<span class="chip">{market === 'conduit' ? 'Conduit Market' : 'Plebeian Market and others'}</span>{/if}
        {#if profile && !profile.lud16}<span class="chip">No lightning address: the shop invoices you</span>{/if}
      </div>
    </div>
  </header>
  {#if loading}<Loading />
  {:else if products.length}<ProductGrid {products} autofocus />
  {:else if failed || !profile}<p class="empty">This shop can’t be reached right now. Try again later.</p>
  {:else}<p class="empty">This shop has nothing listed right now.</p>{/if}
</section>

<style>
  .head { display: flex; gap: 2.4rem; align-items: center; padding: 2.4rem; border-radius: calc(var(--radius) * 1.5); background-size: cover; background-position: center; background-color: var(--surface); }
  .about { max-width: 70rem; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-line; }
</style>
