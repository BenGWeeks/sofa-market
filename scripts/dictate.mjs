/**
 * Voice search, through Sofa's control socket. Sofa shows its own "Listening…" bar, records,
 * turns the speech into words with the TV's local Whisper service and sends back the words. This
 * side asks one fixed question and never sees any audio.
 *
 * Socket: $XDG_RUNTIME_DIR/sofa-launcher/control.sock. One JSON line out, one JSON line back.
 */
import { lstat } from 'node:fs/promises';
import { connect } from 'node:net';
import { isAbsolute, join } from 'node:path';

const REQUEST = '{"v":1,"cmd":"dictate","appId":"sofa-market"}\n';
/** Sofa gives up on its own after about 30 s; this is the backstop. */
const TIMEOUT_MS = 40_000;
const MAX_REPLY = 16_384;
const MAX_WORDS = 200;

export function controlSocketPath(env = process.env) {
  const dir = env.XDG_RUNTIME_DIR;
  return dir && isAbsolute(dir) ? join(dir, 'sofa-launcher', 'control.sock') : null;
}

/** Is there a socket of ours to ask? (An older Sofa has one too, but will say it can't dictate.) */
export async function dictationAvailable(path) {
  if (!path) return false;
  try {
    const s = await lstat(path);
    return s.isSocket() && (typeof process.getuid !== 'function' || s.uid === process.getuid());
  } catch {
    return false;
  }
}

const failure = (error, message) => ({ ok: false, error, message });
/** Plain, single-line text of a sane length. */
const plain = (value, max) => (typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');

/** Sofa's answer, checked: only {ok, text} or {ok, error, message} ever goes to the page. */
export function readReply(line) {
  let reply;
  try { reply = JSON.parse(line); } catch { return failure('failed', 'Sofa gave no usable answer'); }
  if (reply?.ok === true && typeof reply.text === 'string') return { ok: true, text: plain(reply.text, MAX_WORDS) };
  if (reply?.ok === false && typeof reply.error === 'string' && /^[a-z_]{1,32}$/.test(reply.error)) return failure(reply.error, plain(reply.message, MAX_WORDS));
  return failure('failed', 'Sofa gave no usable answer');
}

/** Ask Sofa to listen. Always resolves, never throws. Aborting hangs up, which stops Sofa listening. */
export function dictate(path, { signal, timeoutMs = TIMEOUT_MS } = {}) {
  if (!path) return Promise.resolve(failure('unavailable', 'Sofa is not running'));
  if (signal?.aborted) return Promise.resolve(failure('cancelled', 'Cancelled'));
  return new Promise((done) => {
    const socket = connect(path);
    const chunks = [];
    let size = 0;
    const finish = (reply) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      socket.destroy();
      done(reply);
    };
    const cancel = () => finish(failure('cancelled', 'Cancelled'));
    const timer = setTimeout(() => finish(failure('timeout', 'Sofa took too long')), timeoutMs);
    signal?.addEventListener('abort', cancel);
    socket.on('connect', () => socket.write(REQUEST));
    socket.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_REPLY) return finish(failure('failed', 'Sofa gave no usable answer'));
      chunks.push(chunk);
      const text = Buffer.concat(chunks);
      const end = text.indexOf(0x0a);
      if (end >= 0) finish(readReply(text.subarray(0, end).toString('utf8')));
    });
    socket.on('error', () => finish(failure('unavailable', 'Sofa is not answering')));
    // Hung up without a full line: an answer missing only its newline still counts.
    socket.on('close', () => finish(size ? readReply(Buffer.concat(chunks).toString('utf8')) : failure('failed', 'Sofa hung up')));
  });
}
