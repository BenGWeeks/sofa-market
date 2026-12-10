<script lang="ts">
  /** "See all" for one of Home's rows, or everything in one of our categories. */
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { listOf } from '../lib/market/live.svelte';
  import FilterBar from '../components/FilterBar.svelte';
  import Incomplete from '../components/Incomplete.svelte';
  import Results from '../components/Results.svelte';
  let { id }: { id: string } = $props();
  const visit = app.visit();
  const live = listOf(app.router.current);
  const ask = () => visit.all(id);
  const load = () => live.read(ask);
  const title = $derived(visit.label(id).label);
  onMount(() => void live.open(ask, (l) => app.catalog.standing(l), app.place.about));
</script>

<section class="screen">
  <div class="headline"><h1>{title}</h1>{#if live.ended && !live.down}<Incomplete partial={live.partial} onretry={load} />{/if}</div>
  <FilterBar onchange={() => void live.read(ask, app.place.about)} />
  <Results {live} onretry={load} empty="Nothing here right now." />
</section>
