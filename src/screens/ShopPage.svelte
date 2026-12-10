<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import type { MerchantProfile, Product } from '../lib/market/model';
  import Loading from '../components/Loading.svelte';
  import ProductGrid from '../components/ProductGrid.svelte';

  let { pubkey }: { pubkey: string } = $props();
  let profile = $state<MerchantProfile | undefined>();
  let products = $state<Product[]>([]);
  let loading = $state(true);

  onMount(async () => {
    try {
      [profile, products] = await Promise.all([app.catalog.profile(pubkey), app.catalog.byMerchant(pubkey)]);
    } finally {
      loading = false;
    }
  });
  const market = $derived(products[0]?.market);
</script>

<section class="screen">
  <header class="head" style:background-image={profile?.banner ? `linear-gradient(90deg, rgba(15,18,22,0.95) 35%, rgba(15,18,22,0.45)), url("${profile.banner}")` : undefined}>
    {#if profile?.picture}<img class="avatar" src={profile.picture} alt="" referrerpolicy="no-referrer" />{/if}
    <div class="stack">
      <h1>{profile?.name || 'Unnamed shop'}</h1>
      {#if profile?.about}<p class="about muted">{profile.about}</p>{/if}
      <div class="row">
        <span class="chip">{products.length} listing{products.length === 1 ? '' : 's'}</span>
        {#if market}<span class="chip">Orders: {app.marketLabel(market)}</span>{/if}
        {#if profile && !profile.lud16}<span class="chip">No lightning address: the shop invoices you</span>{/if}
      </div>
    </div>
  </header>
  {#if loading}<Loading />
  {:else if products.length}<ProductGrid {products} />
  {:else}<p class="empty">This shop has nothing listed right now.</p>{/if}
</section>

<style>
  .head { display: flex; gap: 2.4rem; align-items: center; padding: 2.4rem; border-radius: calc(var(--radius) * 1.5); background-size: cover; background-position: center; background-color: var(--surface); }
  .avatar { width: 12rem; height: 12rem; border-radius: 50%; object-fit: cover; flex: none; }
  .about { max-width: 70rem; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-line; }
</style>
