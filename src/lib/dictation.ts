/**
 * Voice search. The page never touches the microphone: it asks its own little server
 * (scripts/serve.mjs), which asks Sofa, which listens and sends back words.
 */
type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

const KEYBOARD = 'You can use the keyboard instead.';
const MESSAGES: Record<string, string> = {
  locked: 'The TV is locked, so it can’t listen. Unlock it and try again.',
  busy: 'Sofa is already listening to something. Try again in a moment.',
  // Also for a few seconds after someone cancels.
  rate_limited: 'Just a moment. Wait a few seconds, then try again.',
  // What a Sofa from before voice search answers.
  invalid: `This version of Sofa can’t listen for apps yet. ${KEYBOARD}`,
  unknown_app: `Sofa doesn’t know this app as “sofa-market”, so it won’t listen for it. ${KEYBOARD}`,
  unavailable: `Sofa isn’t answering, so the microphone is off. ${KEYBOARD}`,
  timeout: 'Sofa took too long to answer. Try again.',
};
const UNHEARD = `That didn’t work. Try again, or use the keyboard.`;
export const NOTHING_HEARD = 'Didn’t catch that. Try again, a little closer to the microphone.';

export const messageFor = (code: string): string => (Object.hasOwn(MESSAGES, code) ? MESSAGES[code]! : UNHEARD);

export async function canDictate(get: Fetch): Promise<boolean> {
  try {
    const r = await get('/api/capabilities', { cache: 'no-store' });
    return r.ok && ((await r.json()) as { dictation?: unknown } | null)?.dictation === true;
  } catch {
    return false;
  }
}

export type Heard = { text: string } | { message: string } | { cancelled: true };

/** Listen once. Aborting makes Sofa stop listening. Never tries again by itself. */
export async function listen(post: Fetch, signal: AbortSignal): Promise<Heard> {
  try {
    const r = await post('/api/dictate', { method: 'POST', headers: { 'X-Sofa-Market': '1' }, cache: 'no-store', referrerPolicy: 'same-origin', signal });
    const reply = (await r.json()) as { ok?: unknown; text?: unknown; error?: unknown; message?: unknown } | null;
    if (signal.aborted) return { cancelled: true };
    const said = typeof reply?.message === 'string' ? reply.message.trim() : '';
    // Back, Home or Sofa's own button: they know they cancelled, so say nothing.
    if (reply?.ok === false && reply.error === 'failed' && /^cancell?ed\.?$/i.test(said)) return { cancelled: true };
    // Sofa's bar has gone by now, so what went wrong is ours to show.
    if (reply?.ok === false && reply.error === 'failed' && said) return { message: said };
    if (reply?.ok !== true) return { message: messageFor(typeof reply?.error === 'string' ? reply.error : '') };
    // Whisper likes to end with a full stop; a search doesn't want one.
    const text = typeof reply.text === 'string' ? reply.text.trim().replace(/[.!?…]+$/u, '').trim() : '';
    return text ? { text } : { message: NOTHING_HEARD };
  } catch {
    return signal.aborted ? { cancelled: true } : { message: messageFor('unavailable') };
  }
}
