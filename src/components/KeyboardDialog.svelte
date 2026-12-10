<script lang="ts">
  import { app } from '../lib/app.svelte';
  import type { Dialog } from '../lib/nav/router.svelte';
  import Keyboard from './Keyboard.svelte';
  import Frame from './Frame.svelte';
  let { dialog }: { dialog: Extract<Dialog, { kind: 'keyboard' }> } = $props();
  let value = $state('');
  $effect.pre(() => { value = dialog.value ?? ''; });
  async function submit(v: string) {
    const { onSubmit } = dialog; // `dialog` is gone once this has closed
    await app.router.closeDialog();
    await onSubmit(v);
  }
</script>

<Frame title={dialog.title} wide>
  {#if dialog.hint}<p class="muted small">{dialog.hint}</p>{/if}
  <Keyboard bind:value submitLabel={dialog.submitLabel ?? 'Done'} secret={dialog.secret} onsubmit={submit} keyPrefix="dlg" />
</Frame>
