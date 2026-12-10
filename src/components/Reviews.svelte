<script lang="ts">
  /**
   * What buyers say: a summary, then the newest reviews (and comments, if any), each with who wrote
   * it, when, and what. All of it plain text from strangers. Nothing here is focusable except "Show
   * all", so Down simply scrolls through it; once pressed, the first review it brought in takes its
   * place, so Down carries on from there. Read only: nothing is ever posted from here.
   */
  import { flushSync, untrack } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { keyFragment } from '../lib/market/faces';
  import { asPercent, summarise, type Comment, type Review } from '../lib/market/reviews';
  import { focusEl } from '../lib/nav/focus';
  import ShopAvatar from './ShopAvatar.svelte';

  let { reviews, reviewsFailed = false, comments, commentsFailed = false, partial = false, titles }: {
    /** null: still asking (or, with reviewsFailed, couldn't be read). */
    reviews: Review[] | null;
    reviewsFailed?: boolean;
    /** Leave out where there are none to show (a shop's page); null: still asking. */
    comments?: Comment[] | null;
    commentsFailed?: boolean;
    /** A relay was cut off, too slow, or down: there may be more than is shown. */
    partial?: boolean;
    /** On a shop's page: which listing each review is of. */
    titles?: ReadonlyMap<string, string>;
  } = $props();

  const FIRST = 8;
  let all = $state(false), section: HTMLElement | undefined = $state();
  const summary = $derived(reviews ? summarise(reviews) : null);
  const shown = $derived(reviews ? (all ? reviews : reviews.slice(0, FIRST)) : []);
  const notes = $derived(comments ? (all ? comments : comments.slice(0, FIRST)) : []);
  const more = $derived((reviews?.length ?? 0) > FIRST || (comments?.length ?? 0) > FIRST);
  // Where "Show all" was, once pressed: the first review it brought in (else the first comment).
  const anchor = $derived(!all ? '' : (reviews?.length ?? 0) > FIRST ? `r:${reviews![FIRST]!.id}` : (comments?.length ?? 0) > FIRST ? `c:${comments![FIRST]!.id}` : '');

  // Who wrote them: every author on this page is asked about, together, so what is asked depends only
  // on the page. Their names are this page's alone: never kept, nor shared with shops' names.
  let looked = '', people = $state.raw(new Map<string, { name: string; picture: string }>());
  $effect(() => {
    const authors = [...new Set([...(reviews ?? []), ...(comments ?? [])].map((x) => x.author))].sort();
    untrack(() => {
      const key = authors.join();
      if (!key || key === looked) return;
      looked = key;
      void app.reviewers(authors).then((found) => { if (looked === key) people = found; });
    });
  });

  function showAll() {
    all = true;
    flushSync();
    focusEl(section?.querySelector<HTMLElement>('[data-key="reviews-more"]'));
  }

  const who = (pubkey: string) => { const p = people.get(pubkey); return { name: p?.name || keyFragment(pubkey), picture: p?.picture ?? '' }; };
  const when = (at: number) => new Date(at * 1000).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  const verdict = (thumb: number) => (thumb >= 0.5 ? 'Thumbs up' : 'Thumbs down');
  const label = (c: string) => c.charAt(0).toUpperCase() + c.slice(1);
</script>

<section class="reviews stack" aria-label="Reviews" bind:this={section}>
  <h2>Reviews</h2>
  {#if reviewsFailed}<p class="muted">Reviews couldn’t be loaded right now.</p>
  {:else if reviews === null}<p class="muted">Looking for reviews…</p>
  {:else if summary?.count}
    <p class="summary"><strong>Score {asPercent(summary.score)}%</strong> <span class="muted">· {summary.up} thumbs up, {summary.down} thumbs down · {summary.count} review{summary.count === 1 ? '' : 's'}</span></p>
    {#if summary.categories.length}<div class="row">{#each summary.categories as c (c.name)}<span class="chip">{label(c.name)} {asPercent(c.average)}%</span>{/each}</div>{/if}
  {:else}<p class="muted">No reviews yet.</p>{/if}
  {#if partial && !reviewsFailed}<p class="warn">Some relays didn’t answer: there may be more.</p>{/if}
  {#snippet one(pubkey: string, here: boolean, head: string, on: string, text: string)}
    {@const w = who(pubkey)}
    {#snippet inside()}
      <ShopAvatar picture={w.picture} name={w.name} size="4.4rem" />
      <div class="body">
        <p class="head"><strong><bdi>{w.name}</bdi></strong> <span class="muted">· {head}{#if on} · on <bdi>{on}</bdi>{/if}</span></p>
        {#if text}<p class="text">{text}</p>{/if}
      </div>
    {/snippet}
    {#if here}<article class="one" data-focusable data-key="reviews-more" tabindex="-1">{@render inside()}</article>
    {:else}<article class="one">{@render inside()}</article>{/if}
  {/snippet}
  {#each shown as r (r.id)}
    {@render one(r.author, anchor === `r:${r.id}`, `${when(r.at)} · ${verdict(r.thumb)}`, titles?.get(r.listing) ?? '', r.text)}
  {/each}
  {#if comments !== undefined}
    {#if commentsFailed}<h3>Comments</h3><p class="muted">Comments couldn’t be loaded right now.</p>
    {:else if notes.length}
      <h3>Comments</h3>
      {#each notes as c (c.id)}{@render one(c.author, anchor === `c:${c.id}`, when(c.at), '', c.text)}{/each}
    {/if}
  {/if}
  {#if !all && more}
    <div class="row"><button class="btn" data-focusable data-key="reviews-all" onclick={showAll}>Show all {reviews?.length ?? 0} reviews{comments?.length ? ` and ${comments.length} comments` : ''}</button></div>
  {/if}
</section>

<style>
  .reviews { max-width: 90rem; padding-bottom: 4rem; }
  .warn { margin: 0; color: var(--warn); }
  .summary { font-size: 1.9rem; margin: 0; }
  .one { display: flex; gap: 1.6rem; align-items: flex-start; border-radius: 1.2rem; }
  .body { min-width: 0; display: grid; gap: 0.4rem; }
  .head, .text { margin: 0; overflow-wrap: anywhere; }
  .text { white-space: pre-line; line-height: 1.45; }
</style>
