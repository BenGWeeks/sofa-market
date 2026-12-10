<script lang="ts">
  /** "Delivers to UK" and "Shop in the UK", remembered on this TV. `onchange`: the page has to look again. */
  import { app } from '../lib/app.svelte';
  import type { Filters } from '../lib/market/filters';
  import { countryName, shortCountry } from '../lib/market/places';
  let { onchange }: { onchange?: () => void } = $props();
  const set = (change: Partial<Filters>) => { app.setFilters(change); onchange?.(); };
  const toggles = $derived([
    { id: 'to' as const, label: `Delivers to ${shortCountry(app.place.country)}`, on: app.place.filters.to },
    { id: 'from' as const, label: `Shop in ${countryName(app.place.country)}`, on: app.place.filters.from },
    ...(app.place.on ? [{ id: 'unsaid' as const, label: 'Include shops that don’t say', on: app.place.filters.unsaid }] : []),
  ]);
</script>

<div class="bar" role="group" aria-label="Filters">
  {#each toggles as t (t.id)}
    <button class="btn toggle" class:on={t.on} data-focusable data-focus-last data-key="filter-{t.id}" aria-pressed={t.on} onclick={() => set({ [t.id]: !t.on })}><span class="box" aria-hidden="true">{t.on ? '✓' : ''}</span>{t.label}</button>
  {/each}
</div>

<style>
  .bar { display: flex; gap: 1rem; }
  .toggle { min-height: 3.4rem; padding: 0.4rem 1.6rem 0.4rem 1.1rem; font-size: 1.4rem; color: var(--muted); gap: 0.7rem; }
  .toggle.on { color: var(--fg); background: var(--raised); }
  /* On or off shows without colour: a ticked box, or an empty one. */
  .box { display: grid; place-items: center; width: 1.9rem; height: 1.9rem; border-radius: 0.5rem; background: var(--bg); color: var(--fg); font-weight: 900; font-size: 1.4rem; line-height: 1; }
</style>
