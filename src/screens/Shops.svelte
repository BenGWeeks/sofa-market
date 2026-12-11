<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { Catalog, type Shop } from '../lib/market/catalog';
  import { inOrder, listOf } from '../lib/market/live.svelte';
  import FilterBar from '../components/FilterBar.svelte';
  import Heart from '../components/Heart.svelte';
  import Loading from '../components/Loading.svelte';
  import ShopAvatar from '../components/ShopAvatar.svelte';
  import ShopName from '../components/ShopName.svelte';
  import Incomplete from '../components/Incomplete.svelte';
  import Unreachable from '../components/Unreachable.svelte';

  const live = listOf(app.router.current);
  const ask = () => app.fitting(app.catalog.recent(500), () => true);
  const load = () => live.read(ask);
  $effect.pre(() => live.fit(app.place));
  $effect(() => { if (app.place.on) app.place.want(live.products); });
  const shops = $derived(inOrder<Shop>({ products: live.shown, placed: live.placed }, `shops ${app.place.about}`, Catalog.shops, (s) => s.pubkey, 40));
  /** From every listing, so a favourite that isn't among the busiest still has its number. */
  const counts = $derived(new Map(Catalog.shops(live.shown).map((s) => [s.pubkey, s.count])));
  /**
   * Favourites first, from what this TV remembers (so they show at once), then, signed in, the shops
   * followed on Nostr (each once: a saved one keeps its heart), then the busiest.
   */
  const groups = $derived.by(() => {
    void app.favouriteTick;
    // With a filter on, only those known to have something that fits.
    const fits = (pubkey: string) => !app.place.on || counts.has(pubkey);
    const favourites = app.favourites.shops.filter((f) => fits(f.pubkey)).map((f) => ({ key: `${f.market}-${f.pubkey}`, pubkey: f.pubkey, market: f.market, name: f.name, picture: f.picture, favourite: true }));
    const saved = new Set(app.favourites.shops.map((f) => f.pubkey));
    const followed = app.followedShops().filter((s) => !saved.has(s.pubkey) && fits(s.pubkey)).map((s) => ({ key: s.pubkey, pubkey: s.pubkey, market: s.market, name: '', picture: '', favourite: false }));
    const mine = new Set([...saved, ...followed.map((s) => s.pubkey)]);
    const rest = shops.filter((s) => !mine.has(s.pubkey)).map((s) => ({ key: s.pubkey, pubkey: s.pubkey, market: s.market, name: '', picture: '', favourite: false }));
    const face = (list: typeof rest) => list.map((s) => { const f = app.face(s.pubkey); return { ...s, known: s.name, name: f.name || s.name, picture: f.picture || s.picture }; });
    // Signed out, or following no shop here: one list, as it always was.
    return app.followedShops().length ? { mine: face([...favourites, ...followed]), rest: face(rest) } : { mine: [], rest: face([...favourites, ...rest]) };
  });
  const cards = $derived([...groups.mine, ...groups.rest]);
  const listings = (pubkey: string) => {
    const n = counts.get(pubkey) ?? 0;
    return !counts.size || (!n && !live.ended) ? '\u00a0' : n ? `${n} recent listing${n === 1 ? '' : 's'}` : 'Nothing listed recently';
  };

  onMount(() => void live.open(ask, (l) => app.catalog.standing(l), app.place.about));
</script>

{#snippet card(s: (typeof cards)[number])}
  <button class="shop" data-focusable data-key="shop-{s.key}" onclick={() => app.router.push({ name: 'shop', pubkey: s.pubkey, market: s.market })}>
    {#if s.favourite}<span class="heart" role="img" aria-label="Favourite"><Heart filled /></span>{/if}
    <ShopAvatar picture={s.picture} name={s.name} />
    <span class="name"><ShopName pubkey={s.pubkey} known={s.known} /></span>
    <span class="small muted">{listings(s.pubkey)}</span>
  </button>
{/snippet}

<section class="screen">
  <div class="headline"><h1>Shops</h1>{#if live.ended && !live.down}<Incomplete partial={live.partial} onretry={load} />{/if}</div>
  <FilterBar onchange={() => void live.read(ask, app.place.about)} />
  {#if groups.mine.length}
    <h2>Shops you follow</h2>
    <div class="grid">{#each groups.mine as s (s.key)}{@render card(s)}{/each}</div>
    {#if groups.rest.length}<h2>More shops</h2>{/if}
  {/if}
  {#if groups.rest.length}
    <div class="grid">{#each groups.rest as s (s.key)}{@render card(s)}{/each}</div>
  {/if}
  {#if live.loading || (!cards.length && !live.ended) || (app.place.on && (!live.ended || app.place.asking > 0))}<Loading text={cards.length ? 'Looking for more…' : undefined} />
  {:else if live.down}<Unreachable onretry={load} />
  {:else if !cards.length}<p class="empty">{app.place.on ? 'No shop here is known to fit your filters.' : 'No shops found.'}</p>{/if}
</section>

<style>
  h2 { font-size: 1.8rem; }
  .grid { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: 2rem; }
  .shop { position: relative; display: grid; justify-items: center; gap: 0.8rem; padding: 2rem 1.2rem; border-radius: calc(var(--radius) * 1.3); background: var(--surface); text-align: center; }
  .shop:focus { transform: scale(1.03); }
  .heart { position: absolute; top: 1.1rem; right: 1.2rem; display: grid; color: var(--fg); font-size: 1.6rem; }
  .name { font-weight: 700; font-size: 1.7rem; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 100%; }
</style>
