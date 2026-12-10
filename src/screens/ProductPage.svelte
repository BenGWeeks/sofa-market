<script lang="ts">
  import { onMount } from 'svelte';
  import { app } from '../lib/app.svelte';
  import { inStock, type MerchantProfile, type Product, type ShippingOption } from '../lib/market/model';
  import { formatListed } from '../lib/market/price';
  import { ORDERING } from '../lib/ordering';
  import FavouriteButton from '../components/FavouriteButton.svelte';
  import Loading from '../components/Loading.svelte';
  import ShopName from '../components/ShopName.svelte';
  import Unreachable from '../components/Unreachable.svelte';

  let { address }: { address: string } = $props();
  let product = $state<Product | null>(null);
  let profile = $state<MerchantProfile | undefined>();
  let shipping = $state<ShippingOption[]>([]);
  let options = $state<Product[]>([]);
  let loading = $state(true);
  let down = $state(false);
  let shown = $state(0);

  async function load() {
    loading = true;
    down = false;
    try {
      const remembered = app.catalog.cached(address);
      product = remembered ?? await app.catalog.product(address);
      loading = false;
      if (!product) return;
      const p = product;
      void app.catalog.profile(p.pubkey).then((r) => { profile = r; }, () => {});
      void app.catalog.shippingOptions(p.shipping.map((s) => s.coord)).then((r) => { shipping = r; }, () => {});
      if (p.hasOptions) void app.catalog.optionsOf(p).then((r) => { options = r; }, () => {});
      // Shown from memory: check it hasn't been sold, changed or taken down since.
      if (remembered) product = await app.catalog.product(address, true);
    } catch {
      if (!product) down = true;
    } finally {
      loading = false;
    }
  }
  onMount(load);
  /** "Small", "Blue, Large": what makes an option different, from its specs or the end of its title. */
  const optionNames = $derived([...new Set(options.filter(inStock).map((o) => o.specs.filter(([k]) => !/^sku$/i.test(k)).map(([, v]) => v).join(', ') || o.title.replace(product?.title ?? '', '').replace(/^[\s\-–—:·]+/, '') || o.title))]);

  const image = $derived(product?.images[shown]?.url ?? product?.images[0]?.url ?? '');
  const available = $derived(product ? inStock(product) : false);

  function add(goToCart: boolean) {
    if (!product) return;
    const qty = goToCart ? app.cart.ensure(product) : app.cart.add(product);
    app.cartChanged();
    if (!qty) { app.toast('Sold out', 'error'); return; }
    if (goToCart) app.router.push({ name: 'checkout', merchant: product.pubkey });
    else app.toast(`In your cart (${qty})`, 'ok');
  }

  async function share() {
    if (!product) return;
    const p = product;
    const go = async () => {
      try {
        const r = await app.share(p);
        if (r.mode === 'live') app.toast(`Shared to ${r.ok} relay${r.ok === 1 ? '' : 's'}`, 'ok');
        else app.router.openDialog({ kind: 'preview', title: 'DRY RUN: note not posted', body: 'This is the note that would be posted. Nothing was signed or sent.', json: JSON.stringify(r.note, null, 2) });
      } catch (e) { app.toast(`Not shared: ${(e as Error).message}`, 'error'); }
    };
    if (app.mode === 'live') {
      if (!app.signer) { app.router.openDialog({ kind: 'pair' }); return; }
      app.router.openDialog({ kind: 'confirm', title: 'Post a public note?', body: `“${p.title}” will be shared as a public Nostr note, signed on your phone. Notes are public and permanent.`, confirmLabel: 'Post note', onConfirm: go });
    } else await go();
  }
</script>

{#if loading}<Loading />
{:else if down}<Unreachable onretry={load} />
{:else if !product}<p class="empty">This listing could not be found. The shop may have taken it down.</p>
{:else}
  <section class="product">
    <div class="gallery">
      <div class="main">{#if image}<img src={image} alt={product.title} referrerpolicy="no-referrer" />{:else}<span class="ph">No picture</span>{/if}</div>
      {#if product.images.length > 1}
        <div class="thumbs">
          {#each product.images as im, i (im.url)}
            <button class="thumb" class:on={i === shown} data-focusable data-key="thumb-{i}" onfocus={() => (shown = i)} onclick={() => (shown = i)} aria-label="Picture {i + 1}">
              <img src={im.url} alt="" loading="lazy" referrerpolicy="no-referrer" />
            </button>
          {/each}
        </div>
      {/if}
    </div>

    <div class="info">
      <h1>{product.title}</h1>
      <div>
        <p class="price big">{app.priceMain(product)}</p>
        {#if app.priceSub(product)}<p class="muted">{app.priceSub(product)}</p>{/if}
      </div>
      <div class="row">
        {#if ORDERING}
          <!-- Straight from the shop. Its marketplace's website is only offered at checkout, if the shop can't be ordered from here. -->
          {#if available}
            <button class="btn primary" data-focusable data-autofocus data-key="buy" onclick={() => add(true)}>Buy from the shop</button>
            <button class="btn" data-focusable onclick={() => add(false)}>Add to cart</button>
          {/if}
          <button class="btn" data-focusable onclick={share}>Share</button>
        {:else}
          <button class="btn primary" data-focusable data-autofocus data-key="phone" onclick={() => app.openOnPhone(product!)}>{available ? 'Buy on your phone' : 'See it on your phone'}</button>
        {/if}
        <button class="btn" data-focusable onclick={() => app.router.push({ name: 'shop', pubkey: product!.pubkey, market: product!.market })}><ShopName pubkey={product.pubkey} known={profile?.name} /> →</button>
        <FavouriteButton pubkey={product.pubkey} market={product.market} name={profile?.name || app.shopName(product.pubkey)} picture={profile?.picture || app.face(product.pubkey).picture} />
      </div>
      <div class="row">
        {#if !available}<span class="chip">Sold out</span>
        {:else if product.visibility === 'pre-order'}<span class="chip">Pre-order</span>
        {:else if product.stock !== null}<span class="chip">{product.stock} in stock</span>{/if}
        {#if product.formatStated}<span class="chip">{product.format === 'digital' ? 'Digital' : 'Physical'}</span>{/if}
        {#each product.tags.slice(0, 6) as t (t)}<span class="chip">{t}</span>{/each}
      </div>
      {#if optionNames.length}
        <div class="stack options">
          <h3>Comes in</h3>
          <div class="row">{#each optionNames.slice(0, 24) as o (o)}<span class="chip">{o}</span>{/each}{#if optionNames.length > 24}<span class="small muted">and {optionNames.length - 24} more</span>{/if}</div>
        </div>
      {/if}
      {#if product.summary}<p class="summary">{product.summary}</p>{/if}
      {#if product.description && product.description !== product.summary}<p class="desc muted">{product.description}</p>{/if}
      {#if product.specs.length}
        <dl class="specs">{#each product.specs as [k, v] (k + v)}<dt>{k}</dt><dd>{v}</dd>{/each}</dl>
      {/if}
      {#if product.format === 'physical'}
        <div class="stack ship">
          <h3>Shipping</h3>
          {#if shipping.length}
            {#each shipping as s (s.coord)}
              <p>{s.title} · <span class="price">{formatListed(s.price)}</span>{#if s.duration} · {s.duration}{/if}{#if s.countries.length} · {s.countries.slice(0, 8).join(', ')}{s.countries.length > 8 ? '…' : ''}{:else} · countries not stated{/if}</p>
            {/each}
          {:else}<p class="muted">The shop hasn’t published shipping options for this item.</p>{/if}
        </div>
      {/if}
    </div>
  </section>
{/if}

<style>
  .product { display: grid; grid-template-columns: 1.15fr 1fr; gap: 4rem; padding-bottom: 6rem; align-items: start; }
  .gallery { display: grid; gap: 1.4rem; position: sticky; top: 0; }
  /* The picture is fitted inside a fixed 4:3 frame, whatever its own shape. */
  .main { position: relative; aspect-ratio: 4 / 3; border-radius: calc(var(--radius) * 1.6); overflow: hidden; background: var(--ink); display: grid; place-items: center; }
  .main img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; }
  .ph { color: var(--muted); }
  .thumbs { display: flex; gap: 1rem; overflow-x: auto; scrollbar-width: none; padding: 0.6rem; }
  .thumb { position: relative; flex: none; width: 9rem; height: 7rem; border-radius: var(--radius); overflow: hidden; opacity: 0.6; }
  .thumb.on { opacity: 1; }
  .thumb.on::after { content: ''; position: absolute; left: 0; right: 0; bottom: 0; height: 0.5rem; background: var(--fg); }
  .thumb:focus { opacity: 1; transform: scale(1.03); }
  .thumb img { width: 100%; height: 100%; object-fit: cover; }
  .info { display: grid; gap: 1.8rem; align-content: start; min-width: 0; }
  .info h1 { font-size: 2.8rem; display: -webkit-box; -webkit-line-clamp: 3; line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
  .big { font-size: 3rem; }
  .summary { font-size: 1.8rem; }
  .desc { white-space: pre-line; overflow-wrap: anywhere; }
  .specs { display: grid; grid-template-columns: auto 1fr; gap: 0.6rem 2rem; margin: 0; }
  dt { color: var(--muted); }
  dd { margin: 0; }
</style>
