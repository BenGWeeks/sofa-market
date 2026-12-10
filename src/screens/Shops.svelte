<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { Catalog, type Shop } from '../lib/market/catalog';
  import Heart from '../components/Heart.svelte';
  import Loading from '../components/Loading.svelte';
  import ShopAvatar from '../components/ShopAvatar.svelte';
  import ShopName from '../components/ShopName.svelte';
  import Incomplete from '../components/Incomplete.svelte';
  import Unreachable from '../components/Unreachable.svelte';

  let shops = $state<Shop[]>([]);
  let counts = $state(new Map<string, number>());
  let loading = $state(true);
  let down = $state(false);
  let partial = $state.raw<Promise<boolean>>();
  /** Favourites first, from what this TV remembers (so they show at once), then the busiest. */
  const cards = $derived.by(() => {
    void app.favouriteTick;
    const favourites = app.favourites.shops.map((f) => ({ key: `${f.market}-${f.pubkey}`, pubkey: f.pubkey, market: f.market, name: f.name, picture: f.picture, favourite: true }));
    const saved = new Set(favourites.map((f) => f.pubkey));
    const rest = shops.filter((s) => !saved.has(s.pubkey)).map((s) => ({ key: s.pubkey, pubkey: s.pubkey, market: s.market, name: '', picture: '', favourite: false }));
    return [...favourites, ...rest].map((s) => { const f = app.face(s.pubkey); return { ...s, known: s.name, name: f.name || s.name, picture: f.picture || s.picture }; });
  });
  const listings = (pubkey: string) => {
    const n = counts.get(pubkey) ?? 0;
    return !counts.size ? '\u00a0' : n ? `${n} recent listing${n === 1 ? '' : 's'}` : 'Nothing listed recently';
  };

  async function load() {
    loading = true;
    down = false;
    try {
      const list = await app.catalog.recent(500), found = Catalog.shops(list);
      partial = list.partial;
      counts = new Map(found.map((s) => [s.pubkey, s.count]));
      shops = found.slice(0, 40);
    } catch {
      down = true;
    } finally {
      loading = false;
    }
  }
  onMount(load);
</script>

<section class="screen">
  <div class="headline"><h1>Shops</h1>{#if !loading && !down}<Incomplete {partial} onretry={load} />{/if}</div>
  {#if cards.length}
    <div class="grid">
      {#each cards as s (s.key)}
        <button class="shop" data-focusable data-key="shop-{s.key}" onclick={() => app.router.push({ name: 'shop', pubkey: s.pubkey, market: s.market })}>
          {#if s.favourite}<span class="heart" role="img" aria-label="Favourite"><Heart filled /></span>{/if}
          <ShopAvatar picture={s.picture} name={s.name} />
          <span class="name"><ShopName pubkey={s.pubkey} known={s.known} /></span>
          <span class="small muted">{listings(s.pubkey)}</span>
        </button>
      {/each}
    </div>
  {/if}
  {#if loading}<Loading />
  {:else if down}<Unreachable onretry={load} />
  {:else if !cards.length}<p class="empty">No shops found.</p>{/if}
</section>

<style>
  .grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 2rem; }
  .shop { position: relative; display: grid; justify-items: center; gap: 0.8rem; padding: 2rem 1.2rem; border-radius: calc(var(--radius) * 1.3); background: var(--surface); text-align: center; }
  .shop:focus { transform: scale(1.03); }
  .heart { position: absolute; top: 1.1rem; right: 1.2rem; display: grid; color: var(--fg); font-size: 1.6rem; }
  .name { font-weight: 700; font-size: 1.7rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
</style>
