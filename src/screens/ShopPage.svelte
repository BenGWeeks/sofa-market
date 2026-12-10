<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import type { Market, MerchantProfile } from '../lib/market/model';
  import { listOf } from '../lib/market/live.svelte';
  import FavouriteButton from '../components/FavouriteButton.svelte';
  import Loading from '../components/Loading.svelte';
  import ProductGrid from '../components/ProductGrid.svelte';
  import ShopAvatar from '../components/ShopAvatar.svelte';
  import ShopName from '../components/ShopName.svelte';
  import Incomplete from '../components/Incomplete.svelte';
  import Unreachable from '../components/Unreachable.svelte';
  import Reviews from '../components/Reviews.svelte';
  import { MAX_REVIEWED } from '../lib/market/catalog';
  import { asPercent, summarise, type Review } from '../lib/market/reviews';

  let { pubkey, market: opened }: { pubkey: string; market?: Market } = $props();
  let profile = $state<MerchantProfile | undefined>();
  const live = listOf(app.router.current);

  const ask = () => app.catalog.byMerchant(pubkey);
  const whose = () => void app.catalog.profile(pubkey).then((p) => { profile = p; }, () => {});
  const load = () => { whose(); void live.read(ask); };
  onMount(() => { whose(); void live.open(ask, (l) => app.catalog.standing(l)); });
  $effect(() => app.place.want(live.products.slice(0, 100)));
  // What this TV remembers about a favourite stands in until (or unless) the shop answers.
  const favourite = $derived((app.favouriteTick, app.favourites.find(pubkey)));
  const market = $derived(opened ?? favourite?.market ?? live.products[0]?.market ?? (live.loading ? undefined : 'gamma'));
  const banner = $derived(profile?.banner ?? '');
  let broken = $state('');
  const name = $derived(profile?.name || app.shopName(pubkey) || favourite?.name || '');
  const picture = $derived(profile?.picture || app.face(pubkey).picture || favourite?.picture || '');

  // How the shop is rated: the reviews of its listings, asked for once they have all been read
  // (at most MAX_REVIEWED of them, in one question). The answer belongs to that set of listings: if
  // Try again brings a different set, it is asked again, and an answer about an older set is dropped;
  // if it brings none at all, there is no rating.
  let reviews = $state.raw<Review[] | null>(null), reviewsFailed = $state(false), reviewsPartial = $state(false), reviewsFor = '';
  const titles = $derived(new Map(live.products.map((p) => [p.address, p.title])));
  const rating = $derived(reviews?.length ? summarise(reviews) : null);
  // null while the listings are still being read: what is shown stays until they have been. (If a
  // retry fails and the listings shown stay, so does their rating: they are the same set.)
  const reviewed = $derived(!live.ended ? null : live.products.slice(0, MAX_REVIEWED).map((p) => p.address).sort());
  $effect(() => {
    const addresses = reviewed;
    if (!addresses) return;
    const key = addresses.join(' ');
    if (key === reviewsFor) return;
    reviewsFor = key;
    reviews = null;
    reviewsFailed = false;
    reviewsPartial = false;
    if (!addresses.length) return;
    app.catalog.reviewsOf(addresses).then((r) => { if (reviewsFor === key) { reviews = r.items; reviewsPartial = r.partial; } }, () => { if (reviewsFor === key) reviewsFailed = true; });
  });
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
        {#if !live.loading}<span class="chip">{live.products.length} listing{live.products.length === 1 ? '' : 's'}</span>{/if}
        {#if rating}<span class="chip">Score {asPercent(rating.score)}% · {rating.count} review{rating.count === 1 ? '' : 's'}</span>{/if}
      </div>
    </div>
    </div>
  </header>
  {#if live.ended && !live.down}<Incomplete partial={live.partial} onretry={load} />{/if}
  {#if live.loading}<Loading />
  {:else if live.products.length}<ProductGrid products={live.products} shops={false} autofocus />
  {:else if live.down}<Unreachable onretry={load} />
  {:else}<p class="empty">This shop has nothing listed right now.</p>{/if}
  {#if live.ended && live.products.length}<Reviews {reviews} {reviewsFailed} partial={reviewsPartial} {titles} />{/if}
</section>

<style>
  .shop { border-radius: calc(var(--radius) * 1.5); overflow: hidden; background: var(--surface); }
  .banner { display: block; width: 100%; height: 11rem; object-fit: cover; }
  .head { display: flex; gap: 2.4rem; align-items: center; padding: 2rem 2.4rem; }
  .about { max-width: 70rem; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; white-space: pre-line; }
</style>
