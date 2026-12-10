<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { Catalog, type Shop } from '../lib/market/catalog';
  import type { MerchantProfile } from '../lib/market/model';
  import Heart from '../components/Heart.svelte';
  import Loading from '../components/Loading.svelte';
  import ShopAvatar from '../components/ShopAvatar.svelte';

  let shops = $state<Shop[]>([]);
  let profiles = $state(new Map<string, MerchantProfile>());
  let counts = $state(new Map<string, number>());
  let loading = $state(true);
  /** Favourites first, from what this TV remembers (so they show at once), then the busiest. */
  const cards = $derived.by(() => {
    void app.favouriteTick;
    const favourites = app.favourites.shops.map((f) => ({ key: `${f.market}-${f.pubkey}`, pubkey: f.pubkey, market: f.market, name: f.name, picture: f.picture, favourite: true }));
    const saved = new Set(favourites.map((f) => f.pubkey));
    const rest = shops.filter((s) => !saved.has(s.pubkey)).map((s) => ({ key: s.pubkey, pubkey: s.pubkey, market: s.market, name: profiles.get(s.pubkey)?.name ?? '', picture: profiles.get(s.pubkey)?.picture ?? '', favourite: false }));
    return [...favourites, ...(loading ? [] : rest)];
  });
  const listings = (pubkey: string) => {
    const n = counts.get(pubkey) ?? 0;
    return loading && !counts.size ? '\u00a0' : n ? `${n} recent listing${n === 1 ? '' : 's'}` : 'Nothing listed recently';
  };

  onMount(async () => {
    try {
      const found = Catalog.shops(await app.catalog.latest(400));
      counts = new Map(found.map((s) => [s.pubkey, s.count]));
      shops = found.slice(0, 40);
      profiles = await app.catalog.profilesFor([...app.favourites.shops.map((f) => f.pubkey), ...shops.map((s) => s.pubkey)]);
      app.refreshFavourites(profiles);
    } finally {
      loading = false;
    }
  });
</script>

<section class="screen">
  <h1>Shops</h1>
  {#if cards.length}
    <div class="grid">
      {#each cards as s (s.key)}
        <button class="shop" data-focusable data-key="shop-{s.key}" onclick={() => app.router.push({ name: 'shop', pubkey: s.pubkey, market: s.market })}>
          {#if s.favourite}<span class="heart" role="img" aria-label="Favourite"><Heart filled /></span>{/if}
          <ShopAvatar picture={s.picture} name={s.name} />
          <span class="name">{s.name || 'Unnamed shop'}</span>
          <span class="small muted">{listings(s.pubkey)}</span>
        </button>
      {/each}
    </div>
  {/if}
  {#if loading}<Loading />
  {:else if !cards.length}<p class="empty">No shops found.</p>{/if}
</section>

<style>
  .grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 2rem; }
  .shop { position: relative; display: grid; justify-items: center; gap: 0.8rem; padding: 2rem 1.2rem; border-radius: calc(var(--radius) * 1.3); background: var(--surface); border: 0.1rem solid var(--line); text-align: center; }
  .shop:focus { transform: scale(1.05); }
  .heart { position: absolute; top: 1.1rem; right: 1.2rem; display: grid; color: var(--accent); font-size: 1.8rem; }
  .name { font-weight: 700; font-size: 1.7rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
</style>
