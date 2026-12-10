import { describe, expect, it, vi } from 'vitest';
import { canDictate, listen, messageFor, NOTHING_HEARD } from '../src/lib/dictation';
import { OkPress, TypedEnter } from '../src/lib/typing';

const answer = (body: unknown, status = 200) => vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
const signal = () => new AbortController().signal;

describe('listening, from the page', () => {
  it('sends nothing but the request itself', async () => {
    const post = answer({ ok: true, text: 'Coffee beans.' });
    expect(await listen(post, signal())).toEqual({ text: 'Coffee beans' });
    expect(post).toHaveBeenCalledOnce();
    const [url, init] = post.mock.calls[0]!;
    expect(url).toBe('/api/dictate');
    expect(init).toMatchObject({ method: 'POST', headers: { 'X-Sofa-Market': '1' } });
    expect(init!.body).toBeUndefined();
  });

  it('has a plain message for every failure, and points to the keyboard when trying again won’t help', async () => {
    for (const code of ['locked', 'busy', 'rate_limited', 'timeout', 'constructor', 'something_new']) {
      const heard = await listen(answer({ ok: false, error: code, message: 'raw detail' }, code === 'busy' ? 409 : 200), signal());
      expect(heard).toEqual({ message: messageFor(code) });
      expect(messageFor(code)).not.toContain('raw detail');
      expect(messageFor(code)).toMatch(/again/);
    }
    for (const code of ['invalid', 'unknown_app', 'unavailable']) expect(messageFor(code)).toMatch(/keyboard/);
  });

  it('shows Sofa’s own words when listening failed, and stays quiet when someone cancelled', async () => {
    const failed = (message?: string) => listen(answer({ ok: false, error: 'failed', message }), signal());
    expect(await failed('Didn’t catch that')).toEqual({ message: 'Didn’t catch that' });
    expect(await failed('Cancelled')).toEqual({ cancelled: true });
    expect(await failed()).toEqual({ message: messageFor('failed') });
  });

  it('asks once, whatever the answer', async () => {
    const post = answer({ ok: false, error: 'rate_limited', message: 'x' });
    await listen(post, signal());
    expect(post).toHaveBeenCalledOnce();
  });

  it('says so when nothing was heard', async () => {
    for (const text of ['', '  ', '...', 5]) expect(await listen(answer({ ok: true, text }), signal())).toEqual({ message: NOTHING_HEARD });
  });

  it('tells cancelling apart from failing', async () => {
    const gone = new AbortController();
    const post = vi.fn((_u: string, init?: RequestInit) => new Promise<Response>((_r, no) => { init!.signal!.addEventListener('abort', () => no(new Error('aborted'))); }));
    const heard = listen(post, gone.signal);
    gone.abort();
    expect(await heard).toEqual({ cancelled: true });
    expect(await listen(async () => { throw new Error('offline'); }, signal())).toEqual({ message: messageFor('unavailable') });
  });

  it('offers the microphone only on a clear yes', async () => {
    expect(await canDictate(answer({ dictation: true }))).toBe(true);
    for (const no of [answer({ dictation: false }), answer({ dictation: 'yes' }), answer(null), answer({ dictation: true }, 403), vi.fn(async () => new Response('<html>')), vi.fn(async () => { throw new Error('x'); })]) expect(await canDictate(no)).toBe(false);
  });
});

describe('Enter after typing', () => {
  const press = (t: TypedEnter, ...keys: string[]) => keys.map((k) => t.key(k)).at(-1);
  it('submits straight after typed characters (as Sofa’s keyboard does it)', () => {
    expect(press(new TypedEnter(), ...'Tea 2', 'Enter')).toBe(true);
    expect(press(new TypedEnter(), 'Shift', 'T', 'Shift', 'Enter')).toBe(true);
    expect(press(new TypedEnter(), 'a', 'Backspace', 'Enter')).toBe(true);
    const t = new TypedEnter(); t.pasted(); expect(t.key('Enter')).toBe(true);
  });
  it('otherwise leaves OK to press the highlighted key', () => {
    expect(press(new TypedEnter(), 'Enter')).toBe(false);
    expect(press(new TypedEnter(), 'ArrowDown', 'Enter')).toBe(false);
    expect(press(new TypedEnter(), 'a', 'ArrowDown', 'Enter')).toBe(false);
    expect(press(new TypedEnter(), 'a', 'Enter', 'Enter')).toBe(false);
    const t = new TypedEnter(); t.key('a'); t.clicked(); expect(t.key('Enter')).toBe(false);
  });
});

describe('holding OK', () => {
  it('counts as one press, except on the on-screen key it started on', () => {
    const mic = {}, cancel = {}, del = {}, q = {};
    const ok = new OkPress();
    expect(ok.ignore(false, mic, false)).toBe(false);
    expect(ok.ignore(true, mic, false)).toBe(true); // no second request
    expect(ok.ignore(true, cancel, false)).toBe(true); // nor a press of what took the focus
    expect(ok.ignore(false, cancel, false)).toBe(false); // a new press counts
    expect(ok.ignore(false, del, true)).toBe(false);
    expect(ok.ignore(true, del, true)).toBe(false);
    expect(ok.ignore(false, mic, false)).toBe(false);
    expect(ok.ignore(true, q, true)).toBe(true); // the keyboard appeared under a held OK
  });
});
