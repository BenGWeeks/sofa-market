<script lang="ts">
  /** A page of listings that fills in as relays answer, with the delivery filters applied. */
  import { app } from '../lib/app.svelte';
  import type { LiveList } from '../lib/market/live.svelte';
  import { countryName } from '../lib/market/places';
  import { focusedKey } from '../lib/nav/focus';
  import Loading from './Loading.svelte';
  import ProductGrid from './ProductGrid.svelte';
  import Unreachable from './Unreachable.svelte';
  let { live, onretry, empty, autofocus = false }: { live: LiveList; onretry: () => void; empty: string; autofocus?: boolean } = $props();
  $effect.pre(() => live.fit(app.place, focusedKey()));
  $effect(() => app.place.want(app.place.on ? live.products : live.shown.slice(0, 60)));
  const waiting = $derived(live.loading || !live.ended || (app.place.on && app.place.asking > 0));
  const asked = $derived([app.place.filters.to && `deliver to ${countryName(app.place.country)}`, app.place.filters.from && `come from ${countryName(app.place.country)}`].filter(Boolean).join(' and '));
</script>

{#if live.down && !live.shown.length}<Unreachable {onretry} />
{:else if live.shown.length}
  <ProductGrid products={live.shown} {autofocus} />
  {#if app.place.on && waiting}<Loading text="Looking for more…" />
  {:else if live.unsaid}<p class="muted">{live.unsaid} more don’t say where they deliver.</p>{/if}
{:else if waiting}<Loading text={app.place.on && live.products.length ? `Checking who delivers to ${countryName(app.place.country)}…` : undefined} />
{:else if app.place.on && live.products.length}
  <p class="empty">Nothing here is known to {asked}.{live.unsaid ? ` ${live.unsaid} listing${live.unsaid === 1 ? ' doesn’t' : 's don’t'} say. To see those too, choose “Include shops that don’t say”.` : ''}</p>
{:else}<p class="empty">{empty}</p>{/if}
