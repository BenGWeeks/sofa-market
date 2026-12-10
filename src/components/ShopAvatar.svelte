<script lang="ts">
  /** A shop's round picture; its initial if there isn't one or it won't load (blank until it has a name). */
  let { picture = '', name = '', size = '9rem' }: { picture?: string; name?: string; size?: string } = $props();
  let broken = $state('');
</script>
<span class="avatar" style:--size={size}>
  {#if picture && broken !== picture}<img src={picture} alt="" loading="lazy" referrerpolicy="no-referrer" onerror={() => (broken = picture)} />{:else}{[...name][0] ?? ''}{/if}
</span>
<style>
  .avatar { flex: none; width: var(--size); height: var(--size); border-radius: 50%; overflow: hidden; display: grid; place-items: center; background: var(--panel-3); color: var(--muted); font-size: calc(var(--size) * 0.44); font-weight: 800; line-height: 1; text-transform: uppercase; }
  img { width: 100%; height: 100%; object-fit: cover; display: block; }
</style>
